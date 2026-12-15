import {
  callIntrinsicFractionBtc,
  deepItmSpreadFraction,
  seriesLongFairFraction,
} from "./black76.js";
import {
  DEFAULT_EXTRINSIC_SPREAD_BPS,
  DEFAULT_FINANCING_SPREAD_BPS,
  DEFAULT_MIN_CLOSE_SPREAD_BPS,
  DEFAULT_SPREAD_BPS,
  DUST_SATS,
  ORDER_MAX_UNITS,
  Q_MAX,
  SATS_PER_BTC,
  SECONDS_PER_YEAR,
} from "./constants.js";
import type { SeriesKind } from "./kinds.js";
import { validateSeriesPayoffParams } from "./payoffs.js";

const MIN_SHORT_FRACTION = 0.05;

export type SeriesTerms = {
  /** Series kind (`0` = Call / Capped call, `1` = Inverse Put / Put Spread). Defaults to `0`. */
  kind?: SeriesKind;
  strike1: bigint;
  strike2: bigint;
  expiry: bigint;
};

export type SeriesPricingEnv = {
  /** Spot BTC/USD in USD cents. */
  spotCents: number;
  /** Optional Deribit-interpolated forward BTC/USD in cents at `series.expiry`. */
  forwardCents?: number;
  /** Implied volatility (annualized decimal, e.g. 0.55) at `strike1`. */
  vol: number;
  /** Optional implied volatility at `strike2`. */
  limitVol?: number;
  /** Desk USD capital funding rate (annualized decimal, e.g. 0.04). Required > 0 for fail-closed carry pricing. */
  fundingRate: number;
  /** Desk Bitcoin funding/borrow rate (annualized decimal, default 0). */
  btcFundingRate?: number;
  /** Annualized financing spread on strike K in bps (kind 0). */
  financingSpreadBps?: number;
  /** Extrinsic option-wing spread in bps (kind 0). */
  extrinsicSpreadBps?: number;
  /** Percentage spread on theoretical fair value in bps (kind 1 inverse puts). */
  putSpreadBps?: number;
  /** Optional override financing spread for close/bid quotes. */
  closeFinancingSpreadBps?: number;
  /** Optional override extrinsic spread for close/bid quotes. */
  closeExtrinsicSpreadBps?: number;
  /** Minimum close/bid spread floor in bps (default 10 bps). */
  minCloseSpreadBps?: number;
  /** Current Unix timestamp in seconds. */
  nowSec: number;
};

export type SeriesIndicativePricing = {
  kind: SeriesKind;
  /** Fair Bitcoin fraction of 1 Long token (0..1). */
  fairLongFraction: number;
  /** Fair Bitcoin fraction of 1 Short token (`1 - fairLongFraction`). */
  fairShortFraction: number;
  /** Desk all-in ask Bitcoin fraction for 1 Long token (`fair + openSpread`, floored at intrinsic for kind 0). */
  askLongFraction: number;
  /** Desk bid Bitcoin fraction for 1 Long token (`max(0, fair - closeSpread)`). */
  bidLongFraction: number;
  /** Desk ask Bitcoin fraction for 1 Short token (`min(1, fairShort + closeSpread)`). */
  askShortFraction: number;
  /** Open spread fraction applied to Long ask quotes. */
  spreadFraction: number;
  /** Close spread fraction applied to Long bid / Short ask quotes. */
  closeSpreadFraction: number;
  /** Remaining calendar days until series maturity. */
  daysToMaturity: number;
};

export type SeriesTradeQuoteCalc = {
  kind: SeriesKind;
  side: "buy" | "sell";
  tokenSide: "long" | "short";
  qtySats: bigint;
  settlementRail: "btc" | "usd";
  fairFraction: number;
  quotedFraction: number;
  priceSats: bigint;
  priceUsdCents: bigint;
  priceUsdUnits: bigint;
  daysToMaturity: number;
};

