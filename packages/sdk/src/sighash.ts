import { Extension, Transaction, UnknownPacket, type ExtensionPacket } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";

const EMULATOR_PACKET_TYPE = 0x01;
const SIGHASH_DEFAULT = 0x00;
const TAPLEAF_VERSION_BASE = 0xc0;
const BLANK_CODESEP_POS = 0xffffffff;
const DEFAULT_SEQUENCE = 0xffffffff;

const enc = new TextEncoder();
const ARKADE_SIGHASH_TAG_HASH = sha256(enc.encode("ArkadeTapSighash"));
const TAPLEAF_TAG_HASH = sha256(enc.encode("TapLeaf"));
const CLOSE_REQ_DOMAIN = enc.encode("ARKADE-DERIV-CLOSE-REQ");

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function u16LE(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

function u32LE(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function i32LE(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n | 0, true);
  return b;
}

function u64LE(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

function writeCompactSize(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0) throw new Error("negative compactSize");
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) {
    const b = new Uint8Array(3);
    b[0] = 0xfd;
    new DataView(b.buffer).setUint16(1, n, true);
    return b;
  }
  const b = new Uint8Array(5);
  b[0] = 0xfe;
  new DataView(b.buffer).setUint32(1, n, true);
  return b;
}

function readCompactSize(data: Uint8Array, at: number): [number, number] | null {
  if (at >= data.length) return null;
  const first = data[at]!;
  if (first < 0xfd) return [first, at + 1];
  if (first === 0xfd) {
    if (at + 3 > data.length) return null;
    return [data[at + 1]! | (data[at + 2]! << 8), at + 3];
  }
  if (first === 0xfe) {
    if (at + 5 > data.length) return null;
    return [new DataView(data.buffer, data.byteOffset + at + 1, 4).getUint32(0, true), at + 5];
  }
  return null;
}

