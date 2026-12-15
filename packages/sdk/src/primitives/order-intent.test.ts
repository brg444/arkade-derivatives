import assert from "node:assert/strict";
import { test } from "vitest";
import { getArkPsbtFields, OperatorKeyTweak, asset, CSVMultisigTapscript, DefaultVtxo, Extension, networks, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { ORDER_MAX_UNITS } from "@arkade-os/derivatives-pricing";
import {
  bindOrderIntent, buildPlannedCovenantTx, bytesToHex, CARRIER_SATS,
  type OrderRailSpec, planOrderCancel, planOrderFill, planOrderPartialFill,
  VerificationError, verifyOrderQuote,
} from "../index.js";

const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n));
const operatorKey = key(1);
const userPk = key(2);
const timelock = { type: "seconds" as const, value: 2048n };
const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
const offline = { checkpoint, network: networks.mutinynet };
const solver = new DefaultVtxo.Script({ pubKey: key(3), serverPubKey: operatorKey, csvTimelock: timelock });
const deadline = 1_800_000_300n;
const assetId = asset.AssetId.create("ab".repeat(32), 0).toString();
const params = { operatorKey, userPk, deadline };

function coin(tag: string, script: Uint8Array, amount: bigint) {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: tag.repeat(32), index: 0 });
  tx.addOutput({ script, amount });
  return { txid: tx.id, vout: 0, value: amount, prevTx: tx.unsignedTx };
}

function spend(amount: bigint, tag = "22") {
  return { coin: coin(tag, solver.pkScript, amount), tapLeafScript: solver.forfeit(), tapTree: solver.encode() };
}

for (const give of [
  { kind: "btc", amount: 100_000n },
  { kind: "asset", assetId: asset.AssetId.create("cd".repeat(32), 0).toString(), amount: 100_000n },
] satisfies OrderRailSpec[]) {
  for (const want of [
    { kind: "btc", amount: 200_001n },
    { kind: "asset", assetId, amount: 200_001n },
  ] satisfies OrderRailSpec[]) {
    test(give.kind + " to " + want.kind + " rounds up and preserves the partial remainder", async () => {
      const order = bindOrderIntent({ ...params, give, want, allowPartial: true, minFill: 10_000n });
      const locked = give.kind === "btc" ? give.amount : CARRIER_SATS;
      const assets = give.kind === "btc" ? [] : [{ assetId: give.assetId, amount: give.amount }];
      const paid = 80_001n;
      const takerSats = (want.kind === "btc" ? paid : CARRIER_SATS) + (give.kind === "asset" ? CARRIER_SATS : 0n);
      const input = {
        order, fillIn: 40_000n, takerSpends: [spend(takerSats)],
        orderCoin: { ...coin("11", order.orderPkScript, locked), assets },
        takerReceivePkScript: solver.pkScript,
        takerWantAssetInputs: want.kind === "asset" ? [{ takerSpendIndex: 0, amount: paid }] : [],
      };
      assert.throws(() => planOrderPartialFill({ ...input, paidOutAmount: paid - 1n }), /pro-rata/);
      assert.throws(() => planOrderPartialFill({ ...input, fillIn: 90_001n }), /minFill/);
      assert.throws(() => planOrderPartialFill({ ...input, paidOutAmount: ORDER_MAX_UNITS + 1n }), /bounds/);
      if (want.kind === "asset") {
        assert.throws(() => planOrderPartialFill({ ...input, takerWantAssetInputs: [] }), /unbalanced/);
        assert.throws(() => planOrderPartialFill({ ...input, takerWantAssetInputs: [{ takerSpendIndex: 1, amount: paid }] }), /invalid taker/);
        assert.throws(() => planOrderPartialFill({ ...input, takerWantAssetChange: { changeOutputIndex: 0, amount: 1n } }), /invalid asset change/);
      }
      const tx = (await buildPlannedCovenantTx(planOrderPartialFill(input), offline)).arkTx;
      assert.deepEqual(tx.getOutput(0).script, order.userPkScript);
      assert.equal(tx.getOutput(0).amount, want.kind === "btc" ? paid : CARRIER_SATS);
      assert.deepEqual(tx.getOutput(1).script, order.orderPkScript);
      assert.equal(tx.getOutput(1).amount, give.kind === "btc" ? 60_000n : CARRIER_SATS);
      if (assets.length || want.kind === "asset") {
        const groups = Extension.fromTx(tx).getAssetPacket()!.groups;
        for (const group of groups) {
          assert.equal(group.inputs.reduce((sum, i) => sum + i.amount, 0n),
            group.outputs.reduce((sum, o) => sum + o.amount, 0n));
        }
      }
      const orderCoin = { txid: tx.id, vout: 1, value: tx.getOutput(1).amount!, prevTx: tx.unsignedTx,
        assets: assets.map(a => ({ ...a, amount: 60_000n })) };
      const finalPayment = 120_001n;
      const finalInput = (want.kind === "btc" ? finalPayment : 0n) +
        (give.kind === "asset" || want.kind === "asset" ? CARRIER_SATS : 0n);
      const final = await buildPlannedCovenantTx(
        planOrderFill({
          order, orderCoin, takerReceivePkScript: solver.pkScript,
          takerSpends: [spend(finalInput, "33")],
          takerWantAssetInputs: want.kind === "asset" ? [{ takerSpendIndex: 0, amount: finalPayment }] : [],
        }),
        offline,
      );
      assert.equal(bytesToHex(final.checkpoints[0]!.getInput(0).txid!), tx.id);
      assert.equal(final.checkpoints[0]!.getInput(0).index, 1);
      assert.equal(final.arkTx.getOutput(0).amount, want.kind === "btc"
        ? finalPayment + (give.kind === "asset" ? CARRIER_SATS : 0n) : CARRIER_SATS);
      const refund = await buildPlannedCovenantTx(planOrderCancel({ order, orderCoin, auto: true }), offline);
      assert.equal(bytesToHex(refund.checkpoints[0]!.getInput(0).txid!), tx.id);
      assert.equal(refund.checkpoints[0]!.getInput(0).index, 1);
      for (const branch of [refund.arkTx, refund.checkpoints[0]!]) {
        assert.equal(branch.lockTime, Number(deadline));
        assert.equal(branch.getInput(0).sequence, 0xfffffffe);
      }
      const exact = bindOrderIntent({ ...params, give, want });
      assert.throws(() => planOrderFill({ ...input, order: exact, orderCoin }), /underfunded|asset balance/);
    });
  }
}

