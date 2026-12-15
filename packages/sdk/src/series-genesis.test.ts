import assert from "node:assert/strict";
import { test } from "vitest";

import { asset, Extension, networks, Transaction } from "@arkade-os/sdk";

import {
  bindSeries,
  bindSeriesGenesisVault,
  buildSeriesGenesisOutputs,
  buildPlannedCovenantTx,
  planSeriesGenesisVaultBind,
  bytesToHex,
  CARRIER_SATS,
  verifySeriesGenesis,
  verifySeriesLive,
} from "./index.js";
import {
  p2trFromKey,
  OP_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  PUBLISHER_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  USD_ASSET_ID,
  EXPIRY,
  testCheckpoint,
} from "./test-fixtures.js";

test("genesis audit requires burn, distinct lane spends and live control holders", async () => {
  const cp = testCheckpoint();
  const genVault = bindSeriesGenesisVault({ operatorKey: OP_KEY, publisherPk: PUBLISHER_KEY });
  const pubScript = p2trFromKey(PUBLISHER_KEY);
  const { outputs: genOuts } = buildSeriesGenesisOutputs({
    genesisVaultPkScript: genVault.pkScript,
    publisherPkScript: pubScript,
    laneCount: 2,
    totalInputSats: 2_000n,
  });
  const genesisTx = new Transaction({ version: 3 });
  genesisTx.addInput({ txid: "77".repeat(32), index: 0 });
  for (const o of genOuts) genesisTx.addOutput(o);
  const genId = genesisTx.id.toLowerCase();

  const series = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: genId,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });

  // Build valid placeholder burn tx
  const burnPkt = asset.Packet.create([
    asset.AssetGroup.create(
      asset.AssetId.fromString(series.assetIds.longAssetId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [],
      [],
    ),
    asset.AssetGroup.create(
      asset.AssetId.fromString(series.assetIds.shortAssetId),
      null,
      [asset.AssetInput.create(0, 1n)],
      [],
      [],
    ),
  ]);
  const placeholderBurnTx = new Transaction({ version: 3 });
  placeholderBurnTx.addInput({ txid: genId, index: 2 });
  placeholderBurnTx.addOutput({ script: pubScript, amount: 1_340n });
  placeholderBurnTx.addOutput(Extension.create([burnPkt]).txOut());

  const makeBind = async (vout: number) => {
    const lane = { txid: genId, vout, value: CARRIER_SATS, prevTx: genesisTx.unsignedTx };
    const built = await buildPlannedCovenantTx(
      planSeriesGenesisVaultBind({
        genesisVault: genVault,
        laneCoin: lane,
        controlAssetId: series.assetIds.controlAssetId,
        mintPkScript: series.mintPkScript,
        mintProgramKey: series.mintProgramKey,
        publisherSig: new Uint8Array(64).fill(1),
      }),
      { checkpoint: cp, network: networks.mutinynet },
    );
    return { tx: built.arkTx, cpTx: built.checkpoints[0]! };
  };
  const b0 = await makeBind(0);
  const b1 = await makeBind(1);
  const cpMap = new Map<string, { txid: string; vout: number }>([
    [`${b0.cpTx.id.toLowerCase()}:0`, { txid: genId, vout: 0 }],
    [`${b1.cpTx.id.toLowerCase()}:0`, { txid: genId, vout: 1 }],
    [`${genId}:2`, { txid: genId, vout: 2 }],
  ]);
  const resolveSpentOutpoint = (txid: string, vout: number) =>
    cpMap.get(`${txid.toLowerCase()}:${vout}`) ?? null;
  const mintHex = bytesToHex(series.mintPkScript);

  // Offline without liveControlHolders -> structuralOnly = true
  const offline = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.structuralOnly, true);

  // Full live audit passes when both lanes sit at SeriesMint
  const liveOk = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
    liveControlHolders: [
      { txid: b0.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
      { txid: b1.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
    ],
  });
  assert.equal(liveOk.ok, true);
  assert.equal(liveOk.structuralOnly, false);

  // duplicate [b0, b0] rejected
  const dupBind = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b0.tx],
    resolveSpentOutpoint,
  });
  assert.equal(dupBind.ok, false);
  assert.ok(dupBind.errors.some((e) => e.includes("duplicate bindTx")));

  // leaked controlAsset held at publisher key rejected
  const leaked = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
    liveControlHolders: [
      { txid: b0.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
      { txid: b1.tx.id, vout: 0, pkScriptHex: bytesToHex(pubScript), amount: 1n },
    ],
  });
  assert.equal(leaked.ok, false);
  assert.ok(leaked.errors.some((e) => e.includes("not SeriesMint")));

  // Case E Attack: Long/Short controlled by foreign asset instead of ByGroup(0) rejected
  const foreignRef = asset.AssetRef.fromId(asset.AssetId.fromString(USD_ASSET_ID));
  const evilPkt = asset.Packet.create([
    asset.AssetGroup.create(null, null, [], [asset.AssetOutput.create(0, 1n)], []),
    asset.AssetGroup.create(null, foreignRef, [], [asset.AssetOutput.create(1, 1n)], []),
    asset.AssetGroup.create(null, foreignRef, [], [asset.AssetOutput.create(1, 1n)], []),
  ]);
  const evilGenesis = new Transaction({ version: 3 });
  evilGenesis.addInput({ txid: "88".repeat(32), index: 0 });
  evilGenesis.addOutput({ script: genVault.pkScript, amount: CARRIER_SATS });
  evilGenesis.addOutput({ script: pubScript, amount: 1_000n });
  evilGenesis.addOutput(Extension.create([evilPkt]).txOut());
  const evilRes = verifySeriesGenesis({
    genesisTx: evilGenesis,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx],
  });
  assert.equal(evilRes.ok, false);
  assert.ok(evilRes.errors.some((e) => e.includes("reference group 0")));

  // verifySeriesLive rejects a lying indexer returning a tx whose txid differs from the requested id
  const fakeGenesisId = "ab".repeat(32);
  const mismatchedAudit = await verifySeriesLive({
    genesisTxid: fakeGenesisId,
    placeholderBurnTxid: placeholderBurnTx.id,
    bindTxids: [b0.tx.id],
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    indexer: {
      getVirtualTx: async (id) => (id === fakeGenesisId ? genesisTx : id === placeholderBurnTx.id ? placeholderBurnTx : b0.tx),
      getLiveControlHolders: async () => [],
    },
  });
  assert.equal(mismatchedAudit.ok, false);
  assert.ok(mismatchedAudit.errors.some((e) => e.includes("mismatched genesis txid")));
});
