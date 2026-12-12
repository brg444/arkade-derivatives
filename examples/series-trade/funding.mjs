import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  ArkAddress, EsploraProvider, InMemoryContractRepository, InMemoryWalletRepository, SingleKey, Wallet,
} from "@arkade-os/sdk";
import { DEFAULT_RENEWAL_WINDOW_S } from "@arkade-os/derivatives-infra";
import { bytesToHex } from "@arkade-os/derivatives-sdk";

// New isolated test identities per run. A Mutinynet run can be reconstructed
// with the original test key, the public run salt and the recorded parameters.
export function testRun(network) {
  assert.ok(network === "regtest" || network === "mutinynet");
  let root = randomBytes(32);
  const salt = randomBytes(32);
  let dir;
  if (network === "mutinynet") {
    const { MUTINYNET_TEST_KEY_FILE: file, MUTINYNET_RUN_DIR: path } = process.env;
    assert.ok(file && path, "provide a dedicated test key file and a new run directory");
    const raw = readFileSync(file, "utf8").trim();
    if (!/^[a-f0-9]{64}$/i.test(raw)) throw Error("invalid Mutinynet test key");
    root = Buffer.from(raw, "hex");
    dir = path;
    mkdirSync(dir, { mode: 0o700 }); // never overwrite or repeat a previous run
    writeFileSync(join(dir, "salt.hex"), bytesToHex(salt), { mode: 0o600, flag: "wx" });
  }
  return {
    dir, identity: SingleKey.fromHex(bytesToHex(root)),
    key: label => new Uint8Array(hkdfSync("sha256", root, salt, "series-trade/" + label, 32)),
  };
}

// Select only small pure test coins and keep all excess at the original address.
// Never ask the wallet to sweep, auto-renew or choose other inputs on failure.
export async function splitTestCoins({ operator, indexer, run, outputs, network, minRunway }) {
  const local = network === "regtest";
  const wallet = await Wallet.create({
    identity: run.identity, operatorProvider: operator, indexerProvider: indexer, settlementConfig: false,
    ...(local ? { onchainProvider: new EsploraProvider("http://127.0.0.1:13901/api") } : {}),
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  });
  try {
    const address = await wallet.getAddress();
    const script = ArkAddress.decode(address).pkScript;
    const budget = outputs.reduce((sum, o) => sum + o.amount, 0n);
    if (local) {
      execFileSync("docker", ["exec", "arkd", "ark", "send", "--to", address,
        "--amount", String(budget), "--password", "secret"], { stdio: "pipe" });
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const selected = selectTestInputs(await wallet.getSpendableVtxos(), budget, network, minRunway);
      if (selected) {
        const { inputs, total } = selected;
        const change = total === budget ? [] : [{ script, amount: total - budget }];
        const { arkTxid } = await wallet.buildAndSubmitOffchainTx(inputs, [...outputs, ...change]);
        console.log("SDK wallet split", arkTxid, "allocated", budget, "change", total - budget);
        return { arkTxid, script, budget };
      }
      if (!local) break;
      await wait(500);
    }
    throw Error("need eligible test coins within the input cap and expiry window");
  } finally {
    await wallet.dispose();
  }
}

// The demo renews immediately, so require a coin inside the keeper window.
// Reject a valid-looking amount if it would leave a sub-dust change output.
export function selectTestInputs(coins, budget, network, minRunway, now = Date.now()) {
  assert.ok(network === "regtest" || network === "mutinynet");
  const local = network === "regtest";
  if (!local) assert.equal(budget, 13_962n);
  const inputs = [];
  let total = 0n;
  for (const coin of [...coins].sort((a, b) => a.value - b.value)) {
    if (coin.assets?.length || !Number.isSafeInteger(coin.value) || coin.value <= 0) continue;
    const expiry = coin.expiresAt?.getTime();
    if (!(expiry > now + (minRunway + 600) * 1000 && expiry <= now + DEFAULT_RENEWAL_WINDOW_S * 1000)) continue;
    if (!local && total + BigInt(coin.value) > 20_000n) continue;
    if (inputs.length === 8) break;
    inputs.push(coin);
    total += BigInt(coin.value);
    if (total === budget || total >= budget + 330n) return { inputs, total };
  }
}
