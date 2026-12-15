import assert from "node:assert/strict";
import { test } from "vitest";

import {
  bilateralHolderPayoff,
  bilateralSettlementOutputs,
  quoteSeriesOpen,
  quoteSeriesTrade,
  seriesInversePutFairFractionBtc,
  seriesLongPayoff,
  seriesMaturitySplit,
  seriesShortPayoff,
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
    bilateralHolderPayoff({
      kind: 2,
      price: 4_500_000n,
      strike: 5_000_000n,
      limit: 4_000_000n,
      collateral: Q,
    }),
    Q / 2n,
  );
  assert.equal(
    bilateralHolderPayoff({
      kind: 3,
      price: 5_500_000n,
      strike: 5_000_000n,
      limit: 6_000_000n,
      collateral: Q,
    }),
    Q / 2n,
  );
  // Kind 4: capped inverse put at limit pays full collateral
  assert.equal(
    bilateralHolderPayoff({
      kind: 4,
      price: 4_000_000n,
      strike: 5_000_000n,
      limit: 4_000_000n,
      collateral: Q,
    }),
    Q,
  );
  // Kind 5: USD-flat vertical call spread at limit pays full collateral
  assert.equal(
    bilateralHolderPayoff({
      kind: 5,
      price: 6_000_000n,
      strike: 5_000_000n,
      limit: 6_000_000n,
      collateral: Q,
    }),
    Q,
  );
  // Kind 6: strangle pays put wing below strike and call wing above limit
  assert.equal(
    bilateralHolderPayoff({
      kind: 6,
      price: 4_000_000n,
      strike: 5_000_000n,
      limit: 6_000_000n,
      collateral: Q,
    }),
    2_500_000n,
  );
  assert.equal(
    bilateralHolderPayoff({
      kind: 6,
      price: 8_000_000n,
      strike: 5_000_000n,
      limit: 6_000_000n,
      collateral: Q,
    }),
    2_500_000n,
  );
  // Kind 7: capped call 1x above cap pays Q * (L - K) / st
  assert.equal(
    bilateralHolderPayoff({
      kind: 7,
      price: 10_000_000n,
      strike: 2_500_000n,
      limit: 8_000_000n,
      collateral: Q,
    }),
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
  const prices = [
    1_000_000n,
    1_999_999n,
    2_400_001n,
    3_000_000n,
    4_123_457n,
    5_000_000n,
    8_000_001n,
    12_345_678n,
  ];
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
  const k2 = 6_000_000; // $60,000 -> cap hits at k1 - k2 = $40,000
  const spots = [12_000_000, 8_000_000, 5_000_000, 2_000_000];
  for (const spot of spots) {
    const model = seriesInversePutFairFractionBtc(spot, k1, k2, 0, 0.6);
    const exact =
      Number(
        seriesLongPayoff({
          kind: 1,
          price: BigInt(spot),
          strike1: BigInt(k1),
          strike2: BigInt(k2),
          qty: 100_000_000n,
        }),
      ) / 1e8;
    assert.ok(Math.abs(model - exact) < 1e-7, `spot=${spot}: model=${model} exact=${exact}`);
  }
});

test("quoteSeriesOpen rejects kind 1 puts, quoteSeriesTrade quotes kind 0 & 1 cleanly, and solvency holds across 20k+ fuzz cases", () => {
  const expiry = 1_806_048_000n;
  const env = { spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05, nowSec: Number(expiry) - 30 * 86_400 };

  // NCL loan adapter rejects kind 1 inverse put series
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
      strike2 = kind === 0 ? strike1 + 1n + rand(5_000_000n) : strike1 > 2n ? 1n + rand(strike1 - 1n) : 0n;
    }
    if (i % 7 === 0 && kind === 1 && strike1 > 2n) strike2 = strike1 / 2n;
    const prices = [
      strike1,
      strike2 > 0n ? strike2 : strike1,
      1n + rand(20_000_000n),
      strike1 > 1n ? strike1 - 1n : 1n,
      strike1 + 1n,
    ];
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
