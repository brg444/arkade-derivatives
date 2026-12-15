import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { DefaultVtxo } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesGenesisVault,
  bindSeriesOpenIntent,
  buildSeriesAtomicOpen,
  buildSeriesExitFill,
  buildSeriesOpenCancel,
  buildSeriesTokenBurn,
  buildSeriesVaultBurn,
  buildSeriesVaultMerge,
  buildSeriesVaultRedeem,
  btcUsdFixDigest,
  CARRIER_SATS,
  formatSeriesSymbol,
  hexToBytes,
  requiredOpenIntentFundingSats,
  seriesVaultRemainderTopUpSats,
  signSeriesGenesisBind,
} from "./index.js";
import {
  privFromByte,
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  PUBLISHER_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  USD_ASSET_ID,
  EXPIRY,
  DEADLINE,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("borrower-funded 330-sat Long carrier, kind 0 & kind 1 quorum redeem, exit, burn, merge, and genesis bind signing", async () => {
  const cp = testCheckpoint();
  const genVault = bindSeriesGenesisVault({ operatorKey: OP_KEY, publisherPk: PUBLISHER_KEY });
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

  // signSeriesGenesisBind signs exact checkpoint-bound ArkadeTapSighash
  const laneCoin = {
    txid: GENESIS_TXID,
    vout: 0,
    value: CARRIER_SATS,
    prevTx: dummyPrevTx(genVault.pkScript, CARRIER_SATS),
  };
  const signedBind = await signSeriesGenesisBind({
    genesisVault: genVault,
    laneCoin,
    controlAssetId: series.assetIds.controlAssetId,
    mintPkScript: series.mintPkScript,
    mintProgramKey: series.mintProgramKey,
    publisherSigner: privFromByte(0x09),
    checkpoint: cp,
  });
  assert.equal(schnorr.verify(signedBind.signature, signedBind.sighash, PUBLISHER_KEY), true);

  // SeriesOpenIntent requires collateral + 330 sats (borrower-funded carrier)
  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: DEADLINE,
  });
  assert.equal(openIntent.requiredFundingSats, requiredOpenIntentFundingSats(4_400_000n));

  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const mmCoin = {
    txid: "cc".repeat(32),
    vout: 0,
    value: 660n, // 330 payout USD carrier + 330 MM Short carrier (ZERO MM dust subsidy for user Long!)
    prevTx: dummyPrevTx(mmDefault.pkScript, 660n),
  };
  const mintLane = {
    txid: "dd".repeat(32),
    vout: 0,
    value: CARRIER_SATS,
    prevTx: dummyPrevTx(series.mintPkScript, CARRIER_SATS),
    expiresAt: 1_760_000_000,
  };

  // Rejects locked == collateral (missing 330-sat borrower Long carrier)
  assert.throws(
    () =>
      buildSeriesAtomicOpen({
        series,
        controlAssetId: series.assetIds.controlAssetId,
        mintLaneCoin: mintLane,
        openIntent,
        intentCoin: {
          txid: "ee".repeat(32),
          vout: 0,
          value: 4_400_000n,
          prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n),
          expiresAt: 1_760_000_000,
        },
        mmSpends: [
          {
            coin: mmCoin,
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
            expiresAt: 1_760_000_000,
          },
        ],
        mmShortPkScript: mmDefault.pkScript,
        mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
        nowSec: 1_750_000_000,
        checkpoint: cp,
      }),
    /underfunded/,
  );

  // Accepts locked == collateral + 330n with exact balanced Bitcoin outputs (zero MM dust subsidy!)
  const builtOpen = buildSeriesAtomicOpen({
    series,
    controlAssetId: series.assetIds.controlAssetId,
    mintLaneCoin: mintLane,
    openIntent,
    intentCoin: {
      txid: "ee".repeat(32),
      vout: 0,
      value: 4_400_000n + CARRIER_SATS,
      prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS),
      expiresAt: 1_760_000_000,
    },
    mmSpends: [
      {
        coin: mmCoin,
        tapLeafScript: mmDefault.forfeit(),
        tapTree: mmDefault.encode(),
        expiresAt: 1_760_000_000,
      },
    ],
    mmShortPkScript: mmDefault.pkScript,
    mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
    nowSec: 1_750_000_000,
    checkpoint: cp,
  });
  assert.equal(builtOpen.arkTx.getOutput(1).amount, 4_400_000n);
  assert.equal(builtOpen.arkTx.getOutput(3).amount, CARRIER_SATS);

  // Runway check refuses coin expiring within 24h
  assert.throws(
    () =>
      buildSeriesAtomicOpen({
        series,
        controlAssetId: series.assetIds.controlAssetId,
        mintLaneCoin: { ...mintLane, expiresAt: 1_750_001_000 },
        openIntent,
        intentCoin: {
          txid: "ee".repeat(32),
          vout: 0,
          value: 4_400_000n + CARRIER_SATS,
          prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS),
          expiresAt: 1_760_000_000,
        },
        mmSpends: [
          {
            coin: mmCoin,
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
            expiresAt: 1_760_000_000,
          },
        ],
        mmShortPkScript: mmDefault.pkScript,
        mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
        nowSec: 1_750_000_000,
        checkpoint: cp,
      }),
    /runway too short/,
  );

  // Kind 1 (Inverse Put Spread) quorum redemption works identically through buildSeriesVaultRedeem
  const [sample] = JSON.parse(
    readFileSync(new URL("../../../test/vm-parity/dia_samples.json", import.meta.url), "utf8"),
  );
  const putSeries = bindSeries({
    operatorKey: OP_KEY,
    kind: 1,
    strike1: 6_000_000n,
    strike2: 3_000_000n,
    expiry: BigInt(sample.expiry),
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  assert.equal(
    formatSeriesSymbol({ kind: 1, strike1: 5_000_000n, strike2: 3_000_000n, expiry: EXPIRY }),
    "PUT-20270326-K50000-F30000",
  );

  const digest = btcUsdFixDigest({
    expiry: BigInt(sample.expiry),
    cents: BigInt(sample.cents),
    time: BigInt(sample.sampleTime),
  });
  const sigB = schnorr.sign(digest, privFromByte(0x05));
  const sigC = schnorr.sign(digest, privFromByte(0x06));

  const putVaultCoin = {
    txid: "f1".repeat(32),
    vout: 0,
    value: 4_000_000n,
    prevTx: dummyPrevTx(putSeries.vaultPkScript, 4_000_000n),
  };
  const tokCoin = {
    txid: "f2".repeat(32),
    vout: 0,
    value: CARRIER_SATS,
    prevTx: dummyPrevTx(mmDefault.pkScript, CARRIER_SATS),
  };
  const redemption: Parameters<typeof buildSeriesVaultRedeem>[0] = {
    series: putSeries,
    side: "long",
    vaultCoin: putVaultCoin,
    tokenSpends: [{ coin: tokCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode() }],
    tokenInputs: [{ tokenSpendIndex: 0, amount: 4_000_000n }],
    burnQty: 4_000_000n,
    fixing: {
      price: BigInt(sample.rawPrice),
      time: BigInt(sample.sampleTime),
      nonce: BigInt(sample.nonce),
      intentExpiry: BigInt(sample.intentExpiry),
      diaKey: 0n,
      sig: hexToBytes(sample.sigHex),
    },
    quorum: [
      { idx: 2, sig: sigC },
      { idx: 1, sig: sigB },
    ],
    recipientPkScript: mmDefault.pkScript,
    checkpoint: cp,
  };
  assert.throws(
    () =>
      buildSeriesVaultRedeem({
        ...redemption,
        fixing: { ...redemption.fixing, diaKey: 1n },
      }),
    /diaKey/,
  );
  const putRedeem = buildSeriesVaultRedeem(redemption);
  // The put pays floor(qty * (strike - spot) / spot) plus the returned carrier.
  const putPayout = (4_000_000n * (6_000_000n - 5_295_025n)) / 5_295_025n;
  assert.equal(putRedeem.arkTx.getOutput(0).amount, 4_000_000n - putPayout);
  assert.equal(putRedeem.arkTx.getOutput(1).amount, putPayout + CARRIER_SATS);

  // Burn, merge, open cancel, and exit fill helpers build clean balanced transactions
  const merged = buildSeriesVaultMerge({
    series,
    coinA: {
      txid: "11".repeat(32),
      vout: 0,
      value: 1_000_000n,
      prevTx: dummyPrevTx(series.vaultPkScript, 1_000_000n),
    },
    coinB: {
      txid: "22".repeat(32),
      vout: 0,
      value: 2_000_000n,
      prevTx: dummyPrevTx(series.vaultPkScript, 2_000_000n),
    },
    checkpoint: cp,
  });
  assert.equal(merged.arkTx.getOutput(0).amount, 3_000_000n);

  const burned = buildSeriesVaultBurn({
    series,
    vaultCoin: {
      txid: "33".repeat(32),
      vout: 0,
      value: 4_400_000n,
      prevTx: dummyPrevTx(series.vaultPkScript, 4_400_000n),
    },
    tokenSpends: [{ coin: tokCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode() }],
    longInputs: [{ tokenSpendIndex: 0, amount: 4_400_000n }],
    shortInputs: [{ tokenSpendIndex: 0, amount: 4_400_000n }],
    burnQty: 4_400_000n,
    recipientPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(burned.arkTx.getOutput(0).amount, 4_400_000n + CARRIER_SATS);

  const exitIntent = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: DEADLINE,
  });
  const exitFilled = buildSeriesExitFill({
    exitIntent,
    intentCoin: {
      txid: "44".repeat(32),
      vout: 0,
      value: CARRIER_SATS,
      prevTx: dummyPrevTx(exitIntent.intentPkScript, CARRIER_SATS),
      assets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    },
    mmSpends: [
      {
        coin: {
          txid: "55".repeat(32),
          vout: 0,
          value: 4_400_000n + CARRIER_SATS,
          prevTx: dummyPrevTx(mmDefault.pkScript, 4_400_000n + CARRIER_SATS),
        },
        tapLeafScript: mmDefault.forfeit(),
        tapTree: mmDefault.encode(),
      },
    ],
    mmTokenPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(exitFilled.arkTx.getOutput(0).amount, 4_400_000n + CARRIER_SATS);

  const openCanceled = buildSeriesOpenCancel({
    openIntent,
    intentCoin: {
      txid: "66".repeat(32),
      vout: 0,
      value: 4_400_000n + CARRIER_SATS,
      prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS),
    },
    auto: true,
    checkpoint: cp,
  });
  assert.equal(openCanceled.arkTx.lockTime, Number(DEADLINE));

  // seriesVaultRemainderTopUpSats identifies clean vs sub-dust vault remainders
  assert.equal(seriesVaultRemainderTopUpSats(4_533n, 4_532n), 329n);
  assert.equal(seriesVaultRemainderTopUpSats(4_532n, 4_532n), 0n);
  assert.equal(seriesVaultRemainderTopUpSats(10_000n, 5_467n), 0n);

  // buildSeriesExitFill rejects unexpected piggybacked assets when expectedAssets is supplied
  assert.throws(
    () =>
      buildSeriesExitFill({
        exitIntent,
        intentCoin: {
          txid: "e1".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyPrevTx(exitIntent.intentPkScript, CARRIER_SATS),
          assets: [
            { assetId: series.assetIds.longAssetId, amount: 4_400_000n },
            { assetId: USD_ASSET_ID, amount: 500n },
          ],
        },
        expectedAssets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
        mmSpends: [
          {
            coin: {
              txid: "e2".repeat(32),
              vout: 0,
              value: 4_400_000n + CARRIER_SATS,
              prevTx: dummyPrevTx(mmDefault.pkScript, 4_400_000n + CARRIER_SATS),
            },
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
          },
        ],
        mmTokenPkScript: mmDefault.pkScript,
        checkpoint: cp,
      }),
    /asset count mismatch/,
  );

  // buildSeriesTokenBurn retires unwanted tokens off-vault and reclaims carrier sats
  const holderDefault = new DefaultVtxo.Script({
    pubKey: HOLDER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const dustBurn = buildSeriesTokenBurn({
    tokenSpends: [
      {
        coin: {
          txid: "99".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyPrevTx(holderDefault.pkScript, CARRIER_SATS),
        },
        tapLeafScript: holderDefault.forfeit(),
        tapTree: holderDefault.encode(),
      },
    ],
    burnAssets: [{ assetId: series.assetIds.longAssetId, inputs: [{ tokenSpendIndex: 0, amount: 1n }] }],
    recipientPkScript: holderDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(dustBurn.arkTx.getOutput(0).amount, CARRIER_SATS);
});
