import assert from "node:assert/strict";
import { test } from "vitest";

import {
  computeNclLoanTerms,
  priceSeriesIndicative,
  quoteOptionPremium,
  quoteSeriesExit,
  quoteSeriesOpen,
  quoteSeriesTrade,
  rankOrderQuotes,
  rankSeriesCashlessExitQuotes,
  rankSeriesOpenQuotes,
  rankSeriesUsdRepayQuotes,
  strike2FromCap,
} from "./index.js";

test("series open/exit pricing enforces non-negative APR floor and fail-closed fundingRate", () => {
  const nowSec = Math.floor(Date.UTC(2026, 11, 11, 0, 0, 0) / 1000);
  const expiry = BigInt(Math.floor(Date.UTC(2027, 2, 26, 8, 0, 0) / 1000));
  const series = { kind: 0 as const, strike1: 2_400_000n, strike2: 8_000_000n, expiry };
  const env = {
    spotCents: 6_800_000,
    vol: 0.58,
    limitVol: 0.54,
    fundingRate: 0.04,
    financingSpreadBps: 75,
    extrinsicSpreadBps: 300,
    nowSec,
  };

  assert.equal(priceSeriesIndicative(series, { ...env, fundingRate: 0 }), null);

  const ind = priceSeriesIndicative(series, env);
  assert.ok(ind !== null && ind.advanceCentsPerBtc !== null && ind.simpleApr !== null);
  assert.ok(ind.advanceCentsPerBtc <= series.strike1);
  assert.ok(ind.simpleApr >= 0);

  const openRes = quoteSeriesOpen({
    series,
    loanAmountCents: 100_000n, // $1,000
    payoutRail: "usd",
    usdDecimals: 6,
    env,
  });
  assert.equal(openRes.ok, true);
  if (openRes.ok) {
    assert.ok(openRes.quote.repaymentAmountCents >= openRes.quote.loanAmountCents);
    assert.equal(openRes.quote.payoutAmount, 1_000_000_000n);
    const terms = computeNclLoanTerms({
      loanAmountCents: openRes.quote.loanAmountCents,
      btcNotionalSats: openRes.quote.btcNotionalSats,
      spotCents: BigInt(env.spotCents),
      strike1: series.strike1,
      strike2: series.strike2,
      tenorSeconds: Number(expiry) - nowSec,
    });
    assert.ok(terms.simpleApr >= 0);
    assert.equal(
      strike2FromCap(terms.capAmountCents!, openRes.quote.btcNotionalSats, {
        strike1: series.strike1,
        gridStepCents: 100_000n,
      }),
      8_000_000n,
    );
  }

  const exitCashless = quoteSeriesExit({
    series,
    mode: "cashless",
    btcNotionalSats: 5_000_000n,
    env,
  });
  assert.equal(exitCashless.ok, true);
  const exitUsd = quoteSeriesExit({
    series,
    mode: "usd_repay",
    btcNotionalSats: 5_000_000n,
    usdDecimals: 6,
    env,
  });
  assert.equal(exitUsd.ok, true);

  // Bilateral deep-ITM collateral-funded quote works cleanly too
  const biQuote = quoteOptionPremium({
    kind: 7,
    side: 1,
    collateral: 5_000_000n,
    spotCents: 6_800_000,
    strikeCents: 2_400_000,
    limitCents: 8_000_000,
    years: 105 / 365,
    vol: 0.58,
    limitVol: 0.54,
    fundingMode: 1,
    fundingRate: 0.04,
  });
  assert.ok(biQuote !== null && biQuote.advanceSats > 0n);
});

