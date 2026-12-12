// Exercises the published SDK against a disposable upstream regtest Operator.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { renewVault } from "./renew.mjs";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  CSVMultisigTapscript, RestIndexerProvider, RestOperatorProvider, SingleKey,
  Transaction, networks,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  bindOrderIntent, bindSeries, bindSeriesGenesisVault, bindSeriesOpenIntent,
  buildCovenantTx, buildOrderFill, buildSeriesAtomicOpen, buildSeriesGenesisOutputs,
  buildSeriesTokenBurn, buildSeriesVaultBurn, bytesToHex, hexToBytes, payoutVtxo, signSeriesGenesisBind,
  submitNativeOffchain, verifySeriesLive, xOnly,
} from "@arkade-os/derivatives-sdk";

assert.match(process.env.DOCKER_CONTEXT ?? "", /^colima-deriv-ci-\d+$/);
const url = "http://127.0.0.1:7070";
const operator = new RestOperatorProvider(url);
const indexer = new RestIndexerProvider(url);
const info = await operator.getInfo();
assert.equal(info.network, "regtest");
assert.equal(info.version, "v0.9.27");
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const hrp = networks.regtest.hrp;
const exitDelay = BigInt(info.unilateralExitDelay);
const binding = { operatorKey, hrp, exitDelay, singleOperatorKey: true };
const now = () => Math.floor(Date.now() / 1000);

async function wallet() {
  const identity = SingleKey.fromHex(randomBytes(32).toString("hex"));
  const userPk = await identity.xOnlyPublicKey();
  const script = payoutVtxo(userPk, operatorKey, exitDelay);
  const spend = coin => ({
    coin, expiresAt: coin.expiresAt, tapTree: script.encode(), tapLeafScript: script.forfeit(),
  });
  async function send(built) {
    return (await submitNativeOffchain(built, operator, identity)).txid;
  }
  async function fund(amount, destination = script.pkScript) {
    const address = script.address(hrp, operatorKey).encode();
    execFileSync("docker", ["exec", "arkd", "ark", "send", "--to", address,
      "--amount", String(amount), "--password", "secret"], { stdio: "pipe" });
    const coin = await find(script.pkScript, v => BigInt(v.value) === amount && !v.assets?.length);
    if (destination === script.pkScript) return coin;
    const id = await send(buildCovenantTx([spend(coin)], [{ script: destination, amount }], [], checkpoint));
    return at(destination, id, 0);
  }
  return { userPk, pk: script.pkScript, send, spend, fund };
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
  assert.equal(page.total, 1, "incomplete control holder set");
  return vtxos.map(v => {
    assert.equal(v.isSpent, false);
    return { ...v.outpoint, pkScriptHex: v.script, amount: BigInt(v.assets.find(a => a.assetId === id).amount) };
  });
}

const alice = await wallet();
const bob = await wallet();
assert.notDeepEqual(alice.userPk, bob.userPk);
const publisher = randomBytes(32);
const genesisVault = bindSeriesGenesisVault({ ...binding, publisherPk: schnorr.getPublicKey(publisher) });
const seed = await bob.fund(10_000n);
const genesis = buildSeriesGenesisOutputs({
  genesisVaultPkScript: genesisVault.pkScript, publisherPkScript: bob.pk, laneCount: 1, totalInputSats: seed.value,
});
const genesisTxid = await bob.send(buildCovenantTx(
  [bob.spend(seed)], genesis.outputs.slice(0, -1), [genesis.packet], checkpoint,
));
const keeper = randomBytes(32);
const publicKey = () => schnorr.getPublicKey(randomBytes(32));
const series = bindSeries({
  ...binding, genesisTxid, kind: 0, strike1: 5_000_000n, strike2: 7_000_000n,
  expiry: BigInt(Math.ceil((now() + 3600) / 300) * 300),
  oraclePk: publicKey(), oracleBPk: publicKey(), oracleCPk: publicKey(),
  backupPkA: publicKey(), backupPkB: publicKey(), keeperPkA: schnorr.getPublicKey(keeper), keeperPkB: publicKey(),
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
  mintPkScript: series.mintPkScript, mintProgramKey: series.mintProgramKey, publisherSigner: publisher, checkpoint,
});
const bindId = await bob.send(built);
const mintLaneCoin = await at(series.mintPkScript, bindId, 0);
const audit = await verifySeriesLive({
  genesisTxid, placeholderBurnTxid, bindTxids: [bindId],
  genesisVaultPkScript: genesisVault.pkScript, mintPkScript: series.mintPkScript,
  indexer: { getVirtualTx: transaction, getLiveControlHolders },
});
assert.ok(audit.ok && !audit.structuralOnly, audit.errors.join(", "));
console.log("Verified genesis, placeholder burn and mint authority", genesisTxid);

// Alice supplies Bitcoin. Bob pays the advance and takes the short side.
const qty = 100_000n;
const advance = 10_000n;
const openIntent = bindSeriesOpenIntent({
  ...binding, userPk: alice.userPk, series, collateral: qty,
  deadline: BigInt(now() + 300), payoutAmount: advance,
});
const intentCoin = await alice.fund(openIntent.requiredFundingSats, openIntent.intentPkScript);
const openId = await bob.send(buildSeriesAtomicOpen({
  series, controlAssetId, mintLaneCoin, openIntent, intentCoin, checkpoint,
  mmSpends: [bob.spend(await bob.fund(advance + 330n))], mmShortPkScript: bob.pk,
  minCoinRunwaySec: 3600, // The disposable Operator uses short batches.
}));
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

const replacement = await renewVault({ series, operator, indexer, keeper, firstVault });
const vaultCoin = await find(series.vaultPkScript, v => v.txid + ":" + v.vout === replacement);
assert.equal(vaultCoin.value, qty);
assert.ok(vaultCoin.expiresAt > firstVault.expiresAt);

// Bob bids for Alice's long. Only Alice signs the fill.
const bid = 16_417n;
const order = bindOrderIntent({
  ...binding, userPk: bob.userPk, give: { kind: "btc", amount: bid },
  want: { kind: "asset", assetId: longAssetId, amount: qty }, deadline: BigInt(now() + 300),
});
const orderCoin = await bob.fund(bid, order.orderPkScript);
const fillId = await alice.send(buildOrderFill({
  order, orderCoin, checkpoint, takerSpends: [alice.spend(long)], takerReceivePkScript: alice.pk,
  takerWantAssetInputs: [{ takerSpendIndex: 0, amount: qty }],
}));
assert.equal((await at(alice.pk, fillId, 1)).value, bid);
const bought = await at(bob.pk, fillId, 0);
token(bought, longAssetId);
console.log("Verified long transfer and seller proceeds", fillId);

const burnId = await bob.send(buildSeriesVaultBurn({
  series, vaultCoin, checkpoint, burnQty: qty, recipientPkScript: bob.pk,
  tokenSpends: [bob.spend(bought), bob.spend(short)],
  longInputs: [{ tokenSpendIndex: 0, amount: qty }], shortInputs: [{ tokenSpendIndex: 1, amount: qty }],
}));
const released = await at(bob.pk, burnId, 0);
assert.equal(released.value, qty + bought.value + short.value);
assert.equal(released.assets?.length ?? 0, 0);
console.log("Verified matched burn and returned Bitcoin including carriers", burnId, released.value);
