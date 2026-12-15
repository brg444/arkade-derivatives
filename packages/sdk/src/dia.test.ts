import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { networks, Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import {
  bindBilateralOption,
  buildPlannedCovenantTx,
  planOptionSettle,
  planOptionSettleDiaBackup,
  btcUsdFixDigest,
} from "./index.js";
import { optionSettlePriceCents } from "./bilateral/tx.js";
import {
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  privFromByte,
  testCheckpoint,
} from "./test-fixtures.js";
import { diaKeyIndex, intentSigned, localDiaFeed, resolveDiaKey } from "./dia.js";
import { hexToBytes } from "./hex.js";

const observations = JSON.parse(
  readFileSync(new URL("../../../test/vm-parity/dia_samples.json", import.meta.url), "utf8"),
);
for (const sample of observations) {
  test("settlement accepts only the matching low-S signature for DIA key " + sample.diaKey, () => {
    const intent = {
      price: BigInt(sample.rawPrice),
      time: Number(sample.sampleTime),
      nonce: BigInt(sample.nonce),
      intentExpiry: Number(sample.intentExpiry),
      sig: hexToBytes(sample.sigHex),
    };
    const fixing = { ...intent, time: BigInt(intent.time), intentExpiry: BigInt(intent.intentExpiry) };
    const key = BigInt(sample.diaKey);
    assert.equal(diaKeyIndex(intent), sample.diaKey);
    assert.equal(resolveDiaKey(fixing), key);
    assert.equal(resolveDiaKey({ ...fixing, diaKey: key }), key);
    for (const diaKey of [1n - key, -1n, 2n]) {
      assert.throws(() => resolveDiaKey({ ...fixing, diaKey }), /diaKey/);
    }
    const { r, s } = secp256k1.Signature.fromBytes(intent.sig);
    const reflected = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes();
    const other = localDiaFeed(new Uint8Array(32).fill(11), () => 123n).latest(1800000000);
    for (const sig of [reflected, other.sig, new Uint8Array(64), intent.sig.slice(1)]) {
      assert.equal(intentSigned({ ...intent, sig }), false);
      assert.throws(() => resolveDiaKey({ ...fixing, sig }), /DIA signature/);
      assert.throws(() => resolveDiaKey({ ...fixing, sig, diaKey: key }), /DIA signature/);
    }
    assert.throws(() => resolveDiaKey({ ...fixing, nonce: fixing.nonce + 1n }), /DIA signature/);
    assert.throws(() => resolveDiaKey({ ...fixing, time: -1n }), /DIA signature/);
    assert.throws(() => resolveDiaKey({ ...fixing, time: 2n ** 53n }), /DIA signature/);
    assert.throws(() => resolveDiaKey({ ...fixing, intentExpiry: -1n }), /DIA signature/);
    assert.throws(() => resolveDiaKey({ ...fixing, intentExpiry: 2n ** 53n }), /DIA signature/);
  });
}

for (const sample of observations) {
  test("primary and backup settlements encode the signed price for DIA key " + sample.diaKey, async () => {
    const expiry = BigInt(sample.expiry);
    const cents = BigInt(sample.cents);
    const time = BigInt(sample.sampleTime);
    const digest = btcUsdFixDigest({ expiry, cents, time });
    const collateral = 100_000n;
    const strike = 2_500_000n;
    const option = bindBilateralOption({
      operatorKey: OP_KEY,
      side: 1,
      kind: 0,
      strike,
      limit: 0n,
      collateral,
      premium: 48_000n,
      expiry,
      deadline: expiry - 3600n,
      writerPk: WRITER_KEY,
      holderPk: HOLDER_KEY,
      oraclePk: ORACLE_A_KEY,
      oracleBPk: ORACLE_B_KEY,
      oracleCPk: ORACLE_C_KEY,
      backupPk: BACKUP_A_KEY,
    });
    const funding = new Transaction({ version: 3 });
    funding.addInput({ txid: "42".repeat(32), index: 0 });
    funding.addOutput({ script: option.vaultPkScript, amount: collateral });
    const coin = { txid: funding.id, vout: 0, value: collateral, prevTx: funding.unsignedTx };
    const holder = (collateral * (cents - strike)) / cents;
    const cp = testCheckpoint();
    const input = {
      vault: { script: option.vaultScript, coin },
      payouts: [
        { script: option.holderPkScript, amount: holder },
        { script: option.writerPkScript, amount: collateral - holder },
      ],
    };
    const fixing = {
      price: BigInt(sample.rawPrice),
      time,
      nonce: BigInt(sample.nonce),
      intentExpiry: BigInt(sample.intentExpiry),
      sig: hexToBytes(sample.sigHex),
      oracleSig: schnorr.sign(digest, privFromByte(4)),
    };
    const primary = await buildPlannedCovenantTx(planOptionSettle({ ...input, fixing }), {
      checkpoint: cp,
      network: networks.mutinynet,
    });
    const backup = await buildPlannedCovenantTx(
      planOptionSettleDiaBackup({
        ...input,
        backupIdx: 0,
        fixing: { ...fixing, diaKey: BigInt(sample.diaKey), oracleSig: schnorr.sign(digest, privFromByte(5)) },
      }),
      { checkpoint: cp, network: networks.mutinynet },
    );
    for (const built of [primary, backup]) {
      assert.equal(optionSettlePriceCents(built.arkTx), cents);
      assert.equal(built.arkTx.getOutput(0).amount, holder);
    }
  });
}
