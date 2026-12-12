import assert from "node:assert/strict";
import test from "node:test";

import { DefaultVtxo } from "@arkade-os/sdk";

import {
  bindOrderIntent,
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesOpenIntent,
  buildSeriesExitFill,
  bytesToHex,
  CARRIER_SATS,
  seriesId,
  seriesVaultRemainderTopUpSats,
  VerificationError,
  verifyOrderQuote,
  verifySeriesDescriptor,
  verifySeriesExitQuote,
  verifySeriesOpenQuote,
} from "./index.js";
import {
  p2trFromKey,
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  PAYOUT_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  USD_ASSET_ID,
  EXPIRY,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("wallet rejects stale quotes, late openings and mismatched exit funding", () => {
  const cp = testCheckpoint();
  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2048n },
  });
  // A08: verifySeriesOpenQuote, verifySeriesExitQuote, and verifyOrderQuote reject stale valid_until;
  //      verifySeriesOpenQuote also rejects nowSec >= series.expiry or deadline >= series.expiry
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
  const verifiedSeries = verifySeriesDescriptor({
    wire: {
      series_id: seriesId({
        network: "mutinynet",
        kind: 0,
        strike1: 2_400_000n,
        strike2: 8_000_000n,
        expiry: EXPIRY,
      }),
      network: "mutinynet",
      kind: 0,
      strike1: "2400000",
      strike2: "8000000",
      expiry: Number(EXPIRY),
      genesis_txid: GENESIS_TXID,
      control_asset_id: series.assetIds.controlAssetId,
      long_asset_id: series.assetIds.longAssetId,
      short_asset_id: series.assetIds.shortAssetId,
      vault_address: series.vaultAddress,
      mint_address: series.mintAddress,
      vault_pk_script: bytesToHex(series.vaultPkScript),
      mint_pk_script: bytesToHex(series.mintPkScript),
      oracle_pk: bytesToHex(ORACLE_A_KEY),
      oracle_b_pk: bytesToHex(ORACLE_B_KEY),
      oracle_c_pk: bytesToHex(ORACLE_C_KEY),
      backup_pk_a: bytesToHex(BACKUP_A_KEY),
      backup_pk_b: bytesToHex(BACKUP_B_KEY),
      keeper_pk_a: bytesToHex(KEEPER_A_KEY),
      keeper_pk_b: bytesToHex(KEEPER_B_KEY),
      lane_count: 1,
    },
    expectedNetwork: "mutinynet",
    operator: { operatorKey: OP_KEY },
  });

  const nowSec = 1_750_000_000;
  const deadline = nowSec + 120;
  const openBound = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: BigInt(deadline),
  });
  const baseOpenWire = {
    quote_id: "aa".repeat(32),
    mm_id: "mm-1",
    series_id: verifiedSeries.seriesId,
    preview: false,
    payout_rail: "usd" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: "1000000000",
    payout_asset_id: USD_ASSET_ID,
    payout_pk_script: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    intent_address: openBound.intentAddress,
    intent_pk_script: bytesToHex(openBound.intentPkScript),
    deadline,
    valid_until: nowSec - 1, // stale quote TTL even though intent deadline is +120s!
  };
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example.com",
        wire: baseOpenWire,
        series: verifiedSeries,
        expectedPayoutRail: "usd",
        expectedLoanAmountCents: 100_000n,
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 5_000_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );
  // Post-maturity open rejected even with fresh valid_until and deadline
  const lateNow = Number(EXPIRY) + 1;
  const lateOpenBound = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: BigInt(lateNow + 120),
  });
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example.com",
        wire: {
          ...baseOpenWire,
          intent_address: lateOpenBound.intentAddress,
          intent_pk_script: bytesToHex(lateOpenBound.intentPkScript),
          deadline: lateNow + 120,
          valid_until: lateNow + 60,
        },
        series: verifiedSeries,
        expectedPayoutRail: "usd",
        expectedLoanAmountCents: 100_000n,
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 5_000_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec: lateNow,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "series_expired",
  );

  // Stale valid_until rejected on verifySeriesExitQuote & verifyOrderQuote
  const exitBound = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    minBtcOut: 2_000_000n,
    deadline: BigInt(deadline),
  });
  assert.throws(
    () =>
      verifySeriesExitQuote({
        deskUrl: "https://desk.example.com",
        wire: {
          quote_id: "bb".repeat(32),
          mm_id: "mm-1",
          series_id: verifiedSeries.seriesId,
          preview: false,
          mode: "cashless",
          btc_notional_sats: "4400000",
          min_btc_out_sats: "2000000",
          intent_address: exitBound.intentAddress,
          intent_pk_script: bytesToHex(exitBound.intentPkScript),
          deadline,
          valid_until: nowSec - 1,
        },
        series: verifiedSeries,
        expectedMode: "cashless",
        expectedBtcNotionalSats: 4_400_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );

  const ordBound = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    allowPartial: false,
    deadline: BigInt(deadline),
  });
  assert.throws(
    () =>
      verifyOrderQuote({
        venueUrl: "https://venue.example.com",
        network: "mutinynet",
        wire: {
          quote_id: "cc".repeat(32),
          maker_id: "mm-1",
          instrument_id: "BTC-USD",
          preview: false,
          give: { kind: "btc", amount: "100000" },
          want: { kind: "asset", asset_id: USD_ASSET_ID, amount: "50000000" },
          allow_partial: false,
          min_fill: "100000",
          order_address: ordBound.orderAddress,
          order_pk_script: bytesToHex(ordBound.orderPkScript),
          deadline,
          valid_until: nowSec - 1,
        },
        expectedInstrumentId: "BTC-USD",
        expectedGive: { kind: "btc", amount: 100_000n },
        expectedWant: { kind: "asset", assetId: USD_ASSET_ID },
        minAcceptableWantAmount: 50_000_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );

  // seriesVaultRemainderTopUpSats identifies clean vs 329-sat terminal-dust vault coins
  assert.equal(seriesVaultRemainderTopUpSats(4_533n, 4_532n), 329n);
  assert.equal(seriesVaultRemainderTopUpSats(4_532n, 4_532n), 0n);
  assert.equal(seriesVaultRemainderTopUpSats(10_000n, 5_467n), 0n);

  // buildSeriesExitFill enforces exact expectedAssets when provided
  assert.throws(
    () =>
      buildSeriesExitFill({
        exitIntent: exitBound,
        intentCoin: {
          txid: "e1".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyPrevTx(exitBound.intentPkScript, CARRIER_SATS),
          assets: [
            { assetId: series.assetIds.longAssetId, amount: 4_400_000n },
            { assetId: USD_ASSET_ID, amount: 500n }, // unexpected piggybacked asset!
          ],
        },
        expectedAssets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
        mmSpends: [
          {
            coin: {
              txid: "e2".repeat(32),
              vout: 0,
              value: 2_000_000n + CARRIER_SATS,
              prevTx: dummyPrevTx(mmDefault.pkScript, 2_000_000n + CARRIER_SATS),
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
  const cleanExitFill = buildSeriesExitFill({
    exitIntent: exitBound,
    intentCoin: {
      txid: "e1".repeat(32),
      vout: 0,
      value: CARRIER_SATS,
      prevTx: dummyPrevTx(exitBound.intentPkScript, CARRIER_SATS),
      assets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    },
    expectedAssets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    mmSpends: [
      {
        coin: {
          txid: "e2".repeat(32),
          vout: 0,
          value: 2_000_000n + CARRIER_SATS,
          prevTx: dummyPrevTx(mmDefault.pkScript, 2_000_000n + CARRIER_SATS),
        },
        tapLeafScript: mmDefault.forfeit(),
        tapTree: mmDefault.encode(),
      },
    ],
    mmTokenPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(cleanExitFill.arkTx.getOutput(0).amount, 2_000_000n + CARRIER_SATS);
});
