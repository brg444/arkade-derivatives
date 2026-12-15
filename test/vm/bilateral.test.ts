import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { CSVMultisigTapscript, EmulatorPacket, Extension, networks } from "@arkade-os/sdk";
import { version } from "@arkade-os/vm";
import {
  bindBilateralOption,
  buildPlannedCovenantTx,
  bytesToHex,
  planOptionClose,
  signOptionClose,
} from "@arkade-os/derivatives-sdk";
import { decodeWitness } from "@arkade-os/derivatives-sdk/programs";

import {
  buildV3Tx,
  execContractLeaf,
  loadDiaSamples,
  p2trScript,
  privKeyFromByte,
  scriptNumHex,
  signFix,
  TEST_FALLBACK_DELAY,
  TEST_FINAL_EXIT_DELAY,
  TEST_OPERATOR_EXIT_DELAY,
  txidFromTag,
  withHighS,
  xOnlyPub,
} from "./helpers.js";

const [recordedDiaPrimary, recordedDia1] = loadDiaSamples();

function auditModelHolderPayoff(
  kind: number,
  st: bigint,
  strike: bigint,
  limit: bigint,
  col: bigint,
): { payoff: bigint; maxIntermediate: bigint } {
  let maxIntermediate = 0n;
  const mulDiv = (a: bigint, b: bigint, c: bigint): bigint => {
    const prod = a * b;
    const abs = prod < 0n ? -prod : prod;
    if (abs > maxIntermediate) maxIntermediate = abs;
    return prod / c;
  };
  let ph = 0n;
  switch (kind) {
    case 1:
      if (st < strike) ph = mulDiv(col, strike - st, st);
      break;
    case 2:
      if (st <= limit) ph = col;
      else if (st < strike) ph = mulDiv(col, strike - st, strike - limit);
      break;
    case 3:
      if (st >= limit) ph = col;
      else if (st > strike) ph = mulDiv(col, st - strike, limit - strike);
      break;
    case 4:
      if (st <= limit) ph = col;
      else if (st < strike) {
        const n = mulDiv(col, limit, strike - limit);
        ph = mulDiv(n, strike - st, st);
      }
      break;
    case 5:
      if (st > strike) {
        const capP = st > limit ? limit : st;
        const n = mulDiv(col, limit, limit - strike);
        ph = mulDiv(n, capP - strike, st);
      }
      break;
    case 6:
      if (st < strike) ph = mulDiv(col, strike - st, st);
      else if (st > limit) ph = mulDiv(col, st - limit, st);
      break;
    default:
      throw new Error(`unexpected kind ${kind}`);
  }
  if (ph > col) ph = col;
  return { payoff: ph, maxIntermediate };
}

