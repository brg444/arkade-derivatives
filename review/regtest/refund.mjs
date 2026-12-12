const series = bindSeries({
  ...common,
  ...keys,
  genesisTxid: randomBytes(32).toString("hex"),
  kind: 0,
  strike1: 2400000n,
  strike2: 8000000n,
  expiry: 1806048000n,
});
const openIntent = bindSeriesOpenIntent({
  ...common,
  userPk: key(2),
  series,
  collateral: 100000n,
  deadline: BigInt(now() - 1800),
  payoutAmount: 10000n,
});
const intentCoin = await pay(
  openIntent.intentAddress,
  openIntent.intentPkScript,
  Number(openIntent.requiredFundingSats),
);
const refund = buildSeriesOpenCancel({ openIntent, intentCoin, auto: true, checkpoint });
const id = await send(refund);
const output = await at(openIntent.userPkScript, id, 0);
assert.equal(output.value, intentCoin.value);
console.log("verified expiry refund", output.value);
