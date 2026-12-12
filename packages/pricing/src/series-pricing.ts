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
  MIN_MINT_SATS,
  ORDER_MAX_UNITS,
  Q_MAX,
  SATS_PER_BTC,
  SECONDS_PER_YEAR,
} from "./constants.js";
import type { SeriesKind } from "./kinds.js";
import { nclCapCents, nclRepaymentCents, validateSeriesPayoffParams } from "./payoffs.js";

const MIN_ADVANCE_FRACTION = 0.05;

export type SeriesTerms = {
  /** Series kind (`0` = Call / Non-Callable Loan, `1` = Inverse Put / Put Spread). Defaults to `0`. */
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
  /** Desk USD capital funding rate (annualized decimal, e.g. 0.04). Required > 0 for fail-closed NCL carry pricing. */
  fundingRate: number;
  /** Desk Bitcoin funding/borrow rate (annualized decimal, default 0). */
  btcFundingRate?: number;
  /** Annualized financing spread on strike K in bps (kind 0). */
  financingSpreadBps?: number;
  /** Extrinsic option-wing spread in bps (kind 0). */
  extrinsicSpreadBps?: number;
  /** Percentage spread on theoretical fair value in bps (kind 1 inverse puts). */
  putSpreadBps?: number;
  /** Optional override financing spread for early exits. */
  closeFinancingSpreadBps?: number;
  /** Optional override extrinsic spread for early exits. */
  closeExtrinsicSpreadBps?: number;
  /** Minimum early-exit spread floor in bps (default 10 bps). */
  minCloseSpreadBps?: number;
  /** Current Unix timestamp in seconds. */
  nowSec: number;
};

export type SeriesIndicativePricing = {
  kind: SeriesKind;
  /** Opening LTV = Loan Amount / (Bitcoin Notional * Spot) for kind 0 NCL loans (`null` for kind 1 put series). */
  openingLtv: number | null;
  /** Simple annualized percentage rate for kind 0 NCL loans (`null` for kind 1 put series). */
  simpleApr: number | null;
  /** Fair Bitcoin fraction of 1 Long token (0..1). */
  fairLongFraction: number;
  /** Desk all-in ask Bitcoin fraction for 1 Long token (`fair + spread`, floored at intrinsic for kind 0). */
  totalPremiumFraction: number;
  /** USD cents advanced per 1 Bitcoin (`10^8` sats) of collateral locked (`null` for kind 1 put series). */
  advanceCentsPerBtc: bigint | null;
  /** USD cents of Strike 1 per 1 Bitcoin of collateral locked (`null` for kind 1 put series). */
  repaymentCentsPerBtc: bigint | null;
  /** USD cents of Strike 2 per 1 Bitcoin of collateral locked for capped kind 0 loans (`null` when uncapped or kind 1). */
  capCentsPerBtc: bigint | null;
  /** Remaining calendar days until series maturity. */
  daysToMaturity: number;
};

export type SeriesOpenQuoteCalc = {
  kind: SeriesKind;
  payoutRail: "btc" | "usd";
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  /** Rail A: Bitcoin payout sats delivered to user/swap; Rail B: USD asset atomic units. */
  payoutAmount: bigint;
  /** Rail A Bitcoin equivalent of `loanAmountCents` at `spotCents`. */
  payoutSatsEquivalent: bigint;
  /** Implicit option/financing premium in sats (`btcNotionalSats - payoutSatsEquivalent`). */
  premiumSats: bigint;
  repaymentAmountCents: bigint;
  capAmountCents: bigint | null;
  openingLtv: number;
  simpleApr: number;
  fairLongFraction: number;
  totalPremiumFraction: number;
  daysToMaturity: number;
};

