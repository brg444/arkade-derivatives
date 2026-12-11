import { UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { bin2num, num2bin } from "../dia.js";
import { xOnly } from "../hex.js";

/**
 * Exact TypeScript mirror of `packages/contracts/ark/primitives/state_packet.ark`.
 * Encodes, strictly decodes, vault-binds, and bilaterally signs canonical 64-byte position
 * state packets (`packetType = 34`) for stateful Arkade margin/perp/rolling vaults.
 *
 * Audit M5, L4 & L6 fixes:
 *  - `decodePositionState` rejects negative slots, negative-zero (`0x80`), and any non-canonical
 *    8-byte script-num encoding via byte-for-byte re-encode equality.
 *  - `positionStateDigest` binds BOTH `marketId` AND the P2TR `vaultPkScript` (`version || program`),
 *    preventing cross-vault replay.
 *  - `verifyPositionStateSigs` enforces `minSeq` and canonical decoding.
 *  - Indexers reading `packet(34)` MUST inspect only the FIRST extension `OP_RETURN` output
 *    (matching `ark-lib` `NewExtensionFromTx`).
 */

export const STATE_PACKET_TYPE = 34;
export const STATE_PACKET_VERSION = 1n;
export const STATE_PACKET_BYTES = 64;

const STATE_DOMAIN = new TextEncoder().encode("ARKADE-STATE");

/** Position collateral & direction mode (`0..3`). */
export type PositionMode = 0 | 1 | 2 | 3;
export const POSITION_MODE_INVERSE_SHORT: PositionMode = 0;
export const POSITION_MODE_INVERSE_LONG: PositionMode = 1;
export const POSITION_MODE_LINEAR_SHORT: PositionMode = 2;
export const POSITION_MODE_LINEAR_LONG: PositionMode = 3;

export type PositionState = {
  version?: bigint;
  mode: PositionMode;
  seq: bigint;
  size: bigint;
  entryPrice: bigint;
  entryFunding: bigint;
  collateral: bigint;
  maintBps: bigint;
};

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Extract `int2bytes(version, 1) || program` matching Arkade Script `int2bytes(vaultScript.version, 1) + vaultScript.program`. */
function encodeVaultScriptBinding(vaultPkScript: Uint8Array): Uint8Array {
  if (vaultPkScript.length === 34 && vaultPkScript[0] === 0x51 && vaultPkScript[1] === 0x20) {
    return concatBytes(new Uint8Array([0x01]), vaultPkScript.subarray(2));
  }
  if (vaultPkScript.length === 22 && vaultPkScript[0] === 0x00 && vaultPkScript[1] === 0x14) {
    return concatBytes(new Uint8Array([0x00]), vaultPkScript.subarray(2));
  }
  if (vaultPkScript.length === 34 && vaultPkScript[0] === 0x00 && vaultPkScript[1] === 0x20) {
    return concatBytes(new Uint8Array([0x00]), vaultPkScript.subarray(2));
  }
  throw new Error("vaultPkScript must be a canonical SegWit v0 or Taproot v1 ScriptPubKey");
}

export function encodePositionState(state: PositionState): Uint8Array {
  const version = state.version ?? STATE_PACKET_VERSION;
  if (version !== STATE_PACKET_VERSION) throw new Error(`unsupported state version: ${version}`);
  if (state.mode < 0 || state.mode > 3) throw new Error(`invalid position mode: ${state.mode}`);
  if (state.seq < 0n) throw new Error("seq must be non-negative");
  if (state.size <= 0n) throw new Error("size must be positive");
  if (state.entryPrice <= 0n) throw new Error("entryPrice must be positive");
  if (state.entryFunding < 0n) throw new Error("entryFunding must be non-negative");
  if (state.collateral < 0n) throw new Error("collateral must be non-negative");
  if (state.maintBps <= 0n || state.maintBps >= 10_000n) {
    throw new Error(`maintBps out of range (0, 10000): ${state.maintBps}`);
  }
  return concatBytes(
    num2bin(version, 8),
    num2bin(BigInt(state.mode), 8),
    num2bin(state.seq, 8),
    num2bin(state.size, 8),
    num2bin(state.entryPrice, 8),
    num2bin(state.entryFunding, 8),
    num2bin(state.collateral, 8),
    num2bin(state.maintBps, 8),
  );
}

/**
 * Strictly decode a 64-byte position-state blob, rejecting negative slots, negative zero (`0x80`),
 * out-of-range fields, and any non-canonical encoding (audit L4 fix).
 */
export function decodePositionState(blob: Uint8Array): PositionState {
  if (blob.length !== STATE_PACKET_BYTES) {
    throw new Error(`state packet must be ${STATE_PACKET_BYTES} bytes, got ${blob.length}`);
  }
  const version = bin2num(blob.subarray(0, 8));
  if (version !== STATE_PACKET_VERSION) throw new Error(`unsupported state version: ${version}`);
  const modeBig = bin2num(blob.subarray(8, 16));
  const modeNum = Number(modeBig);
  if (modeBig < 0n || modeBig > 3n) {
    throw new Error(`invalid position mode: ${modeBig}`);
  }
  const decoded: PositionState = {
    version,
    mode: modeNum as PositionMode,
    seq: bin2num(blob.subarray(16, 24)),
    size: bin2num(blob.subarray(24, 32)),
    entryPrice: bin2num(blob.subarray(32, 40)),
    entryFunding: bin2num(blob.subarray(40, 48)),
    collateral: bin2num(blob.subarray(48, 56)),
    maintBps: bin2num(blob.subarray(56, 64)),
  };
  // Re-encode check enforces every range invariant AND rejects non-canonical / negative-zero bytes.
  const canonical = encodePositionState(decoded);
  if (!bytesEqual(canonical, blob)) {
    throw new Error("non-canonical position state encoding");
  }
  return decoded;
}

/** Canonical vault-bound SHA-256 digest matching `StatePacket.stateDigest(marketId, vaultScript, blob)`. */
export function positionStateDigest(
  marketId: Uint8Array,
  vaultPkScript: Uint8Array,
  blob: Uint8Array,
): Uint8Array {
  if (marketId.length !== 32) throw new Error("marketId must be 32 bytes");
  decodePositionState(blob);
  return sha256(concatBytes(STATE_DOMAIN, marketId, encodeVaultScriptBinding(vaultPkScript), blob));
}

export function signPositionState(
  marketId: Uint8Array,
  vaultPkScript: Uint8Array,
  blob: Uint8Array,
  secretKey: Uint8Array,
): Uint8Array {
  return schnorr.sign(positionStateDigest(marketId, vaultPkScript, blob), secretKey);
}

export function verifyPositionStateSigs(input: {
  marketId: Uint8Array;
  vaultPkScript: Uint8Array;
  blob: Uint8Array;
  minSeq?: bigint;
  pkA: Uint8Array;
  sigA: Uint8Array;
  pkB: Uint8Array;
  sigB: Uint8Array;
}): boolean {
  if (input.sigA.length !== 64 || input.sigB.length !== 64) return false;
  let state: PositionState;
  try {
    state = decodePositionState(input.blob);
  } catch {
    return false;
  }
  if (input.minSeq !== undefined && state.seq < input.minSeq) return false;
  const a = xOnly(input.pkA);
  const b = xOnly(input.pkB);
  if (bytesEqual(a, b)) return false;
  let h: Uint8Array;
  try {
    h = positionStateDigest(input.marketId, input.vaultPkScript, input.blob);
  } catch {
    return false;
  }
  try {
    return schnorr.verify(input.sigA, h, a) && schnorr.verify(input.sigB, h, b);
  } catch {
    return false;
  }
}

/** Build an Arkade Extension `UnknownPacket(34, blob)` for attaching canonical position state to any transaction. */
export function positionStateExtensionPacket(stateOrBlob: PositionState | Uint8Array): UnknownPacket {
  const blob = stateOrBlob instanceof Uint8Array
    ? (decodePositionState(stateOrBlob), stateOrBlob)
    : encodePositionState(stateOrBlob);
  return new UnknownPacket(STATE_PACKET_TYPE, blob);
}
