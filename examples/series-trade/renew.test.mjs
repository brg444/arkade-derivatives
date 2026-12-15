import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bindSeries, CARRIER_SATS } from "@arkade-os/derivatives-sdk";
import { assetsMatch, reconcileRenewalLeg, renewLeg } from "./renew.mjs";

function secret(n) {
  return new Uint8Array(32).fill(n);
}

function fixture() {
  const keeper = secret(11);
  const series = bindSeries({
    operatorKey: schnorr.getPublicKey(secret(1)),
    kind: 0,
    strike1: 5_000_000n,
    strike2: 7_000_000n,
    expiry: 1_806_048_000n,
    genesisTxid: "11".repeat(32),
    oraclePk: schnorr.getPublicKey(secret(4)),
    oracleBPk: schnorr.getPublicKey(secret(5)),
    oracleCPk: schnorr.getPublicKey(secret(6)),
    backupPkA: schnorr.getPublicKey(secret(7)),
    backupPkB: schnorr.getPublicKey(secret(8)),
    keeperPkA: schnorr.getPublicKey(keeper),
    keeperPkB: schnorr.getPublicKey(secret(12)),
    hrp: "tark",
  });

  const makePrevTx = (pkScript, amount) => {
    const tx = new Transaction({ version: 3 });
    tx.addInput({ txid: "22".repeat(32), index: 0 });
    tx.addOutput({ script: pkScript, amount });
    return tx.unsignedTx;
  };

  const mintCoin = {
    txid: "aa".repeat(32),
    vout: 0,
    value: CARRIER_SATS,
    prevTx: makePrevTx(series.mintPkScript, CARRIER_SATS),
    assets: [{ assetId: series.assetIds.controlAssetId, amount: 1n }],
  };

  const vaultCoin = {
    txid: "bb".repeat(32),
    vout: 0,
    value: 100_000n,
    prevTx: makePrevTx(series.vaultPkScript, 100_000n),
  };

  return { keeper, series, mintCoin, vaultCoin };
}

function emptyStream() {
  return (async function* () {})();
}

