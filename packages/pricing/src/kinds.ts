import { PRICE_MAX } from "./constants.js";

/**
 * Bilateral OptionVault payoff kinds (mirrors `packages/contracts/ark/payoffs.ark`):
 *   0: Covered Call / Bitcoin Discount Certificate (limit = 0)
 *   1: Inverse Limited Put (limit = 0; implicit floor at strike / 2)
 *   2: Bounded Put Spread (linear-in-Bitcoin; 0 < limit < strike)
 *   3: Bounded Call Spread (linear-in-Bitcoin; strike < limit <= PRICE_MAX)
 *   4: Capped Inverse Put (0 < limit < strike; linear in USD on [limit, strike])
 *   5: USD-Flat Vertical Call Spread (strike < limit <= PRICE_MAX)
 *   6: Bounded Inverse Straddle / Strangle (0 < strike <= limit <= PRICE_MAX; 1x collateral)
 *   7: Bitcoin-Settled Capped Call on Full 1x Collateral (0 < strike < limit <= PRICE_MAX)
 */
export type BilateralKind = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type OptionKind = BilateralKind;

/**
 * Bilateral intent direction:
 *   0: Client is writer (locks collateral, receives premium)
 *   1: Client is holder (pays premium, or locks collateral in fundingMode=1 advance)
 */
export type OptionSide = 0 | 1;

/**
 * Bilateral OptionIntent funding mode (orthogonal to OptionSide):
 *   0: Standard funding (optional chained payout on side 1)
 *   1: Collateral-funded advance on side 1 (holder locks collateral, desk advances payout)
 */
export type FundingMode = 0 | 1;

/**
 * Tokenized fungible SeriesVault payoff kinds (mirrors `packages/contracts/ark/series_payoffs.ark`):
 *   0: Call / Non-Callable Loan (NCL) series (`strike2 == 0` uncapped or `strike2 > strike1` capped)
 *   1: Inverse Put / Put Spread series (`strike2 == 0` limited inverse put or `0 < strike2 < strike1` put spread)
 */
export type SeriesKind = 0 | 1;

export const ALL_BILATERAL_KINDS: readonly BilateralKind[] = [0, 1, 2, 3, 4, 5, 6, 7] as const;
export const DEFAULT_DESK_KINDS: readonly BilateralKind[] = [0, 1, 2, 3, 4, 5, 7] as const;
export const ALL_SERIES_KINDS: readonly SeriesKind[] = [0, 1] as const;

export const KIND_6_MIN_TENOR_S = 86_400; // 1 day floor for two-sided gamma exposure

export const BILATERAL_KIND_LABELS: Record<BilateralKind, string> = {
  0: "Covered call",
  1: "Limited inverse put",
  2: "Put spread (Bitcoin-linear)",
  3: "Call spread (Bitcoin-linear)",
  4: "Capped inverse put",
  5: "Call spread (USD-flat)",
  6: "Straddle / strangle",
  7: "Capped call (1x collateral)",
};

export const SERIES_KIND_LABELS: Record<SeriesKind, string> = {
  0: "Call / Non-callable loan series",
  1: "Inverse put / Put spread series",
};

export function isBilateralKind(value: unknown): value is BilateralKind {
  return (
    value === 0
    || value === 1
    || value === 2
    || value === 3
    || value === 4
    || value === 5
    || value === 6
    || value === 7
  );
}

export const isOptionKind = isBilateralKind;

export function isSeriesKind(value: unknown): value is SeriesKind {
  return value === 0 || value === 1;
}

export function isOptionSide(value: unknown): value is OptionSide {
  return value === 0 || value === 1;
}

export function isFundingMode(value: unknown): value is FundingMode {
  return value === 0 || value === 1;
}

export function isCallLikeKind(kind: BilateralKind): boolean {
  return kind === 0 || kind === 3 || kind === 5 || kind === 7;
}

export function isPutLikeKind(kind: BilateralKind): boolean {
  return kind === 1 || kind === 2 || kind === 4;
}

export function isTwoSidedKind(kind: BilateralKind): boolean {
  return kind === 6;
}

/** Validate `(strike, limit)` geometry in USD cents for bilateral OptionVault kinds `0..7`. */
export function validBilateralStrikeLimit(kind: BilateralKind, strike: bigint, limit: bigint): boolean {
  if (!isBilateralKind(kind)) return false;
  if (strike <= 0n || strike > PRICE_MAX) return false;
  if (kind === 0 || kind === 1) return limit === 0n;
  if (kind === 2 || kind === 4) return limit > 0n && limit < strike;
  if (kind === 3 || kind === 5 || kind === 7) return limit > strike && limit <= PRICE_MAX;
  return limit >= strike && limit <= PRICE_MAX;
}

/** Validate `(kind, strike1, strike2)` geometry in USD cents for tokenized SeriesVault kinds `0..1`. */
export function validSeriesStrikeLimit(kind: SeriesKind, strike1: bigint, strike2: bigint): boolean {
  if (!isSeriesKind(kind)) return false;
  if (strike1 <= 0n || strike1 > PRICE_MAX) return false;
  if (kind === 0) {
    return strike2 === 0n || (strike2 > strike1 && strike2 <= PRICE_MAX);
  }
  return strike2 === 0n || (strike2 > 0n && strike2 < strike1);
}
