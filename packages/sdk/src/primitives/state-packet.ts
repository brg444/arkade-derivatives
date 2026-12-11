import { UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { bin2num, num2bin } from "../dia.js";
import { xOnly } from "../hex.js";

/**
 * Exact TypeScript mirror of `packages/contracts/ark/primitives/state_packet.ark`.
 * Encodes, decodes, hashes, and bilaterally signs canonical 64-byte position state packets
 * (`packetType = 34`) for stateful Arkade margin/perp/rolling vaults.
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

export function decodePositionState(blob: Uint8Array): PositionState {
  if (blob.length !== STATE_PACKET_BYTES) {
    throw new Error(`state packet must be ${STATE_PACKET_BYTES} bytes, got ${blob.length}`);
  }
  const version = bin2num(blob.subarray(0, 8));
  if (version !== STATE_PACKET_VERSION) throw new Error(`unsupported state version: ${version}`);
  const modeNum = Number(bin2num(blob.subarray(8, 16)));
  if (modeNum !== 0 && modeNum !== 1 && modeNum !== 2 && modeNum !== 3) {
    throw new Error(`invalid position mode: ${modeNum}`);
  }
  return {
    version,
    mode: modeNum as PositionMode,
    seq: bin2num(blob.subarray(16, 24)),
    size: bin2num(blob.subarray(24, 32)),
    entryPrice: bin2num(blob.subarray(32, 40)),
    entryFunding: bin2num(blob.subarray(40, 48)),
    collateral: bin2num(blob.subarray(48, 56)),
    maintBps: bin2num(blob.subarray(56, 64)),
  };
}

/** Canonical SHA-256 digest matching `StatePacket.stateDigest(marketId, blob)`. */
export function positionStateDigest(marketId: Uint8Array, blob: Uint8Array): Uint8Array {
  if (marketId.length !== 32) throw new Error("marketId must be 32 bytes");
  if (blob.length !== STATE_PACKET_BYTES) throw new Error(`state blob must be ${STATE_PACKET_BYTES} bytes`);
  return sha256(concatBytes(STATE_DOMAIN, marketId, blob));
}

export function signPositionState(marketId: Uint8Array, blob: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return schnorr.sign(positionStateDigest(marketId, blob), secretKey);
}

export function verifyPositionStateSigs(input: {
  marketId: Uint8Array;
  blob: Uint8Array;
  pkA: Uint8Array;
  sigA: Uint8Array;
  pkB: Uint8Array;
  sigB: Uint8Array;
}): boolean {
  if (input.sigA.length !== 64 || input.sigB.length !== 64) return false;
  const a = xOnly(input.pkA);
  const b = xOnly(input.pkB);
  if (a.every((v, i) => v === b[i])) return false;
  const h = positionStateDigest(input.marketId, input.blob);
  try {
    return schnorr.verify(input.sigA, h, a) && schnorr.verify(input.sigB, h, b);
  } catch {
    return false;
  }
}

/** Build an Arkade Extension `UnknownPacket(34, blob)` for attaching position state to any transaction. */
export function positionStateExtensionPacket(stateOrBlob: PositionState | Uint8Array): UnknownPacket {
  const blob = stateOrBlob instanceof Uint8Array ? stateOrBlob : encodePositionState(stateOrBlob);
  if (blob.length !== STATE_PACKET_BYTES) throw new Error(`state blob must be ${STATE_PACKET_BYTES} bytes`);
  return new UnknownPacket(STATE_PACKET_TYPE, blob);
}
