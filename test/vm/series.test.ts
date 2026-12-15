import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { asset, CSVMultisigTapscript, EmulatorPacket, Extension, networks } from "@arkade-os/sdk";
import {
  bindOrderIntent,
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesGenesisVault,
  bindSeriesOpenIntent,
  bytesToHex,
  hexToBytes,
  signSeriesGenesisBind,
} from "@arkade-os/derivatives-sdk";
import { assetIdArg, exitSequence } from "@arkade-os/derivatives-sdk/hex";
import { compileDerivativeScript, decodeWitness } from "@arkade-os/derivatives-sdk/programs";

import {
  buildV3Tx,
  execContractLeaf,
  genesisTxidFromTag,
  loadDiaSamples,
  makeAssetId,
  makeExtensionOutput,
  p2trScript,
  privKeyFromByte,
  type RecordedDiaSample,
  scriptNumHex,
  signFix,
  TEST_EMERGENCY_DELAY,
  TEST_OPERATOR_EXIT_DELAY,
  txidFromTag,
  withHighS,
  xOnlyPub,
} from "./helpers.js";

const [recordedDiaPrimary, recordedDia1] = loadDiaSamples();

describe("SeriesVault, SeriesMint, SeriesOpenIntent, and SeriesExitIntent (@arkade-os/vm)", () => {
  const opPub = xOnlyPub(privKeyFromByte(11));
  const oracleAPriv = privKeyFromByte(12);
  const oracleBPriv = privKeyFromByte(13);
  const oracleCPriv = privKeyFromByte(14);
  const backupAPub = xOnlyPub(privKeyFromByte(15));
  const backupBPub = xOnlyPub(privKeyFromByte(16));
  const keeperAPub = xOnlyPub(privKeyFromByte(19));
  const keeperBPub = xOnlyPub(privKeyFromByte(20));
  const userPub = xOnlyPub(privKeyFromByte(17));
  const mmPub = xOnlyPub(privKeyFromByte(18));

  const oracleAPub = xOnlyPub(oracleAPriv);
  const oracleBPub = xOnlyPub(oracleBPriv);
  const oracleCPub = xOnlyPub(oracleCPriv);
  const userScript = p2trScript(userPub);
  const mmScript = p2trScript(mmPub);

  const genesisTxid = genesisTxidFromTag(0xaa);
  const ctrlAsset = makeAssetId(0xaa, 0);
  const longAsset = makeAssetId(0xaa, 1);
  const shortAsset = makeAssetId(0xaa, 2);
  const usdAsset = makeAssetId(0xbb, 0);

  const carrier = 330n;

  function bindTestSeries(kind: 0 | 1, strike1: bigint, strike2: bigint, expiry: bigint) {
    return bindSeries({
      operatorKey: opPub,
      kind,
      strike1,
      strike2,
      expiry,
      genesisTxid,
      oraclePk: oracleAPub,
      oracleBPk: oracleBPub,
      oracleCPk: oracleCPub,
      backupPkA: backupAPub,
      backupPkB: backupBPub,
      keeperPkA: keeperAPub,
      keeperPkB: keeperBPub,
      emergencyDelay: TEST_EMERGENCY_DELAY,
    });
  }

  function makeQuorumWitness(
    dia: RecordedDiaSample,
    expiry: bigint,
    diaKey: bigint,
    idx1: bigint,
    priv1: Uint8Array,
    idx2: bigint,
    priv2: Uint8Array,
  ): string[] {
    const s1 = signFix(priv1, expiry, BigInt(dia.cents), BigInt(dia.sampleTime));
    const s2 = signFix(priv2, expiry, BigInt(dia.cents), BigInt(dia.sampleTime));
    return [
      bytesToHex(s2),
      scriptNumHex(idx2),
      bytesToHex(s1),
      scriptNumHex(idx1),
      dia.sigHex,
      scriptNumHex(diaKey),
      scriptNumHex(BigInt(dia.intentExpiry)),
      scriptNumHex(BigInt(dia.nonce)),
      scriptNumHex(BigInt(dia.sampleTime)),
      scriptNumHex(BigInt(dia.rawPrice)),
    ];
  }

  test("atomic open (Rail B USD) enforces borrower 330-sat Long carrier, and SeriesExitIntent preserves carrier", async () => {
    const dia = recordedDiaPrimary;
    const series = bindTestSeries(0, 2_500_000n, 8_000_000n, BigInt(dia.expiry));
    const collateral = 50_000n;
    const usdOut = 120_000n;
    const deadline = BigInt(dia.expiry - 3600);

    const openIntent = bindSeriesOpenIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      series,
      payoutPkScript: userScript,
      collateral,
      payoutAssetId: usdAsset.toString(),
      payoutAssetAmount: usdOut,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });

    const openPkt = asset.Packet.create([
      asset.AssetGroup.create(
        ctrlAsset,
        null,
        [asset.AssetInput.create(0, 1n)],
        [asset.AssetOutput.create(0, 1n)],
        [],
      ),
      asset.AssetGroup.create(longAsset, null, [], [asset.AssetOutput.create(3, collateral)], []),
      asset.AssetGroup.create(shortAsset, null, [], [asset.AssetOutput.create(4, collateral)], []),
      asset.AssetGroup.create(
        usdAsset,
        null,
        [asset.AssetInput.create(2, usdOut)],
        [asset.AssetOutput.create(2, usdOut)],
        [],
      ),
    ]);
    const openTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(20), index: 0 },
        { txid: txidFromTag(21), index: 0 },
        { txid: txidFromTag(22), index: 0 },
        { txid: txidFromTag(23), index: 0 },
      ],
      outputs: [
        { amount: carrier, script: series.mintPkScript },
        { amount: collateral, script: series.vaultPkScript },
        { amount: carrier, script: userScript },
        { amount: carrier, script: userScript },
        { amount: carrier, script: mmScript },
        makeExtensionOutput([openPkt]),
      ],
    });

    const shortPrev = [
      { amount: carrier, script: series.mintPkScript },
      { amount: collateral, script: openIntent.intentPkScript }, // missing 330-sat carrier
      { amount: carrier, script: mmScript },
      { amount: carrier, script: mmScript },
    ];
    const rejectMissingCarrier = await execContractLeaf({
      contract: openIntent.script,
      fnName: "finalize",
      tx: openTx,
      inputIndex: 1,
      prevouts: shortPrev,
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(rejectMissingCarrier.valid, false, "expected SeriesOpenIntent.finalize to reject missing carrier");

    const goodPrev = [
      { amount: carrier, script: series.mintPkScript },
      { amount: collateral + carrier, script: openIntent.intentPkScript },
      { amount: carrier, script: mmScript },
      { amount: carrier, script: mmScript },
    ];
    const mintOk = await execContractLeaf({
      contract: series.mintScript,
      fnName: "mint",
      tx: openTx,
      inputIndex: 0,
      prevouts: goodPrev,
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(mintOk.valid, true, `SeriesMint.mint failed: ${mintOk.error}`);

    const openOk = await execContractLeaf({
      contract: openIntent.script,
      fnName: "finalize",
      tx: openTx,
      inputIndex: 1,
      prevouts: goodPrev,
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(openOk.valid, true, `SeriesOpenIntent.finalize failed: ${openOk.error}`);

    // SeriesExitIntent preserves user carrier alongside minBtcOut and rejects skimming
    const exitIntent = bindSeriesExitIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      minBtcOut: collateral,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const exitPkt = makeExtensionOutput([
      asset.Packet.create([
        asset.AssetGroup.create(
          longAsset,
          null,
          [asset.AssetInput.create(0, collateral)],
          [asset.AssetOutput.create(1, collateral)],
          [],
        ),
      ]),
    ]);
    const exitTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(24), index: 0 },
        { txid: txidFromTag(25), index: 0 },
      ],
      outputs: [
        { amount: collateral + carrier, script: userScript },
        { amount: carrier, script: mmScript },
        exitPkt,
      ],
    });
    const exitPrev = [
      { amount: carrier, script: exitIntent.intentPkScript },
      { amount: collateral + carrier, script: mmScript },
    ];
    const exitOk = await execContractLeaf({
      contract: exitIntent.script,
      fnName: "finalize",
      tx: exitTx,
      inputIndex: 0,
      prevouts: exitPrev,
      clockUnix: Number(deadline) - 10,
    });
    assert.equal(exitOk.valid, true, `SeriesExitIntent.finalize failed: ${exitOk.error}`);

    const skimTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(24), index: 0 },
        { txid: txidFromTag(25), index: 0 },
      ],
      outputs: [
        { amount: collateral, script: userScript },
        { amount: carrier, script: mmScript },
        exitPkt,
      ],
    });
    const skimRes = await execContractLeaf({
      contract: exitIntent.script,
      fnName: "finalize",
      tx: skimTx,
      inputIndex: 0,
      prevouts: exitPrev,
      clockUnix: Number(deadline) - 10,
    });
    assert.equal(skimRes.valid, false, "expected SeriesExitIntent.finalize to reject skimming carrier");
  });

  const seriesCases = [
    {
      name: "secondary_signer",
      observation: recordedDia1,
      kind: 0 as const,
      strike1: 2_500_000n,
      strike2: 0n,
      qty: 100_000n,
      wantLong: (100_000n * (5_872_826n - 2_500_000n)) / 5_872_826n,
      wantShort: (100_000n * 2_500_000n) / 5_872_826n,
    },
    {
      name: "kind0_uncapped_call",
      observation: recordedDiaPrimary,
      kind: 0 as const,
      strike1: 2_500_000n,
      strike2: 0n,
      qty: 100_000n,
      wantLong: 52_785n,
      wantShort: 47_214n,
    },
    {
      name: "kind0_capped_call_above_cap",
      observation: recordedDiaPrimary,
      kind: 0 as const,
      strike1: 2_500_000n,
      strike2: 4_500_000n,
      qty: 100_000n,
      wantLong: 37_771n,
      wantShort: 62_228n,
    },
    {
      name: "kind1_inverse_put_itm",
      observation: recordedDiaPrimary,
      kind: 1 as const,
      strike1: 7_000_000n,
      strike2: 0n,
      qty: 100_000n,
      wantLong: 32_199n,
      wantShort: 67_800n,
    },
    {
      name: "kind1_put_spread_floor_hit",
      observation: recordedDiaPrimary,
      kind: 1 as const,
      strike1: 7_000_000n,
      strike2: 5_500_000n,
      qty: 100_000n,
      wantLong: 28_328n,
      wantShort: 71_671n,
    },
  ];

  for (const tc of seriesCases) {
    test(`maturity quorum redeemLong (0,1) + redeemShort (1,2) (${tc.name})`, async () => {
      const dia = tc.observation;
      assert.equal(tc.wantLong + tc.wantShort <= tc.qty, true, "solvency violated");
      const series = bindTestSeries(tc.kind, tc.strike1, tc.strike2, BigInt(dia.expiry));

      const wit01 = makeQuorumWitness(dia, BigInt(dia.expiry), BigInt(dia.diaKey), 0n, oracleAPriv, 1n, oracleBPriv);
      const wit12 = makeQuorumWitness(dia, BigInt(dia.expiry), BigInt(dia.diaKey), 1n, oracleBPriv, 2n, oracleCPriv);
      const witBad = makeQuorumWitness(dia, BigInt(dia.expiry), BigInt(dia.diaKey), 0n, oracleAPriv, 1n, oracleCPriv);

      const longRem = tc.qty - tc.wantLong;
      const longTx = buildV3Tx({
        inputs: [
          { txid: txidFromTag(30), index: 0 },
          { txid: txidFromTag(31), index: 0 },
        ],
        outputs: [
          { amount: longRem, script: series.vaultPkScript },
          { amount: tc.wantLong + carrier, script: userScript },
          makeExtensionOutput([
            asset.Packet.create([
              asset.AssetGroup.create(longAsset, null, [asset.AssetInput.create(1, tc.qty)], [], []),
            ]),
          ]),
        ],
      });
      const longPrev = [
        { amount: tc.qty, script: series.vaultPkScript },
        { amount: carrier, script: userScript },
      ];

      const longOk = await execContractLeaf({
        contract: series.vaultScript,
        fnName: "redeemLong",
        tx: longTx,
        inputIndex: 0,
        prevouts: longPrev,
        stack: wit01,
        clockUnix: dia.expiry + 65,
      });
      assert.equal(longOk.valid, true, `redeemLong quorum (0,1) failed: ${longOk.error}`);

      const highS = await execContractLeaf({
        contract: series.vaultScript,
        fnName: "redeemLong",
        tx: longTx,
        inputIndex: 0,
        prevouts: longPrev,
        stack: withHighS(wit01, 4),
        clockUnix: dia.expiry + 65,
      });
      assert.equal(highS.valid, false, "accepted high-S DIA signature in series redemption");

      const badQuorum = await execContractLeaf({
        contract: series.vaultScript,
        fnName: "redeemLong",
        tx: longTx,
        inputIndex: 0,
        prevouts: longPrev,
        stack: witBad,
        clockUnix: dia.expiry + 65,
      });
      assert.equal(badQuorum.valid, false, "expected redeemLong to reject mismatched quorum key");

      // Redeem Short with quorum (1,2) from exact vault remainder
      const shortRem = longRem - tc.wantShort;
      const shortOutputs: { amount: bigint; script: Uint8Array }[] = [];
      let recipient = tc.wantShort + carrier;
      if (shortRem > 0n) {
        let out0 = shortRem;
        if (out0 < carrier) {
          recipient -= carrier - out0;
          out0 = carrier;
        }
        shortOutputs.push({ amount: out0, script: series.vaultPkScript });
      }
      shortOutputs.push(
        { amount: recipient, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(shortAsset, null, [asset.AssetInput.create(1, tc.qty)], [], []),
          ]),
        ]),
      );
      const shortTx = buildV3Tx({
        inputs: [
          { txid: txidFromTag(30), index: 0 },
          { txid: txidFromTag(31), index: 0 },
        ],
        outputs: shortOutputs,
      });
      const totalOut = shortOutputs.reduce((acc, o) => acc + o.amount, 0n);
      assert.equal(totalOut, longRem + carrier);

      const shortOk = await execContractLeaf({
        contract: series.vaultScript,
        fnName: "redeemShort",
        tx: shortTx,
        inputIndex: 0,
        prevouts: [
          { amount: longRem, script: series.vaultPkScript },
          { amount: carrier, script: mmScript },
        ],
        stack: wit12,
        clockUnix: dia.expiry + 65,
      });
      assert.equal(shortOk.valid, true, `redeemShort quorum (1,2) failed: ${shortOk.error}`);
    });
  }

  test("negative DIA/quorum boundaries, SeriesOpenIntent.cancel, and Audit L2 sub-dust solvency", async () => {
    const dia = recordedDiaPrimary;
    const qty = 100_000n;
    const wantLong = 52_785n;

    const makeRedeem = (expiry: bigint) => {
      const series = bindTestSeries(0, 2_500_000n, 0n, expiry);
      const tx = buildV3Tx({
        inputs: [
          { txid: txidFromTag(50), index: 0 },
          { txid: txidFromTag(51), index: 0 },
        ],
        outputs: [
          { amount: qty - wantLong, script: series.vaultPkScript },
          { amount: wantLong + carrier, script: userScript },
          makeExtensionOutput([
            asset.Packet.create([
              asset.AssetGroup.create(longAsset, null, [asset.AssetInput.create(1, qty)], [], []),
            ]),
          ]),
        ],
      });
      const prev = [
        { amount: qty, script: series.vaultPkScript },
        { amount: carrier, script: userScript },
      ];
      return { series, tx, prev };
    };

    const { series, tx, prev } = makeRedeem(BigInt(dia.expiry));
    const validWit = makeQuorumWitness(dia, BigInt(dia.expiry), BigInt(dia.diaKey), 0n, oracleAPriv, 1n, oracleBPriv);

    // Exact boundary: expiry + 59 fails, expiry + 60 passes
    assert.equal(
      (await execContractLeaf({ contract: series.vaultScript, fnName: "redeemLong", tx, inputIndex: 0, prevouts: prev, stack: validWit, clockUnix: dia.expiry + 59 })).valid,
      false,
      "expected expiry+59 to fail",
    );
    assert.equal(
      (await execContractLeaf({ contract: series.vaultScript, fnName: "redeemLong", tx, inputIndex: 0, prevouts: prev, stack: validWit, clockUnix: dia.expiry + 60 })).valid,
      true,
      "expected exact expiry+60 to pass",
    );

    // Wrong DIA signer index (1 instead of 0) and out-of-range (2)
    for (const badDiaKey of [1n, 2n]) {
      const res = await execContractLeaf({
        contract: series.vaultScript,
        fnName: "redeemLong",
        tx,
        inputIndex: 0,
        prevouts: prev,
        stack: makeQuorumWitness(dia, BigInt(dia.expiry), badDiaKey, 0n, oracleAPriv, 1n, oracleBPriv),
        clockUnix: dia.expiry + 65,
      });
      assert.equal(res.valid, false, `expected diaKey=${badDiaKey} to fail`);
    }

    // Duplicate (0,0) and unordered (1,0) quorum indices
    assert.equal(
      (
        await execContractLeaf({
          contract: series.vaultScript,
          fnName: "redeemLong",
          tx,
          inputIndex: 0,
          prevouts: prev,
          stack: makeQuorumWitness(dia, BigInt(dia.expiry), 0n, 0n, oracleAPriv, 0n, oracleAPriv),
          clockUnix: dia.expiry + 65,
        })
      ).valid,
      false,
      "expected duplicate quorum (0,0) to fail",
    );
    assert.equal(
      (
        await execContractLeaf({
          contract: series.vaultScript,
          fnName: "redeemLong",
          tx,
          inputIndex: 0,
          prevouts: prev,
          stack: makeQuorumWitness(dia, BigInt(dia.expiry), 0n, 1n, oracleBPriv, 0n, oracleAPriv),
          clockUnix: dia.expiry + 65,
        })
      ).valid,
      false,
      "expected reversed quorum (1,0) to fail",
    );

    // Early DIA print (sampleTime < expiry) and late DIA print (sampleTime > expiry + 60)
    // Tested both at exact 1-second contract boundaries and at 300s-grid series expiries.
    const makeRawVaultRedeem = (expiry: bigint) => {
      const vaultScript = compileDerivativeScript(
        "SeriesVault",
        {
          kind: 0n,
          strike1: 2_500_000n,
          strike2: 0n,
          expiry,
          ...assetIdArg("longAsset", longAsset),
          ...assetIdArg("shortAsset", shortAsset),
          oraclePk: oracleAPub,
          oracleB: oracleBPub,
          oracleC: oracleCPub,
          backupPkA: backupAPub,
          backupPkB: backupBPub,
          keeperPkA: keeperAPub,
          keeperPkB: keeperBPub,
          emergencyDelay: exitSequence(TEST_EMERGENCY_DELAY),
        },
        { operatorKey: opPub },
      );
      const rTx = buildV3Tx({
        inputs: [
          { txid: txidFromTag(50), index: 0 },
          { txid: txidFromTag(51), index: 0 },
        ],
        outputs: [
          { amount: qty - wantLong, script: vaultScript.pkScript },
          { amount: wantLong + carrier, script: userScript },
          makeExtensionOutput([
            asset.Packet.create([
              asset.AssetGroup.create(longAsset, null, [asset.AssetInput.create(1, qty)], [], []),
            ]),
          ]),
        ],
      });
      const rPrev = [
        { amount: qty, script: vaultScript.pkScript },
        { amount: carrier, script: userScript },
      ];
      return { vaultScript, tx: rTx, prev: rPrev };
    };

    const earlyExact = makeRawVaultRedeem(BigInt(dia.sampleTime + 1));
    assert.equal(
      (
        await execContractLeaf({
          contract: earlyExact.vaultScript,
          fnName: "redeemLong",
          tx: earlyExact.tx,
          inputIndex: 0,
          prevouts: earlyExact.prev,
          stack: makeQuorumWitness(dia, BigInt(dia.sampleTime + 1), 0n, 0n, oracleAPriv, 1n, oracleBPriv),
          clockUnix: dia.sampleTime + 125,
        })
      ).valid,
      false,
      "expected early DIA print (sampleTime < expiry) to fail",
    );
    const lateExact = makeRawVaultRedeem(BigInt(dia.sampleTime - 61));
    assert.equal(
      (
        await execContractLeaf({
          contract: lateExact.vaultScript,
          fnName: "redeemLong",
          tx: lateExact.tx,
          inputIndex: 0,
          prevouts: lateExact.prev,
          stack: makeQuorumWitness(dia, BigInt(dia.sampleTime - 61), 0n, 0n, oracleAPriv, 1n, oracleBPriv),
          clockUnix: dia.sampleTime + 10,
        })
      ).valid,
      false,
      "expected late DIA print (sampleTime > expiry + 60) to fail",
    );
    const earlyGrid = makeRedeem(BigInt(dia.expiry + 300));
    assert.equal(
      (
        await execContractLeaf({
          contract: earlyGrid.series.vaultScript,
          fnName: "redeemLong",
          tx: earlyGrid.tx,
          inputIndex: 0,
          prevouts: earlyGrid.prev,
          stack: makeQuorumWitness(dia, BigInt(dia.expiry + 300), 0n, 0n, oracleAPriv, 1n, oracleBPriv),
          clockUnix: dia.expiry + 400,
        })
      ).valid,
      false,
    );
    const lateGrid = makeRedeem(BigInt(dia.expiry - 300));
    assert.equal(
      (
        await execContractLeaf({
          contract: lateGrid.series.vaultScript,
          fnName: "redeemLong",
          tx: lateGrid.tx,
          inputIndex: 0,
          prevouts: lateGrid.prev,
          stack: makeQuorumWitness(dia, BigInt(dia.expiry - 300), 0n, 0n, oracleAPriv, 1n, oracleBPriv),
          clockUnix: dia.expiry + 65,
        })
      ).valid,
      false,
    );

    // SeriesOpenIntent.cancel before/at deadline + carrier-skim reject
    const deadline = BigInt(dia.expiry - 3600);
    const openIntent = bindSeriesOpenIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      series,
      payoutPkScript: userScript,
      collateral: 50_000n,
      payoutAmount: 20_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const cancelTx = buildV3Tx({
      inputs: [{ txid: txidFromTag(60), index: 0, sequence: 0xfffffffe }],
      outputs: [{ amount: 50_000n + carrier, script: userScript }],
      lockTime: Number(deadline),
    });
    const cancelPrev = [{ amount: 50_000n + carrier, script: openIntent.intentPkScript }];
    assert.equal(
      (await execContractLeaf({ contract: openIntent.script, fnName: "cancel", tx: cancelTx, inputIndex: 0, prevouts: cancelPrev, clockUnix: Number(deadline) - 1 })).valid,
      false,
    );
    assert.equal(
      (await execContractLeaf({ contract: openIntent.script, fnName: "cancel", tx: cancelTx, inputIndex: 0, prevouts: cancelPrev, clockUnix: Number(deadline) })).valid,
      true,
    );
    const skimCancel = buildV3Tx({
      inputs: [{ txid: txidFromTag(60), index: 0, sequence: 0xfffffffe }],
      outputs: [{ amount: 50_000n, script: userScript }],
      lockTime: Number(deadline),
    });
    assert.equal(
      (await execContractLeaf({ contract: openIntent.script, fnName: "cancel", tx: skimCancel, inputIndex: 0, prevouts: cancelPrev, clockUnix: Number(deadline) })).valid,
      false,
    );

    // Audit regression L2: SeriesVault.burn rejects 100-sat sub-dust remainder and accepts 330-sat topped-up remainder
    const burnQty = 10_000n;
    const vaultVal = burnQty + 100n;
    const burnPkt = makeExtensionOutput([
      asset.Packet.create([
        asset.AssetGroup.create(longAsset, null, [asset.AssetInput.create(1, burnQty)], [], []),
        asset.AssetGroup.create(shortAsset, null, [asset.AssetInput.create(1, burnQty)], [], []),
      ]),
    ]);
    const mkBurn = (rem: bigint) =>
      buildV3Tx({
        inputs: [
          { txid: txidFromTag(50), index: 0 },
          { txid: txidFromTag(51), index: 0 },
        ],
        outputs: [
          { amount: rem, script: series.vaultPkScript },
          { amount: burnQty, script: mmScript },
          burnPkt,
        ],
      });
    const burnPrev = [
      { amount: vaultVal, script: series.vaultPkScript },
      { amount: 1_000n, script: mmScript },
    ];
    assert.equal(
      (await execContractLeaf({ contract: series.vaultScript, fnName: "burn", tx: mkBurn(100n), inputIndex: 0, prevouts: burnPrev, clockUnix: dia.expiry - 10 })).valid,
      false,
      "expected 100-sat sub-dust remainder to be rejected (L2)",
    );
    assert.equal(
      (await execContractLeaf({ contract: series.vaultScript, fnName: "burn", tx: mkBurn(330n), inputIndex: 0, prevouts: burnPrev, clockUnix: dia.expiry - 10 })).valid,
      true,
      "expected 330-sat topped-up remainder to pass",
    );
  });

  test("standalone SeriesMint feeds OrderIntent.fill, early close, and SeriesVault.burn", async () => {
    const dia = recordedDiaPrimary;
    const deadline = BigInt(dia.expiry - 3600);
    const mintQty = 250_000n;
    const investSats = 100_000n;
    const changeSats = 10_000n;
    const closeSats = 115_000n;

    const series = bindSeries({
      operatorKey: opPub,
      kind: 0,
      strike1: 5_000_000n,
      strike2: 9_000_000n,
      expiry: BigInt(dia.expiry),
      genesisTxid: genesisTxidFromTag(0xd1),
      oraclePk: oracleAPub,
      oracleBPk: oracleBPub,
      oracleCPk: oracleCPub,
      backupPkA: backupAPub,
      backupPkB: backupBPub,
      keeperPkA: keeperAPub,
      keeperPkB: keeperBPub,
      emergencyDelay: TEST_EMERGENCY_DELAY,
    });
    const d1Ctrl = makeAssetId(0xd1, 0);
    const d1Long = makeAssetId(0xd1, 1);
    const d1Short = makeAssetId(0xd1, 2);

    // Tx 1: Standalone permissionless SeriesMint.mint splitting Long (vout 2) & Short (vout 3)
    const mintTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(80), index: 0 },
        { txid: txidFromTag(81), index: 0 },
      ],
      outputs: [
        { amount: carrier, script: series.mintPkScript },
        { amount: mintQty, script: series.vaultPkScript },
        { amount: carrier, script: mmScript },
        { amount: carrier, script: mmScript },
        { amount: changeSats, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(d1Ctrl, null, [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], []),
            asset.AssetGroup.create(d1Long, null, [], [asset.AssetOutput.create(2, mintQty)], []),
            asset.AssetGroup.create(d1Short, null, [], [asset.AssetOutput.create(3, mintQty)], []),
          ]),
        ]),
      ],
    });
    const mintPrev = [
      { amount: carrier, script: series.mintPkScript },
      { amount: mintQty + 2n * carrier + changeSats, script: mmScript },
    ];
    const mintRes = await execContractLeaf({
      contract: series.mintScript,
      fnName: "mint",
      tx: mintTx,
      inputIndex: 0,
      prevouts: mintPrev,
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(mintRes.valid, true, `standalone SeriesMint.mint failed: ${mintRes.error}`);

    // Below MIN_MINT (9,999 < 10,000) must fail
    const smallMintTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(80), index: 0 },
        { txid: txidFromTag(81), index: 0 },
      ],
      outputs: [
        { amount: carrier, script: series.mintPkScript },
        { amount: 9_999n, script: series.vaultPkScript },
        { amount: carrier, script: mmScript },
        { amount: carrier, script: mmScript },
        { amount: changeSats, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(d1Ctrl, null, [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], []),
            asset.AssetGroup.create(d1Long, null, [], [asset.AssetOutput.create(2, 9_999n)], []),
            asset.AssetGroup.create(d1Short, null, [], [asset.AssetOutput.create(3, 9_999n)], []),
          ]),
        ]),
      ],
    });
    assert.equal(
      (await execContractLeaf({ contract: series.mintScript, fnName: "mint", tx: smallMintTx, inputIndex: 0, prevouts: mintPrev, clockUnix: Number(deadline) - 60 })).valid,
      false,
      "expected mint below MIN_MINT (10,000) to fail",
    );

    // Tx 2: BTC -> Long OrderIntent filled directly by freshly minted Long output (mintTx:2)
    const buyOrder = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "btc", amount: investSats },
      want: { kind: "asset", assetId: d1Long.toString(), amount: mintQty },
      allowPartial: false,
      minFill: investSats,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    assert.equal(
      (await execContractLeaf({ contract: buyOrder.script, fnName: "fill", tx: mintTx, inputIndex: 1, prevouts: mintPrev, clockUnix: Number(deadline) - 60 })).valid,
      false,
      "expected OrderIntent.fill at vin 1 to fail",
    );

    const mintTxid = hexToBytes(mintTx.id);
    const fillTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(82), index: 0 },
        { txid: mintTxid, index: 2 },
      ],
      outputs: [
        { amount: carrier, script: userScript },
        { amount: investSats, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(d1Long, null, [asset.AssetInput.create(1, mintQty)], [asset.AssetOutput.create(0, mintQty)], []),
          ]),
        ]),
      ],
    });
    const fillPrev = [
      { amount: investSats, script: buyOrder.orderPkScript },
      { amount: carrier, script: mmScript },
    ];
    assert.equal(
      (await execContractLeaf({ contract: buyOrder.script, fnName: "fill", tx: fillTx, inputIndex: 0, prevouts: fillPrev, clockUnix: Number(deadline) - 30 })).valid,
      true,
    );

    // Shorting user by 1 Long token must fail
    const shortFillTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(82), index: 0 },
        { txid: mintTxid, index: 2 },
      ],
      outputs: [
        { amount: carrier, script: userScript },
        { amount: investSats, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(
              d1Long,
              null,
              [asset.AssetInput.create(1, mintQty)],
              [asset.AssetOutput.create(0, mintQty - 1n), asset.AssetOutput.create(1, 1n)],
              [],
            ),
          ]),
        ]),
      ],
    });
    assert.equal(
      (await execContractLeaf({ contract: buyOrder.script, fnName: "fill", tx: shortFillTx, inputIndex: 0, prevouts: fillPrev, clockUnix: Number(deadline) - 30 })).valid,
      false,
    );

    // Tx 3 & 4: User early-closes Long -> BTC via OrderIntent, then MM burns Long + Short on SeriesVault
    const sellOrder = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "asset", assetId: d1Long.toString(), amount: mintQty },
      want: { kind: "btc", amount: closeSats },
      allowPartial: false,
      minFill: mintQty,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const closeTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(83), index: 0 },
        { txid: txidFromTag(84), index: 0 },
      ],
      outputs: [
        { amount: closeSats + carrier, script: userScript },
        { amount: carrier, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(d1Long, null, [asset.AssetInput.create(0, mintQty)], [asset.AssetOutput.create(1, mintQty)], []),
          ]),
        ]),
      ],
    });
    assert.equal(
      (
        await execContractLeaf({
          contract: sellOrder.script,
          fnName: "fill",
          tx: closeTx,
          inputIndex: 0,
          prevouts: [
            { amount: carrier, script: sellOrder.orderPkScript },
            { amount: closeSats + carrier, script: mmScript },
          ],
          clockUnix: Number(deadline) - 20,
        })
      ).valid,
      true,
    );

    const burnTx = buildV3Tx({
      inputs: [
        { txid: mintTxid, index: 1 },
        { txid: hexToBytes(closeTx.id), index: 1 },
        { txid: mintTxid, index: 3 },
      ],
      outputs: [
        { amount: mintQty + 2n * carrier, script: mmScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(d1Long, null, [asset.AssetInput.create(1, mintQty)], [], []),
            asset.AssetGroup.create(d1Short, null, [asset.AssetInput.create(2, mintQty)], [], []),
          ]),
        ]),
      ],
    });
    const burnRes = await execContractLeaf({
      contract: series.vaultScript,
      fnName: "burn",
      tx: burnTx,
      inputIndex: 0,
      prevouts: [
        { amount: mintQty, script: series.vaultPkScript },
        { amount: carrier, script: mmScript },
        { amount: carrier, script: mmScript },
      ],
      clockUnix: Number(deadline) - 10,
    });
    assert.equal(burnRes.valid, true, `SeriesVault.burn after standalone mint + early close failed: ${burnRes.error}`);
  });

  test("SeriesGenesisVault.bind enforces publisher signature and OP_TUNNEL controlAsset preservation", async () => {
    const pubPriv = privKeyFromByte(25);
    const strangerPriv = privKeyFromByte(26);
    const pubKey = xOnlyPub(pubPriv);
    const genVault = bindSeriesGenesisVault({
      operatorKey: opPub,
      publisherPk: pubKey,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const series = bindTestSeries(0, 2_500_000n, 8_000_000n, BigInt(recordedDiaPrimary.expiry));
    const cp = CSVMultisigTapscript.encode({
      timelock: { type: "seconds", value: TEST_OPERATOR_EXIT_DELAY },
      pubkeys: [opPub],
    });
    const prevGenesisTx = buildV3Tx({
      inputs: [{ txid: txidFromTag(95), index: 0 }],
      outputs: [
        { amount: carrier, script: genVault.pkScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(
              ctrlAsset,
              null,
              [asset.AssetInput.create(0, 1n)],
              [asset.AssetOutput.create(0, 1n)],
              [],
            ),
          ]),
        ]),
      ],
    });
    const coin = {
      txid: prevGenesisTx.id,
      vout: 0,
      value: carrier,
      prevTx: prevGenesisTx.unsignedTx,
    };
    const bound = await signSeriesGenesisBind({
      genesisVault: genVault,
      laneCoin: coin,
      controlAssetId: ctrlAsset.toString(),
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintPkScript.subarray(2),
      publisherSigner: pubPriv,
      checkpoint: cp,
      network: networks.mutinynet,
    });
    const strangerBound = await signSeriesGenesisBind({
      genesisVault: genVault,
      laneCoin: coin,
      controlAssetId: ctrlAsset.toString(),
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintPkScript.subarray(2),
      publisherSigner: strangerPriv,
      checkpoint: cp,
      network: networks.mutinynet,
    });
    const extractWitness = (tx: typeof bound.built.arkTx) => {
      for (let i = 0; i < tx.outputsLength; i += 1) {
        const scr = tx.getOutput(i).script;
        if (scr && Extension.isExtension(scr)) {
          for (const pkt of Extension.fromBytes(scr).getPackets()) {
            if (pkt instanceof EmulatorPacket && pkt.entries[0]?.witness) {
              const decoded = decodeWitness(pkt.entries[0].witness);
              assert.ok(decoded);
              return decoded.map(bytesToHex);
            }
          }
        }
      }
      throw new Error("missing EmulatorPacket witness");
    };
    const utxo = bound.built.arkTx.getInput(0).witnessUtxo!;
    const okRes = await execContractLeaf({
      contract: genVault.script,
      fnName: "bind",
      tx: bound.built.arkTx,
      inputIndex: 0,
      prevouts: [{ amount: utxo.amount, script: utxo.script, arkTx: prevGenesisTx.unsignedTx }],
      stack: extractWitness(bound.built.arkTx),
    });
    assert.equal(okRes.valid, true, `SeriesGenesisVault.bind failed: ${okRes.error}`);

    const badRes = await execContractLeaf({
      contract: genVault.script,
      fnName: "bind",
      tx: strangerBound.built.arkTx,
      inputIndex: 0,
      prevouts: [{ amount: utxo.amount, script: utxo.script, arkTx: prevGenesisTx.unsignedTx }],
      stack: extractWitness(strangerBound.built.arkTx),
    });
    assert.equal(badRes.valid, false, "expected SeriesGenesisVault.bind to reject stranger signature");
  });
});
