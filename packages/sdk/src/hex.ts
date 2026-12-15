import { asset, DefaultVtxo, networks, timelockToSequence } from "@arkade-os/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex as scureHex } from "@scure/base";

import { DEFAULT_EXIT_DELAY_S } from "./constants.js";

const XONLY_HEX = /^[0-9a-f]{64}$/;
const COMPRESSED_HEX = /^0[23][0-9a-f]{64}$/;

export function bytesToHex(bytes: Uint8Array): string {
  return scureHex.encode(bytes);
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase().replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error(`invalid hex: ${hex}`);
  }
  return scureHex.decode(clean);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function reverseBytes(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = src[src.length - 1 - i]!;
  return out;
}

/** Normalize and curve-validate a 32-byte x-only or 33-byte compressed secp256k1 pubkey to 32-byte x-only. */
export function xOnly(pubKey: Uint8Array): Uint8Array {
  let compressed: Uint8Array;
  if (pubKey.length === 32) {
    compressed = new Uint8Array(33);
    compressed[0] = 0x02;
    compressed.set(pubKey, 1);
  } else if (pubKey.length === 33 && (pubKey[0] === 0x02 || pubKey[0] === 0x03)) {
    compressed = pubKey;
  } else {
    throw new Error(`expected 32- or 33-byte pubkey, got ${pubKey.length}`);
  }
  try {
    secp256k1.Point.fromBytes(compressed);
  } catch {
    throw new Error("invalid secp256k1 pubkey");
  }
  return pubKey.length === 32 ? pubKey : pubKey.subarray(1);
}

/**
 * Parse and curve-validate a BIP-340 x-only (64-hex) or compressed (66-hex `02`/`03`)
 * secp256k1 public key, rejecting zero, >= field prime, and off-curve inputs.
 */
export function parseXOnlyPubkey(raw: string | undefined): Uint8Array | undefined {
  const hex = raw?.trim().toLowerCase() ?? "";
  let compressed: string;
  if (XONLY_HEX.test(hex)) compressed = `02${hex}`;
  else if (COMPRESSED_HEX.test(hex)) compressed = hex;
  else return undefined;
  try {
    secp256k1.Point.fromHex(compressed);
    return hexToBytes(compressed.slice(2));
  } catch {
    return undefined;
  }
}

/** Extract the 32-byte witness-v1 Taproot output key from a canonical P2TR script (`5120<32B>`). */
export function p2trOutputKey(pkScriptHex: string): Uint8Array | undefined {
  let script: Uint8Array;
  try {
    script = hexToBytes(pkScriptHex);
  } catch {
    return undefined;
  }
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) return undefined;
  return script.subarray(2);
}

export function directPayout(key: Uint8Array): { tweakedPublicKey: Uint8Array; pkScript: Uint8Array } {
  const tweakedPublicKey = xOnly(key);
  const pkScript = new Uint8Array(34);
  pkScript[0] = 0x51;
  pkScript[1] = 0x20;
  pkScript.set(tweakedPublicKey, 2);
  return { tweakedPublicKey, pkScript };
}

export function payoutVtxo(
  pubKey: Uint8Array,
  operatorKey: Uint8Array,
  exitDelay: bigint = DEFAULT_EXIT_DELAY_S,
): DefaultVtxo.Script {
  return new DefaultVtxo.Script({
    pubKey: xOnly(pubKey),
    serverPubKey: xOnly(operatorKey),
    csvTimelock: { type: "seconds", value: exitDelay },
  });
}

export function addressOf(
  script: { address: (hrp: string, server: Uint8Array) => { encode: () => string } },
  operatorKey: Uint8Array,
  hrp: string = networks.mutinynet.hrp,
): string {
  return script.address(hrp, xOnly(operatorKey)).encode();
}

/** Witness v1 `ScriptPubKey` constructor param expansion (`<name>.program` + `<name>.version`). */
export function scriptArg(name: string, program: Uint8Array): Record<string, bigint | Uint8Array> {
  return { [`${name}.program`]: xOnly(program), [`${name}.version`]: 1n };
}

/**
 * Flatten a canonical Arkade `AssetId` into Arkade Script constructor args (`<name>.txid` + `<name>.gidx`).
 * Reverses display-order txid bytes to internal `chainhash.Hash` order expected by `ark-lib` / `arkd` asset opcodes.
 */
export function assetIdArg(
  name: string,
  id: string | asset.AssetId,
): Record<string, bigint | Uint8Array> {
  const parsed = typeof id === "string" ? asset.AssetId.fromString(id) : id;
  parsed.validate();
  return {
    [`${name}.txid`]: parsed.txid.slice().reverse(),
    [`${name}.gidx`]: BigInt(parsed.groupIndex),
  };
}

/**
 * Encode a positive multiple of 512 seconds as a raw BIP68 relative-locktime sequence (`0x400000 | (s / 512)`).
 * Matches `older(param)` and `<OPERATOR_EXIT_DELAY>` in `@arkade-os/compiler@0.2.0` + `@arkade-os/sdk@0.5.22`.
 */
export function exitSequence(seconds: bigint): bigint {
  if (seconds <= 0n || seconds % 512n !== 0n) {
    throw new Error(`exit delay must be a positive multiple of 512 seconds, got ${seconds}`);
  }
  const units = seconds / 512n;
  if (units > 0xffffn) throw new Error(`exit delay ${seconds}s exceeds BIP68 seconds range`);
  return BigInt(timelockToSequence({ type: "seconds", value: seconds }));
}
