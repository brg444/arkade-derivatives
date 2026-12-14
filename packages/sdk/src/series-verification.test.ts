import assert from "node:assert/strict";
import test from "node:test";

import {
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesOpenIntent,
  bytesToHex,
  CARRIER_SATS,
  formatSeriesSymbol,
  NATIVE_SERIES_PROGRAM_VERSION,
  seriesId,
  VerificationError,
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
} from "./test-fixtures.js";

test("wallet checks payout scripts, mainnet pins, explicit program version, and exits", () => {
  const nowSec = 1_750_000_000;
  const boundMainnet = bindSeries({
    operatorKey: OP_KEY,
    hrp: "ark",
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
  const sid = seriesId({
    network: "bitcoin",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
  });
  const wireSeries = {
    series_id: sid,
    symbol: formatSeriesSymbol({ kind: 0, strike1: 2_400_000n, strike2: 8_000_000n, expiry: EXPIRY }),
    network: "bitcoin",
    kind: 0 as const,
    strike1: "2400000",
    strike2: "8000000",
    expiry: Number(EXPIRY),
    genesis_txid: GENESIS_TXID,
    control_asset_id: boundMainnet.assetIds.controlAssetId,
    long_asset_id: boundMainnet.assetIds.longAssetId,
    short_asset_id: boundMainnet.assetIds.shortAssetId,
    vault_address: boundMainnet.vaultAddress,
    mint_address: boundMainnet.mintAddress,
    vault_pk_script: bytesToHex(boundMainnet.vaultPkScript),
    mint_pk_script: bytesToHex(boundMainnet.mintPkScript),
    oracle_pk: bytesToHex(ORACLE_A_KEY),
    oracle_b_pk: bytesToHex(ORACLE_B_KEY),
    oracle_c_pk: bytesToHex(ORACLE_C_KEY),
    backup_pk_a: bytesToHex(BACKUP_A_KEY),
    backup_pk_b: bytesToHex(BACKUP_B_KEY),
    keeper_pk_a: bytesToHex(KEEPER_A_KEY),
    keeper_pk_b: bytesToHex(KEEPER_B_KEY),
    lane_count: 8,
  };

  // Mainnet refuses unpinned backup/oracle keys
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: wireSeries,
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: { oraclePkHex: bytesToHex(ORACLE_A_KEY) },
      }),
    (err) => err instanceof VerificationError && err.code === "mainnet_pin_required",
  );

  // Mainnet requires all 7 independent pins (3 oracles, 2 guardians, 2 keepers); omitting or mismatching any fails
  const all7Pins = {
    oraclePkHex: bytesToHex(ORACLE_A_KEY),
    oracleBPkHex: bytesToHex(ORACLE_B_KEY),
    oracleCPkHex: bytesToHex(ORACLE_C_KEY),
    backupPkAHex: bytesToHex(BACKUP_A_KEY),
    backupPkBHex: bytesToHex(BACKUP_B_KEY),
    keeperPkAHex: bytesToHex(KEEPER_A_KEY),
    keeperPkBHex: bytesToHex(KEEPER_B_KEY),
  };
  for (const field of Object.keys(all7Pins) as Array<keyof typeof all7Pins>) {
    const omitted = { ...all7Pins };
    delete omitted[field];
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: omitted,
        }),
      (err) => err instanceof VerificationError && err.code === "mainnet_pin_required",
      `mainnet must require pinned ${field}`,
    );
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: { ...all7Pins, [field]: bytesToHex(WRITER_KEY) },
        }),
      (err) => err instanceof VerificationError && err.code === "key_pin_mismatch",
      `mainnet must reject mismatched ${field}`,
    );
  }

  // Mainnet passes when all 7 keys are pinned and match
  const verifiedSeries = verifySeriesDescriptor({
    wire: wireSeries,
    expectedNetwork: "bitcoin",
    operator: { operatorKey: OP_KEY },
    pins: all7Pins,
  });

  const userPayoutHex = bytesToHex(p2trFromKey(PAYOUT_KEY));
  const evilPayoutHex = bytesToHex(p2trFromKey(WRITER_KEY));
  const honestRailA = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    series: verifiedSeries,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAmount: 2_000_000n, // $1,000 @ $50,000 spot
    deadline: BigInt(nowSec + 120),
  });
  const baseRailAWire = {
    quote_id: "ab".repeat(32),
    mm_id: "mm-1",
    series_id: sid,
    preview: false,
    payout_rail: "btc" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: "2000000",
    payout_asset_id: null,
    payout_pk_script: userPayoutHex,
    intent_address: honestRailA.intentAddress,
    intent_pk_script: bytesToHex(honestRailA.intentPkScript),
    deadline: nowSec + 120,
    valid_until: nowSec + 120,
    min_coin_expiry: nowSec + 86_400,
  };

  // Control: honest Rail A passes
  const verifiedOpen = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailAWire,
    series: verifiedSeries,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: userPayoutHex,
    maxCollateralSats: 4_444_000n,
    walletSpotCents: 5_000_000,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedOpen.requiredFundingSats, 4_400_000n + CARRIER_SATS);

  // Case A: desk redirects payout_pk_script -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_pk_script: evilPayoutHex },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_script_mismatch",
  );

  // Case B: $1,000 loan paid as 331 sats -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_amount: "331" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_below_loan_value",
  );

  // Case C: collateral exceeds wallet cap -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, btc_notional_sats: "100000000" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "collateral_exceeds_cap",
  );

  // Case D: Rail B junk asset or wrong units -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: {
          ...baseRailAWire,
          payout_rail: "usd",
          payout_asset_id: "00".repeat(34),
          payout_amount: "1",
        },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_asset_mismatch",
  );

  // Explicit program_version enforcement rejects missing, legacy, or unknown versions and mismatched scripts/keepers
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: wireSeries,
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "program_version_missing",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: "ncl_v1" },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "program_version_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION, vault_pk_script: evilPayoutHex },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "vault_script_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION, mint_pk_script: evilPayoutHex },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "mint_script_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, program_version: "unknown_v99" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "program_version_mismatch",
  );

  // Exit quote verifier validates usd_repay pinned asset and full Bitcoin return
  const boundExit = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: BigInt(nowSec + 120),
  });
  const verifiedExit = verifySeriesExitQuote({
    deskUrl: "https://desk.example",
    wire: {
      quote_id: "cd".repeat(32),
      mm_id: "mm-1",
      series_id: sid,
      preview: false,
      mode: "usd_repay",
      btc_notional_sats: "4400000",
      min_btc_out_sats: "4400000",
      repay_usd_cents: "101500",
      repay_usd_units: "1015000000",
      usd_asset_id: USD_ASSET_ID,
      intent_address: boundExit.intentAddress,
      intent_pk_script: bytesToHex(boundExit.intentPkScript),
      deadline: nowSec + 120,
      valid_until: nowSec + 120,
    },
    series: verifiedSeries,
    expectedMode: "usd_repay",
    expectedBtcNotionalSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedExit.repayUsdCents, 101_500n);
});
