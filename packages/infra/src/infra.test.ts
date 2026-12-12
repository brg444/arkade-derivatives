import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DatabaseSync } from "node:sqlite";

import {
  bindBilateralOption,
  bindSeries,
  btcUsdFixDigest,
  bytesToHex,
  CARRIER_SATS,
  localDiaFeed,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
} from "@arkade-os/derivatives-sdk";
import { Batch, DefaultVtxo, Proof, SingleKey, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  assertDeskStartupConfig,
  createAlertWebhook,
  createArkadeRenewalSubmitter,
  createOracleService,
  estimateReboardIntentFee,
  fetchSeriesQuorumFixing,
  networkProfile,
  OracleStore,
  parseOracleFixing,
  selectSeriesQuorumFixing,
  SeriesRenewalKeeper,
  type EquivocationAlert,
  type OperationalAlert,
  type RenewalRoundReceipt,
} from "./index.js";

function privFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return raw;
}

function xOnlyHex(b: number): string {
  return bytesToHex(schnorr.getPublicKey(privFromByte(b)));
}

test("assertDeskStartupConfig enforces pairwise-distinct mainnet keys and HTTPS backup URLs", () => {
  const validMainnet = {
    isMainnet: true,
    fundingRate: 0.04,
    deskPubkey: xOnlyHex(0x11),
    oraclePubkey: xOnlyHex(0x12),
    oracleBPubkey: xOnlyHex(0x13),
    oracleCPubkey: xOnlyHex(0x14),
    backupAPubkey: xOnlyHex(0x15),
    backupBPubkey: xOnlyHex(0x16),
    backupOracleUrls: ["https://oracle-b.example.com", "https://oracle-c.example.com"],
    voidAfterSeconds: 7 * 86_400,
    collateralMin: 1_000_000n,
    collateralMax: 50_000_000n,
  };
  assert.doesNotThrow(() => assertDeskStartupConfig(validMainnet));

  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, backupBPubkey: validMainnet.backupAPubkey }),
    /BACKUP_B_PUBKEY must not match BACKUP_A_PUBKEY/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY }),
    /NUMS placeholder/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, oracleCPubkey: validMainnet.deskPubkey }),
    /pairwise-distinct/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, backupOracleUrls: ["http://oracle-b.example.com", "https://oracle-c.example.com"] }),
    /https:\/\//,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, fundingRate: 0 }),
    /fundingRate/,
  );
  // Testnet with seriesEnabled=true MUST still reject unspendable NUMS oracle placeholders
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        isMainnet: false,
        seriesEnabled: true,
        oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY,
      }),
    /NUMS placeholder/,
  );
  // Hot keeper keys must be distinct and never alias cold backup keys or other mainnet role keys (P3-1)
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        keeperAPubkey: validMainnet.backupAPubkey,
        keeperBPubkey: xOnlyHex(0x17),
      }),
    /cold L1 backup keys/,
  );
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        seriesEnabled: true,
      }),
    /KEEPER_A_PUBKEY and KEEPER_B_PUBKEY are required on Bitcoin mainnet/,
  );
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        seriesEnabled: true,
        keeperAPubkey: validMainnet.deskPubkey,
        keeperBPubkey: xOnlyHex(0x18),
      }),
    /pairwise-distinct/,
  );
  assert.doesNotThrow(() =>
    assertDeskStartupConfig({
      ...validMainnet,
      seriesEnabled: true,
      keeperAPubkey: xOnlyHex(0x17),
      keeperBPubkey: xOnlyHex(0x18),
    }),
  );
});