function taggedHash(tagHash: Uint8Array, msg: Uint8Array): Uint8Array {
  return sha256(concatBytes([tagHash, tagHash, msg]));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function reverseBytes(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = src[src.length - 1 - i]!;
  return out;
}

function maskEmulatorPacketPayload(data: Uint8Array): Uint8Array | null {
  const countRes = readCompactSize(data, 0);
  if (!countRes) return null;
  const [count, start] = countRes;
  if (count === 0) return null;
  const parts: Uint8Array[] = [writeCompactSize(count)];
  let at = start;
  for (let i = 0; i < count; i += 1) {
    if (at + 2 > data.length) return null;
    const vin = new DataView(data.buffer, data.byteOffset + at, 2).getUint16(0, true);
    at += 2;
    const sLenRes = readCompactSize(data, at);
    if (!sLenRes) return null;
    const [sLen, sStart] = sLenRes;
    if (sLen === 0 || sStart + sLen > data.length) return null;
    const script = data.subarray(sStart, sStart + sLen);
    at = sStart + sLen;
    const wLenRes = readCompactSize(data, at);
    if (!wLenRes) return null;
    const [wLen, wStart] = wLenRes;
    if (wStart + wLen > data.length) return null;
    at = wStart + wLen;
    parts.push(u16LE(vin), writeCompactSize(script.length), script, new Uint8Array([0x00]));
  }
  if (at !== data.length) return null;
  return concatBytes(parts);
}

/**
 * Mask the first ARK extension `OP_RETURN` carrying an `EmulatorPacket` (`type = 0x01`),
 * zeroing witness payloads while keeping every other packet (asset packets, `packet(33)` closeDeadline)
 * hashed verbatim.
 */
export function maskExtensionOutputScript(script: Uint8Array): Uint8Array | null {
  if (!Extension.isExtension(script)) return null;
  let ext: Extension;
  try {
    ext = Extension.fromBytes(script);
  } catch {
    return null;
  }
  let replaced = false;
  const packets: ExtensionPacket[] = ext.getPackets().map((pkt) => {
    if (pkt.type() !== EMULATOR_PACKET_TYPE || replaced) return pkt;
    const masked = maskEmulatorPacketPayload(pkt.serialize());
    if (!masked) return pkt;
    replaced = true;
    return new UnknownPacket(EMULATOR_PACKET_TYPE, masked);
  });
  if (!replaced) return null;
  return Extension.create(packets).txOut().script;
}

export function tapLeafHash(leafScript: Uint8Array, leafVersion = TAPLEAF_VERSION_BASE): Uint8Array {
  return taggedHash(
    TAPLEAF_TAG_HASH,
    concatBytes([new Uint8Array([leafVersion]), writeCompactSize(leafScript.length), leafScript]),
  );
}

export function unwrapTapLeafScript(
  entry: readonly [unknown, Uint8Array],
): { script: Uint8Array; leafVersion: number } {
  const raw = entry[1];
  if (raw.length < 2) throw new Error("invalid tapLeafScript entry");
  const leafVersion = raw[raw.length - 1]!;
  if ((leafVersion & 0x01) !== 0) throw new Error(`invalid tapleaf version 0x${leafVersion.toString(16)}`);
  return { script: raw.subarray(0, raw.length - 1), leafVersion };
}

export type ArkadeSighashInput = {
  arkTx: Transaction;
  /** Checkpoint transaction for `inputIndex`; output 0 must match `arkTx`'s input `witnessUtxo`. */
  checkpointTx: Transaction;
  inputIndex?: number;
  closeTapLeaf?: Uint8Array;
  leafVersion?: number;
  codeSepPos?: number;
};

export type ArkadeProofSighashInput = {
  proofTx: Transaction;
  inputIndex: number;
  tapLeaf?: Uint8Array;
  leafVersion?: number;
  codeSepPos?: number;
};

function computeArkadeTapSighashRaw(input: {
  tx: Transaction;
  inputIndex: number;
  tapLeaf?: Uint8Array;
  leafVersion?: number;
  codeSepPos?: number;
}): Uint8Array {
  const { tx, inputIndex: idx } = input;
  if (idx < 0 || idx >= tx.inputsLength) throw new Error(`inputIndex ${idx} out of range`);
  const targetInput = tx.getInput(idx);

  const prevoutParts: Uint8Array[] = [];
  const amountParts: Uint8Array[] = [];
  const spkParts: Uint8Array[] = [];
  const seqParts: Uint8Array[] = [];

  for (let i = 0; i < tx.inputsLength; i += 1) {
    const inp = tx.getInput(i);
    if (!inp?.txid || inp.txid.length !== 32 || inp.index === undefined) {
      throw new Error(`tx input ${i} missing outpoint`);
    }
    const utxo = inp.witnessUtxo;
    if (!utxo?.script || utxo.amount === undefined) {
      throw new Error(`tx input ${i} missing witnessUtxo`);
    }
    prevoutParts.push(reverseBytes(inp.txid), u32LE(inp.index));
    amountParts.push(u64LE(utxo.amount));
    spkParts.push(writeCompactSize(utxo.script.length), utxo.script);
    seqParts.push(u32LE(inp.sequence ?? DEFAULT_SEQUENCE));
  }

  const outParts: Uint8Array[] = [];
  let sawExtension = false;
  for (let i = 0; i < tx.outputsLength; i += 1) {
    const out = tx.getOutput(i);
    if (!out?.script || out.amount === undefined) {
      throw new Error(`tx output ${i} missing script or amount`);
    }
    let script = out.script;
    if (!sawExtension && Extension.isExtension(script)) {
      sawExtension = true;
      const masked = maskExtensionOutputScript(script);
      if (masked) script = masked;
    }
    outParts.push(u64LE(out.amount), writeCompactSize(script.length), script);
  }

  const shaPrevouts = sha256(concatBytes(prevoutParts));
  const shaAmounts = sha256(concatBytes(amountParts));
  const shaScriptPubKeys = sha256(concatBytes(spkParts));
  const shaSequences = sha256(concatBytes(seqParts));
  const shaOutputsMasked = sha256(concatBytes(outParts));

  const unwrapped = targetInput?.tapLeafScript?.[0]
    ? unwrapTapLeafScript(targetInput.tapLeafScript[0])
    : null;
  const leafScript = input.tapLeaf ?? unwrapped?.script;
  if (!leafScript || leafScript.length === 0) {
    throw new Error(`tx input ${idx} missing tapLeafScript and no tapLeaf provided`);
  }
  if (input.tapLeaf && unwrapped && !bytesEqual(input.tapLeaf, unwrapped.script)) {
    throw new Error("tapLeaf does not match tx input tapLeafScript");
  }
  const leafHash = tapLeafHash(leafScript, input.leafVersion ?? unwrapped?.leafVersion ?? TAPLEAF_VERSION_BASE);

  const sigMsg = concatBytes([
    new Uint8Array([0x00]),
    new Uint8Array([SIGHASH_DEFAULT]),
    i32LE(tx.version),
    u32LE(tx.lockTime ?? 0),
    shaPrevouts,
    shaAmounts,
    shaScriptPubKeys,
    shaSequences,
    shaOutputsMasked,
    new Uint8Array([0x02]),
    u32LE(idx),
    leafHash,
    new Uint8Array([0x00]),
    u32LE(input.codeSepPos ?? BLANK_CODESEP_POS),
  ]);

  return taggedHash(ARKADE_SIGHASH_TAG_HASH, sigMsg);
}

/**
 * Compute the exact witness-masked `ArkadeTapSighash` checked by `OP_CHECKSIG` inside Arkade Script
 * for a v2 BIP-322 intent proof transaction (used by authorized `reboard` renewals).
 */
export function calcArkadeProofSighash(input: ArkadeProofSighashInput): Uint8Array {
  return computeArkadeTapSighashRaw({
    tx: input.proofTx,
    inputIndex: input.inputIndex,
    tapLeaf: input.tapLeaf,
    leafVersion: input.leafVersion,
    codeSepPos: input.codeSepPos,
  });
}

/**
 * Compute the exact witness-masked `ArkadeTapSighash` checked by `OP_CHECKSIG` inside Arkade Script
 * (used by `OptionVault.close` and `SeriesGenesisVault.bind`).
 */
export function calcArkadeTapSighash(input: ArkadeSighashInput): Uint8Array {
  const idx = input.inputIndex ?? 0;
  const tx = input.arkTx;
  if (idx < 0 || idx >= tx.inputsLength) throw new Error(`inputIndex ${idx} out of range`);

  const targetInput = tx.getInput(idx);
  const targetUtxo = targetInput?.witnessUtxo;
  if (!targetUtxo?.script || targetUtxo.amount === undefined) {
    throw new Error(`arkTx input ${idx} missing witnessUtxo`);
  }
  const cpOut0 = input.checkpointTx.getOutput(0);
  if (!cpOut0?.script || cpOut0.amount === undefined) {
    throw new Error("checkpointTx missing output 0");
  }
  if (cpOut0.amount !== targetUtxo.amount || !bytesEqual(cpOut0.script, targetUtxo.script)) {
    throw new Error("arkTx witnessUtxo does not match checkpointTx output 0");
  }
  if (targetInput.txid) {
    const cpIdHex = input.checkpointTx.id.toLowerCase();
    const inTxidHex = Array.from(targetInput.txid, (b) => b.toString(16).padStart(2, "0")).join("");
    if (inTxidHex !== cpIdHex || (targetInput.index ?? 0) !== 0) {
      throw new Error("arkTx input outpoint does not spend checkpointTx:0");
    }
  }

  return computeArkadeTapSighashRaw({
    tx,
    inputIndex: idx,
    tapLeaf: input.closeTapLeaf,
    leafVersion: input.leafVersion,
    codeSepPos: input.codeSepPos,
  });
}

export function closeRequestAuthDigest(input: {
  closeId: string;
  rfqId: string;
  timestamp: number;
}): Uint8Array {
  return sha256(
    concatBytes([
      CLOSE_REQ_DOMAIN,
      enc.encode(input.closeId.toLowerCase()),
      enc.encode(input.rfqId.toLowerCase()),
      u64LE(BigInt(input.timestamp)),
    ]),
  );
}
