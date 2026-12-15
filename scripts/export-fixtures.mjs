// Produce small standalone inputs for upstream review without a new test runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@arkade-os/derivatives-sdk";
import { diaKeyIndex, intentDigest } from "@arkade-os/derivatives-sdk/dia";

const dir = mkdtempSync(join(tmpdir(), "derivatives-fixtures-"));
const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
const run = (...args) => execFileSync(process.execPath, args, { encoding: "utf8" });

const order = JSON.parse(run("examples/order-intent/index.mjs", "--fixture"));
write("order-remainder.json", order);

const vectors = join(dir, "vectors.json");
run("packages/sdk/scripts/signer-vectors.mjs", vectors);
const fees = JSON.parse(readFileSync(vectors)).vectors.filter(v =>
  /^fee-1000-vault-A-(register|delete)$/.test(v.name));
assert.equal(fees.length, 2);
write("fee-renewal.json", fees);
rmSync(vectors);

const samples = JSON.parse(readFileSync("test/vm-parity/dia_samples.json"));
write("dia-signers.json", samples.map(sample => {
  const intent = {
    price: BigInt(sample.rawPrice), time: sample.sampleTime, nonce: BigInt(sample.nonce),
    intentExpiry: sample.intentExpiry, sig: hexToBytes(sample.sigHex),
  };
  assert.equal(diaKeyIndex(intent), sample.diaKey);
  const { r, s } = secp256k1.Signature.fromBytes(intent.sig);
  const high = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes();
  assert.equal(diaKeyIndex({ ...intent, sig: high }), -1);
  return { ...sample, expectedDigest: bytesToHex(intentDigest(intent)), rejectHighS: bytesToHex(high) };
}));
console.log(dir);
