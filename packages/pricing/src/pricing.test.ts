import assert from "node:assert/strict";
import test from "node:test";

import {
  bilateralHolderPayoff,
  bilateralSettlementOutputs,
  clampEquity,
  computeNclLoanTerms,
  discountCertificatePayoff,
  forwardCentsForExpiry,
  FUNDING_BIAS,
  fundingPayment,
  interpolateSurfaceVol,
  inversePnlSats,
  isLiquidatable,
  linearPnlUnits,
  liquidationBounty,
  optionFairFraction,
  optionGreeks,
  parseDeribitFuturesCurve,
  parseDeribitOptionBook,
  priceBilateralFromSurface,
  priceSeriesIndicative,
  quoteOptionPremium,
  quoteSeriesExit,
  quoteSeriesOpen,
  quoteSeriesTrade,
  rankOrderQuotes,
  rankSeriesCashlessExitQuotes,
  rankSeriesOpenQuotes,
  rankSeriesUsdRepayQuotes,
  seriesGreeks,
  seriesInversePutFairFractionBtc,
  seriesLongPayoff,
  seriesMaturitySplit,
  seriesShortPayoff,
  strike2FromCap,
} from "./index.js";

test("bilateralHolderPayoff enforces exact bounds and dust folding across kinds 0..7", () => {
  const Q = 10_000_000n; // 0.10 Bitcoin
  // Kind 0: covered call K=$50k, st=$60k -> Q * 10k / 60k = 1_666_666 sats
  assert.equal(
    bilateralHolderPayoff({ kind: 0, price: 6_000_000n, strike: 5_000_000n, limit: 0n, collateral: Q }),
    1_666_666n,
  );
  // Kind 1: inverse limited put caps at Q when st <= K/2
  assert.equal(
    bilateralHolderPayoff({ kind: 1, price: 2_000_000n, strike: 5_000_000n, limit: 0n, collateral: Q }),
    Q,
  );
  // Kind 2 & 3: linear-in-Bitcoin spreads at midpoint pay Q/2
  assert.equal(
    bilateralHolderPayoff({ kind: 2, price: 4_500_000n, strike: 5_000_000n, limit: 4_000_000n, collateral: Q }),
    Q / 2n,
  );
  assert.equal(
    bilateralHolderPayoff({ kind: 3, price: 5_500_000n, strike: 5_000_000n, limit: 6_000_000n, collateral: Q }),
    Q / 2n,
  );
  // Kind 4: capped inverse put at limit pays full collateral
  assert.equal(
    bilateralHolderPayoff({ kind: 4, price: 4_000_000n, strike: 5_000_000n, limit: 4_000_000n, collateral: Q }),
    Q,
  );
  // Kind 5: USD-flat vertical call spread at limit pays full collateral
  assert.equal(
    bilateralHolderPayoff({ kind: 5, price: 6_000_000n, strike: 5_000_000n, limit: 6_000_000n, collateral: Q }),
    Q,
  );
  // Kind 6: strangle pays put wing below strike and call wing above limit
  assert.equal(
    bilateralHolderPayoff({ kind: 6, price: 4_000_000n, strike: 5_000_000n, limit: 6_000_000n, collateral: Q }),
    2_500_000n,
  );
  assert.equal(
    bilateralHolderPayoff({ kind: 6, price: 8_000_000n, strike: 5_000_000n, limit: 6_000_000n, collateral: Q }),
    2_500_000n,
  );
  // Kind 7: capped call 1x above cap pays Q * (L - K) / st
  assert.equal(
    bilateralHolderPayoff({ kind: 7, price: 10_000_000n, strike: 2_500_000n, limit: 8_000_000n, collateral: Q }),
    5_500_000n,
  );
  // Dust folding sends <= 330 sats to the surviving counterparty
  assert.deepEqual(bilateralSettlementOutputs(330n, Q), { mode: "writer", holder: 0n, writer: Q });
  assert.deepEqual(bilateralSettlementOutputs(Q - 330n, Q), { mode: "holder", holder: Q, writer: 0n });
});