test("lost registration response cleans up via deleteIntent", async () => {
  const { keeper, series, mintCoin } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "deriv-renew-reg-"));
  let deleted = 0;
  try {
    await assert.rejects(
      () =>
        renewLeg({
          series,
          keeper,
          kind: "mint_lane",
          coin: mintCoin,
          network: "regtest",
          dir,
          operator: {
            getEventStream: emptyStream,
            registerIntent: async () => {
              throw new Error("socket closed after server received registration");
            },
            deleteIntent: async () => {
              deleted += 1;
            },
          },
          indexer: { getVtxos: async () => ({ vtxos: [] }) },
        }),
      /socket closed/,
    );
    assert.equal(deleted, 1, "lost registration response must trigger deleteIntent cleanup");
    const persisted = JSON.parse(readFileSync(join(dir, "renewals.json"), "utf8"));
    assert.equal(persisted[`${mintCoin.txid}:0`].status, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finalized batch persists commitmentTxid immediately and never calls deleteIntent when indexer is down", async () => {
  const { keeper, series, vaultCoin } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "deriv-renew-idx-"));
  const commitmentTxid = "cc".repeat(32);
  let deleted = 0;
  /** @type {string[]} */
  const transitions = [];
  let indexerOnline = false;
  const indexer = {
    getVtxos: async ({ outpoints }) => {
      if (!indexerOnline) throw new Error("indexer 503 unavailable");
      if (outpoints) return { vtxos: [{ txid: vaultCoin.txid, vout: 0, settledBy: commitmentTxid }] };
      return {
        vtxos: [
          {
            txid: "dd".repeat(32),
            vout: 0,
            value: Number(vaultCoin.value),
            commitmentTxIds: [commitmentTxid],
            assets: [],
          },
        ],
      };
    },
  };

  try {
    const res = await renewLeg({
      series,
      keeper,
      kind: "vault",
      coin: vaultCoin,
      network: "regtest",
      dir,
      pollAttempts: 2,
      pollDelayMs: 0,
      onRecord: (entry) => transitions.push(String(entry.status)),
      operator: {
        getEventStream: emptyStream,
        registerIntent: async () => "intent-1",
        deleteIntent: async () => {
          deleted += 1;
        },
      },
      indexer,
      batchJoin: async (_events, handler) => {
        if (handler.onBatchFinalized) await handler.onBatchFinalized(/** @type {any} */ ({ commitmentTxid }));
        return commitmentTxid;
      },
    });

    assert.equal(deleted, 0, "finalized renewal must never call deleteIntent when indexer fails");
    assert.equal(res.status, "pending_reconciliation");
    assert.equal(res.commitmentTxid, commitmentTxid);
    assert.equal(res.outpoint, null);
    assert.ok(
      transitions.includes("finalized_pending_reconciliation"),
      "commitmentTxid must be persisted before indexer polling",
    );
    const persisted = JSON.parse(readFileSync(join(dir, "renewals.json"), "utf8"));
    assert.equal(persisted[`${vaultCoin.txid}:0`].commitmentTxid, commitmentTxid);
    assert.equal(persisted[`${vaultCoin.txid}:0`].status, "pending_reconciliation");

    // Once the indexer recovers, reconciling the persisted commitment succeeds cleanly.
    indexerOnline = true;
    const recovered = await reconcileRenewalLeg({
      script: series.vaultScript,
      coin: vaultCoin,
      commitmentTxid,
      indexer,
      pollAttempts: 1,
      pollDelayMs: 0,
    });
    assert.deepEqual(recovered, {
      status: "verified",
      commitmentTxid,
      outpoint: `${"dd".repeat(32)}:0`,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replacement missing expected control asset is never reported as verified", async () => {
  const { keeper, series, mintCoin } = fixture();
  const commitmentTxid = "ee".repeat(32);
  let deleted = 0;

  assert.equal(assetsMatch(mintCoin.assets, []), false);
  assert.equal(assetsMatch(mintCoin.assets, [{ assetId: series.assetIds.longAssetId, amount: 1n }]), false);
  assert.equal(assetsMatch(mintCoin.assets, [{ assetId: series.assetIds.controlAssetId, amount: 2n }]), false);
  assert.equal(assetsMatch(mintCoin.assets, [{ assetId: series.assetIds.controlAssetId.toUpperCase(), amount: "1" }]), true);
  assert.equal(assetsMatch(undefined, [{ assetId: series.assetIds.controlAssetId, amount: 1n }]), false);

  const res = await renewLeg({
    series,
    keeper,
    kind: "mint_lane",
    coin: mintCoin,
    network: "regtest",
    pollAttempts: 1,
    pollDelayMs: 0,
    operator: {
      getEventStream: emptyStream,
      registerIntent: async () => "intent-2",
      deleteIntent: async () => {
        deleted += 1;
      },
    },
    indexer: {
      getVtxos: async ({ outpoints }) => {
        if (outpoints) return { vtxos: [{ txid: mintCoin.txid, vout: 0, settledBy: commitmentTxid }] };
        // Matching value and commitmentTxid, but missing the control asset!
        return {
          vtxos: [
            {
              txid: "ff".repeat(32),
              vout: 0,
              value: Number(mintCoin.value),
              commitmentTxIds: [commitmentTxid],
              assets: [],
            },
          ],
        };
      },
    },
    batchJoin: async () => commitmentTxid,
  });

  assert.equal(deleted, 0);
  assert.equal(res.status, "pending_reconciliation");
  assert.equal(res.outpoint, null);
  assert.match(res.error, /asset balances/);
});

test("post-forfeit interruption skips deleteIntent while pre-forfeit join failure cleans up", async () => {
  const { keeper, series, vaultCoin } = fixture();
  let preDeleted = 0;
  await assert.rejects(
    () =>
      renewLeg({
        series,
        keeper,
        kind: "vault",
        coin: vaultCoin,
        network: "regtest",
        operator: {
          getEventStream: emptyStream,
          registerIntent: async () => "intent-pre",
          deleteIntent: async () => {
            preDeleted += 1;
          },
        },
        indexer: { getVtxos: async () => ({ vtxos: [] }) },
        batchJoin: async () => {
          throw new Error("batch aborted before finalization");
        },
      }),
    /before finalization/,
  );
  assert.equal(preDeleted, 1);

  let postDeleted = 0;
  /** @type {string[]} */
  const statuses = [];
  await assert.rejects(
    () =>
      renewLeg({
        series,
        keeper,
        kind: "vault",
        coin: vaultCoin,
        network: "regtest",
        onRecord: (entry) => statuses.push(String(entry.status)),
        operator: {
          getEventStream: emptyStream,
          registerIntent: async () => "intent-post",
          deleteIntent: async () => {
            postDeleted += 1;
          },
        },
        indexer: { getVtxos: async () => ({ vtxos: [] }) },
        batchJoin: async (_events, handler) => {
          // Simulate entering onBatchFinalization and losing connection mid-forfeit submission.
          await handler.onBatchFinalization(/** @type {any} */ ({ id: "round-1" })).catch(() => {});
          throw new Error("stream dropped after forfeit submission");
        },
      }),
    /after forfeit submission/,
  );
  assert.equal(postDeleted, 0, "post-forfeit interruption must not call deleteIntent");
  assert.ok(statuses.includes("finalization_uncertain"));
});