export type SeriesExitQuoteCalc =
  | {
      mode: "cashless";
      btcNotionalSats: bigint;
      netBtcOutSats: bigint;
      fairLongFraction: number;
      bidLongFraction: number;
      daysToMaturity: number;
    }
  | {
      mode: "usd_repay";
      btcNotionalSats: bigint;
      btcReturnedSats: bigint;
      repayUsdCents: bigint;
      repayUsdUnits: bigint;
      fairLongFraction: number;
      askShortFraction: number;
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

function ceilDiv(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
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
 * Indicative per-Bitcoin pricing for a standardized tokenized derivative series.
 * Fail-closed when `fundingRate` is absent/non-positive or the series is expired / non-quotable.
 */
export function priceSeriesIndicative(
  series: SeriesTerms,
  env: SeriesPricingEnv,
): SeriesIndicativePricing | null {
  const core = computeSeriesCore(series, env, false);
  if (!core) return null;

  const totalPremiumFraction = Math.max(core.intrinsicFraction, core.fairLongFraction + core.spreadFraction);
  if (!Number.isFinite(totalPremiumFraction) || totalPremiumFraction >= 1 - MIN_ADVANCE_FRACTION) {
    return null;
  }
  if (core.kind !== 0) {
    return {
      kind: core.kind,
      openingLtv: null,
      simpleApr: null,
      fairLongFraction: core.fairLongFraction,
      totalPremiumFraction,
      advanceCentsPerBtc: null,
      repaymentCentsPerBtc: null,
      capCentsPerBtc: null,
      daysToMaturity: core.days,
    };
  }

  const rawOpeningLtv = 1 - totalPremiumFraction;
  const rawAdvanceCentsPerBtc = BigInt(Math.floor(rawOpeningLtv * env.spotCents));
  // For kind 0 NCL loans, never advance more per Bitcoin than Strike 1 (guarantees non-negative APR).
  const advanceCentsPerBtc = rawAdvanceCentsPerBtc > series.strike1
    ? series.strike1
    : rawAdvanceCentsPerBtc;
  if (advanceCentsPerBtc <= 0n) return null;

  const openingLtv = Number(advanceCentsPerBtc) / env.spotCents;
  const repaymentCentsPerBtc = series.strike1;
  const capCentsPerBtc = series.strike2 > 0n ? series.strike2 : null;
  const simpleApr = core.years > 0
    ? ((Number(repaymentCentsPerBtc) - Number(advanceCentsPerBtc)) / Number(advanceCentsPerBtc)) / core.years
    : 0;

  return {
    kind: core.kind,
    openingLtv,
    simpleApr,
    fairLongFraction: core.fairLongFraction,
    totalPremiumFraction,
    advanceCentsPerBtc,
    repaymentCentsPerBtc,
    capCentsPerBtc,
    daysToMaturity: core.days,
  };
}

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

/**
 * Product-neutral quote for buying or selling Long or Short tokens of any standardized series
 * (`kind 0` Call/NCL or `kind 1` Inverse Put/Put Spread) against Bitcoin or an Arkade USD asset.
 *
 * Unlike `quoteSeriesOpen` (which is the NCL loan adapter restricted to `kind 0`), this function
 * applies pure option pricing with zero loan/repayment semantics.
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
  // Phase-2 P8 fix: fail closed when scaled USD asset units exceed OrderIntent's 10^15 ceiling
  // (e.g. 18-decimal assets where even $0.01 = 10^16 units cannot be bound into OrderIntent).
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

/**
 * NCL loan adapter: quote exact `btcNotionalSats` required to advance `loanAmountCents` on a
 * `kind 0` Call / Non-Callable Loan series. Rejects `kind !== 0` (audit M5 fix); use
 * `quoteSeriesTrade` for `kind 1` inverse puts or product-neutral option trading.
 * Rounds `btcNotionalSats` UP so the desk never under-collects collateral against its quoted spread.
 */
export function quoteSeriesOpen(input: {
  series: SeriesTerms;
  loanAmountCents: bigint;
  payoutRail: "btc" | "usd";
  usdDecimals?: number;
  minMintSats?: bigint;
  maxCollateralSats?: bigint;
  maxLoanCents?: bigint;
  pinnedPayoutAmount?: bigint;
  env: SeriesPricingEnv;
}): { ok: true; quote: SeriesOpenQuoteCalc } | { ok: false; reason: string } {
  const { series, loanAmountCents, payoutRail, env } = input;
  const kind: SeriesKind = series.kind ?? 0;
  if (kind !== 0) {
    return { ok: false, reason: "ncl_requires_kind_0" };
  }
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (loanAmountCents <= 0n) return { ok: false, reason: "loan_amount_cents" };
  if (input.maxLoanCents !== undefined && input.maxLoanCents > 0n && loanAmountCents > input.maxLoanCents) {
    return { ok: false, reason: "max loan" };
  }

  const indicative = priceSeriesIndicative(series, env);
  if (!indicative || indicative.openingLtv === null) return { ok: false, reason: "series unavailable" };

  const spotCentsBig = BigInt(Math.round(env.spotCents));
  if (spotCentsBig <= 0n) return { ok: false, reason: "spot unavailable" };

  const advanceFrac = indicative.openingLtv;
  const payoutSatsEquivalent = ceilDiv(loanAmountCents * SATS_PER_BTC, spotCentsBig);
  if (payoutSatsEquivalent <= DUST_SATS) return { ok: false, reason: "too small" };

  let btcNotionalSats: bigint;
  let payoutAmount: bigint;
  if (payoutRail === "btc") {
    if (input.pinnedPayoutAmount !== undefined) {
      if (input.pinnedPayoutAmount <= DUST_SATS) return { ok: false, reason: "too small" };
      const diff = input.pinnedPayoutAmount > payoutSatsEquivalent
        ? input.pinnedPayoutAmount - payoutSatsEquivalent
        : payoutSatsEquivalent - input.pinnedPayoutAmount;
      if (diff * 100n > payoutSatsEquivalent) {
        return { ok: false, reason: "price moved" };
      }
      payoutAmount = input.pinnedPayoutAmount;
    } else {
      payoutAmount = payoutSatsEquivalent;
    }
    btcNotionalSats = BigInt(Math.ceil(Number(payoutAmount) / advanceFrac));
  } else {
    const scale = usdScaleFactor(input.usdDecimals ?? 2);
    payoutAmount = loanAmountCents * scale;
    const rawSats = (Number(loanAmountCents) * Number(SATS_PER_BTC)) / (env.spotCents * advanceFrac);
    if (!Number.isFinite(rawSats) || rawSats <= 0) return { ok: false, reason: "pricing error" };
    btcNotionalSats = BigInt(Math.ceil(rawSats));
  }

  const minPremiumSats = BigInt(Math.ceil(Number(btcNotionalSats) * indicative.totalPremiumFraction));
  if (payoutRail === "btc" && btcNotionalSats < payoutAmount + minPremiumSats) {
    btcNotionalSats = payoutAmount + minPremiumSats;
  }
  if (kind === 0) {
    const minNotionalForStrike1 = ceilDiv(loanAmountCents * SATS_PER_BTC, series.strike1);
    if (btcNotionalSats < minNotionalForStrike1) {
      btcNotionalSats = minNotionalForStrike1;
    }
  }

  const minSats = input.minMintSats && input.minMintSats > MIN_MINT_SATS
    ? input.minMintSats
    : MIN_MINT_SATS;
  const maxSats = input.maxCollateralSats && input.maxCollateralSats < Q_MAX
    ? input.maxCollateralSats
    : Q_MAX;
  if (btcNotionalSats < minSats) return { ok: false, reason: "collateral below minimum" };
  if (btcNotionalSats > maxSats) return { ok: false, reason: "collateral above maximum" };
  if (payoutRail === "btc" && payoutAmount >= btcNotionalSats) {
    return { ok: false, reason: "pricing error" };
  }

  const repaymentAmountCents = nclRepaymentCents(series.strike1, btcNotionalSats);
  const capAmountCents = nclCapCents(series.strike2, btcNotionalSats);
  const collateralUsdCents = (Number(btcNotionalSats) / Number(SATS_PER_BTC)) * env.spotCents;
  const openingLtv = collateralUsdCents > 0 ? Number(loanAmountCents) / collateralUsdCents : 0;
  const years = indicative.daysToMaturity / 365;
  const simpleApr = years > 0 && loanAmountCents > 0n
    ? Math.max(0, ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents)) / years)
    : 0;
  const premiumSats = btcNotionalSats > payoutSatsEquivalent ? btcNotionalSats - payoutSatsEquivalent : 0n;

  return {
    ok: true,
    quote: {
      kind,
      payoutRail,
      loanAmountCents,
      btcNotionalSats,
      payoutAmount,
      payoutSatsEquivalent,
      premiumSats,
      repaymentAmountCents,
      capAmountCents,
      openingLtv,
      simpleApr,
      fairLongFraction: indicative.fairLongFraction,
      totalPremiumFraction: indicative.totalPremiumFraction,
      daysToMaturity: indicative.daysToMaturity,
    },
  };
}

