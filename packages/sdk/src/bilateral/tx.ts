import { DUST_SATS } from "@arkade-os/derivatives-pricing";
import {
  Extension,
  type Transaction,
  UnknownPacket,
  type ExtensionPacket,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { CLOSE_DEADLINE_PACKET_TYPE } from "../constants.js";
import { bin2num, centsOf, num2bin, resolveDiaKey } from "../dia.js";
import { decodeWitness, type DerivativeProgramScript } from "../programs.js";
import { calcArkadeTapSighash } from "../sighash.js";
import {
  buildPlannedCovenantTx,
  type BuildCovenantTxOptions,
  type Coin,
  type CovenantTxPlan,
  type SignedSpend,
} from "../tx-builder.js";
import type { BoundBilateralOption } from "./contracts.js";

export type OptionFixingInput = {
  /** 18-decimal DIA BTC/USD price. */
  price: bigint;
  /** Sample Unix timestamp inside `[expiry, expiry + 60]`. */
  time: bigint;
  /** DIA intent nonce. */
  nonce: bigint;
  /** DIA intent expiry. */
  intentExpiry: bigint;
  /** Optional pinned DIA key index (`0` or `1`); auto-detected from `sig` if omitted. */
  diaKey?: bigint;
  /** 64-byte DIA EIP-712 signature (`r || s`). */
  sig: Uint8Array;
  /** 64-byte BIP-340 Schnorr signature over `btcUsdFixDigest`. */
  oracleSig: Uint8Array;
};

/** Plan `OptionIntent.finalize` composing the user's intent coin (vin 0) with solver inputs (vin 1+). */
export function planOptionFill(input: {
  option: BoundBilateralOption;
  intentCoin: Coin;
  solverSpends: SignedSpend[];
  solverChangeOutputs?: { script: Uint8Array; amount: bigint }[];
}): CovenantTxPlan {
  const { option, intentCoin, solverSpends } = input;
  const locked = BigInt(intentCoin.value);
  const collateral = option.intentArgs.collateral as bigint;
  const premium = option.intentArgs.premium as bigint;
  const payoutAmount = option.intentArgs.payoutAmount as bigint;

  const outputs: { script: Uint8Array; amount: bigint }[] = [];
  if (option.side === 0) {
    if (locked < collateral) throw new Error(`side 0 intent underfunded: ${locked} < ${collateral}`);
    const change = locked - collateral;
    outputs.push(
      { script: option.userPkScript, amount: premium + change },
      { script: option.vaultPkScript, amount: collateral },
    );
  } else if (option.fundingMode === 0) {
    outputs.push(
      { script: option.solverPkScript, amount: premium },
      { script: option.vaultPkScript, amount: collateral },
    );
    if (payoutAmount === 0n) {
      if (locked < premium) throw new Error(`side 1 intent underfunded: ${locked} < ${premium}`);
      const change = locked - premium;
      if (change > 0n && change <= DUST_SATS) {
        throw new Error(`sub-dust user change (${change} sats) is rejected by OptionIntent.finalize; fund exact amount or > ${DUST_SATS} sats excess`);
      }
      if (change > DUST_SATS) outputs.push({ script: option.userPkScript, amount: change });
    } else {
      if (locked < premium + payoutAmount) {
        throw new Error(`side 1 chained intent underfunded: ${locked} < ${premium + payoutAmount}`);
      }
      outputs.push({ script: option.payoutPkScript, amount: payoutAmount });
      const change = locked - premium - payoutAmount;
      if (change > 0n && change <= DUST_SATS) {
        throw new Error(`sub-dust user change (${change} sats) is rejected by OptionIntent.finalize; fund exact amount or > ${DUST_SATS} sats excess`);
      }
      if (change > DUST_SATS) outputs.push({ script: option.userPkScript, amount: change });
    }
  } else {
    if (locked < collateral) throw new Error(`collateral-mode intent underfunded: ${locked} < ${collateral}`);
    outputs.push(
      { script: option.payoutPkScript, amount: payoutAmount },
      { script: option.vaultPkScript, amount: collateral },
    );
    const change = locked - collateral;
    if (change > 0n && change <= DUST_SATS) {
      throw new Error(`sub-dust user change (${change} sats) is rejected by OptionIntent.finalize; fund exact amount or > ${DUST_SATS} sats excess`);
    }
    if (change > DUST_SATS) outputs.push({ script: option.userPkScript, amount: change });
  }
  outputs.push(...(input.solverChangeOutputs ?? []));

  const totalIn = locked + solverSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced OptionIntent fill: inputs=${totalIn} != outputs=${totalOut}`);
  }

  return {
    spends: [{ script: option.intentScript, fn: "finalize", coin: intentCoin }],
    funding: solverSpends,
    outputs,
  };
}

/** Plan `OptionIntent.cancel` or `cancelCltv` (`cancelAuto`) refunding full locked sats to `userPkScript`. */
export function planOptionIntentCancel(input: {
  option: Pick<BoundBilateralOption, "intentScript" | "userPkScript">;
  intentCoin: Coin;
  auto?: boolean;
}): CovenantTxPlan {
  return {
    spends: [{ script: input.option.intentScript, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    outputs: [{ script: input.option.userPkScript, amount: BigInt(input.intentCoin.value) }],
  };
}

/** Plan primary `OptionVault.settle` with DIA EIP-712 print + `oraclePk` canonical fixing signature. */
export function planOptionSettle(input: {
  vault: { script: DerivativeProgramScript; coin: Coin };
  fixing: OptionFixingInput;
  payouts: { script: Uint8Array; amount: bigint }[];
}): CovenantTxPlan {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature must be 64 bytes");
  if (input.fixing.oracleSig.length !== 64) throw new Error("oracle signature must be 64 bytes");
  const diaKey = resolveDiaKey(input.fixing);
  return {
    spends: [
      {
        script: input.vault.script,
        fn: "settle",
        callArgs: {
          arkadeScript: [
            input.fixing.price,
            input.fixing.time,
            input.fixing.nonce,
            input.fixing.intentExpiry,
            diaKey,
            input.fixing.sig,
            input.fixing.oracleSig,
          ],
        },
        coin: input.vault.coin,
      },
    ],
    outputs: input.payouts,
  };
}

/** Plan Tier-1 backup `OptionVault.settleDiaBackup` after `expiry + 6h` (`oracleB=0`, `oracleC=1`). */
export function planOptionSettleDiaBackup(input: {
  vault: { script: DerivativeProgramScript; coin: Coin };
  fixing: OptionFixingInput;
  backupIdx: 0 | 1;
  payouts: { script: Uint8Array; amount: bigint }[];
}): CovenantTxPlan {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature must be 64 bytes");
  if (input.fixing.oracleSig.length !== 64) throw new Error("backup oracle signature must be 64 bytes");
  const diaKey = resolveDiaKey(input.fixing);
  return {
    spends: [
      {
        script: input.vault.script,
        fn: "settleDiaBackup",
        callArgs: {
          arkadeScript: [
            input.fixing.price,
            input.fixing.time,
            input.fixing.nonce,
            input.fixing.intentExpiry,
            diaKey,
            input.fixing.sig,
            BigInt(input.backupIdx),
            input.fixing.oracleSig,
          ],
        },
        coin: input.vault.coin,
      },
    ],
    outputs: input.payouts,
  };
}

/** Extract the rounded USD cents price from a `settle` or `settleDiaBackup` transaction's emulator witness. */
export function optionSettlePriceCents(tx: Transaction): bigint | null {
  try {
    const entry = Extension.fromTx(tx).getEmulatorPacket()?.entries.find((item) => item.vin === 0);
    if (!entry?.witness?.length) return null;
    const stack = decodeWitness(entry.witness);
    if (!stack || (stack.length !== 7 && stack.length !== 8)) return null;
    const last = stack.length - 1;
    const rawBytes =
      stack[0]!.length === 64 && (stack[1]!.length === 64 || (stack.length === 8 && stack[2]!.length === 64))
        ? stack[last]!
        : stack[last - 1]!.length === 64 && stack[last]!.length === 64
          ? stack[0]!
          : null;
    if (!rawBytes || rawBytes.length === 0) return null;
    const rawPrice = bin2num(rawBytes);
    if (rawPrice <= 0n) return null;
    return centsOf(rawPrice);
  } catch {
    return null;
  }
}

export function refundOutputs(
  locked: bigint,
  premium: bigint,
  holderScript: Uint8Array,
  writerScript: Uint8Array,
): { script: Uint8Array; amount: bigint }[] {
  if (premium <= DUST_SATS) throw new Error("premium must exceed dust");
  if (locked < premium) throw new Error("vault underfunded for premium refund");
  const writerBack = locked - premium;
  if (writerBack > DUST_SATS) {
    return [
      { script: holderScript, amount: premium },
      { script: writerScript, amount: writerBack },
    ];
  }
  return [{ script: holderScript, amount: locked }];
}

export function planOptionRefund(input: {
  vault: { script: DerivativeProgramScript; coin: Coin };
  premium: bigint;
  holderScript: Uint8Array;
  writerScript: Uint8Array;
}): CovenantTxPlan {
  const outputs = refundOutputs(BigInt(input.vault.coin.value), input.premium, input.holderScript, input.writerScript);
  return {
    spends: [{ script: input.vault.script, fn: "refund", coin: input.vault.coin }],
    outputs,
  };
}

export function closeOutputs(
  locked: bigint,
  holderAmt: bigint,
  holderScript: Uint8Array,
  writerScript: Uint8Array,
): { script: Uint8Array; amount: bigint }[] {
  if (locked <= DUST_SATS) throw new Error("vault value must exceed dust");
  if (holderAmt < 0n || holderAmt > locked) throw new Error("holder close amount out of range");
  const writerAmt = locked - holderAmt;
  if (holderAmt > 0n && holderAmt <= DUST_SATS) throw new Error("dust holder close payout");
  if (writerAmt > 0n && writerAmt <= DUST_SATS) throw new Error("dust writer close payout");
  const outs: { script: Uint8Array; amount: bigint }[] = [];
  if (holderAmt > 0n) outs.push({ script: holderScript, amount: holderAmt });
  if (writerAmt > 0n) outs.push({ script: writerScript, amount: writerAmt });
  if (outs.length === 0) throw new Error("empty close outputs");
  return outs;
}

/** Plan cooperative `OptionVault.close(writerSig, holderSig)` with mandatory `packet(33)` deadline. */
export function planOptionClose(input: {
  vault: { script: DerivativeProgramScript; coin: Coin };
  outputs: { script: Uint8Array; amount: bigint }[];
  writerSig: Uint8Array;
  holderSig: Uint8Array;
  closeDeadline: bigint | number;
}): CovenantTxPlan {
  if (input.writerSig.length !== 64) throw new Error("writer signature must be 64 bytes");
  if (input.holderSig.length !== 64) throw new Error("holder signature must be 64 bytes");
  const dl = typeof input.closeDeadline === "bigint" ? input.closeDeadline : BigInt(input.closeDeadline);
  if (dl <= 0n) throw new Error("closeDeadline must be positive");
  const packets: ExtensionPacket[] = [new UnknownPacket(CLOSE_DEADLINE_PACKET_TYPE, num2bin(dl, 8))];
  return {
    spends: [
      {
        script: input.vault.script,
        fn: "close",
        callArgs: { arkadeScript: [input.writerSig, input.holderSig] },
        coin: input.vault.coin,
      },
    ],
    outputs: input.outputs,
    packets,
  };
}

/** Compute the exact witness-masked `ArkadeTapSighash` for `OptionVault.close` and sign with a signer callback or raw key. */
export async function signOptionClose(
  input: {
    vault: { script: DerivativeProgramScript; coin: Coin };
    outputs: { script: Uint8Array; amount: bigint }[];
    closeDeadline: bigint | number;
    signer: Uint8Array | ((digest: Uint8Array) => Promise<Uint8Array> | Uint8Array);
  } & BuildCovenantTxOptions,
): Promise<{ sighash: Uint8Array; signature: Uint8Array }> {
  const dummy = new Uint8Array(64);
  const draft = await buildPlannedCovenantTx(
    planOptionClose({
      vault: input.vault,
      outputs: input.outputs,
      writerSig: dummy,
      holderSig: dummy,
      closeDeadline: input.closeDeadline,
    }),
    input,
  );
  const sighash = calcArkadeTapSighash({
    arkTx: draft.arkTx,
    checkpointTx: draft.checkpoints[0]!,
    inputIndex: 0,
  });
  const signature = typeof input.signer === "function"
    ? await input.signer(sighash)
    : schnorr.sign(sighash, input.signer);
  if (signature.length !== 64) throw new Error(`close signature must be 64 bytes, got ${signature.length}`);
  return { sighash, signature };
}

export function isOptionCloseTx(tx: Transaction): boolean {
  try {
    const entry = Extension.fromTx(tx).getEmulatorPacket()?.entries.find((item) => item.vin === 0);
    if (!entry?.witness?.length) return false;
    const stack = decodeWitness(entry.witness);
    if (!stack || stack.length !== 2) return false;
    return stack[0]!.length === 64 && stack[1]!.length === 64;
  } catch {
    return false;
  }
}
