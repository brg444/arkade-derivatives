import { DUST_SATS, MIN_MINT_SATS, Q_MAX } from "./constants.js";

/**
 * Multi-MM competitive quote ranking, strictly filtered to the exact requested
 * `(seriesId, loanAmountCents | btcNotionalSats | longQtySats)` so mismatched or
 * spoofed quotes can never outrank honest offers.
 */

export type SeriesOpenQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Loan Amount requested by user in USD cents. */
  loanAmountCents: bigint;
  /** Quoted Bitcoin notional locked by user (= Long tokens issued), in satoshis. Lower is better. */
  btcNotionalSats: bigint;
  /** Quote expiration Unix timestamp in seconds. */
  validUntil: number;
};

export function rankSeriesOpenQuotes<T extends SeriesOpenQuote>(
  quotes: readonly T[],
  target: { seriesId: string; loanAmountCents: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.loanAmountCents === target.loanAmountCents
        && q.validUntil > target.nowSec
        && q.btcNotionalSats >= MIN_MINT_SATS
        && q.btcNotionalSats <= Q_MAX,
    )
    .sort((a, b) => {
      if (a.btcNotionalSats !== b.btcNotionalSats) return a.btcNotionalSats < b.btcNotionalSats ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}

export type SeriesUsdRepayQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Bitcoin notional being closed/repaid, in satoshis. */
  btcNotionalSats: bigint;
  /** Quoted early repayment amount in USD cents. Lower is better. */
  repayUsdCents: bigint;
  validUntil: number;
};

export function rankSeriesUsdRepayQuotes<T extends SeriesUsdRepayQuote>(
  quotes: readonly T[],
  target: { seriesId: string; btcNotionalSats: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.btcNotionalSats <= DUST_SATS || target.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${target.btcNotionalSats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.btcNotionalSats === target.btcNotionalSats
        && q.validUntil > target.nowSec
        && q.repayUsdCents > 0n,
    )
    .sort((a, b) => {
      if (a.repayUsdCents !== b.repayUsdCents) return a.repayUsdCents < b.repayUsdCents ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}

export type SeriesCashlessExitQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Long token units being sold, in satoshis of notional. */
  longQtySats: bigint;
  /** Quoted pure Bitcoin delivered to user for those Long tokens. Higher is better. */
  netBtcOutSats: bigint;
  validUntil: number;
};

export function rankSeriesCashlessExitQuotes<T extends SeriesCashlessExitQuote>(
  quotes: readonly T[],
  target: { seriesId: string; longQtySats: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.longQtySats <= 0n || target.longQtySats > Q_MAX) {
    throw new Error(`longQtySats out of range: ${target.longQtySats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.longQtySats === target.longQtySats
        && q.validUntil > target.nowSec
        && q.netBtcOutSats > DUST_SATS
        && q.netBtcOutSats <= Q_MAX,
    )
    .sort((a, b) => {
      if (a.netBtcOutSats !== b.netBtcOutSats) return a.netBtcOutSats > b.netBtcOutSats ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}
