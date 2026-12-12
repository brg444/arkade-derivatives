/** Numerical & economic protocol bounds shared across contracts, pricing, and SDK. */
export const DUST_SATS = 330n;
export const MIN_MINT_SATS = 10_000n;
export const Q_MAX = 1_000_000_000n; // 10 Bitcoin per vault / unit
export const PRICE_MAX = 1_000_000_000n; // $10,000,000 in USD cents
/** Unified OrderIntent atomic-unit ceiling (`10^15`, $1B in 6-decimal USD assets; shared with SDK). */
export const ORDER_MAX_UNITS = 1_000_000_000_000_000n;
export const SATS_PER_BTC = 100_000_000n;
export const SECONDS_PER_YEAR = 365 * 86_400;

/** Default desk pricing spreads (all callers may override explicitly). */
export const DEFAULT_SPREAD_BPS = 1000; // 10% of theoretical premium for standard OTM options
export const DEFAULT_FINANCING_SPREAD_BPS = 75; // 0.75% annualized financing spread on strike K
export const DEFAULT_EXTRINSIC_SPREAD_BPS = 300; // 3.00% spread on extrinsic option wings (put + cap call)
export const DEFAULT_MIN_CLOSE_SPREAD_BPS = 10; // 0.10% minimum early-exit spread floor
