// Offline, unsigned transactions. All keys and funding outputs are synthetic.
import assert from "node:assert/strict";
import { asset, CSVMultisigTapscript, DefaultVtxo, Extension, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  bindOrderIntent, buildOrderCancel, buildOrderFill, buildOrderPartialFill,
  bytesToHex, CARRIER_SATS, verifyOrderQuote,
} from "@arkade-os/derivatives-sdk";

const key = n => schnorr.getPublicKey(new Uint8Array(32).fill(n));
const operatorKey = key(1);
const userPk = key(2);
const timelock = { type: "seconds", value: 2048n };
const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
const solver = new DefaultVtxo.Script({ pubKey: key(3), serverPubKey: operatorKey, csvTimelock: timelock });
const assetId = asset.AssetId.create("ab".repeat(32), 0).toString();
const nowSec = 1_800_000_000;
const give = { kind: "btc", amount: 100_000n };
const want = { kind: "asset", assetId, amount: 200_000n };
const order = bindOrderIntent({
  operatorKey, userPk, give, want, minFill: 10_000n, allowPartial: true, deadline: BigInt(nowSec + 300),
});

// A wallet checks the venue's commitment against its own request before funding.
const wire = {
  quote_id: "56".repeat(32), maker_id: "example", instrument_id: "BTC-USD", preview: false,
  give: { kind: "btc", amount: "100000" },
  want: { kind: "asset", asset_id: assetId, amount: "200000" },
  allow_partial: true, min_fill: "10000", deadline: nowSec + 300, valid_until: nowSec + 60,
  order_address: order.orderAddress, order_pk_script: bytesToHex(order.orderPkScript),
};
const verified = verifyOrderQuote({
  venueUrl: "https://example.invalid", network: "mutinynet", wire, nowSec,
  expectedInstrumentId: "BTC-USD", expectedGive: give, expectedWant: { kind: "asset", assetId },
  minAcceptableWantAmount: want.amount, expectedAllowPartial: true, expectedMinFill: 10_000n,
  userPkHex: bytesToHex(userPk), operator: { operatorKey },
});
assert.equal(verified.orderPkScriptHex, bytesToHex(order.orderPkScript));

function coin(tx, vout) {
  return { txid: tx.id, vout, value: tx.getOutput(vout).amount, prevTx: tx.unsignedTx };
}

function fundingOutput(tag, script, amount, units) {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: tag.repeat(32), index: 0 });
  tx.addOutput({ script, amount });
  if (units) {
    const group = asset.AssetGroup.create(asset.AssetId.fromString(assetId), null,
      [asset.AssetInput.create(0, units)], [asset.AssetOutput.create(0, units)], []);
    tx.addOutput(Extension.create([asset.Packet.create([group])]).txOut());
  }
  return coin(tx, 0);
}

function payment(tag, units) {
  return {
    takerSpends: [{
      coin: fundingOutput(tag, solver.pkScript, CARRIER_SATS, units),
      tapLeafScript: solver.forfeit(), tapTree: solver.encode(),
    }],
    takerReceivePkScript: solver.pkScript,
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: units }],
  };
}

function assertPayment(tx, units) {
  assert.deepEqual(tx.getOutput(0).script, order.userPkScript);
  assert.equal(tx.getOutput(0).amount, CARRIER_SATS);
  const packet = Extension.fromTx(tx).getAssetPacket();
  assert.equal(packet.groups.length, 1);
  const [group] = packet.groups;
  assert.equal(group.assetId.toString(), assetId);
  assert.deepEqual(group.inputs.map(i => [i.vin, i.amount]), [[1, units]]);
  assert.deepEqual(group.outputs.map(o => [o.vout, o.amount]), [[0, units]]);
}

const partial = buildOrderPartialFill({
  order, checkpoint, orderCoin: fundingOutput("11", order.orderPkScript, give.amount),
  fillIn: 40_000n, ...payment("22", 80_000n),
});
assertPayment(partial.arkTx, 80_000n);
assert.deepEqual(partial.arkTx.getOutput(2).script, solver.pkScript);
assert.equal(partial.arkTx.getOutput(2).amount, 40_000n);
assert.deepEqual(partial.arkTx.getOutput(1).script, order.orderPkScript);
const remainder = coin(partial.arkTx, 1);
assert.equal(remainder.value, 60_000n);

// Either complete the trade or refund the same output after its deadline.
const fill = buildOrderFill({ order, checkpoint, orderCoin: remainder, ...payment("33", 120_000n) });
assertPayment(fill.arkTx, 120_000n);
assert.deepEqual(fill.arkTx.getOutput(1).script, solver.pkScript);
assert.equal(fill.arkTx.getOutput(1).amount, remainder.value);
const refund = buildOrderCancel({ order, checkpoint, orderCoin: remainder, auto: true });
assert.equal(refund.arkTx.lockTime, Number(order.deadline));
assert.equal(refund.arkTx.getOutput(0).amount, remainder.value);
assert.deepEqual(refund.arkTx.getOutput(0).script, order.userPkScript);
for (const branch of [fill, refund]) {
  const input = branch.checkpoints[0].getInput(0);
  assert.equal(bytesToHex(input.txid), partial.arkTx.id);
  assert.equal(input.index, 1);
}
if (process.argv.includes("--fixture")) {
  const encode = tx => Buffer.from(tx.toPSBT()).toString("base64");
  const snapshot = built => ({
    txid: built.arkTx.id, psbt: encode(built.arkTx), checkpoints: built.checkpoints.map(encode),
  });
  console.log(JSON.stringify({
    expected: { vout: remainder.vout, sats: Number(remainder.value), paymentUnits: 80_000,
      refundLockTime: refund.arkTx.lockTime },
    partial: snapshot(partial), complete: snapshot(fill), refund: snapshot(refund),
  }));
} else {
  console.log("Offline, unsigned, zero fees. The quote and funding inputs are synthetic.");
  console.log("Built a 40,000 sat fill for 80,000 units and two alternatives for the 60,000 sat remainder.");
  console.log("No VM execution or Operator submission.");
}
