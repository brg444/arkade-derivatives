import {
  DEFAULT_EXTRINSIC_SPREAD_BPS,
  DEFAULT_FINANCING_SPREAD_BPS,
  DEFAULT_SPREAD_BPS,
  DUST_SATS,
} from "./constants.js";
import type { BilateralKind, FundingMode, OptionSide, SeriesKind } from "./kinds.js";

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/**
 * Optional carry and two-strike volatility parameters for Bitcoin-settled parity pricing:
 * - Regime A (Bitcoin-hedged on Deribit): pass `forwardCents` (+ optional `btcFundingRate`) so strike PV is `(K / F_T) * exp(-r_btc * T)`.
 * - Regime B (USD-funded desk): pass `fundingRate` so strike PV is `(K / S_0) * exp(-r_fund * T)`.
 * - Omitting both reproduces `r = 0` (`F = S_0`).
 */
export type PricingCarryOpts = {
  /** Separate OTM implied volatility for the secondary strike / cap `limit` (`strike2`). */
  limitVol?: number;
  /** Annualized USD funding / carry rate (Regime B, e.g. 0.04..0.09). Floored against market futures carry if `forwardCents` is also given. */
  fundingRate?: number;
  /** Live Deribit dated forward price in USD cents for this expiry (Regime A). */
  forwardCents?: number;
  /** Annualized Bitcoin margin / inventory cost on top of futures basis in Regime A (default 0). */
  btcFundingRate?: number;
};

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1
    - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t)
      * Math.exp(-a * a);
  return sign * y;
}

export function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

