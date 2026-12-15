import { DUST_SATS, Q_MAX, validateBilateralPayoffParams, type BilateralKind, type FundingMode, type OptionSide } from "@arkade-os/derivatives-pricing";
import { networks } from "@arkade-os/sdk";

import {
  DEFAULT_EXIT_DELAY_S,
  DEFAULT_VOID_AFTER_S,
  EXPIRY_GRID_S,
  FALLBACK_DELAY_S,
  FINAL_EXIT_DELAY_S,
  MIN_VOID_AFTER_S,
} from "../constants.js";
import {
  addressOf,
  bytesToHex,
  directPayout,
  exitSequence,
  p2trOutputKey,
  payoutVtxo,
  scriptArg,
  xOnly,
} from "../hex.js";
import {
  compileDerivativeScript,
  type DerivativeProgramScript,
  type OperatorBindingOpts,
} from "../programs.js";

export type BilateralOptionTerms = OperatorBindingOpts & {
  /** 0 = client writes option (Covered Call / Earn); 1 = client holds option (Protect / Advance). */
  side: OptionSide;
  /** Payoff kind 0..7 matching `packages/contracts/lib/payoffs.ark`. */
  kind: BilateralKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  /** Underlying OptionVault premium in sats. */
  premium: bigint;
  /** Optional OptionIntent premium (if builder fee applies). Defaults to `premium`. */
  intentPremium?: bigint;
  /** OptionIntent funding mode (`0` standard default; `1` collateral-funded advance on side 1). */
  fundingMode?: FundingMode;
  /** Optional OptionIntent payout script (`5120<32B>`), e.g. an external swap VHTLC; defaults to user script. */
  payoutPkScript?: Uint8Array;
  /** Exact satoshi payout to `payoutPkScript` on OptionIntent fill (`0n` or `> DUST_SATS`). */
  payoutAmount?: bigint;
  expiry: bigint;
  deadline: bigint;
  /** Server unilateral exit delay in seconds (multiple of 512s, default 2048s). */
  exitDelay?: bigint;
  writerPk: Uint8Array;
  /** Optional raw Taproot output key for writer payout; defaults to DefaultVtxo(writerPk). */
  writerPayoutKey?: Uint8Array;
  holderPk: Uint8Array;
  /** Optional raw Taproot output key for holder payout; defaults to DefaultVtxo(holderPk). */
  holderPayoutKey?: Uint8Array;
  oraclePk: Uint8Array;
  oracleBPk: Uint8Array;
  oracleCPk: Uint8Array;
  /** Key authorized for L1 2-of-2 guardian recovery (`recoverWithWriter` / `recoverWithHolder`) after `fallbackDelay`. */
  backupPk: Uint8Array;
  /** Post-expiry void window in seconds (`>= MIN_VOID_AFTER_S` = 7 days). */
  voidAfter?: bigint;
  /** BIP68-aligned 2-of-2 guardian recovery delay in seconds (strictly > `finalExitDelay`, default ~30d). */
  fallbackDelay?: bigint;
  /** BIP68-aligned cooperative 2-of-2 unilateral exit delay in seconds (default ~30h). */
  finalExitDelay?: bigint;
};

export type BoundBilateralOption = {
  side: OptionSide;
  fundingMode: FundingMode;
  intentAddress: string;
  vaultAddress: string;
  writerPkScript: Uint8Array;
  holderPkScript: Uint8Array;
  userPkScript: Uint8Array;
  solverPkScript: Uint8Array;
  payoutPkScript: Uint8Array;
  vaultPkScript: Uint8Array;
  intentPkScript: Uint8Array;
  writerProgram: Uint8Array;
  holderProgram: Uint8Array;
  optionProgram: Uint8Array;
  intentArgs: Record<string, bigint | Uint8Array>;
  vaultArgs: Record<string, bigint | Uint8Array>;
  intentScript: DerivativeProgramScript;
  vaultScript: DerivativeProgramScript;
};

/**
 * Derive native `OptionVault` + `OptionIntent` scripts & addresses for one bilateral option contract.
 * Both client and desk call this locally; quotes whose derived addresses disagree are refused.
 */
