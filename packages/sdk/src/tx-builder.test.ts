import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import {
  arkade,
  CSVMultisigTapscript,
  DefaultVtxo,
  Extension,
  getArkPsbtFields,
  networks,
  OperatorKeyTweak,
  Transaction,
  UnknownPacket,
  type OperatorInfo,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindBilateralOption,
  bindOrderIntent,
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesGenesisVault,
  bindSeriesOpenIntent,
  buildPlainAssetTx,
  buildPlannedCovenantTx,
  bytesToHex,
  CARRIER_SATS,
  composeCovenantTx,
  openDerivativeContract,
  planOptionClose,
  planOptionIntentCancel,
  planOptionSettle,
  planOptionSettleDiaBackup,
  planOrderFill,
  planSeriesAtomicOpen,
  planSeriesOpenCancel,
  signOptionClose,
} from "./index.js";
import {
  privFromByte,
  p2trFromKey,
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  PUBLISHER_KEY,
  PAYOUT_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  USD_ASSET_ID,
  EXPIRY,
  DEADLINE,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("cross-language Go vs TypeScript native arkd Taproot pkScript parity across all 8 contracts", () => {
  const goldenPath = new URL("../../../test/vm-parity/golden_native_pkscripts.json", import.meta.url);
  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Record<string, string>;

  const option = bindBilateralOption({
    operatorKey: OP_KEY,
    side: 1,
    kind: 7,
    strike: 2_400_000n,
    limit: 8_000_000n,
    collateral: 5_000_000n,
    premium: 3_000_000n,
    fundingMode: 1,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAmount: 2_000_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    exitDelay: 2_048n,
    writerPk: WRITER_KEY,
    writerPayoutKey: WRITER_KEY,
    holderPk: HOLDER_KEY,
    holderPayoutKey: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });

  const genVault = bindSeriesGenesisVault({
    operatorKey: OP_KEY,
    publisherPk: PUBLISHER_KEY,
    exitDelay: 2_048n,
  });

  const series = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });

  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  const exitIntent = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  const orderIntent = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 200_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  assert.equal(bytesToHex(option.vaultPkScript), golden.OptionVault, "OptionVault pkScript mismatch");
  assert.equal(bytesToHex(option.intentPkScript), golden.OptionIntent, "OptionIntent pkScript mismatch");
  assert.equal(
    bytesToHex(genVault.pkScript),
    golden.SeriesGenesisVault,
    "SeriesGenesisVault pkScript mismatch",
  );
  assert.equal(bytesToHex(series.vaultPkScript), golden.SeriesVault, "SeriesVault pkScript mismatch");
  assert.equal(bytesToHex(series.mintPkScript), golden.SeriesMint, "SeriesMint pkScript mismatch");
  assert.equal(
    bytesToHex(openIntent.intentPkScript),
    golden.SeriesOpenIntent,
    "SeriesOpenIntent pkScript mismatch",
  );
  assert.equal(
    bytesToHex(exitIntent.intentPkScript),
    golden.SeriesExitIntent,
    "SeriesExitIntent pkScript mismatch",
  );
  assert.equal(bytesToHex(orderIntent.orderPkScript), golden.OrderIntent, "OrderIntent pkScript mismatch");
});