test("series floor-both-sides solvency holds for every split across kind 0 and kind 1", () => {
  const cases = [
    { kind: 0 as const, strike1: 2_400_000n, strike2: 0n },
    { kind: 0 as const, strike1: 2_400_000n, strike2: 8_000_000n },
    { kind: 1 as const, strike1: 5_000_000n, strike2: 0n },
    { kind: 1 as const, strike1: 5_000_000n, strike2: 3_000_000n },
    { kind: 1 as const, strike1: 5_000_000n, strike2: 1_500_000n },
  ];
  const prices = [1_000_000n, 1_999_999n, 2_400_001n, 3_000_000n, 4_123_457n, 5_000_000n, 8_000_001n, 12_345_678n];
  const totalQ = 100_000_000n;
  const splits = [
    [33_333_333n, 33_333_333n, 33_333_334n],
    [1n, 7n, 99_999_992n],
    [17_654_321n, 29_111_111n, 53_234_568n],
  ];

  for (const cfg of cases) {
    for (const price of prices) {
      const whole = seriesMaturitySplit({ ...cfg, price, qty: totalQ });
      assert.ok(whole.longSats + whole.shortSats <= totalQ);
      assert.ok(whole.roundingDustSats === 0n || whole.roundingDustSats === 1n);

      for (const parts of splits) {
        let sumLong = 0n;
        let sumShort = 0n;
        for (const q of parts) {
          sumLong += seriesLongPayoff({ ...cfg, price, qty: q });
          sumShort += seriesShortPayoff({ ...cfg, price, qty: q });
        }
        assert.ok(sumLong <= whole.longSats, `long sub-additivity violated`);
        assert.ok(sumShort <= whole.shortSats, `short sub-additivity violated`);
        assert.ok(sumLong + sumShort <= totalQ, `pool insolvency`);
      }
    }
  }
});

test("seriesInversePutFairFractionBtc exact static replication matches expiry payoff in all 4 regimes", () => {
  const k1 = 10_000_000; // $100,000
  const k2 = 6_000_000;  // $60,000 -> cap hits at k1 - k2 = $40,000
  const spots = [12_000_000, 8_000_000, 5_000_000, 2_000_000];
  for (const spot of spots) {
    const model = seriesInversePutFairFractionBtc(spot, k1, k2, 0, 0.6);
    const exact = Number(seriesLongPayoff({
      kind: 1,
      price: BigInt(spot),
      strike1: BigInt(k1),
      strike2: BigInt(k2),
      qty: 100_000_000n,
    })) / 1e8;
    assert.ok(Math.abs(model - exact) < 1e-7, `spot=${spot}: model=${model} exact=${exact}`);
  }
});

