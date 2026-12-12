const series = bindSeries({
  operatorKey,
  hrp,
  ...keys,
  genesisTxid: randomBytes(32).toString("hex"),
  kind: 0,
  strike1: 2400000n,
  strike2: 8000000n,
  expiry: 1806048000n,
});
fund(series.vaultAddress, 10000);
const coin = await findCoin(series.vaultPkScript);
console.log("funded", coin.txid, coin.value, coin.expiresAt);
const expiresAt = Number(coin.expiresAt.getTime() / 1000);
const outpointKey = coin.txid + ":" + coin.vout;
const candidate = {
  seriesId: "local",
  symbol: "local",
  kind: "vault",
  outpointKey,
  expiresAt,
  leg: { script: series.vaultScript, coin: { txid: coin.txid, vout: coin.vout, value: BigInt(coin.value) } },
};
const keeper = new SeriesRenewalKeeper({
  network,
  auth: { kind: "keeper", keeperIdx: 0, signer: secret(11) },
});
const submitter = createArkadeRenewalSubmitter({ network, arkProvider, indexer, roundTimeoutMs: 60000 });
const result = await keeper.runCycle({
  nowSec: Math.floor(Date.now() / 1000),
  candidates: [candidate],
  submit: async (input) => {
    const id = await arkProvider.registerIntent({ proof: input.proofBase64, message: input.message });
    console.log("registered", id);
    await arkProvider.deleteIntent({ proof: input.deleteProofBase64, message: input.deleteMessage });
    console.log("deleted");
    const receipt = await submitter(input);
    console.log("re-registered", receipt);
    return receipt;
  },
});
console.log(result, keeper.getStatus(outpointKey));
assert.equal(result.renewed, 1);
const next = await findCoin(series.vaultPkScript, (v) => v.txid !== coin.txid);
assert.equal(next.value, coin.value);
assert.ok(next.expiresAt.getTime() / 1000 > expiresAt);
const {
  vtxos: [old],
} = await indexer.getVtxos({ outpoints: [{ txid: coin.txid, vout: coin.vout }] });
assert.equal(old.settledBy, keeper.getStatus(outpointKey).lastCommitmentTxid);
console.log("reconciled", next.txid, next.expiresAt.getTime() / 1000);
