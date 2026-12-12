import { createOracleService, fetchSeriesQuorumFixing } from "./dist/index.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
const records = [0, 1].map((i) => JSON.parse(readFileSync(out + "/open-" + i + ".json")));
const { expiry, genesisTxid } = records[0];
const series = bindSeries({
  ...common,
  ...keys,
  genesisTxid,
  kind: 0,
  strike1: 2400000n,
  strike2: 8000000n,
  expiry: BigInt(expiry),
});
const dir = mkdtempSync(os.tmpdir() + "/regtest-oracles-");
async function rpc(method, params = []) {
  const res = await fetch(DIA_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const { result, error } = await res.json();
  if (error) throw Error(error.message);
  return result;
}
const oracles = await Promise.all(
  [4, 5, 6].map((i) =>
    createOracleService({ oracleKey: secret(i), dataDir: dir + "/" + i, finalizeEveryMs: 0 }),
  ),
);
try {
  console.log("waiting for signed samples", expiry);
  await wait(Math.max(0, (expiry + 95 - now()) * 1000));
  const head = Number(await rpc("eth_blockNumber"));
  const logs = await rpc("eth_getLogs", [
    { ...intentRegisteredFilter(), fromBlock: "0x" + (head - 1200).toString(16), toBlock: "latest" },
  ]);
  let accepted = 0;
  for (const log of logs) {
    const stamp = Number(BigInt(log.data.slice(0, 66)));
    if (stamp < expiry || stamp > expiry + 60) continue;
    const result = await rpc("eth_call", [
      { to: DIA_REGISTRY, data: intentByHashCall(log.topics[1]) },
      "latest",
    ]);
    const sample = decodeIntent(result);
    if (diaKeyIndex(sample) < 0 || sample.time < expiry || sample.time > expiry + 60) continue;
    console.log("pinned print", sample.time, diaKeyIndex(sample), centsOf(sample.price));
    await Promise.all(oracles.map((o) => o.ingestIntent(sample)));
    accepted++;
  }
  assert.ok(accepted > 0, "no eligible DIA sample");
  const { quorum } = await fetchSeriesQuorumFixing(
    oracles.map((o) => o.url),
    expiry,
    oracles.map((o) => o.oraclePkHex),
  );
  assert.ok(quorum);
  const f = quorum.fixing;
  console.log("quorum", f.time, f.cents);
  assert.ok(
    f.cents > series.strike1 && f.cents < series.strike2,
    "replay needs a price inside the call spread",
  );
  for (const { id, longScript } of records) {
    const vaultCoin = await at(series.vaultPkScript, id, 1);
    const token = await at(hexToBytes(longScript), id, 3);
    const built = buildSeriesVaultRedeem({
      series,
      side: "long",
      vaultCoin,
      tokenSpends: [spend(token)],
      tokenInputs: [{ tokenSpendIndex: 0, amount: 100000n }],
      burnQty: 100000n,
      fixing: {
        price: f.price,
        time: BigInt(f.time),
        intentExpiry: BigInt(f.intentExpiry),
        nonce: f.nonce,
        sig: f.sig,
      },
      quorum: [
        { idx: quorum.oracleIdx1, sig: quorum.oracleSig1 },
        { idx: quorum.oracleIdx2, sig: quorum.oracleSig2 },
      ],
      recipientPkScript: script.pkScript,
      checkpoint,
    });
    const redeemed = await send(built);
    const paid = await at(script.pkScript, redeemed, 1);
    assert.equal(paid.value, (100000n * (f.cents - series.strike1)) / f.cents + 330n);
    writeFileSync(out + "/long-" + id + ".txt", redeemed);
    console.log("redeemed", paid.value);
  }
} finally {
  await Promise.all(oracles.map((o) => o.close()));
  rmSync(dir, { recursive: true, force: true });
}