test("analytic Greeks match central finite differences across bilateral kinds and series (with skew)", () => {
  const Q = 100_000_000n; // 1 Bitcoin
  const spotCents = 6_000_000; // $60,000
  const years = 90 / 365;
  const vol = 0.60;
  const limitVol = 0.52;
  const epsS = 1000; // $10 in cents
  const epsV = 0.001;

  const bilateralChecks = [
    { kind: 0 as const, strikeCents: 5_000_000, limitCents: 0 },
    { kind: 1 as const, strikeCents: 5_500_000, limitCents: 0 },
    { kind: 4 as const, strikeCents: 5_500_000, limitCents: 4_000_000 },
    { kind: 5 as const, strikeCents: 6_500_000, limitCents: 8_000_000 },
    { kind: 6 as const, strikeCents: 5_000_000, limitCents: 7_500_000 },
    { kind: 7 as const, strikeCents: 2_500_000, limitCents: 8_000_000 },
  ];

  for (const c of bilateralChecks) {
    const g = optionGreeks({
      kind: c.kind,
      side: 1,
      collateral: Q,
      spotCents,
      strikeCents: c.strikeCents,
      limitCents: c.limitCents,
      years,
      vol,
      limitVol,
    });
    const usdAt = (sCents: number, v: number, lv: number) =>
      optionFairFraction({
        kind: c.kind,
        spotCents: sCents,
        strikeCents: c.strikeCents,
        limitCents: c.limitCents,
        years,
        vol: v,
        limitVol: lv,
      }) * (sCents / 100);

    const numDelta = (usdAt(spotCents + epsS, vol, limitVol) - usdAt(spotCents - epsS, vol, limitVol)) / ((2 * epsS) / 100);
    const numVega = ((usdAt(spotCents, vol + epsV, limitVol + epsV) - usdAt(spotCents, vol - epsV, limitVol - epsV)) / (2 * epsV)) * 0.01;
    assert.ok(Math.abs(g.delta - numDelta) < 1e-4, `kind=${c.kind} delta ${g.delta} vs ${numDelta}`);
    assert.ok(Math.abs(g.vegaUsdPerIvPt - numVega) < 0.25, `kind=${c.kind} vega ${g.vegaUsdPerIvPt} vs ${numVega}`);
  }

  // Series Greeks: Long + Short delta = Q (1.0 Bitcoin), gamma sums to 0
  const longG = seriesGreeks({
    kind: 1,
    tokenSide: "long",
    qtySats: Q,
    spotCents,
    strike1Cents: 5_500_000,
    strike2Cents: 3_500_000,
    years,
    vol,
    limitVol,
  });
  const shortG = seriesGreeks({
    kind: 1,
    tokenSide: "short",
    qtySats: Q,
    spotCents,
    strike1Cents: 5_500_000,
    strike2Cents: 3_500_000,
    years,
    vol,
    limitVol,
  });
  assert.ok(Math.abs(longG.delta + shortG.delta - 1) < 1e-9);
  assert.ok(Math.abs(longG.gamma + shortG.gamma) < 1e-9);
  assert.ok(Math.abs(longG.vegaUsdPerIvPt + shortG.vegaUsdPerIvPt) < 1e-9);
});

test("Deribit surface and forward curve parsing & interpolation", () => {
  const now = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
  const points = parseDeribitOptionBook(
    {
      result: [
        { instrument_name: "BTC-26MAR27-25000-P", mark_price: 0.02, mark_iv: 68 },
        { instrument_name: "BTC-26MAR27-50000-P", mark_price: 0.09, mark_iv: 56 },
        { instrument_name: "BTC-25JUN27-25000-P", mark_price: 0.04, mark_iv: 64 },
        { instrument_name: "BTC-25JUN27-50000-P", mark_price: 0.14, mark_iv: 54 },
      ],
    },
    now,
  );
  assert.equal(points.length, 4);
  const mar = Math.floor(Date.UTC(2027, 2, 26, 8, 0, 0) / 1000);
  const jun = Math.floor(Date.UTC(2027, 5, 25, 8, 0, 0) / 1000);
  const midExp = Math.floor((mar + jun) / 2);
  const iv = interpolateSurfaceVol({ points, strikeUsd: 37_500, expiry: midExp, call: false, now });
  assert.ok(iv !== null && iv > 0.55 && iv < 0.66, `unexpected interpolated IV: ${iv}`);

  const curve = parseDeribitFuturesCurve(
    {
      result: [
        { instrument_name: "BTC-26MAR27", mark_price: 72_000 },
        { instrument_name: "BTC-25JUN27", mark_price: 74_000 },
      ],
    },
    now,
  );
  const fwd = forwardCentsForExpiry({ curve, spotCents: 70_000_00, expiry: midExp, now });
  assert.ok(fwd !== undefined && fwd > 7_200_000 && fwd < 7_400_000);
});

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
    assert.equal(strike2FromCap(terms.capAmountCents!, openRes.quote.btcNotionalSats, { strike1: series.strike1, gridStepCents: 100_000n }), 8_000_000n);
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
      { quoteId: "spoof-series", mmId: "evil", seriesId: "other", loanAmountCents: 100_000n, btcNotionalSats: 10_000n, validUntil: nowSec + 60 },
      { quoteId: "spoof-size", mmId: "evil", seriesId: "s1", loanAmountCents: 100n, btcNotionalSats: 10_000n, validUntil: nowSec + 60 },
      { quoteId: "expired", mmId: "stale", seriesId: "s1", loanAmountCents: 100_000n, btcNotionalSats: 2_000_000n, validUntil: nowSec - 1 },
      { quoteId: "honest-high", mmId: "mm-b", seriesId: "s1", loanAmountCents: 100_000n, btcNotionalSats: 4_500_000n, validUntil: nowSec + 60 },
      { quoteId: "honest-best", mmId: "mm-a", seriesId: "s1", loanAmountCents: 100_000n, btcNotionalSats: 4_400_000n, validUntil: nowSec + 60 },
    ],
    { seriesId: "s1", loanAmountCents: 100_000n, nowSec },
  );
  assert.deepEqual(openRanked.map((q) => q.quoteId), ["honest-best", "honest-high"]);

  const repayRanked = rankSeriesUsdRepayQuotes(
    [
      { quoteId: "wrong-size", mmId: "evil", seriesId: "s1", btcNotionalSats: 1_000_000n, repayUsdCents: 1n, validUntil: nowSec + 60 },
      { quoteId: "ok", mmId: "mm-a", seriesId: "s1", btcNotionalSats: 4_400_000n, repayUsdCents: 101_500n, validUntil: nowSec + 60 },
    ],
    { seriesId: "s1", btcNotionalSats: 4_400_000n, nowSec },
  );
  assert.deepEqual(repayRanked.map((q) => q.quoteId), ["ok"]);

  const cashlessRanked = rankSeriesCashlessExitQuotes(
    [
      { quoteId: "spoof-big", mmId: "evil", seriesId: "s1", longQtySats: 500_000_000n, netBtcOutSats: 400_000_000n, validUntil: nowSec + 60 },
      { quoteId: "honest", mmId: "mm-a", seriesId: "s1", longQtySats: 4_400_000n, netBtcOutSats: 2_800_000n, validUntil: nowSec + 60 },
    ],
    { seriesId: "s1", longQtySats: 4_400_000n, nowSec },
  );
  assert.deepEqual(cashlessRanked.map((q) => q.quoteId), ["honest"]);
});

