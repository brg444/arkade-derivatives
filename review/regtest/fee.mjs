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

const feeCoin = await pay(address, script.pkScript, 5000);
const changeAddress = address;
const feeProvider = () => ({
  coin: { ...feeCoin, tapLeafScript: script.forfeit(), tapTree: script.encode() },
  feeSats: 2000n,
  changeAddress,
  signer: identity,
});
assert.equal(Number(info.fees.intentFee.offchainInput), 0);
try {
  execFileSync("docker", ["exec", "arkd", "arkd", "fees", "intent", "--offchain-input", "1000.0"]);
  await wait(3000);
  const fresh = new RestOperatorProvider(url);
  const schedule = (await fresh.getInfo()).fees.intentFee;
  assert.equal(schedule.offchainInput, "1000.0");
  const submitter = createArkadeRenewalSubmitter({
    network,
    arkProvider: fresh,
    indexer,
    roundTimeoutMs: 60000,
  });
  for (const paid of [false, true]) {
    const keeper = new SeriesRenewalKeeper({
      network,
      auth: { kind: "keeper", keeperIdx: 0, signer: secret(11) },
      feeProvider: paid ? feeProvider : undefined,
    });
    const result = await keeper.runCycle({
      nowSec: now(),
      candidates: [candidate],
      submit: async (input) => {
        const receipt = await submitter(input);
        console.log("fee receipt", receipt);
        return receipt;
      },
    });
    const status = keeper.getStatus(outpointKey);
    console.log(paid, result.renewed, status.lastError);
    if (!paid) {
      assert.match(status.lastError, /below operator required/);
      continue;
    }
    assert.equal(result.renewed, 1);
    const change = await findCoin(
      script.pkScript,
      (v) => v.value === 3000 && v.commitmentTxIds.includes(status.lastCommitmentTxid),
    );
    assert.equal(change.value, 3000);
    console.log("fee change reconciled", change.txid);
  }
} finally {
  execFileSync("docker", ["exec", "arkd", "arkd", "fees", "intent", "--offchain-input", "0.0"]);
}