test("an omitted partial minimum clears dust on both Bitcoin amounts", () => {
  const order = bindOrderIntent({ ...params, allowPartial: true, give: { kind: "btc", amount: 100_000n },
    want: { kind: "btc", amount: 10_000n } });
  assert.equal(order.minFill, 3_301n);
});

test("a partial fill leaves the exact order script for completion or deadline refund", async () => {

  const order = bindOrderIntent({
    operatorKey,
    userPk,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId, amount: 200_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline,
  });
  // Partial fill 40,000 sats -> 80,000 USD units; 60,000 sats tunneled to self
  const partialBuilt = await buildPlannedCovenantTx(
    planOrderPartialFill({
      order,
      orderCoin: coin("90", order.orderPkScript, 100_000n),
      fillIn: 40_000n,
      takerSpends: [spend(CARRIER_SATS)],
      takerReceivePkScript: solver.pkScript,
      takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 80_000n }],
    }),
    offline,
  );
  assert.equal(partialBuilt.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(partialBuilt.arkTx.getOutput(1).amount, 60_000n);
  assert.deepEqual(partialBuilt.arkTx.getOutput(1).script, order.orderPkScript);
  assert.equal(partialBuilt.arkTx.getOutput(2).amount, 40_000n);
  assert.ok(getArkPsbtFields(partialBuilt.arkTx, 0, OperatorKeyTweak)[0]!.length >= 2);

  // Final fill of remaining 60,000 sats -> 120,000 USD units
  const finalBuilt = await buildPlannedCovenantTx(
    planOrderFill({
      order,
      orderCoin: { txid: partialBuilt.arkTx.id, vout: 1, value: 60_000n, prevTx: partialBuilt.arkTx.unsignedTx },
      takerSpends: [spend(CARRIER_SATS, "33")],
      takerReceivePkScript: solver.pkScript,
      takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 120_000n }],
    }),
    offline,
  );
  assert.equal(finalBuilt.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(finalBuilt.arkTx.getOutput(1).amount, 60_000n);

  // cancelCltv on OrderIntent sets lockTime = deadline and sequence = 0xfffffffe on both arkTx and checkpoint
  const cancelBuilt = await buildPlannedCovenantTx(
    planOrderCancel({
      order,
      orderCoin: { txid: partialBuilt.arkTx.id, vout: 1, value: 60_000n, prevTx: partialBuilt.arkTx.unsignedTx },
      auto: true,
    }),
    offline,
  );
  assert.equal(cancelBuilt.arkTx.lockTime, Number(deadline));
  assert.equal(cancelBuilt.checkpoints[0]!.lockTime, Number(deadline));
  assert.equal(cancelBuilt.arkTx.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelBuilt.checkpoints[0]!.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelBuilt.arkTx.getOutput(0).amount, 60_000n);

});