describe("Bilateral OptionVault and OptionIntent (@arkade-os/vm)", () => {
  test("embeds emulator v0.2.2 in @arkade-os/vm", async () => {
    assert.equal(await version(), "v0.2.2");
  });

  const opPriv = privKeyFromByte(1);
  const writerPriv = privKeyFromByte(2);
  const holderPriv = privKeyFromByte(3);
  const oracleAPriv = privKeyFromByte(4);
  const oracleBPriv = privKeyFromByte(5);
  const oracleCPriv = privKeyFromByte(6);
  const backupPriv = privKeyFromByte(7);
  const payoutPriv = privKeyFromByte(8);

  const opPub = xOnlyPub(opPriv);
  const writerPub = xOnlyPub(writerPriv);
  const holderPub = xOnlyPub(holderPriv);
  const oracleAPub = xOnlyPub(oracleAPriv);
  const oracleBPub = xOnlyPub(oracleBPriv);
  const oracleCPub = xOnlyPub(oracleCPriv);
  const backupPub = xOnlyPub(backupPriv);
  const payoutScript = p2trScript(xOnlyPub(payoutPriv));
  const writerScript = p2trScript(writerPub);
  const holderScript = p2trScript(holderPub);

  const collateral = 100_000n;
  const premium = 48_000n;
  const payout = 52_000n;
  const voidAfter = 604_800n;

  const cases = [
    {
      name: "secondary_signer",
      observation: recordedDia1,
      kind: 0 as const,
      strike: 2_500_000n,
      limit: 0n,
      wantHolder: (100_000n * (5_872_826n - 2_500_000n)) / 5_872_826n,
    },
    {
      name: "kind0_uncapped_call_itm",
      observation: recordedDiaPrimary,
      kind: 0 as const,
      strike: 2_500_000n,
      limit: 0n,
      wantHolder: 52_785n,
    },
    {
      name: "kind1_inverse_put_itm",
      observation: recordedDiaPrimary,
      kind: 1 as const,
      strike: 7_000_000n,
      limit: 0n,
      wantHolder: 32_199n,
    },
    {
      name: "kind7_capped_call_above_cap",
      observation: recordedDiaPrimary,
      kind: 7 as const,
      strike: 2_500_000n,
      limit: 4_500_000n,
      wantHolder: 37_771n,
    },
  ];

  for (const tc of cases) {
    test(`settle, DIA backup, void refund, and intent lifecycle (${tc.name})`, async () => {
      const dia = tc.observation;
      const deadline = BigInt(dia.expiry - 3600);
      const bound = bindBilateralOption({
        operatorKey: opPub,
        side: 1,
        kind: tc.kind,
        strike: tc.strike,
        limit: tc.limit,
        collateral,
        premium,
        fundingMode: 1,
        payoutPkScript: payoutScript,
        payoutAmount: payout,
        expiry: BigInt(dia.expiry),
        deadline,
        exitDelay: TEST_OPERATOR_EXIT_DELAY,
        voidAfter,
        fallbackDelay: TEST_FALLBACK_DELAY,
        finalExitDelay: TEST_FINAL_EXIT_DELAY,
        writerPk: writerPub,
        writerPayoutKey: writerPub,
        holderPk: holderPub,
        holderPayoutKey: holderPub,
        oraclePk: oracleAPub,
        oracleBPk: oracleBPub,
        oracleCPk: oracleCPub,
        backupPk: backupPub,
      });

      // 1a. Primary DIA settle + high-S reject + premature clock reject
      const sigA = signFix(oracleAPriv, BigInt(dia.expiry), BigInt(dia.cents), BigInt(dia.sampleTime));
      const witPrimary = [
        bytesToHex(sigA),
        dia.sigHex,
        scriptNumHex(BigInt(dia.diaKey)),
        scriptNumHex(BigInt(dia.intentExpiry)),
        scriptNumHex(BigInt(dia.nonce)),
        scriptNumHex(BigInt(dia.sampleTime)),
        scriptNumHex(BigInt(dia.rawPrice)),
      ];
      const settleTx = buildV3Tx({
        inputs: [{ txid: txidFromTag(10), index: 0 }],
        outputs: [
          { amount: tc.wantHolder, script: holderScript },
          { amount: collateral - tc.wantHolder, script: writerScript },
        ],
      });
      const prev = [{ amount: collateral, script: bound.vaultPkScript }];

      const okSettle = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settle",
        tx: settleTx,
        inputIndex: 0,
        prevouts: prev,
        stack: witPrimary,
        clockUnix: dia.expiry + 65,
      });
      assert.equal(okSettle.valid, true, `OptionVault.settle failed: ${okSettle.error}`);

      const highSRes = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settle",
        tx: settleTx,
        inputIndex: 0,
        prevouts: prev,
        stack: withHighS(witPrimary, 1),
        clockUnix: dia.expiry + 65,
      });
      assert.equal(highSRes.valid, false, "accepted high-S DIA signature");

      const earlySettle = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settle",
        tx: settleTx,
        inputIndex: 0,
        prevouts: prev,
        stack: witPrimary,
        clockUnix: dia.expiry + 59,
      });
      assert.equal(earlySettle.valid, false, "expected settle before expiry+60 to fail");

      // 1b. Tier-1 DIA backup settle (+6h)
      const sigB = signFix(oracleBPriv, BigInt(dia.expiry), BigInt(dia.cents), BigInt(dia.sampleTime));
      const witBackup = [
        bytesToHex(sigB),
        scriptNumHex(0n),
        dia.sigHex,
        scriptNumHex(BigInt(dia.diaKey)),
        scriptNumHex(BigInt(dia.intentExpiry)),
        scriptNumHex(BigInt(dia.nonce)),
        scriptNumHex(BigInt(dia.sampleTime)),
        scriptNumHex(BigInt(dia.rawPrice)),
      ];
      const earlyBackup = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settleDiaBackup",
        tx: settleTx,
        inputIndex: 0,
        prevouts: prev,
        stack: witBackup,
        clockUnix: dia.expiry + 21_599,
      });
      assert.equal(earlyBackup.valid, false, "expected settleDiaBackup before +6h to fail");

      const okBackup = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settleDiaBackup",
        tx: settleTx,
        inputIndex: 0,
        prevouts: prev,
        stack: witBackup,
        clockUnix: dia.expiry + 21_600,
      });
      assert.equal(okBackup.valid, true, `OptionVault.settleDiaBackup failed: ${okBackup.error}`);

      // 1c. Permissionless void refund after expiry + 7d
      const refundTx = buildV3Tx({
        inputs: [{ txid: txidFromTag(10), index: 0 }],
        outputs: [
          { amount: premium, script: holderScript },
          { amount: collateral - premium, script: writerScript },
        ],
      });
      const earlyRefund = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "refund",
        tx: refundTx,
        inputIndex: 0,
        prevouts: prev,
        clockUnix: dia.expiry + Number(voidAfter) - 1,
      });
      assert.equal(earlyRefund.valid, false, "expected refund before voidAfter to fail");

      const okRefund = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "refund",
        tx: refundTx,
        inputIndex: 0,
        prevouts: prev,
        clockUnix: dia.expiry + Number(voidAfter),
      });
      assert.equal(okRefund.valid, true, `OptionVault.refund failed: ${okRefund.error}`);

      // 1d. OptionIntent collateral-funded advance finalize + cancel
      const fillTx = buildV3Tx({
        inputs: [
          { txid: txidFromTag(12), index: 0 },
          { txid: txidFromTag(13), index: 0 },
        ],
        outputs: [
          { amount: payout, script: payoutScript },
          { amount: collateral, script: bound.vaultPkScript },
        ],
      });
      const fillPrev = [
        { amount: collateral, script: bound.intentPkScript },
        { amount: payout, script: writerScript },
      ];
      const okFill = await execContractLeaf({
        contract: bound.intentScript,
        fnName: "finalize",
        tx: fillTx,
        inputIndex: 0,
        prevouts: fillPrev,
        clockUnix: Number(deadline) - 10,
      });
      assert.equal(okFill.valid, true, `OptionIntent.finalize failed: ${okFill.error}`);

      const cancelTx = buildV3Tx({
        inputs: [{ txid: txidFromTag(12), index: 0 }],
        outputs: [{ amount: collateral, script: holderScript }],
      });
      const okCancel = await execContractLeaf({
        contract: bound.intentScript,
        fnName: "cancel",
        tx: cancelTx,
        inputIndex: 0,
        prevouts: [{ amount: collateral, script: bound.intentPkScript }],
        clockUnix: Number(deadline),
      });
      assert.equal(okCancel.valid, true, `OptionIntent.cancel failed: ${okCancel.error}`);
    });
  }

  test("OptionVault.close verifies 2-of-2 SDK signatures and packet(33) deadline", async () => {
    const closeDeadline = 2_000_000_000n;
    const bound = bindBilateralOption({
      operatorKey: opPub,
      side: 1,
      kind: 7,
      strike: 2_400_000n,
      limit: 8_000_000n,
      collateral: 5_000_000n,
      premium: 3_000_000n,
      fundingMode: 1,
      payoutPkScript: payoutScript,
      payoutAmount: 2_000_000n,
      expiry: 1_806_048_000n,
      deadline: 1_750_000_600n,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
      writerPk: writerPub,
      writerPayoutKey: writerPub,
      holderPk: holderPub,
      holderPayoutKey: holderPub,
      oraclePk: oracleAPub,
      oracleBPk: oracleBPub,
      oracleCPk: oracleCPub,
      backupPk: backupPub,
    });
    const cp = CSVMultisigTapscript.encode({
      timelock: { type: "seconds", value: TEST_OPERATOR_EXIT_DELAY },
      pubkeys: [opPub],
    });
    const prevTx = buildV3Tx({
      inputs: [{ txid: txidFromTag(90), index: 0 }],
      outputs: [{ amount: 5_000_000n, script: bound.vaultPkScript }],
    });
    const vaultCoin = { txid: prevTx.id, vout: 0, value: 5_000_000n, prevTx: prevTx.unsignedTx };
    const closeOuts = [
      { script: holderScript, amount: 2_000_000n },
      { script: writerScript, amount: 3_000_000n },
    ];
    const wSign = await signOptionClose({
      vault: { script: bound.vaultScript, coin: vaultCoin },
      outputs: closeOuts,
      closeDeadline,
      signer: writerPriv,
      checkpoint: cp,
      network: networks.mutinynet,
    });
    const hSign = await signOptionClose({
      vault: { script: bound.vaultScript, coin: vaultCoin },
      outputs: closeOuts,
      closeDeadline,
      signer: holderPriv,
      checkpoint: cp,
      network: networks.mutinynet,
    });
    const closed = await buildPlannedCovenantTx(
      planOptionClose({
        vault: { script: bound.vaultScript, coin: vaultCoin },
        outputs: closeOuts,
        writerSig: wSign.signature,
        holderSig: hSign.signature,
        closeDeadline,
      }),
      { checkpoint: cp, network: networks.mutinynet },
    );

    // Extract the witness placed inside EmulatorPacket and execute arkTx directly in the VM.
    let witnessHex: string[] = [];
    for (let i = 0; i < closed.arkTx.outputsLength; i += 1) {
      const scr = closed.arkTx.getOutput(i).script;
      if (scr && Extension.isExtension(scr)) {
        for (const pkt of Extension.fromBytes(scr).getPackets()) {
          if (pkt instanceof EmulatorPacket && pkt.entries[0]?.witness) {
            const decoded = decodeWitness(pkt.entries[0].witness);
            assert.ok(decoded, "expected decodable EmulatorPacket witness");
            witnessHex = decoded.map(bytesToHex);
          }
        }
      }
    }
    const utxo = closed.arkTx.getInput(0).witnessUtxo!;
    const okClose = await execContractLeaf({
      contract: bound.vaultScript,
      fnName: "close",
      tx: closed.arkTx,
      inputIndex: 0,
      prevouts: [{ amount: utxo.amount, script: utxo.script }],
      stack: witnessHex,
      clockUnix: Number(closeDeadline) - 60,
    });
    assert.equal(okClose.valid, true, `OptionVault.close failed: ${okClose.error}`);

    const expiredClose = await execContractLeaf({
      contract: bound.vaultScript,
      fnName: "close",
      tx: closed.arkTx,
      inputIndex: 0,
      prevouts: [{ amount: utxo.amount, script: utxo.script }],
      stack: witnessHex,
      clockUnix: Number(closeDeadline),
    });
    assert.equal(expiredClose.valid, false, "expected expired OptionVault.close to fail");
  });

  test("Audit regression: bilateral kinds 1-6 extreme boundaries stay below 2^63 and match exact model", async () => {
    const dia = recordedDiaPrimary;
    const st = BigInt(dia.cents);
    const qmax = 1_000_000_000n;
    const pmax = 1_000_000_000n;

    const extremeCases = [
      { name: "k4_strike_minus_limit_2", kind: 4 as const, strike: st + 1n, limit: st - 1n, col: qmax },
      { name: "k4_limit_1_strike_pmax", kind: 4 as const, strike: pmax, limit: 1n, col: qmax },
      { name: "k4_strike_eq_st", kind: 4 as const, strike: st, limit: st - 1n, col: qmax },
      { name: "k5_limit_minus_strike_1", kind: 5 as const, strike: st - 1n, limit: st, col: qmax },
      { name: "k5_limit_pmax", kind: 5 as const, strike: st - 1n, limit: pmax, col: qmax },
      { name: "k2_spread_2", kind: 2 as const, strike: st + 1n, limit: st - 1n, col: qmax },
      { name: "k3_spread_2", kind: 3 as const, strike: st - 1n, limit: st + 1n, col: qmax },
      { name: "k6_straddle_at_st", kind: 6 as const, strike: st, limit: st, col: qmax },
      { name: "k1_deep_itm", kind: 1 as const, strike: pmax, limit: 0n, col: qmax },
    ];

    const sigA = signFix(oracleAPriv, BigInt(dia.expiry), st, BigInt(dia.sampleTime));
    const wit = [
      bytesToHex(sigA),
      dia.sigHex,
      scriptNumHex(BigInt(dia.diaKey)),
      scriptNumHex(BigInt(dia.intentExpiry)),
      scriptNumHex(BigInt(dia.nonce)),
      scriptNumHex(BigInt(dia.sampleTime)),
      scriptNumHex(BigInt(dia.rawPrice)),
    ];

    let globalMaxIntermediate = 0n;
    for (const tc of extremeCases) {
      const { payoff: ph, maxIntermediate } = auditModelHolderPayoff(tc.kind, st, tc.strike, tc.limit, tc.col);
      if (maxIntermediate > globalMaxIntermediate) globalMaxIntermediate = maxIntermediate;

      const bound = bindBilateralOption({
        operatorKey: opPub,
        side: 1,
        kind: tc.kind,
        strike: tc.strike,
        limit: tc.limit,
        collateral: tc.col,
        premium: 1_000n,
        expiry: BigInt(dia.expiry),
        deadline: BigInt(dia.expiry - 3600),
        exitDelay: TEST_OPERATOR_EXIT_DELAY,
        voidAfter,
        fallbackDelay: TEST_FALLBACK_DELAY,
        finalExitDelay: TEST_FINAL_EXIT_DELAY,
        writerPk: writerPub,
        writerPayoutKey: writerPub,
        holderPk: holderPub,
        holderPayoutKey: holderPub,
        oraclePk: oracleAPub,
        oracleBPk: oracleBPub,
        oracleCPk: oracleCPub,
        backupPk: backupPub,
      });

      const w = tc.col - ph;
      const outputs =
        ph <= 330n
          ? [{ amount: tc.col, script: writerScript }]
          : w <= 330n
            ? [{ amount: tc.col, script: holderScript }]
            : [
                { amount: ph, script: holderScript },
                { amount: w, script: writerScript },
              ];
      const tx = buildV3Tx({ inputs: [{ txid: txidFromTag(10), index: 0 }], outputs });
      const prev = [{ amount: tc.col, script: bound.vaultPkScript }];

      const ok = await execContractLeaf({
        contract: bound.vaultScript,
        fnName: "settle",
        tx,
        inputIndex: 0,
        prevouts: prev,
        stack: wit,
        clockUnix: dia.expiry + 65,
      });
      assert.equal(ok.valid, true, `${tc.name} settle failed: ${ok.error}`);

      if (ph > 330n && w > 330n) {
        const badTx = buildV3Tx({
          inputs: [{ txid: txidFromTag(10), index: 0 }],
          outputs: [
            { amount: ph + 1n, script: holderScript },
            { amount: w - 1n, script: writerScript },
          ],
        });
        const bad = await execContractLeaf({
          contract: bound.vaultScript,
          fnName: "settle",
          tx: badTx,
          inputIndex: 0,
          prevouts: prev,
          stack: wit,
          clockUnix: dia.expiry + 65,
        });
        assert.equal(bad.valid, false, `${tc.name}: holder over-claim by 1 sat accepted`);
      }
    }
    assert.equal(globalMaxIntermediate < 1n << 63n, true, "intermediate exceeds int64");
  });

  test("Audit regression L3: OptionIntent Side 1 rejects sub-dust overpay (200 sats)", async () => {
    const deadline = 1_750_000_600n;
    const bound = bindBilateralOption({
      operatorKey: opPub,
      side: 1,
      kind: 7,
      strike: 2_500_000n,
      limit: 4_500_000n,
      collateral,
      premium,
      fundingMode: 1,
      payoutPkScript: payoutScript,
      payoutAmount: payout,
      expiry: 1_806_048_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
      writerPk: writerPub,
      writerPayoutKey: writerPub,
      holderPk: holderPub,
      holderPayoutKey: holderPub,
      oraclePk: oracleAPub,
      oracleBPk: oracleBPub,
      oracleCPk: oracleCPub,
      backupPk: backupPub,
    });

    const tx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(60), index: 0 },
        { txid: txidFromTag(61), index: 0 },
      ],
      outputs: [
        { amount: payout, script: payoutScript },
        { amount: collateral, script: bound.vaultPkScript },
        { amount: 200n, script: writerScript },
      ],
    });
    const prev = [
      { amount: collateral + 200n, script: bound.intentPkScript },
      { amount: payout, script: writerScript },
    ];
    const res = await execContractLeaf({
      contract: bound.intentScript,
      fnName: "finalize",
      tx,
      inputIndex: 0,
      prevouts: prev,
      clockUnix: Number(deadline) - 10,
    });
    assert.equal(res.valid, false, "expected OptionIntent.finalize to reject 200-sat sub-dust overpay (L3)");
  });
});
