import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { arkade, Batch, networks, TreeSignerSession } from "@arkade-os/sdk";
import { bytesToHex, signReboardProof } from "@arkade-os/derivatives-sdk";

/**
 * Normalize an asset list into sorted `[assetIdLower, bigintAmount]` tuples.
 * @param {readonly { assetId: string; amount: bigint | number | string }[] | undefined} assets
 * @returns {[string, bigint][]}
 */
function normalizeAssets(assets) {
  /** @type {Map<string, bigint>} */
  const totals = new Map();
  for (const entry of assets ?? []) {
    const id = entry.assetId.trim().toLowerCase();
    const amount = BigInt(entry.amount);
    if (amount <= 0n) continue;
    totals.set(id, (totals.get(id) ?? 0n) + amount);
  }
  return [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Require the replacement VTXO to preserve the exact expected asset balances (or carry none for vaults).
 * @param {readonly { assetId: string; amount: bigint | number | string }[] | undefined} expected
 * @param {readonly { assetId: string; amount: bigint | number | string }[] | undefined} actual
 * @returns {boolean}
 */
export function assetsMatch(expected, actual) {
  const want = normalizeAssets(expected);
  const got = normalizeAssets(actual);
  if (want.length !== got.length) return false;
  for (let i = 0; i < want.length; i += 1) {
    if (want[i][0] !== got[i][0] || want[i][1] !== got[i][1]) return false;
  }
  return true;
}

/**
 * Atomically persist a renewal lifecycle entry under `dir/renewals.json` when a run directory is configured.
 * @param {string | undefined} dir
 * @param {Record<string, unknown>} entry
 */
function persistRenewalRecord(dir, entry) {
  if (!dir) return;
  const target = join(dir, "renewals.json");
  /** @type {Record<string, Record<string, unknown>>} */
  let records = {};
  if (existsSync(target)) {
    try {
      records = JSON.parse(readFileSync(target, "utf8"));
    } catch {
      records = {};
    }
  }
  records[String(entry.outpoint)] = entry;
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(records, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, target);
}

/**
 * Wrap a `Batch.Handler` to observe upstream batch lifecycle transitions:
 *  - `onBatchFinalization` marks the point of no return (forfeits submitted; never call `deleteIntent`).
 *  - `onBatchFinalized` records the commitment txid immediately upon batch completion.
 * @param {import("@arkade-os/sdk").Batch.Handler} base
 * @param {{ onFinalizing: () => void; onFinalized: (commitmentTxid: string) => void }} hooks
 * @returns {import("@arkade-os/sdk").Batch.Handler}
 */
function wrapBatchHandler(base, hooks) {
  return {
    onBatchStarted: (event) => base.onBatchStarted(event),
    onTreeSigningStarted: (event, vtxoTree) => base.onTreeSigningStarted(event, vtxoTree),
    onTreeNonces: (event) => base.onTreeNonces(event),
    onBatchFinalization: async (event, vtxoTree, connectorTree) => {
      hooks.onFinalizing();
      await base.onBatchFinalization(event, vtxoTree, connectorTree);
    },
    onBatchFinalized: async (event) => {
      hooks.onFinalized(event.commitmentTxid);
      if (base.onBatchFinalized) await base.onBatchFinalized(event);
    },
    ...(base.onBatchFailed ? { onBatchFailed: (event) => base.onBatchFailed(event) } : {}),
    ...(base.onTreeTxEvent ? { onTreeTxEvent: (event) => base.onTreeTxEvent(event) } : {}),
    ...(base.onTreeSignatureEvent ? { onTreeSignatureEvent: (event) => base.onTreeSignatureEvent(event) } : {}),
  };
}

/**
 * Reconcile a finalized batch commitment against the indexer, requiring:
 *  1. The old coin is settled by `commitmentTxid`.
 *  2. A spendable replacement exists on `script.pkScript` under `commitmentTxid`.
 *  3. Both Bitcoin value and every expected asset balance (e.g. mint control asset) match exactly.
 *
 * Indexer outages never mutate or delete the already-finalized intent; they return
 * `{ status: "pending_reconciliation", commitmentTxid, outpoint: null, error }`.
 *
 * @param {{
 *   script: { pkScript: Uint8Array };
 *   coin: { txid: string; vout: number; value: bigint; assets?: readonly { assetId: string; amount: bigint }[] };
 *   commitmentTxid: string;
 *   indexer: { getVtxos: (opts: any) => Promise<{ vtxos: any[] }> };
 *   pollAttempts?: number;
 *   pollDelayMs?: number;
 * }} input
 * @returns {Promise<
 *   | { status: "verified"; commitmentTxid: string; outpoint: string }
 *   | { status: "pending_reconciliation"; commitmentTxid: string; outpoint: null; error: string }
 * >}
 */
export async function reconcileRenewalLeg({
  script,
  coin,
  commitmentTxid,
  indexer,
  pollAttempts = 30,
  pollDelayMs = 1_000,
}) {
  const scriptHex = bytesToHex(script.pkScript);
  const attempts = Math.max(1, Math.floor(pollAttempts));
  let lastError = "replacement VTXO not observed on indexer";

  for (let i = 0; i < attempts; i += 1) {
    try {
      const [{ vtxos: oldCoins }, { vtxos: liveCoins }] = await Promise.all([
        indexer.getVtxos({ outpoints: [{ txid: coin.txid, vout: coin.vout }] }),
        indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true }),
      ]);
      const replacement = liveCoins.find(
        (v) =>
          v.commitmentTxIds?.includes(commitmentTxid)
          && BigInt(v.value) === BigInt(coin.value)
          && (v.txid !== coin.txid || v.vout !== coin.vout)
          && assetsMatch(coin.assets, v.assets),
      );
      if (oldCoins[0]?.settledBy === commitmentTxid && replacement) {
        return {
          status: "verified",
          commitmentTxid,
          outpoint: `${replacement.txid}:${replacement.vout}`,
        };
      }
      const valueMatch = liveCoins.find(
        (v) =>
          v.commitmentTxIds?.includes(commitmentTxid)
          && BigInt(v.value) === BigInt(coin.value)
          && (v.txid !== coin.txid || v.vout !== coin.vout),
      );
      if (valueMatch && !assetsMatch(coin.assets, valueMatch.assets)) {
        lastError = "replacement VTXO asset balances do not match expected coin assets";
      } else {
        lastError = "replacement VTXO not observed on indexer";
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (i + 1 < attempts && pollDelayMs > 0) {
      await wait(pollDelayMs);
    }
  }

  return {
    status: "pending_reconciliation",
    commitmentTxid,
    outpoint: null,
    error: lastError,
  };
}

/**
 * Renew a single `SeriesVault` or `SeriesMint` VTXO through `@arkade-os/sdk`'s native batch
 * lifecycle, cleanly separating registration, batch finalization, and indexer reconciliation:
 *  - Pre-forfeit failure (including lost `registerIntent` response): calls `deleteIntent` and rethrows.
 *  - Post-forfeit ambiguity: never calls `deleteIntent`, persists `finalization_uncertain`, and rethrows.
 *  - Finalized batch: persists `commitmentTxid` immediately, then runs `reconcileRenewalLeg` without
 *    ever deleting the intent if the indexer is temporarily unavailable or missing expected assets.
 *
 * @param {{
 *   series: any;
 *   operator: any;
 *   indexer: any;
 *   keeper: Uint8Array;
 *   kind: "vault" | "mint_lane";
 *   coin: any;
 *   network: string;
 *   dir?: string;
 *   onRecord?: (entry: Record<string, unknown>) => void;
 *   pollAttempts?: number;
 *   pollDelayMs?: number;
 *   timeoutMs?: number;
 *   batchJoin?: typeof Batch.join;
 * }} input
 */
export async function renewLeg({
  series,
  operator,
  indexer,
  keeper,
  kind,
  coin,
  network,
  dir,
  onRecord,
  pollAttempts = 30,
  pollDelayMs = 1_000,
  timeoutMs = 120_000,
  batchJoin = Batch.join,
}) {
  assert.ok(kind === "vault" || kind === "mint_lane");
  const script = kind === "vault" ? series.vaultScript : series.mintScript;
  const fn = script.functionByName("reboard");
  assert.ok(fn?.arkadeScript, "missing reboard covenant leaf");

  const outpoint = `${coin.txid}:${coin.vout}`;
  const session = TreeSignerSession.random();
  const cosignerPubkeyHex = bytesToHex(await session.getPublicKey());
  const { proofTx, message, deleteProofTx, deleteMessage, emulatorEntries } = await signReboardProof({
    legs: [{ script, coin }],
    cosignerPubkeyHex,
    auth: { kind: "keeper", keeperIdx: 0, signer: keeper },
  });

  const signedProof = Buffer.from(proofTx.toPSBT()).toString("base64");
  const deleteProof = Buffer.from(deleteProofTx.toPSBT()).toString("base64");
  const net = networks[network];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  /** @type {(fields: Record<string, unknown>) => void} */
  const saveState = (fields) => {
    const entry = { kind, outpoint, updatedAt: Date.now(), ...fields };
    persistRenewalRecord(dir, entry);
    onRecord?.(entry);
  };

  /** @type {{ phase: "registering" | "registered" | "finalizing" | "finalized" }} */
  const state = { phase: "registering" };
  /** @type {string | null} */
  let intentId = null;
  /** @type {string | null} */
  let commitmentTxid = null;

  try {
    saveState({ status: "registering" });
    const events = Batch.prime(operator.getEventStream(abort.signal, [cosignerPubkeyHex, outpoint]));
    intentId = await operator.registerIntent({ proof: signedProof, message });
    state.phase = "registered";
    saveState({ status: "registered", intentId });

    /** @type {import("@arkade-os/sdk").arkade.ArkadeBatchInput} */
    const batchInput = {
      ...coin,
      txid: coin.txid,
      vout: coin.vout,
      value: Number(coin.value),
      script: bytesToHex(script.pkScript),
      createdAt: coin.createdAt instanceof Date ? coin.createdAt : new Date(0),
      isUnrolled: Boolean(coin.isUnrolled),
      isSwept: Boolean(coin.isSwept),
      status: coin.status ?? { confirmed: false },
      virtualStatus: coin.virtualStatus ?? { state: "settled" },
      ...(typeof coin.expiresAt === "number" ? { expiresAt: new Date(coin.expiresAt * 1000) } : {}),
      tapTree: script.encode(),
      forfeitTapLeafScript: fn.tapLeafScript,
      proofTapLeafScript: fn.tapLeafScript,
      arkadeScriptBytes: emulatorEntries[0].script,
      ...(coin.assets?.length ? { assets: coin.assets } : {}),
      ...(coin.prevTx ? { prevTx: coin.prevTx } : {}),
    };

    const baseHandler = arkade.createArkadeBatchHandler(
      intentId,
      [batchInput],
      undefined,
      signedProof,
      message,
      session,
      operator,
      undefined,
      net,
      [
        {
          address: script.address(net.hrp, script.keys.operatorKey).encode(),
          amount: Number(coin.value),
          ...(coin.assets?.length ? { assets: coin.assets } : {}),
        },
      ],
    );

    const handler = wrapBatchHandler(baseHandler, {
      onFinalizing: () => {
        state.phase = "finalizing";
        saveState({ status: "finalizing", intentId });
      },
      onFinalized: (txid) => {
        commitmentTxid = txid;
        state.phase = "finalized";
        saveState({ status: "finalized_pending_reconciliation", intentId, commitmentTxid: txid });
      },
    });

    const joinedCommitmentTxid = await batchJoin(events, handler, { abortController: abort });
    commitmentTxid = joinedCommitmentTxid;
    state.phase = "finalized";
    saveState({ status: "finalized_pending_reconciliation", intentId, commitmentTxid });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (state.phase === "registering" || state.phase === "registered") {
      // Pre-forfeit failure (including lost registerIntent response): clean up the pending registration.
      await operator.deleteIntent({ proof: deleteProof, message: deleteMessage }).catch(() => {});
      saveState({ status: "failed", intentId, error });
    } else if (state.phase === "finalizing") {
      // Forfeits may already have been accepted by the Operator; never delete the intent.
      saveState({ status: "finalization_uncertain", intentId, error });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }

  // Batch finalization succeeded and commitmentTxid is persisted. Reconcile independently on the indexer.
  const reconciled = await reconcileRenewalLeg({
    script,
    coin,
    commitmentTxid,
    indexer,
    pollAttempts,
    pollDelayMs,
  });

  if (reconciled.status === "verified") {
    saveState({ status: "verified", intentId, commitmentTxid, replacementOutpoint: reconciled.outpoint });
    console.log("Renewed and verified", kind, commitmentTxid, reconciled.outpoint);
    return reconciled;
  }

  saveState({ status: "pending_reconciliation", intentId, commitmentTxid, error: reconciled.error });
  return reconciled;
}
