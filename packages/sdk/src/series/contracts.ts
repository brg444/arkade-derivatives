import {
  DUST_SATS,
  MIN_MINT_SATS,
  Q_MAX,
  validateSeriesPayoffParams,
  type SeriesKind,
} from "@arkade-os/derivatives-pricing";
import { networks } from "@arkade-os/sdk";

import {
  CARRIER_SATS,
  DEFAULT_EXIT_DELAY_S,
  DUMMY_PAYOUT_ASSET_ID,
  EXPIRY_GRID_S,
  MIN_EMERGENCY_DELAY_S,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
} from "../constants.js";
import {
  addressOf,
  assetIdArg,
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
} from "../native.js";
import { deriveSeriesAssetIds } from "./id.js";

export type SeriesGenesisVaultParams = OperatorBindingOpts & {
  publisherPk: Uint8Array;
  exitDelay?: bigint;
};

export type BoundSeriesGenesisVault = {
  address: string;
  pkScript: Uint8Array;
  programKey: Uint8Array;
  args: Record<string, bigint | Uint8Array>;
  script: DerivativeProgramScript;
};

/** Bind one-shot `SeriesGenesisVault(publisherPk)` staging genesis `controlAsset` lanes before `bind()`. */
export function bindSeriesGenesisVault(params: SeriesGenesisVaultParams): BoundSeriesGenesisVault {
  const operatorKey = xOnly(params.operatorKey);
  const publisherPk = xOnly(params.publisherPk);
  const exitDelay = params.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const args: Record<string, bigint | Uint8Array> = {
    publisherPk,
    OPERATOR_EXIT_DELAY: exitSequence(exitDelay),
  };
  const script = compileDerivativeScript("SeriesGenesisVault", args, params);
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    address: addressOf(script, operatorKey, hrp),
    pkScript: script.pkScript,
    programKey: script.tweakedPublicKey,
    args,
    script,
  };
}

export type SeriesBindParams = OperatorBindingOpts & {
  /** Series payoff kind (`0` = Call / NCL default; `1` = Inverse Put / Put Spread). */
  kind?: SeriesKind;
  strike1: bigint;
  strike2: bigint;
  expiry: bigint;
  /** Genesis transaction ID (64 lowercase hex chars), OR explicit `controlAssetId` + `longAssetId` + `shortAssetId`. */
  genesisTxid?: string;
  controlAssetId?: string;
  longAssetId?: string;
  shortAssetId?: string;
  oraclePk: Uint8Array;
  oracleBPk: Uint8Array;
  oracleCPk: Uint8Array;
  backupPkA: Uint8Array;
  backupPkB: Uint8Array;
  /** Zero-custody hot renewer keys (`1-of-2` authorized to trigger `reboard` renewals; audit C1 fix). */
  keeperPkA: Uint8Array;
  keeperPkB: Uint8Array;
  /** BIP68-aligned L1 emergency recovery CSV delay (`>= MIN_EMERGENCY_DELAY_S`, ~30 days). */
  emergencyDelay?: bigint;
};

export type BoundSeries = {
  kind: SeriesKind;
  strike1: bigint;
  strike2: bigint;
  expiry: bigint;
  assetIds: {
    controlAssetId: string;
    longAssetId: string;
    shortAssetId: string;
  };
  vaultAddress: string;
  mintAddress: string;
  vaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
  vaultProgramKey: Uint8Array;
  mintProgramKey: Uint8Array;
  vaultArgs: Record<string, bigint | Uint8Array>;
  mintArgs: Record<string, bigint | Uint8Array>;
  vaultScript: DerivativeProgramScript;
  mintScript: DerivativeProgramScript;
};

/**
 * Derive both `SeriesVault` (pooled Bitcoin collateral) and `SeriesMint` (1:1 token minting covenant)
 * for one fungible derivative series (`kind = 0` Call/NCL or `kind = 1` Inverse Put / Put Spread).
 */