export function normPdf(x: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/** Exact Deribit inverse (Bitcoin-settled) Black-76 call on forward `F`: `N(d1) - (K / F) * N(d2)`. */
export function b76CallFractionBtc(forward: number, strike: number, years: number, vol: number): number {
  if (!(forward > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return forward > strike ? (forward - strike) / forward : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(forward / strike) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  return Math.max(0, normCdf(d1) - (strike / forward) * normCdf(d2));
}

/** Exact Deribit inverse (Bitcoin-settled) Black-76 put on forward `F`: `(K / F) * N(-d2) - N(-d1)`. */
export function b76PutFractionBtc(forward: number, strike: number, years: number, vol: number): number {
  if (!(forward > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return strike > forward ? (strike - forward) / forward : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(forward / strike) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  return Math.max(0, (strike / forward) * normCdf(-d2) - normCdf(-d1));
}

/**
 * Resolve option forward `F` and discounted strike PV in Bitcoin (`pvStrikeBtc`).
 * When `fundingRate` is configured alongside a live `forwardCents`, uses the higher of
 * `fundingRate` and the market-implied total carry rate (`ln(F/S0)/T + r_btc`) so backwardated
 * futures can never push desk financing below its configured funding floor.
 */
export function resolveForwardAndStrikePv(
  spot: number,
  strike: number,
  years: number,
  carry?: PricingCarryOpts,
): { forward: number; pvStrikeBtc: number } {
  const t = Math.max(0, years);
  const rBtc = carry?.btcFundingRate != null && Number.isFinite(carry.btcFundingRate) ? carry.btcFundingRate : 0;
  const hasFunding = carry?.fundingRate != null && Number.isFinite(carry.fundingRate);
  const hasForward = carry?.forwardCents != null && Number.isFinite(carry.forwardCents) && carry.forwardCents > 0;
  if (hasFunding) {
    let effectiveRate = carry!.fundingRate!;
    if (hasForward && t > 0 && spot > 0) {
      const marketRate = Math.log(carry!.forwardCents! / spot) / t + rBtc;
      if (Number.isFinite(marketRate) && marketRate > effectiveRate) {
        effectiveRate = marketRate;
      }
    }
    const forward = hasForward ? carry!.forwardCents! : spot * Math.exp(effectiveRate * t);
    const pvStrikeBtc = (strike / spot) * Math.exp(-effectiveRate * t);
    return { forward, pvStrikeBtc };
  }
  if (hasForward) {
    const pvStrikeBtc = (strike / carry!.forwardCents!) * Math.exp(-rBtc * t);
    return { forward: carry!.forwardCents!, pvStrikeBtc };
  }
  return { forward: spot, pvStrikeBtc: strike / spot };
}

/**
 * Bitcoin-settled European call fair fraction per 1 Bitcoin notional via put-call parity:
 *   `Call_BTC(K) = 1 - PV(K)/S0 + Put_B76(F, K, T, vol)`
 */
export function callFairFractionBtc(
  spot: number,
  strike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (!carry || (carry.fundingRate == null && !(carry.forwardCents && carry.forwardCents > 0))) {
    return b76CallFractionBtc(spot, strike, years, vol);
  }
  const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(spot, strike, years, carry);
  const putBtc = b76PutFractionBtc(forward, strike, years, vol);
  return Math.max(0, Math.min(1, 1 - pvStrikeBtc + putBtc));
}

/** Bitcoin-settled European put fair fraction per 1 Bitcoin notional. */
export function putFairFractionBtc(
  spot: number,
  strike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  const { forward } = resolveForwardAndStrikePv(spot, strike, years, carry);
  return b76PutFractionBtc(forward, strike, years, vol);
}

/** Kind 1 limited inverse put caps at 1 Bitcoin for `S_T <= K/2`: `Put_BTC(K) - 2 * Put_BTC(K/2)`. */
export function limitedPutFairFractionBtc(
  spot: number,
  strike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  const full = putFairFractionBtc(spot, strike, years, vol, carry);
  const capOffset = 2 * putFairFractionBtc(spot, strike / 2, years, vol, carry);
  return Math.max(0, Math.min(1, full - capOffset));
}

/** Kind 4 capped inverse put (`0 < L < K`): `(L * Put_BTC(K) - K * Put_BTC(L)) / (K - L)`. */
export function cappedInversePutFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0) || limit >= strike) return 0;
  const pK = putFairFractionBtc(spot, strike, years, vol, carry);
  const pL = putFairFractionBtc(spot, limit, years, carry?.limitVol ?? vol, carry);
  return Math.max(0, Math.min(1, (limit * pK - strike * pL) / (strike - limit)));
}

/**
 * Series kind 1 bounded inverse put spread (`0 < K2 < K1`) on 1x collateral:
 *   `Payoff(S) = min(1, max(0, K1 - max(S, K2)) / S)`
 * Exact model-free static replication:
 *   - If `K2 == 0` or `K2 <= K1 / 2`: `Put_BTC(K1) - 2 * Put_BTC(K1 / 2)`
 *   - If `K2 > K1 / 2`: `Put_BTC(K1) - Put_BTC(K2) - Put_BTC(K1 - K2)`
 */
export function seriesInversePutFairFractionBtc(
  spot: number,
  strike1: number,
  strike2: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike1 > 0)) return 0;
  if (strike2 <= 0 || strike2 <= strike1 / 2) {
    return limitedPutFairFractionBtc(spot, strike1, years, vol, carry);
  }
  if (strike2 >= strike1) return 0;
  const v2 = carry?.limitVol ?? vol;
  const p1 = putFairFractionBtc(spot, strike1, years, vol, carry);
  const p2 = putFairFractionBtc(spot, strike2, years, v2, carry);
  const pCap = putFairFractionBtc(spot, strike1 - strike2, years, v2, carry);
  return Math.max(0, Math.min(1, p1 - p2 - pCap));
}

/** Kind 5 USD-flat vertical call spread (`0 < K < L`): `L * (Call_BTC(K, vol) - Call_BTC(L, limitVol)) / (L - K)`. */
export function usdFlatCallSpreadFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > strike)) return 0;
  const cK = callFairFractionBtc(spot, strike, years, vol, carry);
  const { forward } = resolveForwardAndStrikePv(spot, limit, years, carry);
  const cL = b76CallFractionBtc(forward, limit, years, carry?.limitVol ?? vol);
  return Math.max(0, Math.min(1, (limit * (cK - cL)) / (limit - strike)));
}

/** Kind 6 single-vault straddle/strangle (`0 < K_p <= K_c`): `Call_BTC(K_c, limitVol) + LimitedPut_BTC(K_p, vol)`. */
export function strangleFairFractionBtc(
  spot: number,
  putStrike: number,
  callStrike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(putStrike > 0) || !(callStrike >= putStrike)) return 0;
  const putLeg = limitedPutFairFractionBtc(spot, putStrike, years, vol, carry);
  const { forward } = resolveForwardAndStrikePv(spot, callStrike, years, carry);
  const callLeg = b76CallFractionBtc(forward, callStrike, years, carry?.limitVol ?? vol);
  return Math.max(0, Math.min(1, putLeg + callLeg));
}

