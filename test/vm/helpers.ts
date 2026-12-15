import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { asset, Extension, type ExtensionPacket, Transaction, UnknownPacket } from "@arkade-os/sdk";
import { execute, type ExecuteResult, type Prevout } from "@arkade-os/vm";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import {
  bytesToHex,
  type DerivativeProgramScript,
  hexToBytes,
} from "@arkade-os/derivatives-sdk";
import { btcUsdFixDigest } from "@arkade-os/derivatives-sdk/dia";
import { unwrapTapLeafScript } from "@arkade-os/derivatives-sdk/sighash";

export const TEST_OPERATOR_EXIT_DELAY = 2_048n;
export const TEST_FALLBACK_DELAY = 2_591_744n;
export const TEST_FINAL_EXIT_DELAY = 108_032n;
export const TEST_EMERGENCY_DELAY = 2_591_744n;

export type RecordedDiaSample = {
  expiry: number;
  rawPrice: string;
  cents: number;
  sampleTime: number;
  nonce: string;
  intentExpiry: number;
  diaKey: number;
  sigHex: string;
};

export function loadDiaSamples(): readonly [RecordedDiaSample, RecordedDiaSample] {
  const raw = readFileSync(new URL("../fixtures/dia_samples.json", import.meta.url), "utf8");
  const parsed = JSON.parse(raw) as RecordedDiaSample[];
  if (parsed.length !== 2 || parsed[0]?.diaKey !== 0 || parsed[1]?.diaKey !== 1) {
    throw new Error("expected both recorded DIA keys (0 and 1)");
  }
  return [parsed[0]!, parsed[1]!];
}

export function privKeyFromByte(b: number): Uint8Array {
  const out = new Uint8Array(32);
  out[0] = 0x5d;
  out[31] = b;
  return out;
}

export function xOnlyPub(priv: Uint8Array): Uint8Array {
  return schnorr.getPublicKey(priv);
}

export function p2trScript(xOnlyKey: Uint8Array): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 0x51;
  out[1] = 0x20;
  out.set(xOnlyKey, 2);
  return out;
}

/** Minimal Bitcoin script-number encoding for arbitrary-precision signed BigInt stack items. */
export function scriptNumHex(value: bigint): string {
  if (value === 0n) return "";
  const neg = value < 0n;
  let abs = neg ? -value : value;
  const out: number[] = [];
  while (abs > 0n) {
    out.push(Number(abs & 0xffn));
    abs >>= 8n;
  }
  const last = out[out.length - 1]!;
  if (last & 0x80) out.push(neg ? 0x80 : 0x00);
  else if (neg) out[out.length - 1] = last | 0x80;
  return bytesToHex(Uint8Array.from(out));
}

export function txidFromTag(tag: number): Uint8Array {
  const id = new Uint8Array(32);
  id[31] = tag;
  return id;
}

/** Display-order 64-hex genesis txid matching Go `makeAssetId(tag, gidx)` (internal byte 0 = tag). */
export function genesisTxidFromTag(tag: number): string {
  return `${"00".repeat(31)}${tag.toString(16).padStart(2, "0")}`;
}

export function makeAssetId(tag: number, gidx: number): asset.AssetId {
  return asset.AssetId.create(genesisTxidFromTag(tag), gidx);
}

/** Reflect ECDSA S across the secp256k1 curve order so only malleability changes. */
export function withHighS(stack: readonly string[], index: number): string[] {
  const copy = [...stack];
  const raw = hexToBytes(copy[index]!);
  const { r, s } = secp256k1.Signature.fromBytes(raw);
  const high = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes();
  copy[index] = bytesToHex(high);
  return copy;
}

export function signFix(priv: Uint8Array, expiry: bigint, cents: bigint, sampleTime: bigint): Uint8Array {
  const digest = btcUsdFixDigest({ expiry, cents, time: sampleTime });
  return schnorr.sign(digest, priv);
}

export function makeExtensionOutput(packets: ExtensionPacket[]): { script: Uint8Array; amount: bigint } {
  return Extension.create(packets).txOut();
}

export function makeDeadlinePacket(deadlineUnix: bigint): UnknownPacket {
  const payload = new Uint8Array(8);
  new DataView(payload.buffer).setBigUint64(0, deadlineUnix, true);
  return new UnknownPacket(33, payload);
}

export function buildV3Tx(params: {
  inputs: readonly { txid: Uint8Array; index: number; sequence?: number }[];
  outputs: readonly { script: Uint8Array; amount: bigint }[];
  lockTime?: number;
}): Transaction {
  const tx = new Transaction({
    version: 3,
    lockTime: params.lockTime,
    allowUnknownOutputs: true,
    allowLegacyWitnessUtxo: true,
  });
  for (const inp of params.inputs) {
    tx.addInput({
      txid: inp.txid,
      index: inp.index,
      sequence: inp.sequence ?? 0xffffffff,
    });
  }
  for (const out of params.outputs) {
    tx.addOutput({ script: out.script, amount: out.amount });
  }
  return tx;
}

/**
 * Execute a compiled contract leaf inside `@arkade-os/vm` (`emulator/pkg/arkade` WASM).
 * When `clockUnix` is provided, fakes JS `Date` so Go WASM's `runtime.walltime` (`OP_CHECKTIME`)
 * observes that exact Unix timestamp.
 */
export async function execContractLeaf(params: {
  contract: DerivativeProgramScript;
  fnName: string;
  tx: Transaction;
  inputIndex: number;
  prevouts: readonly { amount: bigint; script: Uint8Array; arkTx?: Uint8Array }[];
  stack?: readonly string[];
  clockUnix?: number;
  expiry?: number;
}): Promise<ExecuteResult> {
  const fn = params.contract.functionByName(params.fnName);
  if (!fn?.arkadeScript) {
    throw new Error(`missing arkadeScript for ${params.contract.program.name}.${params.fnName}`);
  }
  const { script: rawLeaf } = unwrapTapLeafScript(fn.tapLeafScript);
  const arkadeScript = fn.arkadeScript;
  const prevouts: Prevout[] = params.prevouts.map((p) => ({
    amount: p.amount,
    script: bytesToHex(p.script),
    ...(p.arkTx ? { arkTx: bytesToHex(p.arkTx) } : {}),
  }));

  const run = () =>
    execute({
      script: bytesToHex(arkadeScript),
      leaf: bytesToHex(rawLeaf),
      tx: bytesToHex(params.tx.unsignedTx),
      inputIndex: params.inputIndex,
      prevouts,
      ...(params.stack && params.stack.length > 0 ? { stack: [...params.stack] } : {}),
      ...(params.expiry !== undefined ? { expiry: params.expiry } : {}),
    });

  if (params.clockUnix === undefined) return run();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(params.clockUnix * 1000);
    return await run();
  } finally {
    vi.useRealTimers();
  }
}
