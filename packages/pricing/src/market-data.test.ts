import assert from "node:assert/strict";
import { test } from "vitest";

import {
  bilateralSettlementOutputs,
  optionFairFraction,
} from "./index.js";
import { discountCertificatePayoff } from "./payoffs.js";
import { optionGreeks, seriesGreeks } from "./greeks.js";
import {
  forwardCentsForExpiry,
  interpolateSurfaceVol,
  parseDeribitFuturesCurve,
  parseDeribitOptionBook,
  priceBilateralFromSurface,
} from "./surface.js";

test("analytic Greeks match central finite differences across bilateral kinds and series (with skew)", () => {
  const Q = 100_000_000n; // 1 Bitcoin
  const spotCents = 6_000_000; // $60,000
  const years = 90 / 365;
  const vol = 0.6;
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
      }) *
      (sCents / 100);

    const numDelta =
      (usdAt(spotCents + epsS, vol, limitVol) - usdAt(spotCents - epsS, vol, limitVol)) / ((2 * epsS) / 100);
    const numVega =
      ((usdAt(spotCents, vol + epsV, limitVol + epsV) - usdAt(spotCents, vol - epsV, limitVol - epsV)) /
        (2 * epsV)) *
      0.01;
    assert.ok(Math.abs(g.delta - numDelta) < 1e-4, `kind=${c.kind} delta ${g.delta} vs ${numDelta}`);
    assert.ok(
      Math.abs(g.vegaUsdPerIvPt - numVega) < 0.25,
      `kind=${c.kind} vega ${g.vegaUsdPerIvPt} vs ${numVega}`,
    );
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

test("dust-folding distinction on discountCertificatePayoff and fail-closed expired bilateral quotes", () => {
  // raw pre-dust payoff is 199 sats, while on-chain OptionVault folds <= 330 sats to writer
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

  // both explicit vol AND live future surface points MUST fail closed (return null) at or past expiry
  const expiry = 1_796_310_900;
  const futurePoints = [{ expiry: expiry + 30 * 86_400, strike: 50_000, call: true, mark: 0.08, iv: 0.57 }];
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
