// Offline, unsigned transactions. All keys and funding outputs are synthetic.
// Demonstrates the canonical upstream ArkadeContract + ArkadeTransactionBuilder flow
// and asserts complete serialized PSBT parity with the offline derivative builders.
import assert from "node:assert/strict";
import { arkade, asset, CSVMultisigTapscript, DefaultVtxo, Extension, networks, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  bindOrderIntent, buildOrderCancel, buildOrderFill, buildOrderPartialFill,
  bytesToHex, CARRIER_SATS, openDerivativeContract, verifyOrderQuote,
} from "@arkade-os/derivatives-sdk";

const key = n => schnorr.getPublicKey(new Uint8Array(32).fill(n));
const operatorKey = key(1);
const userPk = key(2);
/** @type {{ type: "seconds", value: bigint }} */
const timelock = { type: "seconds", value: 2048n };
const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
const solver = new DefaultVtxo.Script({ pubKey: key(3), serverPubKey: operatorKey, csvTimelock: timelock });
const assetId = asset.AssetId.create("ab".repeat(32), 0).toString();
const nowSec = 1_800_000_000;
/** @type {import("@arkade-os/derivatives-sdk").OrderRailSpec} */
const give = { kind: "btc", amount: 100_000n };
/** @type {import("@arkade-os/derivatives-sdk").OrderRailSpec} */
const want = { kind: "asset", assetId, amount: 200_000n };
const order = bindOrderIntent({
  operatorKey, userPk, give, want, minFill: 10_000n, allowPartial: true, deadline: BigInt(nowSec + 300),
});

// 1. A wallet verifies the venue's commitment against its own request before funding.
/** @type {import("@arkade-os/derivatives-sdk").WireOrderQuote} */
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

// 2. Connect an upstream @arkade-os/sdk Arkade client (offline synthetic stubs) and open OrderIntent.
const virtualTxs = new Map();
function recordTx(tx) {
  virtualTxs.set(tx.id, Buffer.from(tx.toPSBT()).toString("base64"));
  return tx;
}

function fundingTx(tag, script, amount, units) {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: tag.repeat(32), index: 0 });
  tx.addOutput({ script, amount });
  if (units) {
    const group = asset.AssetGroup.create(asset.AssetId.fromString(assetId), null,
      [asset.AssetInput.create(0, units)], [asset.AssetOutput.create(0, units)], []);
    tx.addOutput(Extension.create([asset.Packet.create([group])]).txOut());
  }
  return recordTx(tx);
}