test("native arkd covenant spends attach OperatorKeyTweak and cancelCltv sets lockTime + sequence", async () => {
  const option = bindBilateralOption({
    operatorKey: OP_KEY,
    side: 1,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });
  const cp = testCheckpoint();

  // cancelCltv on OptionIntent must set lockTime = deadline and sequence = 0xfffffffe on both arkTx and checkpoint
  const intentCoin = {
    txid: "aa".repeat(32),
    vout: 0,
    value: 500_000n,
    prevTx: dummyPrevTx(option.intentPkScript, 500_000n),
  };
  const cancelAuto = await buildPlannedCovenantTx(
    planOptionIntentCancel({ option, intentCoin, auto: true }),
    { checkpoint: cp, network: networks.mutinynet },
  );
  assert.equal(cancelAuto.arkTx.lockTime, Number(DEADLINE));
  assert.equal(cancelAuto.checkpoints[0]!.lockTime, Number(DEADLINE));
  assert.equal(cancelAuto.arkTx.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelAuto.checkpoints[0]!.getInput(0).sequence, 0xfffffffe);

  // Native OptionIntent spend carries deduplicated OperatorKeyTweak hashes for sibling covenant leaves
  // (cancel and cancelAuto share identical refundToUser bytecode, so cancelCltv reveals finalize's hash = 1).
  const tweaks = getArkPsbtFields(cancelAuto.arkTx, 0, OperatorKeyTweak);
  assert.ok(
    tweaks.length > 0 && tweaks[0]!.length === 1,
    "expected arkadetweak hash for sibling finalize covenant path",
  );

  // Cooperative close signing produces valid BIP-340 signatures over checkpoint-bound ArkadeTapSighash
  const vaultCoin = {
    txid: "bb".repeat(32),
    vout: 0,
    value: 5_000_000n,
    prevTx: dummyPrevTx(option.vaultPkScript, 5_000_000n),
  };
  const closeOuts = [
    { script: option.holderPkScript, amount: 2_000_000n },
    { script: option.writerPkScript, amount: 3_000_000n },
  ];
  const settlement = {
    vault: { script: option.vaultScript, coin: vaultCoin },
    fixing: {
      price: 1n,
      time: EXPIRY,
      intentExpiry: EXPIRY + 60n,
      nonce: 1n,
      sig: new Uint8Array(64),
      oracleSig: new Uint8Array(64),
      diaKey: 0n,
    },
    payouts: closeOuts,
  };
  assert.throws(() => planOptionSettle(settlement), /DIA signature/);
  assert.throws(() => planOptionSettleDiaBackup({ ...settlement, backupIdx: 0 }), /DIA signature/);

  const wSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: DEADLINE,
    signer: privFromByte(0x02),
    checkpoint: cp,
    network: networks.mutinynet,
  });
  const hSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: DEADLINE,
    signer: privFromByte(0x03),
    checkpoint: cp,
    network: networks.mutinynet,
  });
  assert.deepEqual(wSign.sighash, hSign.sighash);
  assert.equal(schnorr.verify(wSign.signature, wSign.sighash, WRITER_KEY), true);
  assert.equal(schnorr.verify(hSign.signature, hSign.sighash, HOLDER_KEY), true);
  const closed = await buildPlannedCovenantTx(
    planOptionClose({
      vault: { script: option.vaultScript, coin: vaultCoin },
      outputs: closeOuts,
      writerSig: wSign.signature,
      holderSig: hSign.signature,
      closeDeadline: DEADLINE,
    }),
    { checkpoint: cp, network: networks.mutinynet },
  );
  assert.equal(getArkPsbtFields(closed.arkTx, 0, OperatorKeyTweak)[0]!.length >= 4, true);
});