test("MarginMath primitives match Go VM inverse/linear PnL, cumulative funding, liquidation, and bounty vectors", () => {
  // 1. Inverse (Bitcoin-margined) liquidation vector matching Go `TestPrimitivesLibrariesNativeVM`:
  //    $10,000 long entered at $60,000, mark drops to $52,950.25 -> pnl = -2,218,986 sats
  const longPnl = inversePnlSats({
    isLong: true,
    sizeUsdCents: 1_000_000n,
    entryCents: 6_000_000n,
    markCents: 5_295_025n,
  });
  const shortPnl = inversePnlSats({
    isLong: false,
    sizeUsdCents: 1_000_000n,
    entryCents: 6_000_000n,
    markCents: 5_295_025n,
  });
  assert.equal(longPnl, -2_218_986n);
  assert.equal(longPnl + shortPnl, 0n, "inverse PnL must be strictly zero-sum");

  const equity = clampEquity({
    collateral: 3_000_000n,
    pnl: longPnl,
    fundingOwed: 0n,
    maxPayout: 3_000_000n,
  });
  assert.equal(equity, 781_014n);
  // Notional at mark = 1_000_000 * 1e8 / 5_295_025 = 18_885_652 sats; 5% maint = ceil(944282.6) = 944_283 sats
  assert.equal(isLiquidatable({ equity, notionalUnits: 18_885_652n, maintenanceMarginBps: 500n }), true);
  assert.equal(isLiquidatable({ equity: 944_284n, notionalUnits: 18_885_652n, maintenanceMarginBps: 500n }), false);
  assert.equal(
    liquidationBounty({ locked: 3_000_000n, remainingEquity: equity, keeperBountyBps: 100n }),
    30_000n,
  );
  // Dust folding zeroes bounties at or below minDust (330 sats) and caps by remainingEquity
  assert.equal(liquidationBounty({ locked: 30_000n, remainingEquity: 30_000n, keeperBountyBps: 100n }), 0n);
  assert.equal(liquidationBounty({ locked: 3_000_000n, remainingEquity: 500n, keeperBountyBps: 100n }), 500n);

  // 2. Linear (USD-asset-margined) PnL + O(1) cumulative funding vector matching Go `settleLinearFromSignedState` (A10):
  //    1.0 Bitcoin long entered at $50,000, mark $55,000, 6-decimal USD (`usdScale = 10_000n`).
  //    Linear perp convention: funding index is denominated in USD cents per 1 Bitcoin (`+5_000n` = $50.00 = +0.1% at $50k).
  const linLong = linearPnlUnits({
    isLong: true,
    sizeSats: 100_000_000n,
    entryCents: 5_000_000n,
    markCents: 5_500_000n,
    usdScale: 10_000n,
  });
  const linShort = linearPnlUnits({
    isLong: false,
    sizeSats: 100_000_000n,
    entryCents: 5_000_000n,
    markCents: 5_500_000n,
    usdScale: 10_000n,
  });
  assert.equal(linLong, 5_000_000_000n);
  assert.equal(linLong + linShort, 0n, "linear PnL must be strictly zero-sum");

  const fundCents = fundingPayment({
    notionalUnits: 100_000_000n,
    entryFundingIdx: FUNDING_BIAS,
    currentFundingIdx: FUNDING_BIAS + 5_000n,
  });
  assert.equal(fundCents, 5_000n); // exact $50.00 (5,000 cents = 50,000,000 6-decimal units)
  const payoutA = clampEquity({
    collateral: 10_000_000_000n,
    pnl: linLong,
    fundingOwed: fundCents * 10_000n,
    maxPayout: 20_000_000_000n,
  });
  assert.equal(payoutA, 14_950_000_000n);

  // Clamp enforces [0, maxPayout] bounds strictly
  assert.equal(clampEquity({ collateral: 1_000n, pnl: -5_000n, fundingOwed: 0n, maxPayout: 2_000n }), 0n);
  assert.equal(clampEquity({ collateral: 1_000n, pnl: 5_000n, fundingOwed: 0n, maxPayout: 2_000n }), 2_000n);

  // Audit H2: institutional $60M inverse & $10M 6-decimal linear positions liquidate & accrue funding cleanly (no artificial cap)
  const bigInvPnl = inversePnlSats({
    isLong: true,
    sizeUsdCents: 6_000_000_000n, // $60M
    entryCents: 6_000_000n,
    markCents: 5_295_025n,
  });
  const bigEq = clampEquity({ collateral: 18_000_000_000n, pnl: bigInvPnl, fundingOwed: 0n, maxPayout: 18_000_000_000n });
  const bigMarkNotional = (6_000_000_000n * 100_000_000n) / 5_295_025n; // > 1.13e11 sats
  assert.equal(isLiquidatable({ equity: bigEq, notionalUnits: bigMarkNotional, maintenanceMarginBps: 500n }), true);
  assert.equal(
    fundingPayment({
      notionalUnits: 10_000_000_000_000n, // $10M in 6-decimal USD
      entryFundingIdx: FUNDING_BIAS,
      currentFundingIdx: FUNDING_BIAS + 100_000n,
    }),
    10_000_000_000n,
  );
  assert.equal(
    isLiquidatable({ equity: 400_000_000_000n, notionalUnits: 10_000_000_000_000n, maintenanceMarginBps: 500n }),
    true,
  );

  // Out-of-range guards reject non-positive inputs and invalid bps
  assert.throws(() => inversePnlSats({ isLong: true, sizeUsdCents: 0n, entryCents: 5_000_000n, markCents: 5_000_000n }));
  assert.throws(() => fundingPayment({ notionalUnits: 0n, entryFundingIdx: 0n, currentFundingIdx: 100n }));
  assert.throws(() => isLiquidatable({ equity: 100n, notionalUnits: 1_000n, maintenanceMarginBps: 10_000n }));
});

