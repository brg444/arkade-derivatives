// Exercise the same lifecycle on local regtest or with dedicated Mutinynet test coins.
import assert from "node:assert/strict";
import { splitTestCoins, testRun } from "./funding.mjs";
import { renewLeg } from "./renew.mjs";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  arkade, CSVMultisigTapscript, RestIndexerProvider, RestOperatorProvider, SingleKey,
  Transaction, networks,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  bindOrderIntent, bindSeries, bindSeriesGenesisVault, bindSeriesOpenIntent,
  buildPlainAssetTx, buildPlannedCovenantTx, buildSeriesGenesisOutputs,
  buildSeriesTokenBurn, bytesToHex, hexToBytes, payoutVtxo, planOrderFill,
  planSeriesAtomicOpen, planSeriesVaultBurn, signSeriesGenesisBind,
  submitNativeOffchain, verifySeriesLive, xOnly,
} from "@arkade-os/derivatives-sdk";

const network = process.argv[2];
assert.ok(network === "regtest" || network === "mutinynet");
const local = network === "regtest";
if (local) assert.match(process.env.DOCKER_CONTEXT ?? "", /^colima-deriv-ci-\d+$/);
const url = local ? "http://127.0.0.1:7070" : "https://mutinynet.arkade.sh";
const operator = new RestOperatorProvider(url);
const indexer = new RestIndexerProvider(url);
const arkadeClient = await arkade.Arkade.connect({
  arkade: operator,
  indexer,
  network: networks[network],
});
const info = await operator.getInfo();
assert.equal(info.network, network);
if (local) assert.equal(info.version, "v0.9.27");
else {
  assert.equal(info.signerPubkey, "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a");
  assert.equal(info.unilateralExitDelay, 2048n);
  assert.equal(info.fees.txFeeRate, "0");
  assert.equal(info.dust, 330n);
  // Inside the three-day renewal window this policy charges zero.
  assert.deepEqual(info.fees.intentFee, {
    offchainInput: "inputType == 'vtxo' && expiry - now() > 518656.0 ? amount * 0.002 : 0.0",
    offchainOutput: "0.0", onchainInput: "0.0", onchainOutput: "0.0",
  });
}
const run = testRun(network);
const record = (...args) => {
  if (run.dir) appendFileSync(join(run.dir, "trade.log"), args.join(" ") + "\n", { mode: 0o600 });
};
const qty = local ? 100_000n : 10_000n;
const advance = qty / 10n;
const bid = local ? 16_417n : 1_642n;
const minRunway = local ? 3600 : 86400;
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const hrp = networks[network].hrp;
const exitDelay = BigInt(info.unilateralExitDelay);
const binding = { operatorKey, hrp, exitDelay };
const now = () => Math.floor(Date.now() / 1000);

async function wallet(label) {
  const identity = SingleKey.fromHex(bytesToHex(run.key(label)));
  const userPk = await identity.xOnlyPublicKey();
  const script = payoutVtxo(userPk, operatorKey, exitDelay);
  const spend = coin => ({
    coin, expiresAt: coin.expiresAt, tapTree: script.encode(), tapLeafScript: script.forfeit(),
  });
  async function send(built) {
    record("submitting", label, built.arkTx.id);
    return (await submitNativeOffchain(built, operator, identity)).txid;
  }
  async function lock(coin, destination) {
    const id = await send(buildPlainAssetTx([spend(coin)], [{ script: destination, amount: coin.value }], [], checkpoint));
    return at(destination, id, 0);
  }
  return { userPk, pk: script.pkScript, send, spend, lock };
}

async function transaction(id) {
  const { txs } = await indexer.getVirtualTxs([id]);
  if (!txs.length) return null;
  const tx = Transaction.fromPSBT(Buffer.from(txs[0], "base64"));
  assert.equal(tx.id, id);
  return tx;
}

async function find(pk, matches) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const { vtxos } = await indexer.getVtxos({ scripts: [bytesToHex(pk)], spendableOnly: true });
    const coin = vtxos.find(matches);
    if (coin) {
      const tx = await transaction(coin.txid);
      if (tx) {
        const output = tx.getOutput(coin.vout);
        assert.equal(bytesToHex(output.script), bytesToHex(pk));
        assert.equal(output.amount, BigInt(coin.value));
        return { ...coin, value: output.amount, prevTx: tx.unsignedTx,
          expiresAt: Math.floor(coin.expiresAt.getTime() / 1000) };
      }
    }
    await wait(500);
  }
  throw Error("indexed output missing for " + bytesToHex(pk));
}
const at = (pk, txid, vout) => find(pk, v => v.txid === txid && v.vout === vout);