export function bindBilateralOption(terms: BilateralOptionTerms): BoundBilateralOption {
  const operatorKey = xOnly(terms.operatorKey);
  const writerPk = xOnly(terms.writerPk);
  const holderPk = xOnly(terms.holderPk);
  if (terms.side !== 0 && terms.side !== 1) {
    throw new Error(`unsupported side ${terms.side}`);
  }
  validateBilateralPayoffParams({
    kind: terms.kind,
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
  });
  if (terms.expiry <= 1800n || terms.expiry % BigInt(EXPIRY_GRID_S) !== 0n) {
    throw new Error(`expiry must be > 1800 and aligned to ${EXPIRY_GRID_S}s grid: ${terms.expiry}`);
  }
  if (terms.premium <= DUST_SATS || terms.premium > Q_MAX) {
    throw new Error(`premium out of range: ${terms.premium}`);
  }
  const intentPremium = terms.intentPremium ?? terms.premium;
  if (intentPremium <= DUST_SATS || intentPremium > Q_MAX) {
    throw new Error(`intentPremium out of range: ${intentPremium}`);
  }

  const exitDelay = terms.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const voidAfter = terms.voidAfter ?? DEFAULT_VOID_AFTER_S;
  const fallbackDelay = terms.fallbackDelay ?? FALLBACK_DELAY_S;
  const finalExitDelay = terms.finalExitDelay ?? FINAL_EXIT_DELAY_S;
  if (voidAfter < MIN_VOID_AFTER_S) {
    throw new Error(`OptionVault requires voidAfter >= ${MIN_VOID_AFTER_S}s (7 days), got ${voidAfter}`);
  }
  if (finalExitDelay < exitDelay) {
    throw new Error(`finalExitDelay (${finalExitDelay}s) must be >= exitDelay (${exitDelay}s)`);
  }
  if (fallbackDelay <= finalExitDelay) {
    throw new Error(`fallbackDelay (${fallbackDelay}s) must exceed finalExitDelay (${finalExitDelay}s)`);
  }

  const oraclePk = xOnly(terms.oraclePk);
  const oracleB = xOnly(terms.oracleBPk);
  const oracleC = xOnly(terms.oracleCPk);
  const backupPk = xOnly(terms.backupPk);
  const oracleSet = new Set([bytesToHex(oraclePk), bytesToHex(oracleB), bytesToHex(oracleC)]);
  if (oracleSet.size !== 3) {
    throw new Error("OptionVault requires 3 distinct oracle keys (oraclePk, oracleBPk, oracleCPk)");
  }
  const partySet = new Set([bytesToHex(writerPk), bytesToHex(holderPk)]);
  for (const k of oracleSet) {
    if (partySet.has(k)) {
      throw new Error("OptionVault oracle keys must not alias writerPk or holderPk");
    }
  }
  if (partySet.has(bytesToHex(backupPk))) {
    throw new Error("OptionVault backupPk must not alias writerPk or holderPk");
  }

  const writer = terms.writerPayoutKey
    ? directPayout(terms.writerPayoutKey)
    : payoutVtxo(writerPk, operatorKey, exitDelay);
  const holder = terms.holderPayoutKey
    ? directPayout(terms.holderPayoutKey)
    : payoutVtxo(holderPk, operatorKey, exitDelay);

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    kind: BigInt(terms.kind),
    writerPk,
    holderPk,
    ...scriptArg("writerScript", writer.tweakedPublicKey),
    ...scriptArg("holderScript", holder.tweakedPublicKey),
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
    premium: terms.premium,
    expiry: terms.expiry,
    oraclePk,
    oracleB,
    oracleC,
    backupPk,
    voidAfter,
    fallbackDelay: exitSequence(fallbackDelay),
    finalExitDelay: exitSequence(finalExitDelay),
  };
  const vaultScript = compileDerivativeScript("OptionVault", vaultArgs, terms);

  const userPk = terms.side === 0 ? writerPk : holderPk;
  const user = terms.side === 0 ? writer : holder;
  const solver = terms.side === 0 ? holder : writer;
  const fundingMode: FundingMode = terms.fundingMode ?? 0;
  const payoutAmount = terms.payoutAmount ?? 0n;

  let payoutPkScript = user.pkScript;
  let payoutProgram = user.tweakedPublicKey;
  if (terms.payoutPkScript) {
    const parsedOutKey = p2trOutputKey(bytesToHex(terms.payoutPkScript));
    if (!parsedOutKey) throw new Error("payoutPkScript must be a canonical P2TR script (5120<32B>)");
    payoutPkScript = Uint8Array.from(terms.payoutPkScript);
    payoutProgram = parsedOutKey;
  }

  if (fundingMode === 1) {
    if (terms.side !== 1) throw new Error("fundingMode=1 (collateral-funded) requires side=1");
    if (payoutAmount <= DUST_SATS || payoutAmount >= terms.collateral) {
      throw new Error(`fundingMode=1 requires DUST < payoutAmount < collateral, got ${payoutAmount}`);
    }
  } else if (payoutAmount !== 0n && payoutAmount <= DUST_SATS) {
    throw new Error(`payoutAmount must be 0 or > DUST, got ${payoutAmount}`);
  } else if (terms.side === 0 && payoutAmount > 0n) {
    throw new Error("side=0 does not support payoutAmount > 0");
  }
  if (payoutAmount > 0n) {
    const pHex = bytesToHex(payoutPkScript);
    if (pHex === bytesToHex(vaultScript.pkScript)) throw new Error("payoutScript must not alias optionScript");
    if (pHex === bytesToHex(solver.pkScript)) throw new Error("payoutScript must not alias solverScript");
  }

  const intentArgs: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...scriptArg("solverScript", solver.tweakedPublicKey),
    ...scriptArg("optionScript", vaultScript.tweakedPublicKey),
    ...scriptArg("payoutScript", payoutProgram),
    side: BigInt(terms.side),
    fundingMode: BigInt(fundingMode),
    collateral: terms.collateral,
    premium: intentPremium,
    payoutAmount,
    deadline: terms.deadline,
    OPERATOR_EXIT_DELAY: exitSequence(exitDelay),
  };
  const intentScript = compileDerivativeScript("OptionIntent", intentArgs, terms);

  const hrp = terms.hrp ?? networks.mutinynet.hrp;
  return {
    side: terms.side,
    fundingMode,
    intentAddress: addressOf(intentScript, operatorKey, hrp),
    vaultAddress: addressOf(vaultScript, operatorKey, hrp),
    writerPkScript: writer.pkScript,
    holderPkScript: holder.pkScript,
    userPkScript: user.pkScript,
    solverPkScript: solver.pkScript,
    payoutPkScript,
    vaultPkScript: vaultScript.pkScript,
    intentPkScript: intentScript.pkScript,
    writerProgram: writer.tweakedPublicKey,
    holderProgram: holder.tweakedPublicKey,
    optionProgram: vaultScript.tweakedPublicKey,
    intentArgs,
    vaultArgs,
    intentScript,
    vaultScript,
  };
}