test("audit M5 & rounding nit: quoteSeriesOpen rejects kind 1 puts, quoteSeriesTrade quotes kind 0 & 1 cleanly, and solvency holds across 20k+ fuzz cases", () => {
  const expiry = 1_806_048_000n;
  const env = { spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05, nowSec: Number(expiry) - 30 * 86_400 };

  // M5: NCL loan adapter rejects kind 1 inverse put series
  const badOpen = quoteSeriesOpen({
    series: { kind: 1, strike1: 4_500_000n, strike2: 0n, expiry },
    loanAmountCents: 100_000n,
    payoutRail: "btc",
    env,
  });
  assert.equal(badOpen.ok, false);
  if (!badOpen.ok) assert.equal(badOpen.reason, "ncl_requires_kind_0");

  // Product-neutral trade pricer handles kind 1 puts cleanly on both BTC and USD rails
  const buyPut = quoteSeriesTrade({
    series: { kind: 1, strike1: 4_500_000n, strike2: 0n, expiry },
    side: "buy",
    tokenSide: "long",
    qtySats: 10_000_000n,
    settlementRail: "usd",
    usdDecimals: 6,
    env,
  });
  assert.equal(buyPut.ok, true);
  if (buyPut.ok) {
    assert.equal(buyPut.quote.kind, 1);
    assert.ok(buyPut.quote.quotedFraction > buyPut.quote.fairFraction);
    assert.ok(buyPut.quote.priceUsdUnits === buyPut.quote.priceUsdCents * 10_000n);
  }

  // Audit parity fuzz: 20,000+ solvency checks across boundary prices for kind 0 & 1
  let rng = 0x1234567;
  const rand = (n: bigint) => {
    rng = (rng * 1103515245 + 12345) & 0x7fffffff;
    return BigInt(rng) % n;
  };
  let checks = 0;
  for (let i = 0; i < 4000; i++) {
    const kind = (i % 2) as 0 | 1;
    const strike1 = 1n + rand(10_000_000n);
    let strike2 = 0n;
    if (i % 3 === 0) {
      strike2 = kind === 0
        ? strike1 + 1n + rand(5_000_000n)
        : (strike1 > 2n ? 1n + rand(strike1 - 1n) : 0n);
    }
    if (i % 7 === 0 && kind === 1 && strike1 > 2n) strike2 = strike1 / 2n;
    const prices = [strike1, strike2 > 0n ? strike2 : strike1, 1n + rand(20_000_000n), strike1 > 1n ? strike1 - 1n : 1n, strike1 + 1n];
    if (kind === 1 && strike2 > 0n) prices.push(strike1 - strike2);
    for (const st of prices) {
      if (st <= 0n) continue;
      const Q = [1n, 2n, 10_000n, 1_000_000_000n][i % 4]!;
      const q1 = Q > 1n ? 1n + rand(Q - 1n) : 1n;
      const q2 = Q - q1;
      const p = { kind, strike1, strike2, price: st };
      const L = seriesLongPayoff({ ...p, qty: Q });
      const S = seriesShortPayoff({ ...p, qty: Q });
      assert.ok(L + S <= Q);
      if (q2 > 0n) {
        const l = seriesLongPayoff({ ...p, qty: q1 }) + seriesLongPayoff({ ...p, qty: q2 });
        const s = seriesShortPayoff({ ...p, qty: q1 }) + seriesShortPayoff({ ...p, qty: q2 });
        assert.ok(l <= L && s <= S && l + s <= Q);
      }
      checks++;
    }
  }
  assert.ok(checks > 20_000);
});

