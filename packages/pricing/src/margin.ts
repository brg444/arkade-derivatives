import { DUST_SATS, SATS_PER_BTC } from "./constants.js";

/**
 * Exact BigInt mirror of `packages/contracts/ark/primitives/margin_math.ark`.
 * Provides BigNum-safe integer margin, PnL, cumulative funding, and permissionless
 * liquidation math for both inverse (Bitcoin-margined) and linear (USD-asset-margined) vaults.
 *
 * Audit H2 fix: both Arkade VM (`big.Int` BigNum) and JavaScript `BigInt` have arbitrary
 * precision, so unit-blind notional/size upper caps are removed — large institutional positions
 * (or crashed inverse positions whose satoshi notional grows) can ALWAYS be liquidated.
 */

export const FUNDING_SCALE = 100_000_000n;
export const FUNDING_BIAS = 1_000_000_000_000n;
export const FUNDING_INDEX_MAX = 2_000_000_000_000n;
export const MARGIN_BPS_DENOM = 10_000n;

/**
 * Inverse (Bitcoin-margined) unrealized PnL in satoshis:
 *   Long:  trunc(sizeUsdCents * 1e8 / entryCents) - trunc(sizeUsdCents * 1e8 / markCents)
 *   Short: -longPnl
 */
export function inversePnlSats(input: {
  isLong: boolean;
  sizeUsdCents: bigint;
  entryCents: bigint;
  markCents: bigint;
}): bigint {
  const { isLong, sizeUsdCents, entryCents, markCents } = input;
  if (sizeUsdCents <= 0n) throw new Error(`sizeUsdCents must be positive: ${sizeUsdCents}`);
  if (entryCents <= 0n) throw new Error(`entryCents must be positive: ${entryCents}`);
  if (markCents <= 0n) throw new Error(`markCents must be positive: ${markCents}`);
  const entrySats = (sizeUsdCents * SATS_PER_BTC) / entryCents;
  const markSats = (sizeUsdCents * SATS_PER_BTC) / markCents;
  return isLong ? entrySats - markSats : markSats - entrySats;
}

/**
 * Linear (USD-asset-margined) unrealized PnL in USD asset atomic units:
 *   `usdScale = 10^(decimals - 2)` (e.g. `1n` for cents, `10_000n` for 6-decimal USDT/USDC).
 * Scales before dividing (`trunc(sizeSats * (markCents - entryCents) * usdScale / 1e8)`, P9 fix)
 * to preserve full sub-cent atomic precision while remaining strictly zero-sum.
 */
export function linearPnlUnits(input: {
  isLong: boolean;
  sizeSats: bigint;
  entryCents: bigint;
  markCents: bigint;
  usdScale: bigint;
}): bigint {
  const { isLong, sizeSats, entryCents, markCents, usdScale } = input;
  if (sizeSats <= 0n) throw new Error(`sizeSats must be positive: ${sizeSats}`);
  if (entryCents <= 0n) throw new Error(`entryCents must be positive: ${entryCents}`);
  if (markCents <= 0n) throw new Error(`markCents must be positive: ${markCents}`);
  if (usdScale < 1n) throw new Error(`usdScale must be >= 1: ${usdScale}`);
  const diff = markCents - entryCents;
  const pnlUnits = (sizeSats * diff * usdScale) / SATS_PER_BTC;
  return isLong ? pnlUnits : -pnlUnits;
}

/**
 * O(1) cumulative funding payment owed by a position (positive = pays; negative = receives):
 *   `trunc(notionalUnits * (currentFundingIdx - entryFundingIdx) / 1e8)`
 *
 * Unit contract (A10):
 *  - Inverse (Bitcoin-margined): `notionalUnits` in satoshis, index in `1e-8` fractional notional (`+100_000n = +0.1%`).
 *  - Linear (USD-margined): `notionalUnits` in satoshis (`1e8` = 1 Bitcoin), index in USD cents per 1 Bitcoin
 *    (`sum(fundingRate_t * markCents_t)`, e.g., `+5_000n` = `$50.00` = `+0.1%` at `$50,000`), returning USD cents
 *    (multiply by `usdScale = 10^(decimals - 2)` for atomic USD asset units).
 */
export function fundingPayment(input: {
  notionalUnits: bigint;
  entryFundingIdx: bigint;
  currentFundingIdx: bigint;
}): bigint {
  const { notionalUnits, entryFundingIdx, currentFundingIdx } = input;
  if (notionalUnits <= 0n) throw new Error(`notionalUnits must be positive: ${notionalUnits}`);
  const delta = currentFundingIdx - entryFundingIdx;
  return (notionalUnits * delta) / FUNDING_SCALE;
}

/** Remaining equity clamped strictly into `[0n, maxPayout]`. */
export function clampEquity(input: {
  collateral: bigint;
  pnl: bigint;
  fundingOwed: bigint;
  maxPayout: bigint;
}): bigint {
  if (input.collateral < 0n) throw new Error("collateral must be non-negative");
  if (input.maxPayout < 0n) throw new Error("maxPayout must be non-negative");
  const eq = input.collateral + input.pnl - input.fundingOwed;
  if (eq < 0n) return 0n;
  if (eq > input.maxPayout) return input.maxPayout;
  return eq;
}

/** True when equity <= ceiling maintenance margin (`ceil(notionalUnits * maintenanceMarginBps / 10000)`). */
export function isLiquidatable(input: {
  equity: bigint;
  notionalUnits: bigint;
  maintenanceMarginBps: bigint;
}): boolean {
  const { equity, notionalUnits, maintenanceMarginBps } = input;
  if (notionalUnits <= 0n) throw new Error(`notionalUnits must be positive: ${notionalUnits}`);
  if (maintenanceMarginBps <= 0n || maintenanceMarginBps >= MARGIN_BPS_DENOM) {
    throw new Error(`maintenanceMarginBps out of range: ${maintenanceMarginBps}`);
  }
  const req = (notionalUnits * maintenanceMarginBps + (MARGIN_BPS_DENOM - 1n)) / MARGIN_BPS_DENOM;
  return equity <= req;
}

/** Deterministic keeper liquidation bounty matching `MarginMath.liquidationBounty`. */
export function liquidationBounty(input: {
  locked: bigint;
  remainingEquity: bigint;
  keeperBountyBps: bigint;
  minDust?: bigint;
}): bigint {
  const minDust = input.minDust ?? DUST_SATS;
  if (input.locked <= 0n) throw new Error(`locked must be positive: ${input.locked}`);
  if (input.remainingEquity < 0n || input.remainingEquity > input.locked) {
    throw new Error("remainingEquity out of bounds");
  }
  if (input.keeperBountyBps < 0n || input.keeperBountyBps > 2_000n) {
    throw new Error(`keeperBountyBps out of range: ${input.keeperBountyBps}`);
  }
  if (minDust < 0n) throw new Error("minDust must be non-negative");
  let bounty = (input.locked * input.keeperBountyBps) / MARGIN_BPS_DENOM;
  if (bounty > input.remainingEquity) bounty = input.remainingEquity;
  return bounty <= minDust ? 0n : bounty;
}