test("large asset orders support both full and partial binding", async () => {
  const longAssetId = asset.AssetId.create("cd".repeat(32), 1).toString();
  const instOrder = bindOrderIntent({
    operatorKey,
    userPk,
    give: { kind: "asset", assetId: longAssetId, amount: 200_000_000n }, // 2 Bitcoin Long tokens
    want: { kind: "asset", assetId, amount: 100_000_000_000n }, // $100,000 USDT
    allowPartial: false,
    deadline,
  });
  const instFill = await buildPlannedCovenantTx(
    planOrderFill({
      order: instOrder,
      orderCoin: {
        ...coin("93", instOrder.orderPkScript, CARRIER_SATS),
        assets: [{ assetId: longAssetId, amount: 200_000_000n }],
      },
      takerSpends: [spend(CARRIER_SATS, "33")],
      takerReceivePkScript: solver.pkScript,
      takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 100_000_000_000n }],
    }),
    offline,
  );
  assert.equal(instFill.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(instFill.arkTx.getOutput(1).amount, CARRIER_SATS);

  const instPartial = bindOrderIntent({
    operatorKey,
    userPk,
    give: { kind: "asset", assetId: longAssetId, amount: 200_000_000n },
    want: { kind: "asset", assetId, amount: 100_000_000_000n },
    allowPartial: true,
    minFill: 20_000_000n,
    deadline,
  });
  assert.equal(instPartial.allowPartial, true);
});

test("overfunded BTC goes back to the user and the remainder must clear minFill", async () => {
  const btc2btc = bindOrderIntent({
    operatorKey,
    userPk,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "btc", amount: 100_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline,
  });
  const btc2btcPartial = await buildPlannedCovenantTx(
    planOrderPartialFill({
      order: btc2btc,
      orderCoin: coin("94", btc2btc.orderPkScript, 100_330n),
      fillIn: 40_000n,
      takerSpends: [{
        coin: coin("95", solver.pkScript, 40_000n),
        tapLeafScript: solver.forfeit(),
        tapTree: solver.encode(),
      }],
      takerReceivePkScript: solver.pkScript,
    }),
    offline,
  );
  assert.equal(btc2btcPartial.arkTx.getOutput(0).amount, 40_330n);
  assert.equal(btc2btcPartial.arkTx.getOutput(1).amount, 60_000n);
  assert.throws(
    () =>
      planOrderPartialFill({
        order: btc2btc,
        orderCoin: coin("94", btc2btc.orderPkScript, 100_000n),
        fillIn: 95_000n, // leaves 5,000 < minFill 10,000
        takerSpends: [{
          coin: coin("95", solver.pkScript, 95_000n),
          tapLeafScript: solver.forfeit(),
          tapTree: solver.encode(),
        }],
        takerReceivePkScript: solver.pkScript,
      }),
    /minFill/,
  );

});

test("firm quotes require decimal amounts, typed rails and an explicit timestamp deadline", () => {
  const give = { kind: "btc" as const, amount: 100_000n };
  const want = { kind: "asset" as const, assetId, amount: 200_000n };
  const order = bindOrderIntent({ ...params, give, want });
  const wire = {
    preview: false as const, maker_id: "test", instrument_id: "example", quote_id: "aa".repeat(32),
    give: { kind: "btc" as const, amount: "100000" },
    want: { kind: "asset" as const, asset_id: assetId, amount: "200000" },
    allow_partial: false, min_fill: "100000", deadline: Number(deadline), valid_until: Number(deadline),
    order_pk_script: bytesToHex(order.orderPkScript), order_address: order.orderAddress,
  };
  const check = (fields: Record<string, unknown>) => verifyOrderQuote({
    venueUrl: "https://example.invalid", network: "mutinynet", wire: { ...wire, ...fields },
    nowSec: Number(deadline) - 60, userPkHex: bytesToHex(userPk), operator: { operatorKey },
    expectedInstrumentId: "example", expectedGive: give, expectedWant: want, minAcceptableWantAmount: want.amount,
  });
  assert.equal(check({}).orderAddress, order.orderAddress);
  for (const invalid of [
    { deadline: undefined }, { preview: undefined }, { allow_partial: 0 }, { min_fill: "0x186a0" },
    { give: { ...wire.give, amount: 100000 } }, { want: { ...wire.want, kind: "other" } },
    { want: { ...wire.want, asset_id: null } }, { order_pk_script: 1 }, { allow_partial: true, min_fill: "1" },
  ]) assert.throws(() => check(invalid), VerificationError);
});

