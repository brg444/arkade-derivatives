import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  RestOperatorProvider,
  RestIndexerProvider,
  networks,
  CSVMultisigTapscript,
  Transaction,
  DefaultVtxo,
  SingleKey,
  asset,
  Extension,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bindSeries, bytesToHex, hexToBytes, xOnly, submitNativeOffchain } from "@arkade-os/derivatives-sdk";
import { SeriesRenewalKeeper, createArkadeRenewalSubmitter } from "./dist/index.js";

const url = "http://127.0.0.1:7070";
const arkProvider = new RestOperatorProvider(url);
const indexer = new RestIndexerProvider(url);
assert.match(process.env.DOCKER_CONTEXT, /^colima-deriv-ci-\d+$/);
const info = await arkProvider.getInfo();
assert.equal(info.network, "regtest");
assert.equal(info.version, "v0.9.27");
const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const network = "regtest",
  hrp = networks.regtest.hrp;
const secret = (n) => new Uint8Array(32).fill(n),
  key = (n) => schnorr.getPublicKey(secret(n));
const keys = {
  oraclePk: key(4),
  oracleBPk: key(5),
  oracleCPk: key(6),
  backupPkA: key(7),
  backupPkB: key(8),
  keeperPkA: key(11),
  keeperPkB: key(12),
};
function fund(address, value) {
  const context = process.env.DOCKER_CONTEXT;
  assert.match(context, /^colima-deriv-ci-\d+$/);
  const password = process.env.REGTEST_FAUCET_PASSWORD;
  if (!password) throw Error("Set the disposable faucet password");
  execFileSync(
    "docker",
    ["exec", "arkd", "ark", "send", "--to", address, "--amount", String(value), "--password", password],
    { stdio: "pipe" },
  );
}
async function findCoin(script, predicate = () => true) {
  for (let n = 0; n < 45; n++) {
    const { vtxos } = await indexer.getVtxos({ scripts: [bytesToHex(script)], spendableOnly: true });
    const v = vtxos.find(predicate);
    if (v) return v;
    await wait(1000);
  }
  throw Error("no matching VTXO");
}
import {
  bindSeriesGenesisVault,
  buildSeriesGenesisOutputs,
  signSeriesGenesisBind,
  buildCovenantTx,
  bindSeriesOpenIntent,
  buildSeriesAtomicOpen,
  buildSeriesVaultRedeem,
  btcUsdFixDigest,
  centsOf,
  diaKeyIndex,
  decodeIntent,
  intentByHashCall,
  intentRegisteredFilter,
  DIA_REGISTRY,
  DIA_RPC,
  buildSeriesOpenCancel,
} from "@arkade-os/derivatives-sdk";
import { writeFileSync, readFileSync } from "node:fs";
const out = process.env.RESULTS;
const exitDelay = BigInt(info.unilateralExitDelay);
const common = { operatorKey, hrp, exitDelay };
const identity = SingleKey.fromHex(bytesToHex(secret(2)));
const script = new DefaultVtxo.Script({
  pubKey: await identity.xOnlyPublicKey(),
  serverPubKey: operatorKey,
  csvTimelock: { type: "seconds", value: exitDelay },
});
const address = script.address(hrp, operatorKey).encode();
const now = () => Math.floor(Date.now() / 1000);
async function load(v) {
  const { txs } = await indexer.getVirtualTxs([v.txid]);
  const tx = Transaction.fromPSBT(Buffer.from(txs[0], "base64"));
  assert.equal(tx.id, v.txid);
  return {
    txid: v.txid,
    vout: v.vout,
    value: BigInt(v.value),
    assets: v.assets,
    expiresAt: Math.floor(v.expiresAt.getTime() / 1000),
    prevTx: tx.unsignedTx,
  };
}
async function pay(address, pkScript, value) {
  const { vtxos } = await indexer.getVtxos({ scripts: [bytesToHex(pkScript)], spendableOnly: true });
  const old = new Set(vtxos.map((v) => v.txid));
  fund(address, value);
  return load(await findCoin(pkScript, (v) => v.value === value && !old.has(v.txid)));
}
const spend = (coin) => ({
  coin,
  tapLeafScript: script.forfeit(),
  tapTree: script.encode(),
  expiresAt: coin.expiresAt,
});
const at = async (pk, id, vout) => load(await findCoin(pk, (v) => v.txid === id && v.vout === vout));
async function send(built) {
  const result = await submitNativeOffchain(built, arkProvider, identity);
  console.log("accepted", built.checkpoints.length, "checkpoints", result.txid);
  return result.txid;
}
