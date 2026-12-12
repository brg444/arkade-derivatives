import assert from "node:assert/strict";
import test from "node:test";

import {
  clampEquity,
  FUNDING_BIAS,
  fundingPayment,
  inversePnlSats,
  isLiquidatable,
  linearPnlUnits,
  liquidationBounty,
} from "./index.js";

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
  assert.equal(
    isLiquidatable({ equity: 944_284n, notionalUnits: 18_885_652n, maintenanceMarginBps: 500n }),
    false,
  );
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

  // institutional $60M inverse & $10M 6-decimal linear positions liquidate & accrue funding cleanly (no artificial cap)
  const bigInvPnl = inversePnlSats({
    isLong: true,
    sizeUsdCents: 6_000_000_000n, // $60M
    entryCents: 6_000_000n,
    markCents: 5_295_025n,
  });
  const bigEq = clampEquity({
    collateral: 18_000_000_000n,
    pnl: bigInvPnl,
    fundingOwed: 0n,
    maxPayout: 18_000_000_000n,
  });
  const bigMarkNotional = (6_000_000_000n * 100_000_000n) / 5_295_025n; // > 1.13e11 sats
  assert.equal(
    isLiquidatable({ equity: bigEq, notionalUnits: bigMarkNotional, maintenanceMarginBps: 500n }),
    true,
  );
  assert.equal(
    fundingPayment({
      notionalUnits: 10_000_000_000_000n, // $10M in 6-decimal USD
      entryFundingIdx: FUNDING_BIAS,
      currentFundingIdx: FUNDING_BIAS + 100_000n,
    }),
    10_000_000_000n,
  );
  assert.equal(
    isLiquidatable({
      equity: 400_000_000_000n,
      notionalUnits: 10_000_000_000_000n,
      maintenanceMarginBps: 500n,
    }),
    true,
  );

  // Out-of-range guards reject non-positive inputs and invalid bps
  assert.throws(() =>
    inversePnlSats({ isLong: true, sizeUsdCents: 0n, entryCents: 5_000_000n, markCents: 5_000_000n }),
  );
  assert.throws(() => fundingPayment({ notionalUnits: 0n, entryFundingIdx: 0n, currentFundingIdx: 100n }));
  assert.throws(() => isLiquidatable({ equity: 100n, notionalUnits: 1_000n, maintenanceMarginBps: 10_000n }));
});

test("funding tracks size changes and preserves fractional linear PnL", () => {
  // Two-epoch mark-based per-Bitcoin USD-cent funding ledger with 50% size reduction, negative rate, and missed/zero epoch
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
  // P9: linearPnlUnits scales before dividing so 0.01 BTC on 1-cent move preserves exact sub-cent atomic units ($0.0001 = 100 units)
  const step1 = linearPnlUnits({
    isLong: true,
    sizeSats: 1_000_000n,
    entryCents: 5_000_000n,
    markCents: 5_000_001n,
    usdScale: 10_000n,
  });
  const step1Short = linearPnlUnits({
    isLong: false,
    sizeSats: 1_000_000n,
    entryCents: 5_000_000n,
    markCents: 5_000_001n,
    usdScale: 10_000n,
  });
  const full100 = linearPnlUnits({
    isLong: true,
    sizeSats: 1_000_000n,
    entryCents: 5_000_000n,
    markCents: 5_000_100n,
    usdScale: 10_000n,
  });
  assert.equal(step1, 100n);
  assert.equal(step1 + step1Short, 0n);
  assert.equal(100n * step1, full100);
});