function validPositiveFinite(n: number | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function usdScaleFactor(usdDecimals: number): bigint {
  if (!Number.isInteger(usdDecimals) || usdDecimals < 2 || usdDecimals > 18) {
    throw new Error(`usdDecimals must be an integer in [2, 18]: ${usdDecimals}`);
  }
  return 10n ** BigInt(usdDecimals - 2);
}

function computeSeriesCore(
  series: SeriesTerms,
  env: SeriesPricingEnv,
  useCloseSpreads = false,
): {
  kind: SeriesKind;
  years: number;
  days: number;
  fairLongFraction: number;
  spreadFraction: number;
  intrinsicFraction: number;
} | null {
  const kind: SeriesKind = series.kind ?? 0;
  try {
    validateSeriesPayoffParams({ kind, strike1: series.strike1, strike2: series.strike2 });
  } catch {
    return null;
  }
  if (!validPositiveFinite(env.spotCents)) return null;
  if (!validPositiveFinite(env.vol)) return null;
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) return null;

  const remainingS = Number(series.expiry) - env.nowSec;
  if (!Number.isFinite(remainingS) || remainingS <= 0) return null;

  const years = remainingS / SECONDS_PER_YEAR;
  const days = remainingS / 86_400;
  const strike1Cents = Number(series.strike1);
  const strike2Cents = Number(series.strike2);
  if (strike2Cents > 0 && env.limitVol !== undefined && !validPositiveFinite(env.limitVol)) return null;

  const fairLongFraction = seriesLongFairFraction({
    kind,
    spotCents: env.spotCents,
    strike1Cents,
    strike2Cents,
    years,
    vol: env.vol,
    limitVol: env.limitVol,
    forwardCents: env.forwardCents,
    fundingRate: env.fundingRate,
    btcFundingRate: env.btcFundingRate,
  });
  if (!Number.isFinite(fairLongFraction) || fairLongFraction <= 0 || fairLongFraction >= 1) return null;

  let spreadFraction: number;
  let intrinsicFraction = 0;

  if (kind === 0) {
    const bilateralKind: 0 | 7 = series.strike2 > 0n ? 7 : 0;
    const financingSpreadBps = useCloseSpreads
      ? (env.closeFinancingSpreadBps ?? env.financingSpreadBps ?? DEFAULT_FINANCING_SPREAD_BPS)
      : (env.financingSpreadBps ?? DEFAULT_FINANCING_SPREAD_BPS);
    const extrinsicSpreadBps = useCloseSpreads
      ? (env.closeExtrinsicSpreadBps ?? env.extrinsicSpreadBps ?? DEFAULT_EXTRINSIC_SPREAD_BPS)
      : (env.extrinsicSpreadBps ?? DEFAULT_EXTRINSIC_SPREAD_BPS);
    const minSpreadBps = useCloseSpreads ? (env.minCloseSpreadBps ?? DEFAULT_MIN_CLOSE_SPREAD_BPS) : 0;

    spreadFraction = deepItmSpreadFraction({
      kind: bilateralKind,
      spotCents: env.spotCents,
      strikeCents: strike1Cents,
      limitCents: strike2Cents,
      years,
      vol: env.vol,
      limitVol: env.limitVol,
      forwardCents: env.forwardCents,
      fundingRate: env.fundingRate,
      btcFundingRate: env.btcFundingRate,
      financingSpreadBps,
      extrinsicSpreadBps,
      minSpreadBps,
    });
    intrinsicFraction = callIntrinsicFractionBtc(bilateralKind, env.spotCents, strike1Cents, strike2Cents);
  } else {
    const bps = env.putSpreadBps ?? DEFAULT_SPREAD_BPS;
    const minBps = useCloseSpreads ? (env.minCloseSpreadBps ?? DEFAULT_MIN_CLOSE_SPREAD_BPS) : 0;
    spreadFraction = Math.max(minBps / 10_000, fairLongFraction * (bps / 10_000));
    const effSpot = strike2Cents > 0 && env.spotCents < strike2Cents ? strike2Cents : env.spotCents;
    if (effSpot < strike1Cents) {
      intrinsicFraction = Math.min(1, (strike1Cents - effSpot) / env.spotCents);
    }
  }

  if (!Number.isFinite(spreadFraction) || spreadFraction < 0) return null;
  return { kind, years, days, fairLongFraction, spreadFraction, intrinsicFraction };
}

/**
 * Product-neutral indicative Bitcoin-fraction pricing for a standardized tokenized derivative series.
 * Fail-closed when `fundingRate` is absent/non-positive or the series is expired / non-quotable.
 */
