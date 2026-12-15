import assert from "node:assert/strict";
import { test } from "vitest";

import {
  priceSeriesIndicative,
  quoteOptionPremium,
  quoteSeriesTrade,
  rankOrderQuotes,
} from "./index.js";

test("series indicative pricing and trade quotes enforce fail-closed fundingRate and positive spreads", () => {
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
  assert.ok(ind !== null);
  assert.equal(ind.kind, 0);
  assert.ok(ind.fairLongFraction > 0 && ind.fairLongFraction < 1);
  assert.ok(ind.askLongFraction >= ind.fairLongFraction);
  assert.ok(ind.bidLongFraction <= ind.fairLongFraction);
  assert.ok(ind.askShortFraction >= ind.fairShortFraction);
  assert.ok(ind.daysToMaturity > 0);

  const putInd = priceSeriesIndicative({ kind: 1, strike1: 4_500_000n, strike2: 0n, expiry }, env);
  assert.ok(putInd !== null);
  assert.equal(putInd.kind, 1);
  assert.ok(putInd.fairLongFraction > 0 && putInd.askLongFraction > putInd.fairLongFraction);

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

test("rankOrderQuotes filters by instrument, rail, partial policy, minFill, and contractual deadline", () => {
  const nowSec = 1_750_000_000;
  const expiry = 1_806_048_000n;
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
});
