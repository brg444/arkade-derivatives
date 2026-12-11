import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

import { num2bin } from "../dia.js";
import { xOnly } from "../hex.js";

/**
 * Exact TypeScript mirror of `packages/contracts/ark/primitives/oracle_stream.ark`.
 * Provides multi-symbol DIA hashes, fresh mark-price digests, cumulative funding-index
 * digests, and 2-of-3 BIP-340 quorum verification.
 */

const enc = new TextEncoder();
const MARK_DOMAIN = enc.encode("ARKADE-MARK");
const FUND_DOMAIN = enc.encode("ARKADE-FUND");

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 32-byte Keccak-256 DIA symbol hash (e.g. `symbolHash("BTC/USD")` or `symbolHash("ETH/USD")`). */
export function symbolHash(symbol: string): Uint8Array {
  return keccak_256(enc.encode(symbol));
}

/** Canonical 32-byte SHA-256 market identifier (e.g. `marketId("BTC-USD-PERP")`). */
export function marketId(label: string): Uint8Array {
  return sha256(enc.encode(label));
}

/** Canonical SHA-256 digest checked by `OracleStream.verifyFreshMark`. */
export function freshMarkDigest(input: {
  symbolHash: Uint8Array;
  cents: bigint;
  time: bigint;
}): Uint8Array {
  if (input.symbolHash.length !== 32) throw new Error("symbolHash must be 32 bytes");
  return sha256(concatBytes(MARK_DOMAIN, input.symbolHash, num2bin(input.cents, 8), num2bin(input.time, 8)));
}

/** Canonical SHA-256 digest checked by `OracleStream.verifyFundingIndex`. */
export function fundingIndexDigest(input: {
  marketId: Uint8Array;
  epoch: bigint;
  markCents: bigint;
  cumFundingLong: bigint;
  cumFundingShort: bigint;
  time: bigint;
}): Uint8Array {
  if (input.marketId.length !== 32) throw new Error("marketId must be 32 bytes");
  return sha256(
    concatBytes(
      FUND_DOMAIN,
      input.marketId,
      num2bin(input.epoch, 8),
      num2bin(input.markCents, 8),
      num2bin(input.cumFundingLong, 8),
      num2bin(input.cumFundingShort, 8),
      num2bin(input.time, 8),
    ),
  );
}

/** Verify any ordered 2-of-3 oracle quorum pair over a 32-byte digest matching `OracleStream.verifyQuorum2of3`. */
export function verifyQuorum2of3(input: {
  digest: Uint8Array;
  oracles: readonly [Uint8Array, Uint8Array, Uint8Array];
  quorum: readonly [{ idx: 0 | 1 | 2; sig: Uint8Array }, { idx: 0 | 1 | 2; sig: Uint8Array }];
}): boolean {
  if (input.digest.length !== 32) return false;
  const [a, b] = input.quorum;
  if (a.idx === b.idx) return false;
  const [first, second] = a.idx < b.idx ? [a, b] : [b, a];
  const keys = input.oracles.map(xOnly);
  const uniq = new Set(keys.map((k) => Array.from(k).join(",")));
  if (uniq.size !== 3) return false;
  if (first.sig.length !== 64 || second.sig.length !== 64) return false;
  try {
    return (
      schnorr.verify(first.sig, input.digest, keys[first.idx]!)
      && schnorr.verify(second.sig, input.digest, keys[second.idx]!)
    );
  } catch {
    return false;
  }
}