test("review regressions A11 & A12: dust-folding distinction on discountCertificatePayoff and fail-closed expired bilateral quotes", () => {
  // A11: raw pre-dust payoff is 199 sats, while on-chain OptionVault folds <= 330 sats to writer
  const rawDc = discountCertificatePayoff({
    strike: 5_000_000n,
    settlementPrice: 5_001_000n,
    collateral: 1_000_000n,
  });
  assert.deepEqual(rawDc, { holderPay: 199n, writerPay: 999_801n });
  assert.deepEqual(bilateralSettlementOutputs(rawDc.holderPay, 1_000_000n), {
    mode: "writer",
    holder: 0n,
    writer: 1_000_000n,
  });

  // A12: both explicit vol AND live future surface points MUST fail closed (return null) at or past expiry
  const expiry = 1_796_310_900;
  const futurePoints = [
    { expiry: expiry + 30 * 86_400, strike: 50_000, call: true, mark: 0.08, iv: 0.57 },
  ];
  assert.equal(
    interpolateSurfaceVol({ points: futurePoints, strikeUsd: 50_000, expiry, call: true, now: expiry }),
    null,
  );
  assert.equal(
    interpolateSurfaceVol({ points: futurePoints, strikeUsd: 50_000, expiry, call: true, now: expiry + 60 }),
    null,
  );
  for (const now of [expiry, expiry + 60]) {
    assert.equal(
      priceBilateralFromSurface({
        kind: 0,
        side: 1,
        collateral: 5_000_000n,
        spotCents: 5_295_025,
        strikeCents: 5_000_000,
        limitCents: 0,
        expiry,
        now,
        vol: 0.57,
        points: [],
      }),
      null,
    );
    assert.equal(
      priceBilateralFromSurface({
        kind: 0,
        side: 1,
        collateral: 5_000_000n,
        spotCents: 5_295_025,
        strikeCents: 5_000_000,
        limitCents: 0,
        expiry,
        now,
        points: futurePoints,
      }),
      null,
    );
  }
});