export function bindSeries(params: SeriesBindParams): BoundSeries {
  const kind: SeriesKind = params.kind ?? 0;
  validateSeriesPayoffParams({ kind, strike1: params.strike1, strike2: params.strike2 });
  if (params.expiry <= 1800n || params.expiry % BigInt(EXPIRY_GRID_S) !== 0n) {
    throw new Error(`expiry must be > 1800 and aligned to ${EXPIRY_GRID_S}s grid: ${params.expiry}`);
  }

  let controlAssetId = params.controlAssetId;
  let longAssetId = params.longAssetId;
  let shortAssetId = params.shortAssetId;
  if (params.genesisTxid) {
    const derived = deriveSeriesAssetIds(params.genesisTxid);
    controlAssetId ??= derived.controlAssetId;
    longAssetId ??= derived.longAssetId;
    shortAssetId ??= derived.shortAssetId;
  }
  if (!controlAssetId || !longAssetId || !shortAssetId) {
    throw new Error("bindSeries requires genesisTxid or all three of controlAssetId, longAssetId, shortAssetId");
  }
  const assetSet = new Set([
    controlAssetId.toLowerCase(),
    longAssetId.toLowerCase(),
    shortAssetId.toLowerCase(),
  ]);
  if (assetSet.size !== 3) {
    throw new Error("controlAssetId, longAssetId, and shortAssetId must all be distinct");
  }

  const operatorKey = xOnly(params.operatorKey);
  const oraclePk = xOnly(params.oraclePk);
  const oracleB = xOnly(params.oracleBPk);
  const oracleC = xOnly(params.oracleCPk);
  const backupPkA = xOnly(params.backupPkA);
  const backupPkB = xOnly(params.backupPkB);
  const keeperPkA = xOnly(params.keeperPkA);
  const keeperPkB = xOnly(params.keeperPkB);

  const oracleHexes = [bytesToHex(oraclePk), bytesToHex(oracleB), bytesToHex(oracleC)];
  for (const h of oracleHexes) {
    if (h === TESTNET_UNUSED_ORACLE_B_PUBKEY || h === TESTNET_UNUSED_ORACLE_C_PUBKEY) {
      throw new Error("SeriesVault requires real 2-of-3 oracle keys; unspendable NUMS placeholder keys are forbidden");
    }
  }
  const roleKeys = new Set([
    ...oracleHexes,
    bytesToHex(backupPkA),
    bytesToHex(backupPkB),
  ]);
  if (roleKeys.size !== 5) {
    throw new Error("SeriesVault requires 5 distinct keys across oraclePk, oracleB, oracleC, backupPkA, and backupPkB");
  }
  const kAHex = bytesToHex(keeperPkA);
  const kBHex = bytesToHex(keeperPkB);
  if (kAHex === kBHex) {
    throw new Error("SeriesVault requires distinct keeperPkA and keeperPkB");
  }
  if (
    kAHex === bytesToHex(backupPkA)
    || kAHex === bytesToHex(backupPkB)
    || kBHex === bytesToHex(backupPkA)
    || kBHex === bytesToHex(backupPkB)
  ) {
    throw new Error("hot keeper keys (keeperPkA, keeperPkB) must not alias cold L1 backup keys (backupPkA, backupPkB)");
  }

  const emergencyDelay = params.emergencyDelay ?? MIN_EMERGENCY_DELAY_S;
  if (emergencyDelay < MIN_EMERGENCY_DELAY_S) {
    throw new Error(`emergencyDelay (${emergencyDelay}s) must be >= ${MIN_EMERGENCY_DELAY_S}s (~30 days)`);
  }

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    kind: BigInt(kind),
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    ...assetIdArg("longAsset", longAssetId),
    ...assetIdArg("shortAsset", shortAssetId),
    oraclePk,
    oracleB,
    oracleC,
    backupPkA,
    backupPkB,
    keeperPkA,
    keeperPkB,
    emergencyDelay: exitSequence(emergencyDelay),
  };
  const vaultScript = compileDerivativeScript("SeriesVault", vaultArgs, params);

  const mintArgs: Record<string, bigint | Uint8Array> = {
    ...assetIdArg("controlAsset", controlAssetId),
    ...assetIdArg("longAsset", longAssetId),
    ...assetIdArg("shortAsset", shortAssetId),
    ...scriptArg("vaultScript", vaultScript.tweakedPublicKey),
    expiry: params.expiry,
    backupPkA,
    backupPkB,
    keeperPkA,
    keeperPkB,
    emergencyDelay: exitSequence(emergencyDelay),
  };
  const mintScript = compileDerivativeScript("SeriesMint", mintArgs, params);

  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    kind,
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    assetIds: { controlAssetId, longAssetId, shortAssetId },
    vaultAddress: addressOf(vaultScript, operatorKey, hrp),
    mintAddress: addressOf(mintScript, operatorKey, hrp),
    vaultPkScript: vaultScript.pkScript,
    mintPkScript: mintScript.pkScript,
    vaultProgramKey: vaultScript.tweakedPublicKey,
    mintProgramKey: mintScript.tweakedPublicKey,
    vaultArgs,
    mintArgs,
    vaultScript,
    mintScript,
  };
}