/**
 * Kind 7 Bitcoin-settled capped call on full 1x collateral (`0 < K < L`):
 *   `Payoff = collateral * (min(S_T, L) - K) / S_T` for `S_T > K`, else `0`.
 */
export function cappedCall1xFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > strike)) return 0;
  const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(spot, strike, years, carry);
  const putBtc = b76PutFractionBtc(forward, strike, years, vol);
  const capCallBtc = b76CallFractionBtc(forward, limit, years, carry?.limitVol ?? vol);
  const fairAdvance = pvStrikeBtc - putBtc + capCallBtc;
  return Math.max(0, Math.min(1, 1 - fairAdvance));
}

function putExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, strike - spot);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, strike * normCdf(-d1) - fwd * normCdf(-(d1 + s)));
}

function callExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, spot - strike);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, fwd * normCdf(d1 + s) - strike * normCdf(d1));
}

/** Kinds 2 & 3 linear-in-Bitcoin spreads priced under `Q_BTC`. */
export function linearSpreadFairFraction(
  kind: 2 | 3,
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0)) return 0;
  if (kind === 2) {
    if (limit >= strike) return 0;
    const pK = putExpectationQbtc(spot, strike, years, vol);
    const pL = putExpectationQbtc(spot, limit, years, vol);
    return Math.max(0, Math.min(1, (pK - pL) / (strike - limit)));
  }
  if (limit <= strike) return 0;
  const cK = callExpectationQbtc(spot, strike, years, vol);
  const cC = callExpectationQbtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (cK - cC) / (limit - strike)));
}

/** Fair value fraction of `collateral` for any bilateral OptionVault kind (`0..7`). */
export function optionFairFraction(
  input: {
    kind: BilateralKind;
    spotCents: number;
    strikeCents: number;
    limitCents: number;
    years: number;
    vol: number;
  } & PricingCarryOpts,
): number {
  const { kind, spotCents, strikeCents, limitCents, years, vol } = input;
  if (kind === 0) return callFairFractionBtc(spotCents, strikeCents, years, vol, input);
  if (kind === 1) return limitedPutFairFractionBtc(spotCents, strikeCents, years, vol, input);
  if (kind === 4) return cappedInversePutFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  if (kind === 5) return usdFlatCallSpreadFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  if (kind === 6) return strangleFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  if (kind === 7) return cappedCall1xFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  return linearSpreadFairFraction(kind, spotCents, strikeCents, limitCents, years, vol);
}

/** Fair value fraction of 1 Long token (1 satoshi collateral notional) for any tokenized SeriesVault kind (`0..1`). */
export function seriesLongFairFraction(
  input: {
    kind?: SeriesKind;
    spotCents: number;
    strike1Cents: number;
    strike2Cents: number;
    years: number;
    vol: number;
  } & PricingCarryOpts,
): number {
  const kind: SeriesKind = input.kind ?? 0;
  if (kind === 0) {
    if (input.strike2Cents > 0) {
      return cappedCall1xFairFractionBtc(
        input.spotCents,
        input.strike1Cents,
        input.strike2Cents,
        input.years,
        input.vol,
        input,
      );
    }
    return callFairFractionBtc(input.spotCents, input.strike1Cents, input.years, input.vol, input);
  }
  return seriesInversePutFairFractionBtc(
    input.spotCents,
    input.strike1Cents,
    input.strike2Cents,
    input.years,
    input.vol,
    input,
  );
}

/**
 * Clean desk spread (as a fraction of collateral) for `kind 0` (uncapped call) or `kind 7`
 * (capped call on 1x collateral): applies annualized financing spread on strike K + percentage
 * spread on the OTM option wings. For ITM calls (`K1 <= F` and `K2 >= F`), uses exact
 * `put(K1)` + `call(K2)` and `K1 / S0`; above `F`, uses true OTM wings `min(call, put)` and
 * tapers the financing weight continuously by `k1Wing / atmCall` so ATM/OTM quotes and early-close
 * bids never inflate on ITM intrinsic value.
 */