const client = await arkade.Arkade.connect({
  network: networks.mutinynet,
  arkade: /** @type {any} */ ({
    getInfo: async () => ({
      version: "0.9.27",
      signerPubkey: `02${bytesToHex(operatorKey)}`,
      forfeitPubkey: `02${bytesToHex(operatorKey)}`,
      forfeitAddress: "",
      checkpointTapscript: bytesToHex(checkpoint.script),
      network: "mutinynet",
      sessionDuration: 30n,
      unilateralExitDelay: 2048n,
      boardingExitDelay: 2048n,
      utxoMinAmount: 330n,
      utxoMaxAmount: -1n,
      vtxoMinAmount: 330n,
      vtxoMaxAmount: -1n,
      dust: 330n,
      fees: { intentFee: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" }, txFeeRate: "0" },
      scheduledSession: { nextStartTime: 0n, nextEndTime: 0n, period: 0n, duration: 0n, fees: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" } },
    }),
  }),
  indexer: /** @type {any} */ ({
    getVirtualTxs: async (txids) => ({ txs: txids.map(id => virtualTxs.get(id)) }),
  }),
});

const contract = openDerivativeContract(client, "OrderIntent", order.script.args);
assert.equal(bytesToHex(contract.pkScript), bytesToHex(order.orderPkScript));
assert.equal(contract.address, order.orderAddress);

function coinOf(tx, vout) {
  return { txid: tx.id, vout, value: tx.getOutput(vout).amount, prevTx: tx.unsignedTx };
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

function assertPsbtParity(upstream, offline) {
  assert.deepEqual(upstream.arkTx.toPSBT(), offline.arkTx.toPSBT());
  assert.equal(upstream.checkpoints.length, offline.checkpoints.length);
  for (let i = 0; i < upstream.checkpoints.length; i += 1) {
    assert.deepEqual(upstream.checkpoints[i].toPSBT(), offline.checkpoints[i].toPSBT());
  }
}

// 3. Build a 40,000-sat partial fill through upstream ArkadeTransactionBuilder and verify PSBT parity.
const orderFunding = fundingTx("11", order.orderPkScript, give.amount, 0n);
const partialTaker = fundingTx("22", solver.pkScript, CARRIER_SATS, 80_000n);
const partial = await contract.functions
  .partialFill({ arkadeScript: [40_000n] })
  .from(/** @type {any} */ ({
    txid: orderFunding.id, vout: 0, value: Number(give.amount),
    script: bytesToHex(contract.pkScript), sourceTx: orderFunding.unsignedTx,
  }))
  .fund([{
    txid: partialTaker.id, vout: 0, value: Number(CARRIER_SATS),
    tapLeafScript: solver.forfeit(), tapTree: solver.encode(),
  }])
  .to([
    { script: order.userPkScript, amount: CARRIER_SATS },
    { script: contract.pkScript, amount: 60_000n },
    { script: solver.pkScript, amount: 40_000n },
  ])
  .withAsset({
    assetId,
    inputs: [{ vin: 1, amount: 80_000n }],
    outputs: [{ vout: 0, amount: 80_000n }],
  })
  .build();

const offlinePartial = buildOrderPartialFill({
  order, checkpoint, orderCoin: coinOf(orderFunding, 0), fillIn: 40_000n,
  takerSpends: [{ coin: coinOf(partialTaker, 0), tapLeafScript: solver.forfeit(), tapTree: solver.encode() }],
  takerReceivePkScript: solver.pkScript,
  takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 80_000n }],
});
assertPsbtParity(partial, offlinePartial);
assertPayment(partial.arkTx, 80_000n);
assert.deepEqual(partial.arkTx.getOutput(2).script, solver.pkScript);
assert.equal(partial.arkTx.getOutput(2).amount, 40_000n);
assert.deepEqual(partial.arkTx.getOutput(1).script, order.orderPkScript);

recordTx(partial.arkTx);
const remainder = coinOf(partial.arkTx, 1);
assert.equal(remainder.value, 60_000n);

// 4. Either complete the 60,000-sat remainder via ArkadeTransactionBuilder or refund it after deadline.
const finalTaker = fundingTx("33", solver.pkScript, CARRIER_SATS, 120_000n);
const fill = await contract.functions
  .fill()
  .from(/** @type {any} */ ({
    txid: remainder.txid, vout: remainder.vout, value: Number(remainder.value),
    script: bytesToHex(contract.pkScript), sourceTx: remainder.prevTx,
  }))
  .fund([{
    txid: finalTaker.id, vout: 0, value: Number(CARRIER_SATS),
    tapLeafScript: solver.forfeit(), tapTree: solver.encode(),
  }])
  .to([
    { script: order.userPkScript, amount: CARRIER_SATS },
    { script: solver.pkScript, amount: remainder.value },
  ])
  .withAsset({
    assetId,
    inputs: [{ vin: 1, amount: 120_000n }],
    outputs: [{ vout: 0, amount: 120_000n }],
  })
  .build();

const offlineFill = buildOrderFill({
  order, checkpoint, orderCoin: remainder,
  takerSpends: [{ coin: coinOf(finalTaker, 0), tapLeafScript: solver.forfeit(), tapTree: solver.encode() }],
  takerReceivePkScript: solver.pkScript,
  takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 120_000n }],
});
assertPsbtParity(fill, offlineFill);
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
  console.log("Built a 40,000 sat partial fill and 60,000 sat completion via upstream ArkadeTransactionBuilder (byte-identical PSBTs) plus CLTV refund.");
  console.log("No VM execution or Operator submission.");
}