export type SeriesOpenIntentParams = OperatorBindingOpts & {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  series: Pick<BoundSeries, "mintProgramKey" | "mintPkScript" | "vaultProgramKey" | "vaultPkScript" | "assetIds">;
  payoutPkScript?: Uint8Array;
  collateral: bigint;
  payoutAmount?: bigint;
  payoutAssetId?: string;
  payoutAssetAmount?: bigint;
  deadline: bigint;
  exitDelay?: bigint;
};

export type BoundSeriesOpenIntent = {
  rail: "btc" | "asset";
  intentAddress: string;
  intentPkScript: Uint8Array;
  userPkScript: Uint8Array;
  payoutPkScript: Uint8Array;
  collateral: bigint;
  /** Minimum sats borrower must send to `intentAddress` (`collateral + CARRIER_SATS`). */
  requiredFundingSats: bigint;
  payoutAmount: bigint;
  payoutAssetId: string;
  payoutAssetAmount: bigint;
  deadline: bigint;
  args: Record<string, bigint | Uint8Array>;
  script: DerivativeProgramScript;
};

/** Exact minimum sats required to fund `SeriesOpenIntent` (collateral + borrower's 330-sat Long token carrier). */
export function requiredOpenIntentFundingSats(collateral: bigint): bigint {
  return collateral + CARRIER_SATS;
}

