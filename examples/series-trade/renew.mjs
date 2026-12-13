import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { collectBatchRegistrations } from "@arkade-os/sdk";
import { SQLiteBatchRegistrationRepository } from "@arkade-os/sdk/repositories/sqlite";
import {
  createArkadeRenewalSubmitter, recoverSeriesRenewal, SeriesRenewalKeeper,
} from "@arkade-os/derivatives-infra";

function open(path) {
  const db = new DatabaseSync(path);
  const registrations = new SQLiteBatchRegistrationRepository({
    async run(sql, args = []) { db.prepare(sql).run(...args); },
    async get(sql, args = []) { return db.prepare(sql).get(...args); },
    async all(sql, args = []) { return db.prepare(sql).all(...args); },
  });
  return { db, registrations };
}

// Close the store after finalization and before querying the indexer. Reopen
// it and use only the recorded proof and indexed coins to resume.
export async function renewLeg({ series, operator, indexer, keeper, kind, coin, network, dir }) {
  assert.ok(kind === "vault" || kind === "mint_lane");
  const script = kind === "vault" ? series.vaultScript : series.mintScript;
  const candidates = [{
    seriesId: series.assetIds.controlAssetId, symbol: network + "-call", kind,
    outpointKey: coin.txid + ":" + coin.vout, expiresAt: coin.expiresAt,
    leg: { script, coin },
  }];
  const folder = dir ?? mkdtempSync(join(tmpdir(), "derivatives-regtest-"));
  const path = join(folder, "registrations.sqlite");
  let store = open(path);
  try {
    const runner = new SeriesRenewalKeeper({
      network, auth: { kind: "keeper", keeperIdx: 0, signer: keeper },
    });
    const result = await runner.runCycle({
      candidates,
      submit: createArkadeRenewalSubmitter({
        arkProvider: operator, network, registrations: store.registrations,
      }),
    });
    assert.equal(result.renewed, 1, runner.allStatuses()[0]?.lastError);
    assert.equal(result.verificationPending, 1);
    store.db.close();
    store = open(path);
    const { registrations } = store;
    const records = await collectBatchRegistrations(registrations, {
      containingInputs: [{ txid: coin.txid, vout: coin.vout }],
    });
    assert.equal(records.length, 1);
    const { proofTxId, commitmentTransactionId } = records[0];
    for (let i = 0; i < 30; i++) {
      const receipt = await recoverSeriesRenewal({ registrations, proofTxId, indexer });
      if (receipt?.verifiedNewOutpoints?.length === 1 && !receipt.verificationPending) {
        const { vtxos } = await indexer.getVtxos({ outpoints: records[0].proofInputs });
        assert.equal(vtxos[0].settledBy, commitmentTransactionId);
        console.log("Reopened the SDK database and verified", kind, commitmentTransactionId, receipt.verifiedNewOutpoints[0]);
        return receipt.verifiedNewOutpoints[0];
      }
      await wait(1000);
    }
    throw Error("replacement still pending");
  } finally {
    if (store.db.isOpen) store.db.close();
    if (!dir) rmSync(folder, { recursive: true, force: true });
  }
}