// The pinned SDK only queries by outpoint or script. Inspect the whole
// control asset set, including units outside our expected mint address.
async function getLiveControlHolders(id) {
  const result = await fetch(url + "/v1/indexer/vtxos?asset_ids=" + id + "&spendable_only=true");
  assert.ok(result.ok);
  const { page, vtxos } = await result.json();
  assert.equal(Number(page.total), 1, "incomplete control holder set");
  assert.equal(vtxos.length, 1);
  return vtxos.map(v => {
    assert.equal(v.isSpent, false);
    return { ...v.outpoint, pkScriptHex: v.script, amount: BigInt(v.assets.find(a => a.assetId === id).amount) };
  });
}

const alice = await wallet("alice");
const bob = await wallet("bob");
assert.notDeepEqual(alice.userPk, bob.userPk);
const publisher = run.key("publisher");
const genesisVault = bindSeriesGenesisVault({ ...binding, publisherPk: schnorr.getPublicKey(publisher) });
const funding = await splitTestCoins({
  operator, indexer, run, network, minRunway,
  outputs: [
    { script: bob.pk, amount: 660n }, { script: alice.pk, amount: qty + 330n },
    { script: bob.pk, amount: advance + 330n }, { script: bob.pk, amount: bid },
  ],
});
record("funding", funding.arkTxid);
const seed = await at(bob.pk, funding.arkTxid, 0);
const genesis = buildSeriesGenesisOutputs({
  genesisVaultPkScript: genesisVault.pkScript, publisherPkScript: bob.pk, laneCount: 1, totalInputSats: seed.value,
});
const genesisTxid = await bob.send(buildPlainAssetTx(
  [bob.spend(seed)], genesis.outputs.slice(0, -1), [genesis.packet], checkpoint,
));
const keeper = run.key("keeper");
const publicKey = label => schnorr.getPublicKey(run.key(label));
const expiry = BigInt(Math.ceil((now() + 3600) / 300) * 300);
record("genesis", genesisTxid, "expiry", expiry);
const series = bindSeries({
  ...binding, genesisTxid, kind: 0, strike1: 5_000_000n, strike2: 7_000_000n,
  expiry,
  oraclePk: publicKey("oracle-a"), oracleBPk: publicKey("oracle-b"), oracleCPk: publicKey("oracle-c"),
  backupPkA: publicKey("backup-a"), backupPkB: publicKey("backup-b"),
  keeperPkA: schnorr.getPublicKey(keeper), keeperPkB: publicKey("keeper-b"),
});
const { controlAssetId, longAssetId, shortAssetId } = series.assetIds;
const placeholder = await at(bob.pk, genesisTxid, 1);
const placeholderBurnTxid = await bob.send(buildSeriesTokenBurn({
  tokenSpends: [bob.spend(placeholder)], recipientPkScript: bob.pk, checkpoint,
  burnAssets: [longAssetId, shortAssetId].map(assetId => ({
    assetId, inputs: [{ tokenSpendIndex: 0, amount: 1n }],
  })),
}));
const { built } = await signSeriesGenesisBind({
  genesisVault, laneCoin: await at(genesisVault.pkScript, genesisTxid, 0), controlAssetId,
  mintPkScript: series.mintPkScript, mintProgramKey: series.mintProgramKey, publisherSigner: publisher,
  client: arkadeClient,
});
const bindId = await bob.send(built);
const renewal = { series, operator, indexer, keeper, network, dir: run.dir };
let mintLaneCoin = await at(series.mintPkScript, bindId, 0);
// On regtest also exercise the replacement as the input to a real mint.
if (local) {
  const renewed = await renewLeg({ ...renewal, kind: "mint_lane", coin: mintLaneCoin });
  assert.equal(renewed.status, "verified", `mint_lane renewal pending reconciliation: ${renewed.commitmentTxid}`);
  mintLaneCoin = await find(series.mintPkScript, v => v.txid + ":" + v.vout === renewed.outpoint);
}
const audit = await verifySeriesLive({
  genesisTxid, placeholderBurnTxid, bindTxids: [bindId],
  genesisVaultPkScript: genesisVault.pkScript, mintPkScript: series.mintPkScript,
  indexer: { getVirtualTx: transaction, getLiveControlHolders },
});
assert.ok(audit.ok && !audit.structuralOnly, audit.errors.join(", "));
console.log("Verified genesis, placeholder burn and mint authority", genesisTxid);