test("createAlertWebhook enforces HTTPS on remote hosts and deduplicates within cooldown", async () => {
  assert.throws(
    () => createAlertWebhook({ url: "http://alerts.example.com/hook" }),
    /https:\/\//,
  );

  let clock = 1_750_000_000;
  const sent: OperationalAlert[] = [];
  const webhook = createAlertWebhook({
    url: "https://alerts.example.com/hook",
    cooldownS: 300,
    now: () => clock,
    fetchFn: (async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as { alert: OperationalAlert };
      sent.push(payload.alert);
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });

  const sampleAlert: OperationalAlert = {
    id: "urgent_expiry:vault:aa:0",
    severity: "critical",
    kind: "urgent_expiry",
    source: "keeper",
    network: "bitcoin",
    message: "Expiring soon",
    occurredAt: clock,
  };
  assert.equal(await webhook.send(sampleAlert), true);
  assert.equal(await webhook.send(sampleAlert), false); // deduplicated within 300s
  clock += 301;
  assert.equal(await webhook.send({ ...sampleAlert, occurredAt: clock }), true);
  assert.equal(sent.length, 2);
});

test("3-oracle peer agreement converges honestly and halts on split-view equivocation", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-oracle-"));
  const diaSecret = privFromByte(0x30);
  const dia = localDiaFeed(diaSecret, () => 6_500_000n);
  const expiry = 1_806_048_000;
  let now = expiry + 95; // settled window

  const privA = privFromByte(0x21);
  const privB = privFromByte(0x22);
  const privC = privFromByte(0x23);
  const pkA = bytesToHex(schnorr.getPublicKey(privA));
  const pkB = bytesToHex(schnorr.getPublicKey(privB));
  const pkC = bytesToHex(schnorr.getPublicKey(privC));

  // Part 1: Honest 3-oracle quorum convergence
  const oracleA = await createOracleService({
    dataDir: path.join(tmpDir, "a"),
    oracleKey: privA,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleB = await createOracleService({
    dataDir: path.join(tmpDir, "b"),
    oracleKey: privB,
    diaKeys: [dia.key],
    peerOracles: [{ url: oracleA.url, pubkeyHex: pkA }],
    peerAdoptDelayS: 0,
    peerWaitS: 15,
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleC = await createOracleService({
    dataDir: path.join(tmpDir, "c"),
    oracleKey: privC,
    diaKeys: [dia.key],
    peerOracles: [
      { url: oracleA.url, pubkeyHex: pkA },
      { url: oracleB.url, pubkeyHex: pkB },
    ],
    peerAdoptDelayS: 10,
    peerWaitS: 45,
    finalizeEveryMs: 0,
    now: () => now,
  });

  try {
    const print1 = dia.sign(6_500_000n, expiry + 12, 100n, expiry + 3600);
    await oracleA.ingestIntent(print1);
    oracleA.finalizeDue();

    // A05: at expiry + 95 (+5s past grace), peerWaitS=15 (B) and peerWaitS=45 (C) MUST NOT sign yet
    await oracleB.syncPeerFixings([expiry]);
    await oracleC.syncPeerFixings([expiry]);
    assert.equal((await fetch(`${oracleB.url}/api/fixing?expiry=${expiry}`)).status, 425);
    assert.equal((await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`)).status, 425);

    // At expiry + 105 (60 + 30 + 15), B signs while C (peerWaitS=45) still waits
    now = expiry + 105;
    await oracleB.syncPeerFixings([expiry]);
    await oracleC.syncPeerFixings([expiry]);
    assert.equal((await fetch(`${oracleB.url}/api/fixing?expiry=${expiry}`)).status, 200);
    assert.equal((await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`)).status, 425);

    // At expiry + 135 (60 + 30 + 45), C signs and all 3 converge
    now = expiry + 135;
    await oracleC.syncPeerFixings([expiry]);

    const res = await fetchSeriesQuorumFixing(
      [oracleA.url, oracleB.url, oracleC.url],
      expiry,
      [pkA, pkB, pkC],
      { diaKeys: [dia.key] },
    );
    assert.ok(res.quorum !== null, "expected 2-of-3 quorum");
    assert.equal(res.quorum!.fixing.cents, 6_500_000n);
    assert.ok(res.fixings[0] && res.fixings[1] && res.fixings[2], "all 3 oracles should agree on exact print");
  } finally {
    await oracleC.close();
    await oracleB.close();
    await oracleA.close();
  }

  // Part 2: Compromised primary serves split prints (X to B, Y to C) -> C halts and raises alert
  const expirySplit = expiry + 300;
  now = expirySplit + 95;
  const printX = dia.sign(6_500_000n, expirySplit + 10, 201n, expirySplit + 3600);
  const printY = dia.sign(6_520_000n, expirySplit + 20, 202n, expirySplit + 3600);

  const mkPayload = (priv: Uint8Array, pkHex: string, sample: ReturnType<typeof dia.sign>, cents: bigint) => ({
    expiry: expirySplit,
    price: cents.toString(),
    time: sample.time,
    raw: sample.price.toString(),
    nonce: sample.nonce.toString(),
    intentExpiry: sample.intentExpiry,
    sig: bytesToHex(sample.sig),
    oracleSig: bytesToHex(schnorr.sign(btcUsdFixDigest({ expiry: BigInt(expirySplit), cents, time: BigInt(sample.time) }), priv)),
    oraclePk: pkHex,
  });

  const rogueServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/api/status")) {
      res.end(JSON.stringify({ fixings: [{ expiry: expirySplit, price: "6520000", time: printY.time }] }));
      return;
    }
    // Rogue primary serves Y to Follower C while honest B holds X!
    res.end(JSON.stringify(mkPayload(privA, pkA, printY, 6_520_000n)));
  });
  await new Promise<void>((r) => rogueServer.listen(0, "127.0.0.1", () => r()));
  const roguePort = (rogueServer.address() as { port: number }).port;
  const rogueUrl = `http://127.0.0.1:${roguePort}`;

  const honestB = await createOracleService({
    dataDir: path.join(tmpDir, "b-split"),
    oracleKey: privB,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  await honestB.ingestIntent(printX);
  honestB.finalizeDue();

  const alerts: EquivocationAlert[] = [];
  const followerC = await createOracleService({
    dataDir: path.join(tmpDir, "c-split"),
    oracleKey: privC,
    diaKeys: [dia.key],
    peerOracles: [
      { url: rogueUrl, pubkeyHex: pkA },
      { url: honestB.url, pubkeyHex: pkB },
    ],
    peerAdoptDelayS: 10,
    peerWaitS: 45,
    finalizeEveryMs: 0,
    onEquivocationAlert: (a) => alerts.push(a),
    now: () => now,
  });

  try {
    await followerC.syncPeerFixings([expirySplit]);
    assert.equal(alerts.length, 1, "expected equivocation alert on split view");
    assert.equal(alerts[0]!.expiry, expirySplit);
    const httpRes = await fetch(`${followerC.url}/api/fixing?expiry=${expirySplit}`);
    assert.equal(httpRes.status, 409, "follower C must refuse to sign and return HTTP 409");
  } finally {
    await followerC.close();
    const restarted = await createOracleService({
      dataDir: path.join(tmpDir, "c-split"), oracleKey: privC, diaKeys: [dia.key],
      finalizeEveryMs: 0, now: () => now,
    });
    try {
      assert.equal(restarted.finalizeDue(), 0);
      assert.equal((await fetch(`${restarted.url}/api/fixing?expiry=${expirySplit}`)).status, 409);
    } finally {
      await restarted.close();
    }
    await honestB.close();
    await new Promise<void>((r) => rogueServer.close(() => r()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("audit H2, M1 & L4: rogue primary cannot force non-canonical print, fixings survive > 30 days, and parseOracleFixing binds expiry", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-audit-h2-"));
  const dia = localDiaFeed(privFromByte(0x31), () => 6_500_000n);
  const expiry = 1_806_048_300;
  let now = expiry + 56;
  const [privA, privB, privC] = [privFromByte(0x41), privFromByte(0x42), privFromByte(0x43)];
  const [pkA, pkB, pkC] = [privA, privB, privC].map((k) => bytesToHex(schnorr.getPublicKey(k)));

  // Two genuine DIA prints inside [expiry, expiry+60]; canonical rule = EARLIEST (`time ASC, nonce ASC`).
  const early = dia.sign(6_400_000n, expiry + 5, 11n, expiry + 3600);
  const late = dia.sign(6_600_000n, expiry + 55, 12n, expiry + 3600);

  // Rogue primary A signs the NON-CANONICAL late print ($66,000) and hides `early`.
  const roguePayload = {
    expiry,
    price: "6600000",
    time: late.time,
    raw: late.price.toString(),
    nonce: late.nonce.toString(),
    intentExpiry: late.intentExpiry,
    sig: bytesToHex(late.sig),
    oracleSig: bytesToHex(
      schnorr.sign(btcUsdFixDigest({ expiry: BigInt(expiry), cents: 6_600_000n, time: BigInt(late.time) }), privA),
    ),
    oraclePk: pkA,
  };
  const rogue = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/api/status")) return res.end(JSON.stringify({ fixings: [{ expiry }] }));
    if (req.url?.startsWith("/api/samples")) return res.end(JSON.stringify({ expiry, samples: [] }));
    res.end(JSON.stringify(roguePayload));
  });
  await new Promise<void>((r) => rogue.listen(0, "127.0.0.1", () => r()));
  const rogueUrl = `http://127.0.0.1:${(rogue.address() as { port: number }).port}`;

  // L4: parseOracleFixing with expectedExpiry rejects a valid signature for a different expiry
  assert.ok(parseOracleFixing(roguePayload, pkA, [dia.key], expiry) !== null);
  assert.equal(parseOracleFixing(roguePayload, pkA, [dia.key], expiry + 300), null);

  const oracleC = await createOracleService({
    dataDir: path.join(tmpDir, "c"),
    oracleKey: privC,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleB = await createOracleService({
    dataDir: path.join(tmpDir, "b"),
    oracleKey: privB,
    diaKeys: [dia.key],
    peerOracles: [
      { url: rogueUrl, pubkeyHex: pkA },
      { url: oracleC.url, pubkeyHex: pkC },
    ],
    finalizeEveryMs: 0,
    now: () => now,
  });

  try {
    // Honest C observed BOTH early and late prints; honest B missed `early` locally and only saw `late`.
    await oracleC.ingestIntent(early);
    await oracleC.ingestIntent(late);
    await oracleB.ingestIntent(late);

    // Advance past settlement window; B gossips verified raw DIA prints from C, ignores rogue A's late choice,
    // and both B & C independently finalize on canonical `early` ($64,000)!
    now = expiry + 95;
    await oracleB.syncPeerFixings([expiry]);
    oracleC.finalizeDue();

    const q = await fetchSeriesQuorumFixing(
      [rogueUrl, oracleB.url, oracleC.url],
      expiry,
      [pkA, pkB, pkC],
      { diaKeys: [dia.key] },
    );
    assert.ok(q.quorum !== null, "honest B and C must form an independent quorum");
    assert.equal(q.quorum!.fixing.cents, 6_400_000n, "quorum must pick canonical earliest print, not rogue A's late print");
    assert.deepEqual([q.quorum!.oracleIdx1, q.quorum!.oracleIdx2], [1, 2]);

    // M1: Advance clock 30 days past expiry and prune -> signed fixing MUST still return HTTP 200!
    now = expiry + 30 * 86_400;
    oracleC.finalizeDue();
    const lateFetch = await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`);
    assert.equal(lateFetch.status, 200, "signed fixings must never be pruned after 7 days (M1)");
  } finally {
    await oracleB.close();
    await oracleC.close();
    await new Promise<void>((r) => rogue.close(() => r()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("SeriesRenewalKeeper separates vault and lane batches, falls back per-leg on failure, and alerts urgent expiries", async () => {
  const nowSec = 1_750_000_000;
  const series = bindSeries({
    operatorKey: schnorr.getPublicKey(privFromByte(0x01)),
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: 1_806_048_000n,
    genesisTxid: "11".repeat(32),
    oraclePk: schnorr.getPublicKey(privFromByte(0x04)),
    oracleBPk: schnorr.getPublicKey(privFromByte(0x05)),
    oracleCPk: schnorr.getPublicKey(privFromByte(0x06)),
    backupPkA: schnorr.getPublicKey(privFromByte(0x07)),
    backupPkB: schnorr.getPublicKey(privFromByte(0x08)),
    keeperPkA: schnorr.getPublicKey(privFromByte(0x0b)),
    keeperPkB: schnorr.getPublicKey(privFromByte(0x0c)),
  });

  const dummyTx = (pk: Uint8Array, amt: bigint) => {
    const t = new Transaction({ version: 3 });
    t.addInput({ txid: "00".repeat(32), index: 0 });
    t.addOutput({ script: pk, amount: amt });
    return t.unsignedTx;
  };

  const alerts: OperationalAlert[] = [];
  const alertWebhook = createAlertWebhook({
    url: "https://alerts.example.com/hook",
    now: () => nowSec,
    fetchFn: (async (_u, init) => {
      alerts.push((JSON.parse(String(init?.body)) as { alert: OperationalAlert }).alert);
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });

  const keeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    batchSize: 2,
    renewalWindowS: 3 * 86_400,
    urgentWindowS: 6 * 3_600,
    alertWebhook,
  });

  const poisonedTxid = "99".repeat(32);
  const candidates = [
    // Two vault coins (one healthy, one poisoned) in the same batch -> batch fails, per-leg rescues the healthy one!
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${"aa".repeat(32)}:0`,
      expiresAt: nowSec + 3_600, // urgent (< 6h)
      leg: {
        script: series.vaultScript,
        coin: { txid: "aa".repeat(32), vout: 0, value: 1_000_000n, prevTx: dummyTx(series.vaultPkScript, 1_000_000n) },
      },
    },
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${poisonedTxid}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.vaultScript,
        coin: { txid: poisonedTxid, vout: 0, value: 1_000_000n, prevTx: dummyTx(series.vaultPkScript, 1_000_000n) },
      },
    },
    // Separate mint lane coin -> submitted in its own lane batch with controlAsset intact
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "mint_lane" as const,
      outpointKey: `${"bb".repeat(32)}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.mintScript,
        coin: {
          txid: "bb".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyTx(series.mintPkScript, CARRIER_SATS),
          assets: [{ assetId: series.assetIds.controlAssetId, amount: 1n }],
        },
      },
    },
  ];

  const submittedBatches: number[] = [];
  const res = await keeper.runCycle({
    candidates,
    nowSec,
    submit: async ({ proofTx, deleteProofTx, signerSession, cosignerPubkeyHex }) => {
      // H1: per-batch SignerSession retains active cosigner key matching message cosigner pubkey
      assert.equal(bytesToHex(await signerSession.getPublicKey()), cosignerPubkeyHex);
      assert.equal(deleteProofTx.inputsLength, proofTx.inputsLength);
      // Proof input 0 is BIP-322 synthetic to_spend; real legs sit at 1..N
      const legCount = proofTx.inputsLength - 1;
      submittedBatches.push(legCount);
      for (let i = 1; i < proofTx.inputsLength; i++) {
        const txidHex = bytesToHex(proofTx.getInput(i).txid!).toLowerCase();
        if (txidHex === poisonedTxid) throw new Error("script_banned: simulated conviction on poisoned VTXO");
      }
      return { finalized: true, commitmentTxid: "cc".repeat(32) };
    },
  });

  assert.equal(res.vaultBatchesAttempted, 1);
  assert.equal(res.laneBatchesAttempted, 1);
  assert.equal(res.renewed, 2); // healthy vault + mint lane renewed; poisoned isolated!
  assert.equal(res.failed, 1);
  assert.equal(res.urgentAlerts, 1);
  assert.equal(res.convictionAlerts, 1); // conviction/ban error fires critical alert!
  assert.equal(alerts.length, 2); // 1 urgent expiry + 1 conviction alert
  assert.deepEqual(submittedBatches, [2, 1, 1, 1]); // vault batch(2) failed -> leg(1) ok + leg(1) fail -> lane batch(1) ok
  assert.equal(keeper.getStatus(`${poisonedTxid}:0`)?.failureCount, 1);
  assert.equal(keeper.getStatus(`${"aa".repeat(32)}:0`)?.lastCommitmentTxid, "cc".repeat(32));
  assert.ok((keeper.getStatus(`${poisonedTxid}:0`)?.nextRetryAt ?? 0) > nowSec);

  // H1: submitter returning without finalized receipt MUST NOT record success
  const unfinalizedKeeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    batchSize: 1,
  });
  const badRes = await unfinalizedKeeper.runCycle({
    candidates: [candidates[0]!],
    nowSec,
    submit: async () => ({ finalized: false, commitmentTxid: "" }) as never,
  });
  assert.equal(badRes.renewed, 0);
  assert.equal(badRes.failed, 1);
  assert.equal(unfinalizedKeeper.getStatus(candidates[0]!.outpointKey)?.lastSuccessAt, null);
});

test("review regressions A03, A04, A06 & A07: mainnet profile binding, duplicate-nonce oracle convergence & migration, strict post-finalization matching, and no retry after finalization", async () => {
  // A03: every NetworkProfile (including bitcoin mainnet) binds OptionVault with fallbackDelay > finalExitDelay >= exitDelay
  const keys = {
    writerPk: schnorr.getPublicKey(privFromByte(1)),
    holderPk: schnorr.getPublicKey(privFromByte(2)),
    oraclePk: schnorr.getPublicKey(privFromByte(3)),
    oracleBPk: schnorr.getPublicKey(privFromByte(4)),
    oracleCPk: schnorr.getPublicKey(privFromByte(5)),
    operatorKey: schnorr.getPublicKey(privFromByte(6)),
    backupPk: schnorr.getPublicKey(privFromByte(7)),
  };
  for (const id of ["bitcoin", "mutinynet", "regtest", "signet", "testnet"] as const) {
    const prof = networkProfile(id);
    assert.ok(prof.fallbackDelay > prof.finalExitDelay, `${id} fallbackDelay must exceed finalExitDelay`);
    assert.ok(prof.finalExitDelay >= prof.exitDelay, `${id} finalExitDelay must be >= exitDelay`);
    const opt = bindBilateralOption({
      ...keys,
      hrp: prof.hrp,
      exitDelay: prof.exitDelay,
      fallbackDelay: prof.fallbackDelay,
      finalExitDelay: prof.finalExitDelay,
      voidAfter: prof.voidAfter,
      kind: 0,
      side: 0,
      strike: 6_500_000n,
      limit: 0n,
      collateral: 10_000_000n,
      premium: 100_000n,
      expiry: 1_806_048_000n,
      deadline: 1_750_000_600n,
    });
    assert.ok(opt.vaultAddress.startsWith(prof.hrp));
  }

  // A04: duplicate (time, raw) prints with distinct nonces arriving in any order converge on lowest nonce;
  //      selectSeriesQuorumFixing & syncPeerFixings match on (expiry, cents, time) without false 409 halts
  const exp = 1_806_048_000;
  const dia = localDiaFeed(privFromByte(48), () => 6_500_000n);
  const signed = new Map([11n, 22n, 33n].map((n) => [n, dia.sign(6_500_000n, exp + 12, n, exp + 3600)]));
  const permutedFixings = ([[22n, 11n, 33n], [11n, 22n, 33n], [33n, 11n, 22n]] as const).map((nonces, i) => {
    const st = new OracleStore(":memory:");
    for (const nonce of nonces) {
      const p = signed.get(nonce)!;
      st.insertSample({
        time: p.time,
        raw: String(p.price),
        price: "6500000",
        nonce: String(p.nonce),
        intentExpiry: p.intentExpiry,
        sig: bytesToHex(p.sig),
      });
    }
    const chosen = st.chooseStrictSample(exp, 60)!;
    st.close();
    assert.equal(chosen.nonce, "11", "all insertion permutations must select lowest nonce 11");
    const oracleSig = bytesToHex(
      schnorr.sign(btcUsdFixDigest({ expiry: BigInt(exp), cents: 6_500_000n, time: BigInt(chosen.time) }), privFromByte(32 + i)),
    );
    return parseOracleFixing({ ...chosen, expiry: exp, oracleSig, oraclePk: xOnlyHex(32 + i) }, xOnlyHex(32 + i), [dia.key], exp)!;
  });
  const converged = selectSeriesQuorumFixing(permutedFixings, [xOnlyHex(32), xOnlyHex(33), xOnlyHex(34)]);
  assert.ok(converged !== null && converged.fixing.nonce === 11n);

  // Even when two verified fixings carry different valid DIA nonces for the same (expiry, cents, time),
  // selectSeriesQuorumFixing still assembles a valid contract quorum.
  const distinctNonceFixings = ([22n, 11n, 33n] as const).map((nonce, i) => {
    const p = signed.get(nonce)!;
    const oracleSig = bytesToHex(
      schnorr.sign(btcUsdFixDigest({ expiry: BigInt(exp), cents: 6_500_000n, time: BigInt(p.time) }), privFromByte(32 + i)),
    );
    return parseOracleFixing(
      {
        expiry: exp,
        time: p.time,
        raw: String(p.price),
        price: "6500000",
        nonce: String(p.nonce),
        intentExpiry: p.intentExpiry,
        sig: bytesToHex(p.sig),
        oracleSig,
        oraclePk: xOnlyHex(32 + i),
      },
      xOnlyHex(32 + i),
      [dia.key],
      exp,
    )!;
  });
  const sameTupleQuorum = selectSeriesQuorumFixing(distinctNonceFixings, [xOnlyHex(32), xOnlyHex(33), xOnlyHex(34)]);
  assert.ok(sameTupleQuorum !== null && sameTupleQuorum.fixing.nonce === 11n);

  // Legacy SQLite database with old `PRIMARY KEY (time, raw_key)` migrates cleanly on open
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-a04-migrate-"));
  try {
    const legacyDbPath = path.join(tmpDir, "legacy.sqlite");
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE samples (
        time INTEGER NOT NULL,
        raw_key TEXT NOT NULL,
        price TEXT NOT NULL,
        raw TEXT,
        nonce TEXT,
        intent_expiry INTEGER,
        sig TEXT,
        PRIMARY KEY (time, raw_key)
      );
    `);
    const p22 = signed.get(22n)!;
    rawDb.prepare(`INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      p22.time, String(p22.price), "6500000", String(p22.price), "22", p22.intentExpiry, bytesToHex(p22.sig),
    );
    rawDb.close();

    const migrated = new OracleStore(legacyDbPath);
    const p11 = signed.get(11n)!;
    assert.equal(
      migrated.insertSample({
        time: p11.time,
        raw: String(p11.price),
        price: "6500000",
        nonce: "11",
        intentExpiry: p11.intentExpiry,
        sig: bytesToHex(p11.sig),
      }),
      true,
      "migrated DB must accept distinct nonce for existing (time, raw_key)",
    );
    assert.equal(migrated.chooseStrictSample(exp, 60)?.nonce, "11");
    migrated.close();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // A06 & A07: createArkadeRenewalSubmitter enforces 1-to-1 commitment/asset/expiry verification and
  //            NEVER throws into re-registration retries once Batch.join has finalized
  const nowSec = 1_750_000_000;
  const series = bindSeries({
    operatorKey: schnorr.getPublicKey(privFromByte(0x01)),
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: BigInt(exp),
    genesisTxid: "11".repeat(32),
    oraclePk: schnorr.getPublicKey(privFromByte(0x04)),
    oracleBPk: schnorr.getPublicKey(privFromByte(0x05)),
    oracleCPk: schnorr.getPublicKey(privFromByte(0x06)),
    backupPkA: schnorr.getPublicKey(privFromByte(0x07)),
    backupPkB: schnorr.getPublicKey(privFromByte(0x08)),
    keeperPkA: schnorr.getPublicKey(privFromByte(0x0b)),
    keeperPkB: schnorr.getPublicKey(privFromByte(0x0c)),
  });
  const dummyTx = (pk: Uint8Array, amt: bigint) => {
    const t = new Transaction({ version: 3 });
    t.addInput({ txid: "00".repeat(32), index: 0 });
    t.addOutput({ script: pk, amount: amt });
    return t.unsignedTx;
  };
  const vaultCandidates = [
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${"aa".repeat(32)}:0`,
      expiresAt: nowSec + 3_600,
      leg: {
        script: series.vaultScript,
        coin: { txid: "aa".repeat(32), vout: 0, value: 1_000_000n, prevTx: dummyTx(series.vaultPkScript, 1_000_000n) },
      },
    },
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${"99".repeat(32)}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.vaultScript,
        coin: { txid: "99".repeat(32), vout: 0, value: 1_000_000n, prevTx: dummyTx(series.vaultPkScript, 1_000_000n) },
      },
    },
  ];

  const origJoin = Batch.join;
  const commitTxid = "cc".repeat(32);
  let regAttempts = 0;
  let mockVtxos: unknown[] = [];
  const arkProvider = {
    getEventStream: async function* () {},
    registerIntent: async () => {
      regAttempts += 1;
      return "intent-1";
    },
    deleteIntent: async () => {},
  };
  const submitter = createArkadeRenewalSubmitter({
    arkProvider: arkProvider as never,
    indexer: { getVtxos: async () => ({ vtxos: mockVtxos }) } as never,
  });

  try {
    (Batch as unknown as { join: unknown }).join = async () => commitTxid;

    // A06: single unrelated VTXO (wrong commitment, shorter expiry) MUST NOT satisfy 2 equal-value legs
    mockVtxos = [
      {
        txid: "dd".repeat(32),
        vout: 0,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxids: ["ee".repeat(32)],
        virtualStatus: { batchExpiry: nowSec + 30 },
      },
    ];
    let receiptA06: RenewalRoundReceipt | undefined;
    regAttempts = 0;
    const resA06 = await new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    }).runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        receiptA06 = await submitter(req);
        return receiptA06;
      },
    });
    assert.equal(regAttempts, 1, "must never retry after confirmed BatchFinalized");
    assert.equal(resA06.renewed, 2);
    assert.equal(resA06.failed, 0);
    assert.equal(receiptA06?.verificationPending, true);
    assert.equal(receiptA06?.verifiedNewOutpoints, undefined);

    // A07: lagged empty indexer page returns finalized=true + verificationPending=true with only 1 registration
    mockVtxos = [];
    regAttempts = 0;
    let receiptA07: RenewalRoundReceipt | undefined;
    const keeperA07 = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    });
    const resA07 = await keeperA07.runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        receiptA07 = await submitter(req);
        return receiptA07;
      },
    });
    assert.equal(regAttempts, 1, "lagged indexer must not trigger per-leg re-registrations");
    assert.equal(resA07.renewed, 2);
    assert.equal(resA07.failed, 0);
    assert.equal(receiptA07?.verificationPending, true);
    assert.equal(keeperA07.getStatus(vaultCandidates[0]!.outpointKey)?.lastCommitmentTxid, commitTxid);

    // Happy path: two distinct VTXOs matching commitmentTxIds, script, value, empty assets, and newer expiry verify cleanly
    mockVtxos = [
      {
        txid: "d1".repeat(32),
        vout: 0,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxIds: [commitTxid],
        expiresAt: new Date((nowSec + 7 * 86_400) * 1000),
      },
      {
        txid: "d2".repeat(32),
        vout: 1,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxIds: [commitTxid],
        expiresAt: new Date((nowSec + 7 * 86_400) * 1000),
      },
    ];
    let receiptOk: RenewalRoundReceipt | undefined;
    await new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    }).runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        receiptOk = await submitter(req);
        return receiptOk;
      },
    });
    assert.equal(receiptOk?.verificationPending, undefined);
    assert.deepEqual(receiptOk?.verifiedNewOutpoints, [`${"d1".repeat(32)}:0`, `${"d2".repeat(32)}:1`]);

    // Phase-3 P3-2: fail closed before registerIntent when Operator enforces positive renewal fees,
    //               and succeed when keeper supplies a trailing pure-Bitcoin fee VTXO via feeProvider
    const feePolicyProvider = {
      getInfo: async () => ({
        fees: {
          intentFee: { offchainInput: "1000.0" },
        },
      }),
      getEventStream: async function* () {},
      registerIntent: async () => {
        regAttempts += 1;
        return "intent-fee-1";
      },
      deleteIntent: async () => {},
    };
    const feeSubmitter = createArkadeRenewalSubmitter({
      arkProvider: feePolicyProvider as never,
    });

    // Without feeProvider, 0-fee proof is rejected BEFORE registerIntent is ever called
    regAttempts = 0;
    const unpaidKeeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 1,
    });
    const unpaidRes = await unpaidKeeper.runCycle({
      candidates: [vaultCandidates[0]!],
      nowSec,
      submit: feeSubmitter,
    });
    assert.equal(regAttempts, 0, "must fail closed before calling registerIntent when intentFee > 0");
    assert.equal(unpaidRes.renewed, 0);
    assert.equal(unpaidRes.failed, 1);
    assert.match(
      unpaidKeeper.getStatus(vaultCandidates[0]!.outpointKey)?.lastError ?? "",
      /below operator required intent fee \(1000 sats\)/,
    );

    // With feeProvider supplying a trailing DefaultVtxo coin paying exact 2_000 sats (1 vault + 1 fee input),
    // fee estimation, Proof.fee, and submitter all succeed cleanly
    const feeSigner = SingleKey.fromHex(bytesToHex(privFromByte(0x2a)));
    const feeVtxo = new DefaultVtxo.Script({
      pubKey: await feeSigner.xOnlyPublicKey(),
      serverPubKey: schnorr.getPublicKey(privFromByte(0x01)),
      csvTimelock: { type: "seconds", value: 2_048n },
    });
    const feeChangeAddr = feeVtxo.address("tark", schnorr.getPublicKey(privFromByte(0x01))).encode();
    const feeCoin = {
      txid: "f1".repeat(32),
      vout: 0,
      value: 10_000n,
      tapLeafScript: feeVtxo.forfeit(),
      tapTree: feeVtxo.encode(),
      prevTx: dummyTx(feeVtxo.pkScript, 10_000n),
    };
    const estWithFeeCoin = estimateReboardIntentFee({
      intentFee: { offchainInput: "1000.0" },
      candidates: [vaultCandidates[0]!],
      feeFunding: { coin: feeCoin, feeSats: 2_000n, changeAddress: feeChangeAddr },
    });
    assert.equal(estWithFeeCoin, 2_000n);

    regAttempts = 0;
    let observedProofFee = -1;
    const paidKeeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 1,
      feeProvider: () => ({
        coin: feeCoin,
        feeSats: estWithFeeCoin,
        changeAddress: feeChangeAddr,
        signer: feeSigner,
      }),
    });
    const paidRes = await paidKeeper.runCycle({
      candidates: [vaultCandidates[0]!],
      nowSec,
      submit: async (req) => {
        observedProofFee = Proof.fee(req.proofTx);
        return feeSubmitter(req);
      },
    });
    assert.equal(observedProofFee, 2_000);
    assert.equal(regAttempts, 1);
    assert.equal(paidRes.renewed, 1);
    assert.equal(paidRes.failed, 0);
  } finally {
    (Batch as unknown as { join: unknown }).join = origJoin;
  }
});
