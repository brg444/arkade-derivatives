import { verifySeriesLive } from "@arkade-os/derivatives-sdk";
const { expiry, genesisTxid } = JSON.parse(readFileSync(out + "/open-0.json"));
const genesisVault = bindSeriesGenesisVault({ ...common, publisherPk: key(9) });
const series = bindSeries({
  ...common,
  ...keys,
  genesisTxid,
  kind: 0,
  strike1: 2400000n,
  strike2: 8000000n,
  expiry: BigInt(expiry),
});
const { longAssetId, shortAssetId, controlAssetId } = series.assetIds;
const holders = await (
  await fetch(url + "/v1/indexer/vtxos?asset_ids=" + controlAssetId + "&spendable_only=true")
).json();
console.log(holders.vtxos?.[0] ?? holders, holders.page, holders.vtxos?.length);
let placeholderBurnTxid;
if (!placeholderBurnTxid) {
  const placeholder = await at(script.pkScript, genesisTxid, 2);
  const packet = asset.Packet.create(
    [longAssetId, shortAssetId].map((id) =>
      asset.AssetGroup.create(asset.AssetId.fromString(id), null, [asset.AssetInput.create(0, 1n)], [], []),
    ),
  );
  placeholderBurnTxid = await send(
    buildCovenantTx(
      [spend(placeholder)],
      [{ script: script.pkScript, amount: placeholder.value }],
      [packet],
      checkpoint,
    ),
  );
  writeFileSync(out + "/burn.id", placeholderBurnTxid);
}
assert.equal(holders.page.total, 1);
const bindTxids = [0, 1].map((i) => JSON.parse(readFileSync(out + "/open-" + i + ".json")).bindId);
const audit = await verifySeriesLive({
  genesisTxid,
  placeholderBurnTxid,
  bindTxids,
  genesisVaultPkScript: genesisVault.pkScript,
  mintPkScript: series.mintPkScript,
  indexer: {
    async getVirtualTx(id) {
      const { txs } = await indexer.getVirtualTxs([id]);
      const tx = Transaction.fromPSBT(Buffer.from(txs[0], "base64"));
      assert.equal(tx.id, id);
      return tx;
    },
    async getLiveControlHolders(id) {
      assert.equal(id, controlAssetId);
      return holders.vtxos.map((v) => {
        assert.equal(v.isSpent, false);
        return {
          ...v.outpoint,
          pkScriptHex: v.script,
          amount: BigInt(v.assets.find((a) => a.assetId === id).amount),
        };
      });
    },
  },
});
console.log(audit);
assert.ok(audit.ok && !audit.structuralOnly);