export function deepItmSpreadFraction(
  input: {
    kind: 0 | 7;
    spotCents: number;
    strikeCents: number;
    limitCents: number;
    years: number;
    vol: number;
    financingSpreadBps?: number;
    extrinsicSpreadBps?: number;
    minSpreadBps?: number;
  } & PricingCarryOpts,
): number {
  const { spotCents, strikeCents, limitCents, years, vol } = input;
  if (!(spotCents > 0) || !(strikeCents > 0)) return 0;
  const t = Math.max(0, years);
  const { forward } = resolveForwardAndStrikePv(spotCents, strikeCents, t, input);
  const k1Wing = strikeCents <= forward
    ? b76PutFractionBtc(forward, strikeCents, t, vol)
    : Math.min(
        b76CallFractionBtc(forward, strikeCents, t, vol),
        b76PutFractionBtc(forward, strikeCents, t, vol),
      );
  let k2Wing = 0;
  if (input.kind === 7 && limitCents > strikeCents) {
    const v2 = input.limitVol ?? vol;
    k2Wing = limitCents >= forward
      ? b76CallFractionBtc(forward, limitCents, t, v2)
      : Math.min(
          b76CallFractionBtc(forward, limitCents, t, v2),
          b76PutFractionBtc(forward, limitCents, t, v2),
        );
  }
  let financingWeight = strikeCents / spotCents;
  if (strikeCents > forward) {
    const atmCall = b76CallFractionBtc(forward, forward, t, vol);
    financingWeight = atmCall > 0 ? (forward / spotCents) * (k1Wing / atmCall) : 0;
  }
  const finBps = input.financingSpreadBps ?? DEFAULT_FINANCING_SPREAD_BPS;
  const extBps = input.extrinsicSpreadBps ?? DEFAULT_EXTRINSIC_SPREAD_BPS;
  const minBps = input.minSpreadBps ?? 0;
  const spread = financingWeight * (finBps / 10_000) * t + (k1Wing + k2Wing) * (extBps / 10_000);
  return Math.max(minBps / 10_000, spread);
}

/** Exact Bitcoin-denominated spot intrinsic fraction for call-like options (`kind 0` uncapped, `kind 7` capped 1x). */
export function callIntrinsicFractionBtc(
  kind: BilateralKind,
  spotCents: number,
  strikeCents: number,
  limitCents: number,
): number {
  if (!(spotCents > 0) || !(strikeCents > 0) || spotCents <= strikeCents) return 0;
  if (kind === 0) return (spotCents - strikeCents) / spotCents;
  if (kind === 7 && limitCents > strikeCents) return (Math.min(spotCents, limitCents) - strikeCents) / spotCents;
  return 0;
}

/** True when a side-1 call uses deep-ITM financing+extrinsic spread instead of percentage of total premium. */
export function usesDeepItmSpread(input: {
  kind: BilateralKind;
  side: OptionSide;
  spotCents: number;
  strikeCents: number;
  fundingMode?: FundingMode;
  fundingRate?: number;
}): boolean {
  if (input.side !== 1) return false;
  if (input.kind !== 0 && input.kind !== 7) return false;
  if (input.fundingMode === 1) return true;
  return (
    input.strikeCents < input.spotCents
    && input.fundingRate != null
    && Number.isFinite(input.fundingRate)
    && input.fundingRate > 0
  );
}

