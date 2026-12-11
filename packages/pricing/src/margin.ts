import { DUST_SATS, PRICE_MAX, SATS_PER_BTC } from "./constants.js";

/**
 * Exact BigInt mirror of `packages/contracts/ark/primitives/margin_math.ark`.
 * Provides overflow-safe 64-bit integer margin, PnL, cumulative funding, and
 * permissionless liquidation math for both inverse (Bitcoin-margined) and
 * linear (USD-asset-margined) leveraged vaults.
 */

export const FUNDING_SCALE = 100_000_000n;
export const FUNDING_BIAS = 1_000_000_000_000n;
export const FUNDING_INDEX_MAX = 2_000_000_000_000n;
export const FUNDING_DELTA_MAX = 1_000_000_000n;
export const MARGIN_BPS_DENOM = 10_000n;
export const SIZE_USD_CENTS_MAX = 10_000_000_000n; // $100,000,000
export const SIZE_SATS_MAX = 1_000_000_000n; // 10 Bitcoin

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
  if (sizeUsdCents <= 0n || sizeUsdCents > SIZE_USD_CENTS_MAX) {
    throw new Error(`sizeUsdCents out of range: ${sizeUsdCents}`);
  }
  if (entryCents <= 0n || entryCents > PRICE_MAX) {
    throw new Error(`entryCents out of range: ${entryCents}`);
  }
  if (markCents <= 0n || markCents > PRICE_MAX) {
    throw new Error(`markCents out of range: ${markCents}`);
  }
  const entrySats = (sizeUsdCents * SATS_PER_BTC) / entryCents;
  const markSats = (sizeUsdCents * SATS_PER_BTC) / markCents;
  return isLong ? entrySats - markSats : markSats - entrySats;
}

/**
 * Linear (USD-asset-margined) unrealized PnL in USD asset atomic units:
 *   `usdScale = 10^(decimals - 2)` (e.g. `1n` for cents, `10_000n` for 6-decimal USDT/USDC).
 */
export function linearPnlUnits(input: {
  isLong: boolean;
  sizeSats: bigint;
  entryCents: bigint;
  markCents: bigint;
  usdScale: bigint;
}): bigint {
  const { isLong, sizeSats, entryCents, markCents, usdScale } = input;
  if (sizeSats <= 0n || sizeSats > SIZE_SATS_MAX) {
    throw new Error(`sizeSats out of range: ${sizeSats}`);
  }
  if (entryCents <= 0n || entryCents > PRICE_MAX) {
    throw new Error(`entryCents out of range: ${entryCents}`);
  }
  if (markCents <= 0n || markCents > PRICE_MAX) {
    throw new Error(`markCents out of range: ${markCents}`);
  }
  if (usdScale < 1n || usdScale > 1_000_000n) {
    throw new Error(`usdScale out of range: ${usdScale}`);
  }
  const diff = markCents - entryCents;
  const pnlCents = (sizeSats * diff) / SATS_PER_BTC;
  const pnlUnits = pnlCents * usdScale;
  return isLong ? pnlUnits : -pnlUnits;
}

/** O(1) cumulative funding payment owed by a position (positive = pays; negative = receives). */
export function fundingPayment(input: {
  notionalUnits: bigint;
  entryFundingIdx: bigint;
  currentFundingIdx: bigint;
}): bigint {
  const { notionalUnits, entryFundingIdx, currentFundingIdx } = input;
  if (notionalUnits <= 0n || notionalUnits > SIZE_SATS_MAX) {
    throw new Error(`notionalUnits out of range: ${notionalUnits}`);
  }
  const delta = currentFundingIdx - entryFundingIdx;
  if (delta < -FUNDING_DELTA_MAX || delta > FUNDING_DELTA_MAX) {
    throw new Error(`funding delta out of range: ${delta}`);
  }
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
  if (notionalUnits <= 0n || notionalUnits > SIZE_USD_CENTS_MAX) {
    throw new Error(`notionalUnits out of range: ${notionalUnits}`);
  }
  if (maintenanceMarginBps <= 0n || maintenanceMarginBps >= MARGIN_BPS_DENOM) {
    throw new Error(`maintenanceMarginBps out of range: ${maintenanceMarginBps}`);
  }
  const req = (notionalUnits * maintenanceMarginBps + (MARGIN_BPS_DENOM - 1n)) / MARGIN_BPS_DENOM;
  return equity <= req;
}

export const MARGIN_LOCKED_MAX = 4_000_000_000_000_000n;

/** Deterministic keeper liquidation bounty matching `MarginMath.liquidationBounty`. */
export function liquidationBounty(input: {
  locked: bigint;
  remainingEquity: bigint;
  keeperBountyBps: bigint;
  minDust?: bigint;
}): bigint {
  const minDust = input.minDust ?? DUST_SATS;
  if (input.locked <= 0n || input.locked > MARGIN_LOCKED_MAX) {
    throw new Error(`locked out of range: ${input.locked}`);
  }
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