/**
 * Quote an early exit for `btcNotionalSats` of Long tokens on a standardized series:
 * - `mode: "cashless"`: user delivers `btcNotionalSats` Long tokens -> receives `netBtcOutSats` pure Bitcoin.
 * - `mode: "usd_repay"`: user delivers `btcNotionalSats` Long tokens + `repayUsdUnits` USD -> receives `btcNotionalSats` Bitcoin.
 */
export function quoteSeriesExit(input: {
  series: SeriesTerms;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: bigint;
  usdDecimals?: number;
  env: SeriesPricingEnv;
}): { ok: true; quote: SeriesExitQuoteCalc } | { ok: false; reason: string } {
  const { series, mode, btcNotionalSats, env } = input;
  const kind: SeriesKind = series.kind ?? 0;
  if (mode === "usd_repay" && kind !== 0) {
    return { ok: false, reason: "ncl_requires_kind_0" };
  }
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
    return { ok: false, reason: "btc_notional_sats" };
  }
  const core = computeSeriesCore(series, env, true);
  if (!core) return { ok: false, reason: "series unavailable" };

  if (mode === "cashless") {
    const bidLongFraction = Math.max(0, core.fairLongFraction - core.spreadFraction);
    const netBtcOutSats = BigInt(Math.floor(Number(btcNotionalSats) * bidLongFraction));
    if (netBtcOutSats <= DUST_SATS) return { ok: false, reason: "payout below dust" };
    if (netBtcOutSats >= btcNotionalSats) return { ok: false, reason: "pricing error" };
    return {
      ok: true,
      quote: {
        mode: "cashless",
        btcNotionalSats,
        netBtcOutSats,
        fairLongFraction: core.fairLongFraction,
        bidLongFraction,
        daysToMaturity: core.days,
      },
    };
  }

  const fairShortFraction = Math.max(0, 1 - core.fairLongFraction);
  const askShortFraction = Math.min(1, fairShortFraction + core.spreadFraction);
  const notionalUsdCents = (Number(btcNotionalSats) / Number(SATS_PER_BTC)) * env.spotCents;
  const repayUsdCents = BigInt(Math.ceil(notionalUsdCents * askShortFraction));
  if (repayUsdCents <= 0n) return { ok: false, reason: "pricing error" };
  const scale = usdScaleFactor(input.usdDecimals ?? 2);
  return {
    ok: true,
    quote: {
      mode: "usd_repay",
      btcNotionalSats,
      btcReturnedSats: btcNotionalSats,
      repayUsdCents,
      repayUsdUnits: repayUsdCents * scale,
      fairLongFraction: core.fairLongFraction,
      askShortFraction,
      daysToMaturity: core.days,
    },
  };
}
