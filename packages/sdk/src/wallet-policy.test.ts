import assert from "node:assert/strict";
import test from "node:test";

import { DefaultVtxo } from "@arkade-os/sdk";

import {
  bindBilateralOption,
  bindOrderIntent,
  bindSeries,
  bindSeriesOpenIntent,
  buildOptionIntentCancel,
  buildSeriesTokenBurn,
  bytesToHex,
  CARRIER_SATS,
  formatSeriesSymbol,
  seriesId,
  submitEmulatorOffchain,
  VerificationError,
  verifyFilledSatoraPayoutCoin,
  verifyOrderQuote,
  verifySeriesDescriptor,
  verifySeriesOpenQuote,
} from "./index.js";
import {
  xOnlyFromByte,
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
  DEADLINE,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("wallet checks LTV, recovery delay, Satora expiry and loan eligibility", () => {
  const cp = testCheckpoint();
  const nowSec = 1_750_000_000;
  const deadline = nowSec + 120;
  const makeVerifiedSeries = (kind: 0 | 1, strike1: bigint) => {
    const b = bindSeries({
      operatorKey: OP_KEY,
      hrp: "tark",
      kind,
      strike1,
      strike2: 0n,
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
    return verifySeriesDescriptor({
      expectedNetwork: "mutinynet",
      operator: { operatorKey: OP_KEY },
      wire: {
        series_id: seriesId({ network: "mutinynet", kind, strike1, strike2: 0n, expiry: EXPIRY }),
        symbol: formatSeriesSymbol({ kind, strike1, strike2: 0n, expiry: EXPIRY }),
        network: "mutinynet",
        kind,
        strike1: strike1.toString(),
        strike2: "0",
        expiry: Number(EXPIRY),
        genesis_txid: GENESIS_TXID,
        control_asset_id: b.assetIds.controlAssetId,
        long_asset_id: b.assetIds.longAssetId,
        short_asset_id: b.assetIds.shortAssetId,
        vault_address: b.vaultAddress,
        mint_address: b.mintAddress,
        vault_pk_script: bytesToHex(b.vaultPkScript),
        mint_pk_script: bytesToHex(b.mintPkScript),
        oracle_pk: bytesToHex(ORACLE_A_KEY),
        oracle_b_pk: bytesToHex(ORACLE_B_KEY),
        oracle_c_pk: bytesToHex(ORACLE_C_KEY),
        backup_pk_a: bytesToHex(BACKUP_A_KEY),
        backup_pk_b: bytesToHex(BACKUP_B_KEY),
        keeper_pk_a: bytesToHex(KEEPER_A_KEY),
        keeper_pk_b: bytesToHex(KEEPER_B_KEY),
        lane_count: 4,
      },
    });
  };

  const verified0 = makeVerifiedSeries(0, 2_400_000n);
  const verified1 = makeVerifiedSeries(1, 4_500_000n);
  const usdUnits = 100_000n * 10_000n;
  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series: verified0,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: usdUnits,
    deadline: BigInt(deadline),
  });
  const baseRailBWire = {
    quote_id: "ab".repeat(32),
    mm_id: "mm",
    series_id: verified0.seriesId,
    preview: false,
    payout_rail: "usd" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: usdUnits.toString(),
    payout_asset_id: USD_ASSET_ID,
    payout_pk_script: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    opening_ltv: 0.95,
    intent_address: openIntent.intentAddress,
    intent_pk_script: bytesToHex(openIntent.intentPkScript),
    deadline,
    valid_until: deadline,
  };

  // Rail B with minOpeningLtv and NO walletSpotCents MUST reject
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: baseRailBWire,
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        minOpeningLtv: 0.9,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "missing_wallet_spot",
  );
  // without minOpeningLtv or walletSpotCents, openingLtv is null (NEVER desk's 0.95)
  const noSpotVerified = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailBWire,
    series: verified0,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "usd",
    expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    maxCollateralSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(noSpotVerified.openingLtv, null);

  // rogue desk exit_delay (~388 days) MUST be rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, exit_delay: 512 * 65_535 },
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "exit_delay_mismatch",
  );

  // post-fill Satora VHTLC expiry verification rejects short actual expiry and accepts covered expiry
  assert.throws(
    () =>
      verifyFilledSatoraPayoutCoin({
        payoutCoin: {
          pkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
          valueSats: 2_000_000n,
          expiresAtSec: nowSec + 4_000,
        },
        expectedVhtlcPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        expectedPayoutSats: 2_000_000n,
        vhtlcRefundLocktimeSec: nowSec + 3_600,
      }),
    (err) => err instanceof VerificationError && err.code === "satora_filled_coin_expiry_short",
  );
  assert.equal(
    verifyFilledSatoraPayoutCoin({
      payoutCoin: {
        pkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        valueSats: 2_000_000n,
        expiresAtSec: nowSec + 7_200,
      },
      expectedVhtlcPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
      expectedPayoutSats: 2_000_000n,
      vhtlcRefundLocktimeSec: nowSec + 3_600,
    }).requiredCoinExpirySec,
    nowSec + 5_400,
  );

  // verifySeriesOpenQuote refuses kind=1 put series
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, series_id: verified1.seriesId },
        series: verified1,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "series_kind_not_ncl",
  );

  // Product-neutral standard API: verifyOrderQuote handles buying kind=1 Put tokens for USD cleanly
  const putOrder = bindOrderIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    give: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    want: { kind: "asset", assetId: verified1.assetIds.longAssetId, amount: 1_000_000n },
    allowPartial: false,
    deadline: BigInt(deadline),
  });
  const verifiedOrder = verifyOrderQuote({
    venueUrl: "https://venue.example",
    network: "mutinynet",
    wire: {
      quote_id: "ef".repeat(32),
      maker_id: "mm-1",
      instrument_id: verified1.symbol,
      preview: false,
      give: { kind: "asset", asset_id: USD_ASSET_ID, amount: "50000000" },
      want: { kind: "asset", asset_id: verified1.assetIds.longAssetId, amount: "1000000" },
      allow_partial: false,
      min_fill: "50000000",
      order_address: putOrder.orderAddress,
      order_pk_script: bytesToHex(putOrder.orderPkScript),
      deadline,
      valid_until: deadline,
      exit_delay: 2_048,
    },
    expectedInstrumentId: verified1.symbol,
    expectedGive: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    expectedWant: { kind: "asset", assetId: verified1.assetIds.longAssetId },
    minAcceptableWantAmount: 1_000_000n,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedOrder.orderAddress, putOrder.orderAddress);

  // buildSeriesTokenBurn retires worthless tokens off-vault and reclaims carrier sats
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
    burnAssets: [{ assetId: verified1.assetIds.longAssetId, inputs: [{ tokenSpendIndex: 0, amount: 1n }] }],
    recipientPkScript: holderDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(dustBurn.arkTx.getOutput(0).amount, CARRIER_SATS);
});

