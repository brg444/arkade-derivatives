import assert from "node:assert/strict";
import test from "node:test";
import { asset, CSVMultisigTapscript, DefaultVtxo, Extension, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindOrderIntent, buildOrderCancel, buildOrderFill, buildOrderPartialFill,
  bytesToHex, CARRIER_SATS, ORDER_MAX_UNITS, type OrderRailSpec,
} from "../index.js";

const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n));
const operatorKey = key(1);
const userPk = key(2);
const timelock = { type: "seconds" as const, value: 2048n };
const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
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
    test(give.kind + " to " + want.kind + " rounds up and preserves the partial remainder", () => {
      const order = bindOrderIntent({ ...params, give, want, allowPartial: true, minFill: 10_000n });
      const locked = give.kind === "btc" ? give.amount : CARRIER_SATS;
      const assets = give.kind === "btc" ? [] : [{ assetId: give.assetId, amount: give.amount }];
      const paid = 80_001n;
      const takerSats = (want.kind === "btc" ? paid : CARRIER_SATS) + (give.kind === "asset" ? CARRIER_SATS : 0n);
      const input = {
        order, checkpoint, fillIn: 40_000n, takerSpends: [spend(takerSats)],
        orderCoin: { ...coin("11", order.orderPkScript, locked), assets },
        takerReceivePkScript: solver.pkScript,
        takerWantAssetInputs: want.kind === "asset" ? [{ takerSpendIndex: 0, amount: paid }] : [],
      };
      assert.throws(() => buildOrderPartialFill({ ...input, paidOutAmount: paid - 1n }), /pro-rata/);
      assert.throws(() => buildOrderPartialFill({ ...input, fillIn: 90_001n }), /minFill/);
      assert.throws(() => buildOrderPartialFill({ ...input, paidOutAmount: ORDER_MAX_UNITS + 1n }), /bounds/);
      if (want.kind === "asset") {
        assert.throws(() => buildOrderPartialFill({ ...input, takerWantAssetInputs: [] }), /unbalanced/);
        assert.throws(() => buildOrderPartialFill({ ...input, takerWantAssetInputs: [{ takerSpendIndex: 1, amount: paid }] }), /invalid taker/);
        assert.throws(() => buildOrderPartialFill({ ...input, takerWantAssetChange: { changeOutputIndex: 0, amount: 1n } }), /invalid asset change/);
      }
      const tx = buildOrderPartialFill(input).arkTx;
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
      const final = buildOrderFill({
        order, orderCoin, checkpoint, takerReceivePkScript: solver.pkScript,
        takerSpends: [spend(finalInput, "33")],
        takerWantAssetInputs: want.kind === "asset" ? [{ takerSpendIndex: 0, amount: finalPayment }] : [],
      });
      assert.equal(bytesToHex(final.checkpoints[0]!.getInput(0).txid!), tx.id);
      assert.equal(final.checkpoints[0]!.getInput(0).index, 1);
      assert.equal(final.arkTx.getOutput(0).amount, want.kind === "btc"
        ? finalPayment + (give.kind === "asset" ? CARRIER_SATS : 0n) : CARRIER_SATS);
      const refund = buildOrderCancel({ order, orderCoin, auto: true, checkpoint });
      assert.equal(bytesToHex(refund.checkpoints[0]!.getInput(0).txid!), tx.id);
      assert.equal(refund.checkpoints[0]!.getInput(0).index, 1);
      for (const branch of [refund.arkTx, refund.checkpoints[0]!]) {
        assert.equal(branch.lockTime, Number(deadline));
        assert.equal(branch.getInput(0).sequence, 0xfffffffe);
      }
      const exact = bindOrderIntent({ ...params, give, want });
      assert.throws(() => buildOrderFill({ ...input, order: exact, orderCoin }), /underfunded|asset balance/);
    });
  }
}

test("an omitted partial minimum clears dust on both Bitcoin amounts", () => {
  const order = bindOrderIntent({ ...params, allowPartial: true, give: { kind: "btc", amount: 100_000n },
    want: { kind: "btc", amount: 10_000n } });
  assert.equal(order.minFill, 3_301n);
});
