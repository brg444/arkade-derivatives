// Offline, unsigned OrderIntent walkthrough using upstream ArkadeContract + ArkadeTransactionBuilder.
// Asserts byte-for-byte serialized PSBT parity against the offline derivative transaction builders.
import assert from "node:assert/strict";
import {
  bindOrderIntent, buildOrderCancel, buildOrderFill, buildOrderPartialFill,
  bytesToHex, CARRIER_SATS, openDerivativeContract, verifyOrderQuote,
} from "@arkade-os/derivatives-sdk";
import {
  assertAssetPayment, assertPsbtParity, coinOf, createOrderIntentFixture, formatFixtureOutput,
} from "./fixtures.mjs";

const { operatorKey, userPk, checkpoint, solver, assetId, nowSec, client, recordTx, fundingTx } =
  await createOrderIntentFixture();

/** @type {import("@arkade-os/derivatives-sdk").OrderRailSpec} */
const give = { kind: "btc", amount: 100_000n };
/** @type {import("@arkade-os/derivatives-sdk").OrderRailSpec} */
const want = { kind: "asset", assetId, amount: 200_000n };
const order = bindOrderIntent({
  operatorKey, userPk, give, want, minFill: 10_000n, allowPartial: true, deadline: BigInt(nowSec + 300),
});

// 1. A wallet independently verifies the venue's firm quote before funding the escrow script.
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

// 2. Open OrderIntent as a native upstream ArkadeContract.
const contract = openDerivativeContract(client, "OrderIntent", order.script.args);
assert.equal(bytesToHex(contract.pkScript), bytesToHex(order.orderPkScript));
assert.equal(contract.address, order.orderAddress);

// 3. Build a 40,000-sat partial fill via ArkadeTransactionBuilder and verify exact PSBT parity.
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
assertAssetPayment(partial.arkTx, order.userPkScript, assetId, 80_000n);
assert.deepEqual(partial.arkTx.getOutput(1).script, order.orderPkScript);
assert.deepEqual(partial.arkTx.getOutput(2).script, solver.pkScript);
assert.equal(partial.arkTx.getOutput(2).amount, 40_000n);

recordTx(partial.arkTx);
const remainder = coinOf(partial.arkTx, 1);
assert.equal(remainder.value, 60_000n);

// 4. Complete the 60,000-sat remainder via ArkadeTransactionBuilder or refund it after deadline.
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
assertAssetPayment(fill.arkTx, order.userPkScript, assetId, 120_000n);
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
  console.log(formatFixtureOutput({ remainder, partial, fill, refund }));
} else {
  console.log("Offline, unsigned, zero fees. The quote and funding inputs are synthetic.");
  console.log("Built a 40,000 sat partial fill and 60,000 sat completion via upstream ArkadeTransactionBuilder (byte-identical PSBTs) plus CLTV refund.");
  console.log("No VM execution or Operator submission.");
}