/** Desk quote premium in sats for a bilateral option RFQ across kinds `0..7`. */
export function quoteOptionPremium(
  input: {
    kind: BilateralKind;
    side: OptionSide;
    collateral: bigint;
    spotCents: number;
    strikeCents: number;
    limitCents: number;
    years: number;
    vol: number;
    spreadBps?: number;
    fundingMode?: FundingMode;
    financingSpreadBps?: number;
    extrinsicSpreadBps?: number;
  } & PricingCarryOpts,
): { fairSats: bigint; premiumSats: bigint; fairFraction: number; advanceSats: bigint } | null {
  if (input.collateral <= DUST_SATS) return null;
  const fairFraction = optionFairFraction(input);
  if (!Number.isFinite(fairFraction) || fairFraction <= 0 || fairFraction >= 1) return null;

  const fairFloat = Number(input.collateral) * fairFraction;
  let quotedFloat: number;
  if (usesDeepItmSpread(input)) {
    const addFrac = deepItmSpreadFraction({
      kind: input.kind as 0 | 7,
      spotCents: input.spotCents,
      strikeCents: input.strikeCents,
      limitCents: input.limitCents,
      years: input.years,
      vol: input.vol,
      limitVol: input.limitVol,
      fundingRate: input.fundingRate,
      forwardCents: input.forwardCents,
      btcFundingRate: input.btcFundingRate,
      financingSpreadBps: input.financingSpreadBps,
      extrinsicSpreadBps: input.extrinsicSpreadBps,
    });
    quotedFloat = Math.ceil(Number(input.collateral) * (fairFraction + addFrac));
  } else {
    const spread = (input.spreadBps ?? DEFAULT_SPREAD_BPS) / 10_000;
    quotedFloat = input.side === 0
      ? Math.floor(fairFloat * Math.max(0, 1 - spread))
      : Math.ceil(fairFloat * (1 + spread));
  }

  const fairSats = BigInt(Math.round(fairFloat));
  const premiumSats = BigInt(quotedFloat);
  if (premiumSats <= DUST_SATS || premiumSats >= input.collateral) return null;

  if (input.side === 1) {
    if (premiumSats < fairSats) return null;
    if (input.kind === 0) {
      const intrinsicFrac = callIntrinsicFractionBtc(input.kind, input.spotCents, input.strikeCents, input.limitCents);
      if (intrinsicFrac > 0) {
        const minIntrinsicSats = BigInt(Math.ceil(Number(input.collateral) * intrinsicFrac));
        if (premiumSats < minIntrinsicSats) return null;
      }
    } else if (
      input.kind === 7
      && !(input.fundingRate != null && Number.isFinite(input.fundingRate) && input.fundingRate > 0)
      && input.forwardCents != null
      && input.forwardCents < input.spotCents
    ) {
      const spotFairFrac = cappedCall1xFairFractionBtc(
        input.spotCents,
        input.strikeCents,
        input.limitCents,
        input.years,
        input.vol,
        { limitVol: input.limitVol },
      );
      const minSpotFairSats = BigInt(Math.ceil(Number(input.collateral) * spotFairFrac));
      if (premiumSats < minSpotFairSats) return null;
    }
  }
  const advanceSats = input.collateral - premiumSats;
  if (
    input.side === 1
    && (input.kind === 0 || input.kind === 7)
    && (input.fundingMode === 1 || (input.fundingRate != null && input.fundingRate > 0))
  ) {
    const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(input.spotCents, input.strikeCents, input.years, {
      fundingRate: input.fundingRate,
      forwardCents: input.forwardCents,
      btcFundingRate: input.btcFundingRate,
    });
    const capCallBtc = input.kind === 7 && input.limitCents > input.strikeCents
      ? b76CallFractionBtc(forward, input.limitCents, input.years, input.limitVol ?? input.vol)
      : 0;
    const maxAdvanceSats = BigInt(Math.floor(Number(input.collateral) * (pvStrikeBtc + capCallBtc)));
    if (advanceSats > maxAdvanceSats) return null;
  }
  return { fairSats, premiumSats, fairFraction, advanceSats };
}

export type CoveredCallTier = {
  id: "balanced" | "standard" | "conservative";
  label: string;
  otmPct: number;
  strikeCents: number;
  fairSats: bigint;
  premiumSats: bigint;
  discountPct: number;
  annualizedPct: number;
};

/** Flagship OTM strike tiers (+12%, +15%, +20%) for Bitcoin Covered Calls / Discount Certificates. */
export function coveredCallTiers(input: {
  spotCents: number;
  collateral: bigint;
  days: number;
  vol: number;
  spreadBps?: number;
}): CoveredCallTier[] {
  const defs: Array<{ id: CoveredCallTier["id"]; label: string; otmPct: number }> = [
    { id: "balanced", label: "+12% OTM", otmPct: 12 },
    { id: "standard", label: "+15% OTM", otmPct: 15 },
    { id: "conservative", label: "+20% OTM", otmPct: 20 },
  ];
  const years = input.days / 365;
  const out: CoveredCallTier[] = [];
  for (const def of defs) {
    const rawCents = input.spotCents * (1 + def.otmPct / 100);
    const strikeCents = Math.round(rawCents / 50_000) * 50_000;
    const quoted = quoteOptionPremium({
      kind: 0,
      side: 0,
      collateral: input.collateral,
      spotCents: input.spotCents,
      strikeCents,
      limitCents: 0,
      years,
      vol: input.vol,
      spreadBps: input.spreadBps,
    });
    if (!quoted) continue;
    const discountPct = (Number(quoted.premiumSats) / Number(input.collateral)) * 100;
    const annualizedPct = years > 0 ? discountPct / years : 0;
    out.push({
      ...def,
      strikeCents,
      fairSats: quoted.fairSats,
      premiumSats: quoted.premiumSats,
      discountPct,
      annualizedPct,
    });
  }
  return out;
}