test("openDerivativeContract + upstream ArkadeTransactionBuilder matches planned builds byte-for-byte", async () => {
  const cp = testCheckpoint();
  const order = bindOrderIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 200_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  const takerVtxo = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const makePrevTx = (pkScript: Uint8Array, amount: bigint) => {
    const tx = new Transaction({ version: 3 });
    tx.addInput({ txid: new Uint8Array(32).fill(0x55), index: 0 });
    tx.addOutput({ script: pkScript, amount });
    return tx;
  };
  const orderPrevTx = makePrevTx(order.orderPkScript, 100_000n);
  const takerPrevTx = makePrevTx(takerVtxo.pkScript, CARRIER_SATS);
  const orderTxid = orderPrevTx.id;
  const takerTxid = takerPrevTx.id;

  const baseInfo: OperatorInfo = {
    version: "0.9.27",
    signerPubkey: `02${bytesToHex(OP_KEY)}`,
    forfeitPubkey: `02${bytesToHex(OP_KEY)}`,
    forfeitAddress: "",
    checkpointTapscript: bytesToHex(cp.script),
    network: "mutinynet",
    deprecatedSigners: [],
    digest: "",
    serviceStatus: {},
    sessionDuration: 30n,
    unilateralExitDelay: 2_048n,
    boardingExitDelay: 2_048n,
    utxoMinAmount: 330n,
    utxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    vtxoMaxAmount: -1n,
    dust: 330n,
    fees: { intentFee: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" }, txFeeRate: "0" },
  };
  const client = await arkade.Arkade.connect({
    network: networks.mutinynet,
    arkade: { getInfo: async () => baseInfo },
    indexer: {
      getVtxos: async () => ({ vtxos: [] }),
      getVirtualTxs: async (txids: string[]) => ({
        txs: txids.map((id) =>
          Buffer.from((id === orderTxid ? orderPrevTx : takerPrevTx).toPSBT()).toString("base64"),
        ),
      }),
    },
  });

  const contract = openDerivativeContract(client, "OrderIntent", order.script.args);
  assert.equal(bytesToHex(contract.pkScript), bytesToHex(order.orderPkScript));
  assert.equal(contract.address, order.orderAddress);

  const offline = await buildPlannedCovenantTx(
    planOrderFill({
      order,
      orderCoin: { txid: orderTxid, vout: 0, value: 100_000n, prevTx: orderPrevTx.unsignedTx },
      takerSpends: [
        {
          coin: { txid: takerTxid, vout: 0, value: CARRIER_SATS, prevTx: takerPrevTx.unsignedTx },
          tapLeafScript: takerVtxo.forfeit(),
          tapTree: takerVtxo.encode(),
        },
      ],
      takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 200_000n }],
      takerReceivePkScript: takerVtxo.pkScript,
    }),
    { checkpoint: cp, network: networks.mutinynet },
  );

  const upstream = await contract.functions
    .fill!()
    .from({
      txid: orderTxid,
      vout: 0,
      value: 100_000,
      script: bytesToHex(contract.pkScript),
      sourceTx: orderPrevTx.unsignedTx,
    })
    .fund([
      {
        txid: takerTxid,
        vout: 0,
        value: Number(CARRIER_SATS),
        tapLeafScript: takerVtxo.forfeit(),
        tapTree: takerVtxo.encode(),
      },
    ])
    .to([
      { script: order.userPkScript, amount: CARRIER_SATS },
      { script: takerVtxo.pkScript, amount: 100_000n },
    ])
    .withAsset({
      assetId: USD_ASSET_ID,
      inputs: [{ vin: 1, amount: 200_000n }],
      outputs: [{ vout: 0, amount: 200_000n }],
    })
    .build();

  assert.equal(upstream.arkTx.id, offline.arkTx.id);
  assert.deepEqual(upstream.arkTx.toPSBT(), offline.arkTx.toPSBT());
  assert.equal(upstream.checkpoints.length, offline.checkpoints.length);
  for (let i = 0; i < upstream.checkpoints.length; i += 1) {
    assert.deepEqual(upstream.checkpoints[i]!.toPSBT(), offline.checkpoints[i]!.toPSBT());
  }

  // Also prove full serialized PSBT parity for non-asset extension packets (OptionVault.close + packet 33).
  const option = bindBilateralOption({
    operatorKey: OP_KEY,
    hrp: "tark",
    side: 1,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });
  const vaultPrevTx = makePrevTx(option.vaultPkScript, 5_000_000n);
  const closeOuts = [
    { script: option.holderPkScript, amount: 2_000_000n },
    { script: option.writerPkScript, amount: 3_000_000n },
  ];
  const wSig = new Uint8Array(64).fill(0x11);
  const hSig = new Uint8Array(64).fill(0x22);
  const offlineClose = await buildPlannedCovenantTx(
    planOptionClose({
      vault: {
        script: option.vaultScript,
        coin: { txid: vaultPrevTx.id, vout: 0, value: 5_000_000n, prevTx: vaultPrevTx.unsignedTx },
      },
      outputs: closeOuts,
      writerSig: wSig,
      holderSig: hSig,
      closeDeadline: DEADLINE,
    }),
    { checkpoint: cp, network: networks.mutinynet },
  );
  const dlBytes = new Uint8Array(8);
  new DataView(dlBytes.buffer).setBigUint64(0, DEADLINE, true);
  const vaultContract = openDerivativeContract(client, "OptionVault", option.vaultScript.args);
  const upstreamClose = await vaultContract.functions
    .close!({ arkadeScript: [wSig, hSig] })
    .from({
      txid: vaultPrevTx.id,
      vout: 0,
      value: 5_000_000,
      script: bytesToHex(vaultContract.pkScript),
      sourceTx: vaultPrevTx.unsignedTx,
    })
    .to(closeOuts)
    .withPacket(new UnknownPacket(33, dlBytes))
    .build();

  assert.deepEqual(upstreamClose.arkTx.toPSBT(), offlineClose.arkTx.toPSBT());
  assert.equal(upstreamClose.checkpoints.length, offlineClose.checkpoints.length);
  assert.deepEqual(upstreamClose.checkpoints[0]!.toPSBT(), offlineClose.checkpoints[0]!.toPSBT());

  // Multi-contract SeriesMint + SeriesOpenIntent atomic open composes natively on ArkadeTransactionBuilder.
  const series = bindSeries({
    operatorKey: OP_KEY,
    hrp: "tark",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series,
    collateral: 100_000n,
    payoutAmount: 10_000n,
    deadline: DEADLINE,
  });
  const mintPrevTx = makePrevTx(series.mintPkScript, CARRIER_SATS);
  const intentPrevTx = makePrevTx(openIntent.intentPkScript, 100_000n + CARRIER_SATS);
  const mmPrevTx = makePrevTx(takerVtxo.pkScript, 10_000n + CARRIER_SATS);
  const txById = new Map([
    [mintPrevTx.id, mintPrevTx],
    [intentPrevTx.id, intentPrevTx],
    [mmPrevTx.id, mmPrevTx],
  ]);
  const seriesClient = await arkade.Arkade.connect({
    network: networks.mutinynet,
    arkade: { getInfo: async () => ({ ...baseInfo, forfeitPubkey: "" }) },
    indexer: {
      getVtxos: async () => ({ vtxos: [] }),
      getVirtualTxs: async (txids: string[]) => ({
        txs: txids.map((id) => Buffer.from(txById.get(id)!.toPSBT()).toString("base64")),
      }),
    },
  });
  const openArgs = {
    series,
    controlAssetId: series.assetIds.controlAssetId,
    mintLaneCoin: { txid: mintPrevTx.id, vout: 0, value: CARRIER_SATS, prevTx: mintPrevTx.unsignedTx, expiresAt: 1_760_000_000 },
    openIntent,
    intentCoin: { txid: intentPrevTx.id, vout: 0, value: 100_000n + CARRIER_SATS, prevTx: intentPrevTx.unsignedTx, expiresAt: 1_760_000_000 },
    mmSpends: [{ coin: { txid: mmPrevTx.id, vout: 0, value: 10_000n + CARRIER_SATS, prevTx: mmPrevTx.unsignedTx }, tapLeafScript: takerVtxo.forfeit(), tapTree: takerVtxo.encode(), expiresAt: 1_760_000_000 }],
    mmShortPkScript: takerVtxo.pkScript,
    nowSec: 1_750_000_000,
  };
  const composedSeries = await composeCovenantTx(seriesClient, planSeriesAtomicOpen(openArgs)).build();
  const builtSeries = await buildPlannedCovenantTx(planSeriesAtomicOpen(openArgs), { checkpoint: cp, network: networks.mutinynet });
  assert.deepEqual(composedSeries.arkTx.toPSBT(), builtSeries.arkTx.toPSBT());
  assert.equal(composedSeries.checkpoints.length, 3);
  for (let i = 0; i < composedSeries.checkpoints.length; i += 1) {
    assert.deepEqual(composedSeries.checkpoints[i]!.toPSBT(), builtSeries.checkpoints[i]!.toPSBT());
  }

  // Cached OperatorInfo path (Kukks's PartialOperatorProvider pattern) builds identically without inventing fields.
  const cachedInfo: OperatorInfo = {
    version: "0.9.27",
    signerPubkey: `02${bytesToHex(OP_KEY)}`,
    forfeitPubkey: "",
    forfeitAddress: "",
    checkpointTapscript: bytesToHex(cp.script),
    network: "bitcoin",
    deprecatedSigners: [],
    digest: "",
    serviceStatus: {},
    sessionDuration: 30n,
    unilateralExitDelay: 2_048n,
    boardingExitDelay: 2_048n,
    utxoMinAmount: 330n,
    utxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    vtxoMaxAmount: -1n,
    dust: 330n,
    fees: { intentFee: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" }, txFeeRate: "0" },
  };
  const infoBuilt = await buildPlannedCovenantTx(planSeriesAtomicOpen(openArgs), {
    operatorInfo: cachedInfo,
    network: networks.bitcoin,
  });
  assert.deepEqual(infoBuilt.arkTx.toPSBT(), builtSeries.arkTx.toPSBT());

  // Non-default OPERATOR_EXIT_DELAY (e.g. 86,528s on mainnet/regtest) builds cleanly offline.
  const customExitDelay = 86_528n;
  const customOpen = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    series,
    collateral: 100_000n,
    payoutAmount: 10_000n,
    deadline: DEADLINE,
    exitDelay: customExitDelay,
  });
  const customIntentTx = makePrevTx(customOpen.intentPkScript, 100_000n + CARRIER_SATS);
  const customBuilt = await buildPlannedCovenantTx(
    planSeriesAtomicOpen({
      ...openArgs,
      openIntent: customOpen,
      intentCoin: { txid: customIntentTx.id, vout: 0, value: 100_000n + CARRIER_SATS, prevTx: customIntentTx.unsignedTx, expiresAt: 1_760_000_000 },
    }),
    { checkpoint: cp, network: networks.bitcoin },
  );
  assert.equal(customBuilt.checkpoints.length, 3);

  // Regtest block-typed checkpoints build cleanly offline when network is explicit, and missing network is refused.
  const blockCp = CSVMultisigTapscript.encode({
    pubkeys: [OP_KEY],
    timelock: { type: "blocks", value: 144n },
  });
  await assert.rejects(
    // @ts-expect-error Offline callers must specify the network. Also check the runtime guard for JavaScript.
    () => buildPlannedCovenantTx(planSeriesAtomicOpen(openArgs), { checkpoint: blockCp }),
    /requires an explicit network/,
  );
  const blockBuilt = await buildPlannedCovenantTx(planSeriesAtomicOpen(openArgs), {
    checkpoint: blockCp,
    network: networks.regtest,
  });
  assert.equal(blockBuilt.checkpoints.length, 3);

  // composeCovenantTx refuses a client whose operator key mismatches the planned contract script.
  const wrongClient = await arkade.Arkade.connect({
    network: networks.mutinynet,
    arkade: {
      getInfo: async () => ({
        ...cachedInfo,
        network: "mutinynet",
        signerPubkey: `02${bytesToHex(WRITER_KEY)}`,
      }),
    },
    indexer: {
      getVtxos: async () => ({ vtxos: [] }),
      getVirtualTxs: async () => ({ txs: [] }),
    },
  });
  const fillPlan = planOrderFill({
    order,
    orderCoin: { txid: orderTxid, vout: 0, value: 100_000n, prevTx: orderPrevTx.unsignedTx },
    takerSpends: [
      {
        coin: { txid: takerTxid, vout: 0, value: CARRIER_SATS, prevTx: takerPrevTx.unsignedTx },
        tapLeafScript: takerVtxo.forfeit(),
        tapTree: takerVtxo.encode(),
      },
    ],
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 200_000n }],
    takerReceivePkScript: takerVtxo.pkScript,
  });
  assert.throws(
    () => composeCovenantTx(wrongClient, fillPlan),
    /reserved operatorKey parameter must match|does not match planned contract script/,
  );

  // buildPlainAssetTx refuses outputs that already contain an Extension when packets are passed.
  const dupPacket = new UnknownPacket(33, dlBytes);
  assert.throws(
    () =>
      buildPlainAssetTx(
        [
          {
            coin: { txid: takerTxid, vout: 0, value: CARRIER_SATS, prevTx: takerPrevTx.unsignedTx },
            tapLeafScript: takerVtxo.forfeit(),
            tapTree: takerVtxo.encode(),
          },
        ],
        [
          { script: takerVtxo.pkScript, amount: CARRIER_SATS },
          Extension.create([dupPacket]).txOut(),
        ],
        [dupPacket],
        cp,
      ),
    /already contain an Extension/,
  );

  // planSeriesOpenCancel merges duplicate mixed-case asset IDs and rejects non-positive amounts.
  const cancelPlan = planSeriesOpenCancel({
    openIntent,
    intentCoin: {
      txid: intentPrevTx.id,
      vout: 0,
      value: 100_000n + CARRIER_SATS,
      prevTx: intentPrevTx.unsignedTx,
      assets: [
        { assetId: USD_ASSET_ID.toUpperCase(), amount: 400n },
        { assetId: USD_ASSET_ID.toLowerCase(), amount: 600n },
      ],
    },
  });
  assert.equal(cancelPlan.assets?.length, 1);
  assert.equal(cancelPlan.assets?.[0]?.inputs[0]?.amount, 1_000n);
  assert.throws(
    () =>
      planSeriesOpenCancel({
        openIntent,
        intentCoin: {
          txid: intentPrevTx.id,
          vout: 0,
          value: 100_000n + CARRIER_SATS,
          prevTx: intentPrevTx.unsignedTx,
          assets: [{ assetId: USD_ASSET_ID, amount: 0n }],
        },
      }),
    /must be positive/,
  );
});