test("legacy signing preserves both keys", async () => {
  const cp = testCheckpoint();
  // L5: legacy singleOperatorKey: false mode compiles distinct script & drives submitEmulatorOffchain
  const emuPub = Uint8Array.from([0x02, ...xOnlyFromByte(0x1f)]);
  const legacyOpt = bindBilateralOption({
    operatorKey: OP_KEY,
    singleOperatorKey: false,
    emulatorKey: emuPub,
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
  const nativeOpt = bindBilateralOption({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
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
  assert.notEqual(bytesToHex(legacyOpt.intentPkScript), bytesToHex(nativeOpt.intentPkScript));
  const legacyCancel = buildOptionIntentCancel({
    option: legacyOpt,
    intentCoin: {
      txid: "aa".repeat(32),
      vout: 0,
      value: 500_000n,
      prevTx: dummyPrevTx(legacyOpt.intentPkScript, 500_000n),
    },
    auto: false,
    checkpoint: cp,
  });
  let sawCheckpoints = 0;
  const emuRes = await submitEmulatorOffchain(legacyCancel, {
    submitTx: async (arkTxB64: string, cps: string[]) => {
      sawCheckpoints = cps.length;
      return { signedArkTx: arkTxB64, signedCheckpointTxs: cps };
    },
  });
  assert.equal(emuRes.txid, legacyCancel.arkTx.id);
  assert.equal(sawCheckpoints, 1);
});