// Alice supplies Bitcoin. Bob pays the advance and takes the short side.
const openIntent = bindSeriesOpenIntent({
  ...binding, userPk: alice.userPk, series, collateral: qty,
  deadline: BigInt(now() + 300), payoutAmount: advance,
});
assert.equal(openIntent.requiredFundingSats, qty + 330n);
record("open deadline", openIntent.deadline);
const intentCoin = await alice.lock(await at(alice.pk, funding.arkTxid, 1), openIntent.intentPkScript);
const openId = await bob.send(await buildPlannedCovenantTx(planSeriesAtomicOpen({
  series, controlAssetId, mintLaneCoin, openIntent, intentCoin,
  mmSpends: [bob.spend(await at(bob.pk, funding.arkTxid, 2))], mmShortPkScript: bob.pk,
  minCoinRunwaySec: minRunway,
}), { client: arkadeClient }));
const firstVault = await at(series.vaultPkScript, openId, 1);
const long = await at(alice.pk, openId, 3);
const short = await at(bob.pk, openId, 4);
function token(coin, id) {
  assert.equal(coin.assets.length, 1);
  assert.equal(coin.assets[0].assetId, id);
  assert.equal(BigInt(coin.assets[0].amount), qty);
}
assert.equal(firstVault.value, qty);
assert.equal((await at(alice.pk, openId, 2)).value, advance);
token(long, longAssetId);
token(short, shortAssetId);
console.log("Verified both token balances and advance", openId);

const replacement = await renewLeg({ ...renewal, kind: "vault", coin: firstVault });
assert.equal(replacement.status, "verified", `vault renewal pending reconciliation: ${replacement.commitmentTxid}`);
const vaultCoin = await find(series.vaultPkScript, v => v.txid + ":" + v.vout === replacement.outpoint);
assert.equal(vaultCoin.value, qty);
assert.ok(vaultCoin.expiresAt > firstVault.expiresAt);

// Bob bids for Alice's long. Only Alice signs the fill.
const order = bindOrderIntent({
  ...binding, userPk: bob.userPk, give: { kind: "btc", amount: bid },
  want: { kind: "asset", assetId: longAssetId, amount: qty }, deadline: BigInt(now() + 300),
});
record("order deadline", order.deadline);
const orderCoin = await bob.lock(await at(bob.pk, funding.arkTxid, 3), order.orderPkScript);
const fillId = await alice.send(await buildPlannedCovenantTx(planOrderFill({
  order, orderCoin, takerSpends: [alice.spend(long)], takerReceivePkScript: alice.pk,
  takerWantAssetInputs: [{ takerSpendIndex: 0, amount: qty }],
}), { client: arkadeClient }));
assert.equal((await at(alice.pk, fillId, 1)).value, bid);
const bought = await at(bob.pk, fillId, 0);
token(bought, longAssetId);
console.log("Verified long transfer and seller proceeds", fillId);

const burnId = await bob.send(await buildPlannedCovenantTx(planSeriesVaultBurn({
  series, vaultCoin, burnQty: qty, recipientPkScript: bob.pk,
  tokenSpends: [bob.spend(bought), bob.spend(short)],
  longInputs: [{ tokenSpendIndex: 0, amount: qty }], shortInputs: [{ tokenSpendIndex: 1, amount: qty }],
}), { client: arkadeClient }));
const released = await at(bob.pk, burnId, 0);
assert.equal(released.value, qty + bought.value + short.value);
assert.equal(released.assets?.length ?? 0, 0);
console.log("Verified matched burn and returned Bitcoin including carriers", burnId, released.value);

// Return every ordinary output to the original test wallet. Only the control
// asset carrier remains committed to the mint lane.
let returned = 0n;
for (const { owner, coins } of [
  { owner: alice, coins: [await at(alice.pk, openId, 2), await at(alice.pk, fillId, 1)] },
  { owner: bob, coins: [await at(bob.pk, placeholderBurnTxid, 0), released] },
]) {
  assert.ok(coins.every(coin => !coin.assets?.length));
  const amount = coins.reduce((total, c) => total + c.value, 0n);
  const id = await owner.send(buildPlainAssetTx(coins.map(owner.spend), [{ script: funding.script, amount }], [], checkpoint));
  const refund = await at(funding.script, id, 0);
  assert.equal(refund.value, amount);
  assert.ok(!refund.assets?.length);
  returned += amount;
  console.log("Verified test wallet return", id, amount);
}
const originalLane = await at(series.mintPkScript, openId, 0);
const mintReplacement = await renewLeg({ ...renewal, kind: "mint_lane", coin: originalLane });
assert.equal(
  mintReplacement.status,
  "verified",
  `final mint_lane renewal pending reconciliation: ${mintReplacement.commitmentTxid}`,
);
const lane = await find(series.mintPkScript, v => v.txid + ":" + v.vout === mintReplacement.outpoint);
assert.ok(lane.expiresAt > originalLane.expiresAt);
const [holder] = await getLiveControlHolders(controlAssetId);
assert.equal(holder.txid + ":" + holder.vout, mintReplacement.outpoint);
assert.equal(holder.amount, 1n);
assert.equal(lane.value, 330n);
assert.equal(lane.assets.length, 1);
assert.equal(lane.assets[0].assetId, controlAssetId);
assert.equal(BigInt(lane.assets[0].amount), 1n);
assert.equal(returned + lane.value, funding.budget);
console.log("Verified total returned", returned, "mint lane carrier", lane.value);