export function priceSeriesIndicative(
  series: SeriesTerms,
  env: SeriesPricingEnv,
): SeriesIndicativePricing | null {
  const openCore = computeSeriesCore(series, env, false);
  const closeCore = computeSeriesCore(series, env, true);
  if (!openCore || !closeCore) return null;

  const askLongFraction = Math.max(openCore.intrinsicFraction, openCore.fairLongFraction + openCore.spreadFraction);
  if (!Number.isFinite(askLongFraction) || askLongFraction >= 1 - MIN_SHORT_FRACTION) {
    return null;
  }
  const fairShortFraction = Math.max(0, 1 - openCore.fairLongFraction);
  const bidLongFraction = Math.max(0, closeCore.fairLongFraction - closeCore.spreadFraction);
  const askShortFraction = Math.min(1, fairShortFraction + closeCore.spreadFraction);

  return {
    kind: openCore.kind,
    fairLongFraction: openCore.fairLongFraction,
    fairShortFraction,
    askLongFraction,
    bidLongFraction,
    askShortFraction,
    spreadFraction: openCore.spreadFraction,
    closeSpreadFraction: closeCore.spreadFraction,
    daysToMaturity: openCore.days,
  };
}

/**
 * Product-neutral quote for buying or selling Long or Short tokens of any standardized series
 * (`kind 0` Call / Capped call or `kind 1` Inverse Put / Put Spread) against Bitcoin or an Arkade USD asset.
 */
export function quoteSeriesTrade(input: {
  series: SeriesTerms;
  side: "buy" | "sell";
  tokenSide: "long" | "short";
  qtySats: bigint;
  settlementRail: "btc" | "usd";
  usdDecimals?: number;
  env: SeriesPricingEnv;
}): { ok: true; quote: SeriesTradeQuoteCalc } | { ok: false; reason: string } {
  const { series, side, tokenSide, qtySats, settlementRail, env } = input;
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (qtySats <= DUST_SATS || qtySats > Q_MAX) {
    return { ok: false, reason: "qty_sats" };
  }
  const core = computeSeriesCore(series, env, side === "sell");
  if (!core) return { ok: false, reason: "series unavailable" };

  const fairFraction = tokenSide === "long" ? core.fairLongFraction : Math.max(0, 1 - core.fairLongFraction);
  const quotedFraction = side === "buy"
    ? Math.min(1, fairFraction + core.spreadFraction)
    : Math.max(0, fairFraction - core.spreadFraction);
  if (!Number.isFinite(quotedFraction) || quotedFraction <= 0 || quotedFraction >= 1) {
    return { ok: false, reason: "unquotable price" };
  }

  const priceSats = side === "buy"
    ? BigInt(Math.ceil(Number(qtySats) * quotedFraction))
    : BigInt(Math.floor(Number(qtySats) * quotedFraction));
  if (settlementRail === "btc" && priceSats <= DUST_SATS) {
    return { ok: false, reason: "price below dust" };
  }
  if (settlementRail === "btc" && priceSats > ORDER_MAX_UNITS) {
    return { ok: false, reason: "price exceeds OrderIntent max units" };
  }
  const rawUsdCents = (Number(qtySats) / Number(SATS_PER_BTC)) * env.spotCents * quotedFraction;
  const priceUsdCents = side === "buy"
    ? BigInt(Math.ceil(rawUsdCents))
    : BigInt(Math.floor(rawUsdCents));
  if (priceUsdCents <= 0n) return { ok: false, reason: "price below minimum" };
  const scale = usdScaleFactor(input.usdDecimals ?? 2);
  const priceUsdUnits = priceUsdCents * scale;
  if (settlementRail === "usd" && priceUsdUnits > ORDER_MAX_UNITS) {
    return { ok: false, reason: "price exceeds OrderIntent max units" };
  }

  return {
    ok: true,
    quote: {
      kind: core.kind,
      side,
      tokenSide,
      qtySats,
      settlementRail,
      fairFraction,
      quotedFraction,
      priceSats,
      priceUsdCents,
      priceUsdUnits,
      daysToMaturity: core.days,
    },
  };
}
