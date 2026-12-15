import { asset, CSVMultisigTapscript, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { bindSeries } from "./index.js";

export function privFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return raw;
}

export function xOnlyFromByte(b: number): Uint8Array {
  return schnorr.getPublicKey(privFromByte(b));
}

export function p2trFromKey(xOnlyKey: Uint8Array): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 0x51;
  out[1] = 0x20;
  out.set(xOnlyKey, 2);
  return out;
}

export const OP_KEY = xOnlyFromByte(0x01);
export const WRITER_KEY = xOnlyFromByte(0x02);
export const HOLDER_KEY = xOnlyFromByte(0x03);
export const ORACLE_A_KEY = xOnlyFromByte(0x04);
export const ORACLE_B_KEY = xOnlyFromByte(0x05);
export const ORACLE_C_KEY = xOnlyFromByte(0x06);
export const BACKUP_A_KEY = xOnlyFromByte(0x07);
export const BACKUP_B_KEY = xOnlyFromByte(0x08);
export const PUBLISHER_KEY = xOnlyFromByte(0x09);
export const PAYOUT_KEY = xOnlyFromByte(0x0a);
export const KEEPER_A_KEY = xOnlyFromByte(0x0b);
export const KEEPER_B_KEY = xOnlyFromByte(0x0c);

export const GENESIS_TXID = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
export const USD_ASSET_ID = asset.AssetId.create(
  "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211",
  0,
).toString();
export const EXPIRY = 1_806_048_000n;
export const DEADLINE = 1_750_000_600n;

export function dummyPrevTx(pkScript: Uint8Array, amount: bigint, tag = "00"): Uint8Array {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: tag.repeat(32), index: 0 });
  tx.addOutput({ script: pkScript, amount });
  return tx.unsignedTx;
}

export function dummyCoin(tag: string, pkScript: Uint8Array, amount: bigint) {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: tag.repeat(32), index: 0 });
  tx.addOutput({ script: pkScript, amount });
  return { txid: tx.id, vout: 0, value: amount, prevTx: tx.unsignedTx };
}

export function testCheckpoint(): CSVMultisigTapscript.Type {
  return CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: 2_048n },
    pubkeys: [OP_KEY],
  });
}

export function testSeries() {
  return bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 5_000_000n,
    strike2: 0n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
}