test("phase-2 regressions P1, P7, P8, P9 & kind-1 indicative: multi-epoch linear funding, comparability rankers, 18-dec cap, sub-cent linear PnL, and put indicative cleanup", () => {
  // P1: Two-epoch mark-based per-Bitcoin USD-cent funding ledger with 50% size reduction, negative rate, and missed/zero epoch
  // Epoch 1 ($40k, +0.1% -> +4,000 cents/BTC): 1.0 BTC pays $40.00 (4,000 cents)
  // Position reduces to 0.5 BTC between Epoch 1 and Epoch 2
  // Epoch 2 ($60k, +0.1% -> +6,000 cents/BTC): 0.5 BTC pays $30.00 (3,000 cents) -> total $70.00
  // Epoch 3 (missed/0% -> +0): pays $0.00
  // Epoch 4 ($50k, -0.05% -> -2,500 cents/BTC): 0.5 BTC receives $12.50 (-1,250 cents) -> net $57.50
  const idx0 = FUNDING_BIAS;
  const idx1 = idx0 + 4_000n;
  const idx2 = idx1 + 6_000n;
  const idx3 = idx2; // missed/zero interval
  const idx4 = idx3 - 2_500n;
  const f1 = fundingPayment({ notionalUnits: 100_000_000n, entryFundingIdx: idx0, currentFundingIdx: idx1 });
  const f2 = fundingPayment({ notionalUnits: 50_000_000n, entryFundingIdx: idx1, currentFundingIdx: idx2 });
  const f3 = fundingPayment({ notionalUnits: 50_000_000n, entryFundingIdx: idx2, currentFundingIdx: idx3 });
  const f4 = fundingPayment({ notionalUnits: 50_000_000n, entryFundingIdx: idx3, currentFundingIdx: idx4 });
  assert.equal(f1, 4_000n);
  assert.equal(f2, 3_000n);
  assert.equal(f3, 0n);
  assert.equal(f4, -1_250n);
  assert.equal(f1 + f2 + f3 + f4, 5_750n); // exact $57.50

  // P7: rankSeriesOpenQuotes isolates independent issuers by genesisTxid/longAssetId and comparable Rail A BTC payouts
  const nowSec = 1_750_000_000;
  const expiry = 1_806_048_000n;
  const multiIssuer = [
    { quoteId: "qA", mmId: "mmA", seriesId: "s-same", genesisTxid: "aa".repeat(32), longAssetId: "aa".repeat(32) + "0100", payoutAmount: 2_000_000n, loanAmountCents: 100_000n, btcNotionalSats: 2_144_129n, validUntil: nowSec + 60 },
    { quoteId: "qB", mmId: "mmB", seriesId: "s-same", genesisTxid: "bb".repeat(32), longAssetId: "bb".repeat(32) + "0100", payoutAmount: 2_000_000n, loanAmountCents: 100_000n, btcNotionalSats: 2_100_000n, validUntil: nowSec + 60 },
    { quoteId: "qA-small-payout", mmId: "mmC", seriesId: "s-same", genesisTxid: "aa".repeat(32), longAssetId: "aa".repeat(32) + "0100", payoutAmount: 1_980_000n, loanAmountCents: 100_000n, btcNotionalSats: 2_122_688n, validUntil: nowSec + 60 },
  ];
  const filtered = rankSeriesOpenQuotes(multiIssuer, {
    seriesId: "s-same",
    loanAmountCents: 100_000n,
    nowSec,
    genesisTxid: "aa".repeat(32),
    longAssetId: "aa".repeat(32) + "0100",
    expectedPayoutAmount: 2_000_000n,
  });
  assert.deepEqual(filtered.map((q) => q.quoteId), ["qA"]);

  // Generic product-neutral rankOrderQuotes filters strictly by instrument, give/want, partial policy, and minFill
  const usdAsset = "ff".repeat(32) + "0000";
  const orderRanked = rankOrderQuotes(
    [
      { quoteId: "best", makerId: "mm1", instrumentId: "inst-1", give: { kind: "btc", amount: 100_000n }, want: { kind: "asset", assetId: usdAsset, amount: 55_000_000n }, allowPartial: true, minFill: 10_000n, validUntil: nowSec + 60 },
      { quoteId: "worse", makerId: "mm2", instrumentId: "inst-1", give: { kind: "btc", amount: 100_000n }, want: { kind: "asset", assetId: usdAsset, amount: 52_000_000n }, allowPartial: true, minFill: 10_000n, validUntil: nowSec + 60 },
      { quoteId: "minfill-too-big", makerId: "mm3", instrumentId: "inst-1", give: { kind: "btc", amount: 100_000n }, want: { kind: "asset", assetId: usdAsset, amount: 99_000_000n }, allowPartial: true, minFill: 50_000n, validUntil: nowSec + 60 },
      { quoteId: "wrong-asset", makerId: "mm4", instrumentId: "inst-1", give: { kind: "btc", amount: 100_000n }, want: { kind: "asset", assetId: "ee".repeat(32) + "0000", amount: 99_000_000n }, allowPartial: true, minFill: 10_000n, validUntil: nowSec + 60 },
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
  assert.deepEqual(orderRanked.map((q) => q.quoteId), ["best", "worse"]);

  // P8: quoteSeriesTrade fails closed at 18 decimals (exceeds ORDER_MAX_UNITS = 10^15) while 6 & 12 succeed
  const env = { nowSec: Number(expiry) - 30 * 86_400, spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05 };
  const terms = { kind: 0 as const, strike1: 5_000_000n, strike2: 0n, expiry };
  assert.equal(quoteSeriesTrade({ series: terms, side: "buy", tokenSide: "long", qtySats: 10_000_000n, settlementRail: "usd", usdDecimals: 6, env }).ok, true);
  assert.equal(quoteSeriesTrade({ series: terms, side: "buy", tokenSide: "long", qtySats: 10_000_000n, settlementRail: "usd", usdDecimals: 12, env }).ok, true);
  const dec18 = quoteSeriesTrade({ series: terms, side: "buy", tokenSide: "long", qtySats: 10_000_000n, settlementRail: "usd", usdDecimals: 18, env });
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

  // P9: linearPnlUnits scales before dividing so 0.01 BTC on 1-cent move preserves exact sub-cent atomic units ($0.0001 = 100 units)
  const step1 = linearPnlUnits({ isLong: true, sizeSats: 1_000_000n, entryCents: 5_000_000n, markCents: 5_000_001n, usdScale: 10_000n });
  const step1Short = linearPnlUnits({ isLong: false, sizeSats: 1_000_000n, entryCents: 5_000_000n, markCents: 5_000_001n, usdScale: 10_000n });
  const full100 = linearPnlUnits({ isLong: true, sizeSats: 1_000_000n, entryCents: 5_000_000n, markCents: 5_000_100n, usdScale: 10_000n });
  assert.equal(step1, 100n);
  assert.equal(step1 + step1Short, 0n);
  assert.equal(100n * step1, full100);
});