/** Bind `SeriesOpenIntent` for atomic opening composed with `SeriesMint.mint()`. */
export function bindSeriesOpenIntent(params: SeriesOpenIntentParams): BoundSeriesOpenIntent {
  const operatorKey = xOnly(params.operatorKey);
  const userPk = xOnly(params.userPk);
  if (params.collateral < MIN_MINT_SATS || params.collateral > Q_MAX) {
    throw new Error(`collateral out of range [${MIN_MINT_SATS}, ${Q_MAX}]: ${params.collateral}`);
  }
  if (params.deadline <= 0n) throw new Error(`deadline must be positive: ${params.deadline}`);

  const exitDelay = params.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const user = params.userPayoutKey
    ? directPayout(params.userPayoutKey)
    : payoutVtxo(userPk, operatorKey, exitDelay);

  let payoutPkScript = user.pkScript;
  let payoutProgram = user.tweakedPublicKey;
  if (params.payoutPkScript) {
    const key = p2trOutputKey(bytesToHex(params.payoutPkScript));
    if (!key) throw new Error("payoutPkScript must be a canonical P2TR script (5120<32B>)");
    payoutPkScript = Uint8Array.from(params.payoutPkScript);
    payoutProgram = key;
  }
  const payoutHex = bytesToHex(payoutPkScript);
  if (payoutHex === bytesToHex(params.series.vaultPkScript)) {
    throw new Error("payoutPkScript must not alias series vaultPkScript");
  }
  if (payoutHex === bytesToHex(params.series.mintPkScript)) {
    throw new Error("payoutPkScript must not alias series mintPkScript");
  }

  const payoutAmount = params.payoutAmount ?? 0n;
  const payoutAssetAmount = params.payoutAssetAmount ?? 0n;
  const isRailA = payoutAmount > 0n && payoutAssetAmount === 0n;
  const isRailB = payoutAmount === 0n && payoutAssetAmount > 0n;
  if (!isRailA && !isRailB) {
    throw new Error("specify exactly one payout rail: payoutAmount > DUST (Bitcoin) OR payoutAssetAmount > 0 (USD asset)");
  }
  if (isRailA && (payoutAmount <= DUST_SATS || payoutAmount >= params.collateral)) {
    throw new Error(`Rail A requires DUST < payoutAmount < collateral, got ${payoutAmount}`);
  }
  const payoutAssetId = isRailB ? (params.payoutAssetId ?? "") : (params.payoutAssetId ?? DUMMY_PAYOUT_ASSET_ID);
  if (isRailB) {
    if (!payoutAssetId) throw new Error("Rail B requires payoutAssetId");
    const lowerPayout = payoutAssetId.toLowerCase();
    if (lowerPayout === params.series.assetIds.longAssetId.toLowerCase()) {
      throw new Error("payoutAssetId must not alias series longAssetId");
    }
    if (lowerPayout === params.series.assetIds.shortAssetId.toLowerCase()) {
      throw new Error("payoutAssetId must not alias series shortAssetId");
    }
  }

  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...scriptArg("mintScript", params.series.mintProgramKey),
    ...scriptArg("vaultScript", params.series.vaultProgramKey),
    ...scriptArg("payoutScript", payoutProgram),
    ...assetIdArg("longAsset", params.series.assetIds.longAssetId),
    ...assetIdArg("shortAsset", params.series.assetIds.shortAssetId),
    collateral: params.collateral,
    payoutAmount,
    ...assetIdArg("payoutAsset", payoutAssetId),
    payoutAssetAmount,
    deadline: params.deadline,
    OPERATOR_EXIT_DELAY: exitSequence(exitDelay),
  };
  const script = compileDerivativeScript("SeriesOpenIntent", args, params);
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    rail: isRailA ? "btc" : "asset",
    intentAddress: addressOf(script, operatorKey, hrp),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    payoutPkScript,
    collateral: params.collateral,
    requiredFundingSats: requiredOpenIntentFundingSats(params.collateral),
    payoutAmount,
    payoutAssetId,
    payoutAssetAmount,
    deadline: params.deadline,
    args,
    script,
  };
}

export type SeriesExitIntentParams = OperatorBindingOpts & {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  /** Minimum pure Bitcoin paid IN ADDITION to the user's locked carrier sats (`outputs[0].value >= minBtcOut + locked`). */
  minBtcOut: bigint;
  deadline: bigint;
  exitDelay?: bigint;
};

export type BoundSeriesExitIntent = {
  intentAddress: string;
  intentPkScript: Uint8Array;
  userPkScript: Uint8Array;
  minBtcOut: bigint;
  deadline: bigint;
  args: Record<string, bigint | Uint8Array>;
  script: DerivativeProgramScript;
};

/** Bind `SeriesExitIntent` for atomic cashless settle or USD early repayment. */
export function bindSeriesExitIntent(params: SeriesExitIntentParams): BoundSeriesExitIntent {
  const operatorKey = xOnly(params.operatorKey);
  const userPk = xOnly(params.userPk);
  if (params.minBtcOut <= DUST_SATS || params.minBtcOut > Q_MAX) {
    throw new Error(`minBtcOut out of range: ${params.minBtcOut}`);
  }
  if (params.deadline <= 0n) throw new Error(`deadline must be positive: ${params.deadline}`);
  const exitDelay = params.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const user = params.userPayoutKey
    ? directPayout(params.userPayoutKey)
    : payoutVtxo(userPk, operatorKey, exitDelay);
  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    minBtcOut: params.minBtcOut,
    deadline: params.deadline,
    OPERATOR_EXIT_DELAY: exitSequence(exitDelay),
  };
  const script = compileDerivativeScript("SeriesExitIntent", args, params);
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    intentAddress: addressOf(script, operatorKey, hrp),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    minBtcOut: params.minBtcOut,
    deadline: params.deadline,
    args,
    script,
  };
}
