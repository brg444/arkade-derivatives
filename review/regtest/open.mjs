const genesisVault = bindSeriesGenesisVault({ ...common, publisherPk: key(9) });
const funding = await pay(address, script.pkScript, 10000);
const genesis = buildSeriesGenesisOutputs({
  genesisVaultPkScript: genesisVault.pkScript,
  publisherPkScript: script.pkScript,
  laneCount: 2,
  totalInputSats: funding.value,
});
const genesisTxid = await send(
  buildCovenantTx([spend(funding)], genesis.outputs.slice(0, -1), [genesis.packet], checkpoint),
);
const expiry = Math.ceil((now() + 125) / 300) * 300;
console.log("expiry", expiry);
const series = bindSeries({
  ...common,
  ...keys,
  genesisTxid,
  kind: 0,
  strike1: 2400000n,
  strike2: 8000000n,
  expiry: BigInt(expiry),
});
const { controlAssetId } = series.assetIds;
async function open(lane, usd) {
  const laneCoin = await at(genesisVault.pkScript, genesisTxid, lane);
  const { built } = await signSeriesGenesisBind({
    genesisVault,
    laneCoin,
    controlAssetId,
    mintPkScript: series.mintPkScript,
    mintProgramKey: series.mintProgramKey,
    publisherSigner: secret(9),
    checkpoint,
  });
  const bindId = await send(built);
  const mintLaneCoin = await at(series.mintPkScript, bindId, 0);
  const collateral = 100000n;
  const payout = usd ? { payoutAssetId: usd.id, payoutAssetAmount: 1000000n } : { payoutAmount: 10000n };
  const openIntent = bindSeriesOpenIntent({
    ...common,
    userPk: key(2),
    series,
    collateral,
    deadline: BigInt(expiry - 5),
    ...payout,
  });
  const intentCoin = await pay(
    openIntent.intentAddress,
    openIntent.intentPkScript,
    Number(openIntent.requiredFundingSats),
  );
  const carrier = await pay(address, script.pkScript, 330);
  const cash = usd ? usd.coin : await pay(address, script.pkScript, 10000);
  const openTx = buildSeriesAtomicOpen({
    series,
    controlAssetId,
    mintLaneCoin,
    openIntent,
    intentCoin,
    mmSpends: [spend(cash), spend(carrier)],
    mmShortPkScript: script.pkScript,
    mmPayoutAssetInputs: usd ? [{ mmSpendIndex: 0, amount: 1000000n }] : undefined,
    minCoinRunwaySec: 90,
    checkpoint,
  });
  const id = await send(openTx);
  const vault = await at(series.vaultPkScript, id, 1);
  const long = await at(openIntent.userPkScript, id, 3);
  const short = await at(script.pkScript, id, 4);
  const paid = await at(openIntent.payoutPkScript, id, 2);
  assert.equal(vault.value, collateral);
  assert.equal(long.assets[0].assetId, series.assetIds.longAssetId);
  assert.equal(short.assets[0].assetId, series.assetIds.shortAssetId);
  assert.equal(BigInt(long.assets[0].amount), collateral);
  assert.equal(BigInt(short.assets[0].amount), collateral);
  if (usd) {
    assert.equal(paid.assets[0].assetId, usd.id);
    assert.equal(BigInt(paid.assets[0].amount), 1000000n);
  } else assert.equal(paid.value, 10000n);
  console.log(
    "verified",
    usd ? "USD" : "BTC",
    id,
    bytesToHex(openIntent.userPkScript) === bytesToHex(script.pkScript),
  );
  writeFileSync(
    out + "/open-" + lane + ".json",
    JSON.stringify({ expiry, genesisTxid, bindId, id, longScript: bytesToHex(openIntent.userPkScript) }),
  );
}
await open(0);
const issuance = await pay(address, script.pkScript, 330);
const packet = asset.Packet.create([
  asset.AssetGroup.create(null, null, [], [asset.AssetOutput.create(0, 1000000n)], []),
]);
const issueId = await send(
  buildCovenantTx([spend(issuance)], [{ script: script.pkScript, amount: 330n }], [packet], checkpoint),
);
const usdCoin = await at(script.pkScript, issueId, 0);
await open(1, { id: usdCoin.assets[0].assetId, coin: usdCoin });