test("multi-MM quote ranking rejects mismatched seriesId, sizes, and expired quotes", () => {
  const nowSec = 1_750_000_000;
  const openRanked = rankSeriesOpenQuotes(
    [
      {
        quoteId: "spoof-series",
        mmId: "evil",
        seriesId: "other",
        loanAmountCents: 100_000n,
        btcNotionalSats: 10_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "spoof-size",
        mmId: "evil",
        seriesId: "s1",
        loanAmountCents: 100n,
        btcNotionalSats: 10_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "expired",
        mmId: "stale",
        seriesId: "s1",
        loanAmountCents: 100_000n,
        btcNotionalSats: 2_000_000n,
        validUntil: nowSec - 1,
      },
      {
        quoteId: "honest-high",
        mmId: "mm-b",
        seriesId: "s1",
        loanAmountCents: 100_000n,
        btcNotionalSats: 4_500_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "honest-best",
        mmId: "mm-a",
        seriesId: "s1",
        loanAmountCents: 100_000n,
        btcNotionalSats: 4_400_000n,
        validUntil: nowSec + 60,
      },
    ],
    { seriesId: "s1", loanAmountCents: 100_000n, nowSec },
  );
  assert.deepEqual(
    openRanked.map((q) => q.quoteId),
    ["honest-best", "honest-high"],
  );

  const repayRanked = rankSeriesUsdRepayQuotes(
    [
      {
        quoteId: "wrong-size",
        mmId: "evil",
        seriesId: "s1",
        btcNotionalSats: 1_000_000n,
        repayUsdCents: 1n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "ok",
        mmId: "mm-a",
        seriesId: "s1",
        btcNotionalSats: 4_400_000n,
        repayUsdCents: 101_500n,
        validUntil: nowSec + 60,
      },
    ],
    { seriesId: "s1", btcNotionalSats: 4_400_000n, nowSec },
  );
  assert.deepEqual(
    repayRanked.map((q) => q.quoteId),
    ["ok"],
  );

  const cashlessRanked = rankSeriesCashlessExitQuotes(
    [
      {
        quoteId: "spoof-big",
        mmId: "evil",
        seriesId: "s1",
        longQtySats: 500_000_000n,
        netBtcOutSats: 400_000_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "honest",
        mmId: "mm-a",
        seriesId: "s1",
        longQtySats: 4_400_000n,
        netBtcOutSats: 2_800_000n,
        validUntil: nowSec + 60,
      },
    ],
    { seriesId: "s1", longQtySats: 4_400_000n, nowSec },
  );
  assert.deepEqual(
    cashlessRanked.map((q) => q.quoteId),
    ["honest"],
  );
});

