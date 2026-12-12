import {
  bindOrderIntent,
  buildOrderFill,
  buildOrderPartialFill,
  buildOrderCancel,
} from "@arkade-os/derivatives-sdk";
const payment = await pay(address, script.pkScript, 990);
const packet = asset.Packet.create([
  asset.AssetGroup.create(
    null,
    null,
    [],
    [asset.AssetOutput.create(0, 80000n), asset.AssetOutput.create(1, 120000n)],
    [],
  ),
]);
const issueId = await send(
  buildCovenantTx(
    [spend(payment)],
    [
      { script: script.pkScript, amount: 660n },
      { script: script.pkScript, amount: 330n },
    ],
    [packet],
    checkpoint,
  ),
);
const cash = await at(script.pkScript, issueId, 0);
const assetId = cash.assets[0].assetId;
const order = bindOrderIntent({
  ...common,
  userPk: key(2),
  give: { kind: "btc", amount: 100000n },
  want: { kind: "asset", assetId, amount: 200000n },
  allowPartial: true,
  minFill: 10000n,
  deadline: BigInt(now() + 300),
});
const orderCoin = await pay(order.orderAddress, order.orderPkScript, 100001);
const partial = await send(
  buildOrderPartialFill({
    order,
    orderCoin,
    checkpoint,
    fillIn: 40000n,
    takerSpends: [spend(cash)],
    takerReceivePkScript: script.pkScript,
    takerChangeOutputs: [{ script: script.pkScript, amount: 331n }],
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 80000n }],
  }),
);
const rem = await at(order.orderPkScript, partial, 1);
assert.equal(rem.value, 60000n);
assert.equal((await at(script.pkScript, partial, 3)).value, 331n);
const final = await send(
  buildOrderFill({
    order,
    orderCoin: rem,
    checkpoint,
    takerSpends: [spend(await at(script.pkScript, issueId, 1))],
    takerReceivePkScript: script.pkScript,
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 120000n }],
  }),
);
for (const [id, amount] of [
  [partial, 80000n],
  [final, 120000n],
]) {
  const paid = await at(order.userPkScript, id, 0);
  assert.equal(paid.assets[0].assetId, assetId);
  assert.equal(BigInt(paid.assets[0].amount), amount);
  console.log("paid", paid.value, amount);
}
const expired = bindOrderIntent({
  ...common,
  userPk: key(2),
  give: order.give,
  want: order.want,
  deadline: BigInt(now() - 1800),
});
const refundCoin = await pay(expired.orderAddress, expired.orderPkScript, 100001);
const cancelId = await send(
  buildOrderCancel({ order: expired, orderCoin: refundCoin, checkpoint, auto: true }),
);
assert.equal((await at(expired.userPkScript, cancelId, 0)).value, 100001n);
console.log("verified CLTV refund");
