import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

import { bytesToHex, hexToBytes, xOnly } from "./hex.js";

/**
 * DIA Lasernet BTC/USD EIP-712 intent verification and BIP-340 canonical fixing digests.
 * Mirrors `packages/contracts/ark/dia_csfs.ark` bit-for-bit. Pure browser + Node safe.
 */

export const DIA_REGISTRY = "0x5612599CF48032d7428399d5Fcb99eDcc75c06A7";
export const DIA_WS = "wss://rpc.diadata.org";
export const DIA_RPC = "https://rpc.diadata.org/";
export const DIA_SCALE = 10n ** 16n;
export const DIA_HALF = DIA_SCALE / 2n;

/**
 * Pinned DIA Lasernet BTC/USD signers (`0x10 ||` compressed secp256k1 key).
 * Array index matches `diaKey` in `packages/contracts/ark/dia_csfs.ark`.
 */
export const DIA_PUBKEYS: readonly Uint8Array[] = [
  hexToBytes("1002b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277"),
  hexToBytes("100211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48"),
];
export const DIA_PUBKEY = DIA_PUBKEYS[0]!;

const DOMAIN = hexToBytes("f57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3");
const TYPEHASH = hexToBytes("24e574fa7512cc24e9109b981256e33759d91bc2ee9b74a2bf633e013c0620b5");
const INTENT_TYPE = hexToBytes("ef9b6324ed493183babb66ed98fcf36e9bcb0243ae4c5a29fcd99184b08f1899");
const VERSION = hexToBytes("e6bbd6277e1bf288eed5e8d1780f9a50b239e86b153736bceebccf4ea79d90b3");
const SYMBOL = hexToBytes("ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489");
const SOURCE = hexToBytes("f5a695b63ab16fd8278cb1cf7d29f274a9574b64e0b894750e08c990fc8891bc");

export const FIX_DOMAIN = new TextEncoder().encode("BTCUSD-FIX");
const ASCII_FIX = new TextEncoder().encode("fix");

export type DiaIntent = {
  /** 18-decimal price. */
  price: bigint;
  /** Sample Unix timestamp in seconds. */
  time: number;
  nonce: bigint;
  /** DIA intent expiry (not option expiry). */
  intentExpiry: number;
  /** First 64 bytes (`r || s`) of the 65-byte Ethereum ECDSA signature. */
  sig: Uint8Array;
};

export function centsOf(price: bigint): bigint {
  if (price <= 0n) throw new Error("nonpositive price");
  const q = price / DIA_SCALE;
  const r = price % DIA_SCALE;
  const cents = r >= DIA_HALF ? q + 1n : q;
  if (cents <= 0n) throw new Error("price rounds to zero cents");
  return cents;
}

/** Little-endian sign-magnitude `num2bin(value, size)` matching Arkade Script `OP_NUM2BIN`. */
export function num2bin(value: bigint, size: number): Uint8Array {
  if (value < 0n) throw new Error("num2bin: negative");
  if (value >= 1n << BigInt(size * 8 - 1)) {
    throw new Error(`num2bin: ${value} does not fit ${size} bytes`);
  }
  const out = new Uint8Array(size);
  let rest = value;
  for (let i = 0; i < size; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

export function bin2num(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(i === bytes.length - 1 ? bytes[i]! & 0x7f : bytes[i]!);
  }
  return bytes[bytes.length - 1]! & 0x80 ? -value : value;
}

/** 32-byte big-endian ABI word (`reverseBytes(num2bin(n, 32))`). */
export function abiWord(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 255n) throw new Error("abi word out of range");
  const out = new Uint8Array(32);
  let rest = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 32-byte EIP-712 digest rebuilt in `packages/contracts/ark/dia_csfs.ark`. */
export function intentDigest(
  intent: Pick<DiaIntent, "price" | "time" | "nonce" | "intentExpiry">,
  symbol = "BTC/USD",
): Uint8Array {
  const symbolWord = symbol === "BTC/USD" ? SYMBOL : keccak_256(new TextEncoder().encode(symbol));
  const body = concatBytes(
    TYPEHASH,
    INTENT_TYPE,
    VERSION,
    abiWord(1050n),
    abiWord(intent.nonce),
    abiWord(BigInt(intent.intentExpiry)),
    symbolWord,
    abiWord(intent.price),
    abiWord(BigInt(intent.time)),
    SOURCE,
  );
  return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), DOMAIN, keccak_256(body)));
}

/** Canonical SHA-256 fixing digest signed by oracle keys in `dia_csfs.ark`. */
export function btcUsdFixDigest(input: {
  expiry: bigint;
  cents: bigint;
  time: bigint;
}): Uint8Array {
  return sha256(
    concatBytes(
      FIX_DOMAIN,
      ASCII_FIX,
      num2bin(input.expiry, 8),
      num2bin(input.cents, 8),
      num2bin(input.time, 8),
    ),
  );
}

/** Verify a 64-byte BIP-340 oracle co-signature over `btcUsdFixDigest`. */
export function verifyOracleFixingSig(input: {
  oraclePk: Uint8Array;
  expiry: bigint;
  cents: bigint;
  time: bigint;
  oracleSig: Uint8Array;
}): boolean {
  if (input.oracleSig.length !== 64) return false;
  try {
    return schnorr.verify(
      input.oracleSig,
      btcUsdFixDigest({ expiry: input.expiry, cents: input.cents, time: input.time }),
      xOnly(input.oraclePk),
    );
  } catch {
    return false;
  }
}