test("ranking isolates issuers and validates trade sizes and payment units", () => {
  // rankSeriesOpenQuotes isolates independent issuers by genesisTxid/longAssetId and comparable Rail A BTC payouts
  const nowSec = 1_750_000_000;
  const expiry = 1_806_048_000n;
  const multiIssuer = [
    {
      quoteId: "qA",
      mmId: "mmA",
      seriesId: "s-same",
      genesisTxid: "aa".repeat(32),
      longAssetId: "aa".repeat(32) + "0100",
      payoutAmount: 2_000_000n,
      loanAmountCents: 100_000n,
      btcNotionalSats: 2_144_129n,
      validUntil: nowSec + 60,
    },
    {
      quoteId: "qB",
      mmId: "mmB",
      seriesId: "s-same",
      genesisTxid: "bb".repeat(32),
      longAssetId: "bb".repeat(32) + "0100",
      payoutAmount: 2_000_000n,
      loanAmountCents: 100_000n,
      btcNotionalSats: 2_100_000n,
      validUntil: nowSec + 60,
    },
    {
      quoteId: "qA-small-payout",
      mmId: "mmC",
      seriesId: "s-same",
      genesisTxid: "aa".repeat(32),
      longAssetId: "aa".repeat(32) + "0100",
      payoutAmount: 1_980_000n,
      loanAmountCents: 100_000n,
      btcNotionalSats: 2_122_688n,
      validUntil: nowSec + 60,
    },
  ];
  const filtered = rankSeriesOpenQuotes(multiIssuer, {
    seriesId: "s-same",
    loanAmountCents: 100_000n,
    nowSec,
    genesisTxid: "aa".repeat(32),
    longAssetId: "aa".repeat(32) + "0100",
    expectedPayoutAmount: 2_000_000n,
  });
  assert.deepEqual(
    filtered.map((q) => q.quoteId),
    ["qA"],
  );

  // Generic product-neutral rankOrderQuotes filters strictly by instrument, give/want, partial policy, and minFill
  const usdAsset = "ff".repeat(32) + "0000";
  const orderRanked = rankOrderQuotes(
    [
      {
        quoteId: "best",
        makerId: "mm1",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 55_000_000n },
        allowPartial: true,
        minFill: 10_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "worse",
        makerId: "mm2",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 52_000_000n },
        allowPartial: true,
        minFill: 10_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "minfill-too-big",
        makerId: "mm3",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 99_000_000n },
        allowPartial: true,
        minFill: 50_000n,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "wrong-asset",
        makerId: "mm4",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: "ee".repeat(32) + "0000", amount: 99_000_000n },
        allowPartial: true,
        minFill: 10_000n,
        validUntil: nowSec + 60,
      },
    ],
    {
      instrumentId: "inst-1",
      give: { kind: "btc", amount: 100_000n },
      want: { kind: "asset", assetId: usdAsset },
      nowSec,
      expectedAllowPartial: true,
      maxMinFill: 20_000n,
    },
  );
  assert.deepEqual(
    orderRanked.map((q) => q.quoteId),
    ["best", "worse"],
  );

  // Expired contractual deadlines and quotes whose validUntil exceeds deadline are excluded from ranking
  const deadlineRanked = rankOrderQuotes(
    [
      {
        quoteId: "expired-deadline",
        makerId: "mm-stale-deadline",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 99_000_000n },
        allowPartial: false,
        minFill: 100_000n,
        deadline: nowSec + 30,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "valid-after-deadline",
        makerId: "mm-bad-window",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 98_000_000n },
        allowPartial: false,
        minFill: 100_000n,
        deadline: nowSec + 50,
        validUntil: nowSec + 60,
      },
      {
        quoteId: "live-honest",
        makerId: "mm-ok",
        instrumentId: "inst-1",
        give: { kind: "btc", amount: 100_000n },
        want: { kind: "asset", assetId: usdAsset, amount: 55_000_000n },
        allowPartial: false,
        minFill: 100_000n,
        deadline: nowSec + 60,
        validUntil: nowSec + 60,
      },
    ],
    {
      instrumentId: "inst-1",
      give: { kind: "btc", amount: 100_000n },
      want: { kind: "asset", assetId: usdAsset },
      nowSec: nowSec + 31,
      expectedAllowPartial: false,
    },
  );
  assert.deepEqual(
    deadlineRanked.map((q) => q.quoteId),
    ["live-honest"],
  );

  // quoteSeriesTrade fails closed at 18 decimals (exceeds ORDER_MAX_UNITS = 10^15) while 6 & 12 succeed
  const env = { nowSec: Number(expiry) - 30 * 86_400, spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05 };
  const terms = { kind: 0 as const, strike1: 5_000_000n, strike2: 0n, expiry };
  assert.equal(
    quoteSeriesTrade({
      series: terms,
      side: "buy",
      tokenSide: "long",
      qtySats: 10_000_000n,
      settlementRail: "usd",
      usdDecimals: 6,
      env,
    }).ok,
    true,
  );
  assert.equal(
    quoteSeriesTrade({
      series: terms,
      side: "buy",
      tokenSide: "long",
      qtySats: 10_000_000n,
      settlementRail: "usd",
      usdDecimals: 12,
      env,
    }).ok,
    true,
  );
  const dec18 = quoteSeriesTrade({
    series: terms,
    side: "buy",
    tokenSide: "long",
    qtySats: 10_000_000n,
    settlementRail: "usd",
    usdDecimals: 18,
    env,
  });
  assert.equal(dec18.ok, false);
  if (!dec18.ok) assert.match(dec18.reason, /OrderIntent max units/);

  // REVIEW.md:104: priceSeriesIndicative returns null for NCL loan fields on kind 1 puts
  const putInd = priceSeriesIndicative({ kind: 1, strike1: 4_500_000n, strike2: 0n, expiry }, env);
  assert.ok(putInd !== null);
  assert.equal(putInd.kind, 1);
  assert.equal(putInd.openingLtv, null);
  assert.equal(putInd.simpleApr, null);
  assert.equal(putInd.advanceCentsPerBtc, null);
  assert.equal(putInd.repaymentCentsPerBtc, null);
  assert.equal(putInd.capCentsPerBtc, null);
  assert.ok(putInd.fairLongFraction > 0 && putInd.totalPremiumFraction > putInd.fairLongFraction);
});
