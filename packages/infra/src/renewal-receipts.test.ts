import assert from "node:assert/strict";
import test from "node:test";

import { bindSeries, bytesToHex } from "@arkade-os/derivatives-sdk";
import { Batch, DefaultVtxo, Proof, SingleKey, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  createArkadeRenewalSubmitter,
  estimateReboardIntentFee,
  SeriesRenewalKeeper,
  type RenewalRoundReceipt,
} from "./index.js";
import { privFromByte } from "./test-fixtures.js";

test("finalized renewals reconcile commitments and holdings without registering twice", async () => {
  const exp = 1_806_048_000;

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
        coin: {
          txid: "aa".repeat(32),
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyTx(series.vaultPkScript, 1_000_000n),
        },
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
        coin: {
          txid: "99".repeat(32),
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyTx(series.vaultPkScript, 1_000_000n),
        },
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
