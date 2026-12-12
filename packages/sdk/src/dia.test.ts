import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { secp256k1 } from "@noble/curves/secp256k1.js";

import { diaKeyIndex, intentSigned, localDiaFeed } from "./dia.js";
import { hexToBytes } from "./hex.js";
import { resolveDiaKey } from "./resolve-dia-key.js";

const observations = JSON.parse(readFileSync(new URL("../../contracts/go/dia_samples.json", import.meta.url), "utf8"));
for (const sample of observations) {
  test("settlement accepts only the matching low-S signature for DIA key " + sample.diaKey, () => {
    const intent = {
      price: BigInt(sample.rawPrice), time: Number(sample.sampleTime), nonce: BigInt(sample.nonce),
      intentExpiry: Number(sample.intentExpiry), sig: hexToBytes(sample.sigHex),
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
    assert.throws(() => resolveDiaKey({ ...fixing, time: 2n ** 53n }), /DIA signature/);
  });
}