/** Index into `keys` (default `DIA_PUBKEYS`) that signed `intent`, or `-1` if none match. */
export function diaKeyIndex(intent: DiaIntent, keys: readonly Uint8Array[] = DIA_PUBKEYS): number {
  if (intent.sig.length !== 64) return -1;
  const digest = intentDigest(intent);
  for (let i = 0; i < keys.length; i++) {
    const pk = keys[i]!;
    if (pk.length !== 34 || pk[0] !== 0x10) continue;
    try {
      if (secp256k1.verify(intent.sig, digest, pk.subarray(1), { prehash: false, lowS: false }) === true) {
        return i;
      }
    } catch {
      // Try next pinned key.
    }
  }
  return -1;
}

export function intentSigned(intent: DiaIntent, oraclePk?: Uint8Array): boolean {
  return diaKeyIndex(intent, oraclePk ? [oraclePk] : DIA_PUBKEYS) >= 0;
}

export function ethAddressOf(oraclePk: Uint8Array = DIA_PUBKEY): string {
  const uncompressed = secp256k1.Point.fromBytes(oraclePk.subarray(1)).toBytes(false).subarray(1);
  return bytesToHex(keccak_256(uncompressed).subarray(12));
}

function selector(signature: string): Uint8Array {
  return keccak_256(new TextEncoder().encode(signature)).subarray(0, 4);
}

function encString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const pad = (32 - (bytes.length % 32)) % 32;
  const out = new Uint8Array(32 + bytes.length + pad);
  out.set(abiWord(BigInt(bytes.length)), 0);
  out.set(bytes, 32);
  return out;
}

export function latestIntentCall(): string {
  const first = encString("OracleUpdate");
  const head = concatBytes(abiWord(64n), abiWord(BigInt(64 + first.length)));
  const data = concatBytes(selector("getLatestIntentByType(string,string)"), head, first, encString("BTC/USD"));
  return `0x${bytesToHex(data)}`;
}

export function intentByHashCall(hashHex: string): string {
  return `0x${bytesToHex(selector("getIntent(bytes32)"))}${hashHex.replace(/^0x/, "")}`;
}

export function intentRegisteredFilter(): { address: string; topics: [string, null, string] } {
  const event = keccak_256(new TextEncoder().encode("IntentRegistered(bytes32,string,uint256,uint256,address)"));
  const symbol = keccak_256(new TextEncoder().encode("BTC/USD"));
  return { address: DIA_REGISTRY, topics: [`0x${bytesToHex(event)}`, null, `0x${bytesToHex(symbol)}`] };
}

function wordAt(raw: Uint8Array, index: number): bigint {
  let value = 0n;
  for (let i = 0; i < 32; i++) value = (value << 8n) | BigInt(raw[index * 32 + i]!);
  return value;
}

function dyn(raw: Uint8Array, base: number, offset: number): Uint8Array {
  const start = base + offset;
  const len = Number(wordAt(raw.subarray(start, start + 32), 0));
  return raw.subarray(start + 32, start + 32 + len);
}

/** Decode a `getLatestIntentByType` or `getIntent` eth_call hex result. */
export function decodeIntent(resultHex: string): DiaIntent {
  const raw = hexToBytes(resultHex);
  const base = Number(wordAt(raw, 0));
  const heads = Array.from({ length: 11 }, (_, i) => Number(wordAt(raw, 1 + i)));
  const price = wordAt(raw, 7);
  const time = Number(wordAt(raw, 8));
  const nonce = wordAt(raw, 4);
  const intentExpiry = Number(wordAt(raw, 5));
  const signature = dyn(raw, base, heads[9]!);
  if (signature.length !== 65) throw new Error("dia signature length invalid");
  const symbol = new TextDecoder().decode(dyn(raw, base, heads[5]!));
  const intentType = new TextDecoder().decode(dyn(raw, base, heads[0]!));
  if (intentType !== "OracleUpdate" || symbol !== "BTC/USD") throw new Error("dia intent type/symbol mismatch");
  if (wordAt(raw, 3) !== 1050n) throw new Error("dia chain mismatch");
  return { price, time, nonce, intentExpiry, sig: signature.subarray(0, 64) };
}

/** Local deterministic DIA test signer for unit tests and regtest harnesses. */
export function localDiaFeed(secret: Uint8Array, priceCents: () => bigint): {
  key: Uint8Array;
  sign(priceCentsValue: bigint, time: number, nonce?: bigint, intentExpiry?: number): DiaIntent;
  latest(now?: number): DiaIntent;
} {
  const key = concatBytes(Uint8Array.of(0x10), secp256k1.getPublicKey(secret, true));
  const sign = (cents: bigint, time: number, nonce = BigInt(time), intentExpiry = time + 3_600): DiaIntent => {
    const price = cents * DIA_SCALE;
    if (price <= 0n) throw new Error("nonpositive price");
    const sig = secp256k1.sign(intentDigest({ price, time, nonce, intentExpiry }), secret, { prehash: false });
    return { price, time, nonce, intentExpiry, sig };
  };
  return {
    key,
    sign,
    latest(now = Math.floor(Date.now() / 1000)) {
      return sign(priceCents(), now - 5);
    },
  };
}
