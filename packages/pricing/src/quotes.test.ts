import assert from "node:assert/strict";
import { test } from "vitest";

import {
  deepItmSpreadFraction,
  DUST_SATS,
  MIN_MINT_SATS,
  ORDER_MAX_UNITS,
  priceSeriesIndicative,
  Q_MAX,
  quoteOptionPremium,
  quoteSeriesBuyBySpend,
  quoteSeriesTrade,
  rankOrderQuotes,
} from "./index.js";
import {
  b76CallFractionBtc,
  b76PutFractionBtc,
  resolveForwardAndStrikePv,
} from "./black76.js";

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

test("deepItmSpreadFraction preserves exact ITM parity, stays continuous at ATM, and tapers OTM spreads", () => {
  const spotCents = 7_000_000;
  const years = 90 / 365;
  const vol = 0.6;
  const limitVol = 0.55;
  const fundingRate = 0.05;
  const finBps = 200;
  const extBps = 300;
  const { forward } = resolveForwardAndStrikePv(spotCents, 3_500_000, years, { fundingRate });

  // Exact bit-for-bit parity for ITM uncapped and capped calls (K1 < F < K2)
  for (const [kind, strikeCents, limitCents] of [
    [0, 3_500_000, 0],
    [7, 3_500_000, 9_500_000],
  ] as const) {
    const actual = deepItmSpreadFraction({
      kind,
      spotCents,
      strikeCents,
      limitCents,
      years,
      vol,
      limitVol,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
    });
    const putBtc = b76PutFractionBtc(forward, strikeCents, years, vol);
    const capCallBtc = kind === 7 ? b76CallFractionBtc(forward, limitCents, years, limitVol) : 0;
    const expected = (strikeCents / spotCents) * (finBps / 10_000) * years + (putBtc + capCallBtc) * (extBps / 10_000);
    assert.equal(actual, expected);
  }

  // Continuity across ATM (strikeCents === forward)
  const atForward = deepItmSpreadFraction({
    kind: 0,
    spotCents,
    strikeCents: forward,
    limitCents: 0,
    years,
    vol,
    fundingRate,
    financingSpreadBps: finBps,
    extrinsicSpreadBps: extBps,
  });
  const justBelow = deepItmSpreadFraction({
    kind: 0,
    spotCents,
    strikeCents: forward - 0.01,
    limitCents: 0,
    years,
    vol,
    fundingRate,
    financingSpreadBps: finBps,
    extrinsicSpreadBps: extBps,
  });
  const justAbove = deepItmSpreadFraction({
    kind: 0,
    spotCents,
    strikeCents: forward + 0.01,
    limitCents: 0,
    years,
    vol,
    fundingRate,
    financingSpreadBps: finBps,
    extrinsicSpreadBps: extBps,
  });
  assert.ok(Math.abs(atForward - justBelow) < 1e-8);
  assert.ok(Math.abs(atForward - justAbove) < 1e-8);

  // Monotone decay deep OTM, and zero-time / zero-vol never produce NaN
  const otmSpreads = [8_000_000, 10_000_000, 12_000_000, 15_000_000].map((strikeCents) =>
    deepItmSpreadFraction({
      kind: 0,
      spotCents,
      strikeCents,
      limitCents: 0,
      years,
      vol,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
    }),
  );
  for (let i = 1; i < otmSpreads.length; i++) {
    assert.ok(otmSpreads[i]! < otmSpreads[i - 1]!, "expected OTM spread to decay monotonically");
  }
  assert.ok(otmSpreads[otmSpreads.length - 1]! < 0.0002);
  assert.equal(
    deepItmSpreadFraction({
      kind: 0,
      spotCents,
      strikeCents: 9_000_000,
      limitCents: 0,
      years: 0,
      vol,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
    }),
    0,
  );
  assert.equal(
    deepItmSpreadFraction({
      kind: 0,
      spotCents,
      strikeCents: 9_000_000,
      limitCents: 0,
      years,
      vol: 0,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
    }),
    0,
  );

  // Capped call when spot rallies above cap (K2 < F) uses OTM put wing at K2 rather than ITM call intrinsic
  const ralliedCapSpread = deepItmSpreadFraction({
    kind: 7,
    spotCents: 10_000_000,
    strikeCents: 4_000_000,
    limitCents: 6_000_000,
    years,
    vol,
    limitVol,
    fundingRate,
    financingSpreadBps: finBps,
    extrinsicSpreadBps: extBps,
  });
  assert.ok(ralliedCapSpread < 0.01, `expected OTM put wing at rallied cap, got ${ralliedCapSpread}`);

  // OTM early-close bid stays quotable when spot drops below knockout strike1 (even with 200 bps financing spread)
  const nowSec = Math.floor(Date.UTC(2026, 11, 15, 0, 0, 0) / 1000);
  const expiry = BigInt(nowSec + 90 * 86_400);
  const otmClose = quoteSeriesTrade({
    series: { kind: 0, strike1: 12_000_000n, strike2: 0n, expiry },
    side: "sell",
    tokenSide: "long",
    qtySats: 10_000_000n,
    settlementRail: "btc",
    env: {
      spotCents,
      vol,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
      nowSec,
    },
  });
  assert.equal(otmClose.ok, true);
  if (otmClose.ok) {
    assert.ok(otmClose.quote.quotedFraction > 0 && otmClose.quote.quotedFraction < otmClose.quote.fairFraction);
    assert.ok(otmClose.quote.priceSats > DUST_SATS);
  }

  // Far-OTM call worth < 10 bps still requires explicit minCloseSpreadBps override to quote under the 10 bps default floor
  const farOtmDefault = quoteSeriesTrade({
    series: { kind: 0, strike1: 15_000_000n, strike2: 0n, expiry },
    side: "sell",
    tokenSide: "long",
    qtySats: 100_000_000n,
    settlementRail: "btc",
    env: { spotCents, vol, fundingRate, financingSpreadBps: finBps, extrinsicSpreadBps: extBps, nowSec },
  });
  assert.equal(farOtmDefault.ok, false);
  const farOtmNoFloor = quoteSeriesTrade({
    series: { kind: 0, strike1: 15_000_000n, strike2: 0n, expiry },
    side: "sell",
    tokenSide: "long",
    qtySats: 100_000_000n,
    settlementRail: "btc",
    env: {
      spotCents,
      vol,
      fundingRate,
      financingSpreadBps: finBps,
      extrinsicSpreadBps: extBps,
      minCloseSpreadBps: 0,
      nowSec,
    },
  });
  assert.equal(farOtmNoFloor.ok, true);
});