test("Bitcoin excess counts toward the asset carrier and any surplus needs explicit change", async () => {
  const order = bindOrderIntent({ ...params, allowPartial: true,
    give: { kind: "btc", amount: 100_000n }, want: { kind: "asset", assetId, amount: 200_000n } });
  for (const excess of [1n, 329n, 330n, 331n]) {
    const carrier = excess > CARRIER_SATS ? excess : CARRIER_SATS;
    for (const partial of [false, true]) {
      const input = {
        order, orderCoin: coin("11", order.orderPkScript, 100_000n + excess),
        fillIn: 40_000n, takerSpends: [spend(660n)], takerReceivePkScript: solver.pkScript,
        takerWantAssetInputs: [{ takerSpendIndex: 0, amount: partial ? 80_000n : 200_000n }],
        takerChangeOutputs: [{ script: solver.pkScript, amount: 660n + excess - carrier }],
      };
      const plan = partial ? planOrderPartialFill : planOrderFill;
      const tx = (await buildPlannedCovenantTx(plan(input), offline)).arkTx;
      assert.equal(tx.getOutput(0).amount, carrier);
      assert.equal(tx.getOutput(partial ? 3 : 2).amount, 660n + excess - carrier);
      assert.throws(() => plan({ ...input, takerChangeOutputs: [] }), /unbalanced/);
      assert.throws(() => plan({ ...input, takerChangeOutputs: [{ script: solver.pkScript, amount: 1n }] }), /dust/);
    }
  }
});

test("an incorrectly funded asset order refunds the actual assets unchanged", async () => {
  const order = bindOrderIntent({ ...params, give: { kind: "asset", assetId, amount: 1n },
    want: { kind: "btc", amount: 1000n } });
  const other = asset.AssetId.create("cd".repeat(32), 0).toString();
  const balance = coin("11", order.orderPkScript, CARRIER_SATS);
  const refund = (amount: bigint) =>
    buildPlannedCovenantTx(
      planOrderCancel({ order, orderCoin: { ...balance, assets: [{ assetId: other, amount }] } }),
      offline,
    );
  const group = Extension.fromTx((await refund(7n)).arkTx).getAssetPacket()!.groups[0]!;
  assert.equal(group.assetId!.toString(), other);
  assert.equal(group.outputs[0]!.amount, 7n);
  assert.throws(() => planOrderCancel({ order, orderCoin: { ...balance, assets: [{ assetId: other, amount: 0n }] } }), /refund balance/);
  assert.throws(() => planOrderFill({
    order,
    orderCoin: { ...balance, assets: [{ assetId, amount: 1n }] },
    takerReceiveCarrierSats: 1n, takerSpends: [spend(1001n)], takerReceivePkScript: solver.pkScript,
  }), /receive carrier/);
});

test("direct bindings require timestamp locktimes that fit a transaction", () => {
  const bind = (deadline: bigint) => bindOrderIntent({
    ...params, deadline, give: { kind: "btc", amount: 500n }, want: { kind: "btc", amount: 600n },
  });
  for (const value of [499_999_999n, 0x1_0000_0000n]) assert.throws(() => bind(value), /CLTV/);
  for (const value of [500_000_000n, 0xffff_ffffn]) assert.equal(bind(value).deadline, value);
});

test("verifyOrderQuote rejects stale valid_until and verifies asset-for-asset derivative token trades", () => {
  const nowSec = Number(params.deadline) - 120;
  const tokAsset = asset.AssetId.create("ee".repeat(32), 1).toString();
  const order = bindOrderIntent({
    ...params,
    give: { kind: "asset", assetId, amount: 50_000_000n },
    want: { kind: "asset", assetId: tokAsset, amount: 1_000_000n },
    allowPartial: false,
  });
  const baseWire = {
    quote_id: "ef".repeat(32),
    maker_id: "mm-1",
    instrument_id: "BTC-PUT-45000",
    preview: false,
    give: { kind: "asset" as const, asset_id: assetId, amount: "50000000" },
    want: { kind: "asset" as const, asset_id: tokAsset, amount: "1000000" },
    allow_partial: false,
    min_fill: "50000000",
    order_address: order.orderAddress,
    order_pk_script: bytesToHex(order.orderPkScript),
    deadline: Number(params.deadline),
    valid_until: Number(params.deadline),
    exit_delay: 2_048,
  };
  const verified = verifyOrderQuote({
    venueUrl: "https://venue.example",
    network: "mutinynet",
    wire: baseWire,
    expectedInstrumentId: "BTC-PUT-45000",
    expectedGive: { kind: "asset", assetId, amount: 50_000_000n },
    expectedWant: { kind: "asset", assetId: tokAsset },
    minAcceptableWantAmount: 1_000_000n,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(userPk),
    operator: { operatorKey },
    nowSec,
  });
  assert.equal(verified.orderAddress, order.orderAddress);
  assert.throws(
    () =>
      verifyOrderQuote({
        venueUrl: "https://venue.example",
        network: "mutinynet",
        wire: { ...baseWire, valid_until: nowSec - 1 },
        expectedInstrumentId: "BTC-PUT-45000",
        expectedGive: { kind: "asset", assetId, amount: 50_000_000n },
        expectedWant: { kind: "asset", assetId: tokAsset },
        minAcceptableWantAmount: 1_000_000n,
        expectedAllowPartial: false,
        userPkHex: bytesToHex(userPk),
        operator: { operatorKey },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );
});
