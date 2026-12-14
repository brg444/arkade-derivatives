import { DUST_SATS, MIN_MINT_SATS, ORDER_MAX_UNITS, Q_MAX } from "./constants.js";

/**
 * Multi-MM competitive quote ranking, strictly filtered to the exact requested
 * `(seriesId, issuance/asset comparability, payout pin, size)` so mismatched, cross-issuer,
 * or spoofed quotes can never outrank honest comparable offers (Phase-2 P7 + generic OrderIntent).
 */

function matchesOptionalHex(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined) return true;
  if (!actual) return false;
  return actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

export type SeriesOpenQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Optional genesis txid pinning exact issuance/vault comparability across independent issuers (P7). */
  genesisTxid?: string;
  /** Optional Long Arkade AssetId pinning exact fungible token comparability (P7). */
  longAssetId?: string;
  /** Optional promised upfront payout (Rail A sats or Rail B USD atomic units) for pinned-payout comparability (P7). */
  payoutAmount?: bigint;
  /** Loan Amount requested by user in USD cents. */
  loanAmountCents: bigint;
  /** Quoted Bitcoin notional locked by user (= Long tokens issued), in satoshis. Lower is better. */
  btcNotionalSats: bigint;
  /** Quote expiration Unix timestamp in seconds. */
  validUntil: number;
};

export function rankSeriesOpenQuotes<T extends SeriesOpenQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    loanAmountCents: bigint;
    nowSec: number;
    /** Require quotes to belong to this exact series issuance genesisTxid (recommended in multi-issuer feeds, P7). */
    genesisTxid?: string;
    /** Require quotes to mint this exact fungible Long AssetId (recommended in multi-issuer feeds, P7). */
    longAssetId?: string;
    /** Require quotes to deliver this exact upfront payoutAmount (required for comparable Rail A BTC pins, P7). */
    expectedPayoutAmount?: bigint;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
        && (target.expectedPayoutAmount === undefined || q.payoutAmount === target.expectedPayoutAmount)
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
  genesisTxid?: string;
  longAssetId?: string;
  /** Bitcoin notional being closed/repaid, in satoshis. */
  btcNotionalSats: bigint;
  /** Quoted early repayment amount in USD cents. Lower is better. */
  repayUsdCents: bigint;
  validUntil: number;
};

export function rankSeriesUsdRepayQuotes<T extends SeriesUsdRepayQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    btcNotionalSats: bigint;
    nowSec: number;
    genesisTxid?: string;
    longAssetId?: string;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.btcNotionalSats <= DUST_SATS || target.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${target.btcNotionalSats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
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
  genesisTxid?: string;
  longAssetId?: string;
  /** Long token units being sold, in satoshis of notional. */
  longQtySats: bigint;
  /** Quoted pure Bitcoin delivered to user for those Long tokens. Higher is better. */
  netBtcOutSats: bigint;
  validUntil: number;
};

export function rankSeriesCashlessExitQuotes<T extends SeriesCashlessExitQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    longQtySats: bigint;
    nowSec: number;
    genesisTxid?: string;
    longAssetId?: string;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.longQtySats <= 0n || target.longQtySats > Q_MAX) {
    throw new Error(`longQtySats out of range: ${target.longQtySats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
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

export type RankableOrderRail =
  | { kind: "btc"; amount: bigint }
  | { kind: "asset"; assetId: string; amount: bigint };

export type GenericOrderQuote = {
  quoteId: string;
  makerId: string;
  instrumentId: string;
  give: RankableOrderRail;
  want: RankableOrderRail;
  allowPartial: boolean;
  minFill: bigint;
  validUntil: number;
  /** Optional contractual fill deadline (Unix seconds); when present, must satisfy `nowSec < validUntil <= deadline`. */
  deadline?: number;
};

function effectiveOrderExpiry(q: Pick<GenericOrderQuote, "validUntil" | "deadline">): number {
  return q.deadline !== undefined ? Math.min(q.validUntil, q.deadline) : q.validUntil;
}

function railsMatchAsset(
  actual: RankableOrderRail,
  expected: { kind: "btc" } | { kind: "asset"; assetId: string },
): boolean {
  if (actual.kind !== expected.kind) return false;
  if (actual.kind === "asset" && expected.kind === "asset") {
    return actual.assetId.trim().toLowerCase() === expected.assetId.trim().toLowerCase();
  }
  return true;
}

/**
 * Product-neutral multi-venue ranker for generic 4-rail `OrderIntent` quotes (Series RFQ, token swaps,
 * options, or futures). Filters strictly on exact `instrumentId`, exact `give` rail and amount, exact
 * `want` rail/asset pin, optional `allowPartial` / `maxMinFill`, `validUntil > nowSec`, and (when
 * present) `deadline > nowSec && validUntil <= deadline`, then ranks highest `want.amount` first.
 */
export function rankOrderQuotes<T extends GenericOrderQuote>(
  quotes: readonly T[],
  target: {
    instrumentId: string;
    give: RankableOrderRail;
    want: { kind: "btc" } | { kind: "asset"; assetId: string };
    nowSec: number;
    expectedAllowPartial?: boolean;
    maxMinFill?: bigint;
  },
): T[] {
  if (!target.instrumentId) throw new Error("instrumentId is required");
  if (!Number.isSafeInteger(target.nowSec)) throw new Error("nowSec must be a safe integer");
  if (target.give.amount <= 0n || target.give.amount > ORDER_MAX_UNITS) {
    throw new Error(`give.amount out of range: ${target.give.amount}`);
  }
  return quotes
    .filter(
      (q) =>
        q.instrumentId === target.instrumentId
        && railsMatchAsset(q.give, target.give)
        && q.give.amount === target.give.amount
        && railsMatchAsset(q.want, target.want)
        && q.want.amount > 0n
        && q.want.amount <= ORDER_MAX_UNITS
        && (q.want.kind !== "btc" || q.want.amount > DUST_SATS)
        && (target.expectedAllowPartial === undefined || q.allowPartial === target.expectedAllowPartial)
        && q.minFill > 0n
        && q.minFill <= q.give.amount
        && (target.maxMinFill === undefined || q.minFill <= target.maxMinFill)
        && Number.isSafeInteger(q.validUntil)
        && q.validUntil > target.nowSec
        && (q.deadline === undefined
          || (Number.isSafeInteger(q.deadline) && q.deadline > target.nowSec && q.validUntil <= q.deadline)),
    )
    .sort((a, b) => {
      if (a.want.amount !== b.want.amount) return a.want.amount > b.want.amount ? -1 : 1;
      const aExp = effectiveOrderExpiry(a);
      const bExp = effectiveOrderExpiry(b);
      if (aExp !== bExp) return bExp - aExp;
      return a.makerId.localeCompare(b.makerId);
    });
}