test("quoteSeriesBuyBySpend preserves exact spend on BTC and USD rails and fails closed on Q_MAX", () => {
  const nowSec = Math.floor(Date.UTC(2026, 11, 15, 0, 0, 0) / 1000);
  const expiry = BigInt(nowSec + 90 * 86_400);
  const env = { spotCents: 7_000_000, vol: 0.6, fundingRate: 0.05, nowSec };
  const series = { kind: 0 as const, strike1: 5_000_000n, strike2: 9_000_000n, expiry };

  // BTC rail: exact spendSats preserved across both desks so rankOrderQuotes compares on identical give.amount
  const tight = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: 10_000_000n,
    env: { ...env, financingSpreadBps: 50, extrinsicSpreadBps: 150 },
  });
  const wide = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: 10_000_000n,
    env: { ...env, financingSpreadBps: 250, extrinsicSpreadBps: 500 },
  });
  assert.equal(tight.ok, true);
  assert.equal(wide.ok, true);
  if (tight.ok && wide.ok) {
    assert.equal(tight.quote.side, "buy");
    assert.equal(tight.quote.priceSats, 10_000_000n);
    assert.equal(wide.quote.priceSats, 10_000_000n);
    assert.ok(tight.quote.qtySats > wide.quote.qtySats);
    assert.ok(tight.quote.qtySats > 10_000_000n);
    assert.ok(Number(tight.quote.priceSats) / Number(tight.quote.qtySats) >= tight.quote.quotedFraction);
  }

  // Supports short tokens and kind 1 inverse put series on BTC rail
  const shortBuy = quoteSeriesBuyBySpend({
    series: { kind: 1, strike1: 6_500_000n, strike2: 4_500_000n, expiry },
    tokenSide: "short",
    settlementRail: "btc",
    spendSats: 5_000_000n,
    env,
  });
  assert.equal(shortBuy.ok, true);
  if (shortBuy.ok) {
    assert.equal(shortBuy.quote.kind, 1);
    assert.equal(shortBuy.quote.tokenSide, "short");
    assert.equal(shortBuy.quote.priceSats, 5_000_000n);
    assert.ok(shortBuy.quote.qtySats > 5_000_000n);
  }

  // Never silently clamps qtySats to Q_MAX when floor(spend / quotedFraction) > Q_MAX
  const overMaxBtc = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: Q_MAX, // quotedFraction < 1 => qtySats > Q_MAX
    env,
  });
  assert.deepEqual(overMaxBtc, { ok: false, reason: "qty_sats" });

  // Rejects dust / out-of-range spend and non-positive fundingRate
  assert.deepEqual(
    quoteSeriesBuyBySpend({ series, tokenSide: "long", settlementRail: "btc", spendSats: DUST_SATS, env }),
    { ok: false, reason: "spend_sats" },
  );
  assert.deepEqual(
    quoteSeriesBuyBySpend({
      series,
      tokenSide: "long",
      settlementRail: "btc",
      spendSats: ORDER_MAX_UNITS + 1n,
      env,
    }),
    { ok: false, reason: "spend_sats" },
  );
  assert.deepEqual(
    quoteSeriesBuyBySpend({
      series,
      tokenSide: "long",
      settlementRail: "btc",
      spendSats: 100_000n,
      env: { ...env, fundingRate: 0 },
    }),
    { ok: false, reason: "funding rate" },
  );

  // USD rail preserves sub-cent spendUsdUnits verbatim in priceUsdUnits
  const subCentSpend = 123_456_789n; // $123.456789 in 6-decimal USD
  const usdBuy = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "usd",
    spendUsdUnits: subCentSpend,
    usdDecimals: 6,
    env,
  });
  assert.equal(usdBuy.ok, true);
  if (usdBuy.ok) {
    assert.equal(usdBuy.quote.settlementRail, "usd");
    assert.equal(usdBuy.quote.priceUsdUnits, subCentSpend);
    assert.equal(usdBuy.quote.priceUsdCents, 12_346n);
    assert.ok(usdBuy.quote.qtySats > DUST_SATS && usdBuy.quote.qtySats <= Q_MAX);
  }
  const overMaxUsd = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "usd",
    spendUsdUnits: 1_000_000_000_000n, // $1,000,000 in 6-dec USD => > 10 BTC notional
    usdDecimals: 6,
    env,
  });
  assert.deepEqual(overMaxUsd, { ok: false, reason: "qty_sats" });
  assert.deepEqual(
    quoteSeriesBuyBySpend({ series, tokenSide: "long", settlementRail: "usd", spendUsdUnits: 0n, usdDecimals: 6, env }),
    { ok: false, reason: "spend_usd_units" },
  );

  // Optional minQtySats lets mint-on-demand callers enforce MIN_MINT_SATS (10,000 sats) cleanly
  const smallBuyInventory = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: 1_500n,
    env,
  });
  assert.equal(smallBuyInventory.ok, true);
  if (smallBuyInventory.ok) {
    assert.ok(smallBuyInventory.quote.qtySats > DUST_SATS && smallBuyInventory.quote.qtySats < MIN_MINT_SATS);
  }
  const smallBuyMint = quoteSeriesBuyBySpend({
    series,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: 1_500n,
    minQtySats: MIN_MINT_SATS,
    env,
  });
  assert.deepEqual(smallBuyMint, { ok: false, reason: "qty_sats" });

  // Unified ask invariant: priceSeriesIndicative, quoteSeriesTrade, and quoteSeriesBuyBySpend
  // must agree bit-for-bit on askLongFraction even for capped calls above strike2 (concave BTC payoff)
  const cappedAboveCap = {
    kind: 0 as const,
    strike1: 6_532_660n,
    strike2: 11_036_019n,
    expiry: BigInt(nowSec + 211 * 86_400),
  };
  const cappedEnv = { spotCents: 11_254_890, vol: 0.65, fundingRate: 0.05, nowSec };
  const ind = priceSeriesIndicative(cappedAboveCap, cappedEnv);
  const trade = quoteSeriesTrade({
    series: cappedAboveCap,
    side: "buy",
    tokenSide: "long",
    qtySats: 100_000n,
    settlementRail: "btc",
    env: cappedEnv,
  });
  const spend = quoteSeriesBuyBySpend({
    series: cappedAboveCap,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats: 100_000n,
    env: cappedEnv,
  });
  assert.ok(ind !== null && trade.ok && spend.ok);
  assert.equal(ind.askLongFraction, trade.quote.quotedFraction);
  assert.equal(ind.askLongFraction, spend.quote.quotedFraction);
});
