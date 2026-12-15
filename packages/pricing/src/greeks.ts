import { normCdf, normPdf, optionFairFraction, seriesLongFairFraction } from "./black76.js";
import type { BilateralKind, OptionSide, SeriesKind } from "./kinds.js";

const DAYS_PER_YEAR = 365;

/**
 * Closed-form USD-mark Black-Scholes sensitivities (matching Deribit conventions)
 * plus inverse coin-settled delta (`dV_BTC / dS`).
 *
 * Sign convention:
 * - `fairBtc` / `fairUsd` are always the unsigned holder/long claim (`>= 0`).
 * - `delta`, `deltaCoin`, `gamma`, `thetaUsdPerDay`, `vegaUsdPerIvPt` are signed by `side`:
 *   `+1` when holder/long (`side === 1`), `-1` when writer/short (`side === 0`).
 * - When `includeUnderlying` is true, adds `underlyingBtc ?? collateralBtc` to `delta`.
 */
export type OptionGreeks = {
  fairBtc: number;
  fairUsd: number;
  /** `d(V_USD) / dS` in Bitcoin equivalent. */
  delta: number;
  /** `d(V_BTC) / dS` in Bitcoin per `$1` spot move. */
  deltaCoin: number;
  /** `d²(V_USD) / dS²` in Bitcoin per `$1` spot move. */
  gamma: number;
  /** `d(V_USD) / dt` per calendar day in USD (negative for long vanilla options). */
  thetaUsdPerDay: number;
  /** `d(V_USD) / d(vol) * 0.01` in USD per `+1%` IV point (parallel surface shift). */
  vegaUsdPerIvPt: number;
  /** Risk-neutral `Q_USD` probability that the option finishes in-the-money (`[0, 1]`). */
  probItm: number;
};

type RawUsdSens = {
  v: number;     // USD value
  dS: number;    // dV/dS (Bitcoin)
  dSS: number;   // d²V/dS² (Bitcoin / $)
  dVol: number;  // dV/d(sigma) ($)
  dT: number;    // dV/dT ($ / year; theta = -dT / 365)
};

const ZERO_SENS: RawUsdSens = { v: 0, dS: 0, dSS: 0, dVol: 0, dT: 0 };

function addSens(a: RawUsdSens, b: RawUsdSens, scaleB = 1): RawUsdSens {
  return {
    v: a.v + b.v * scaleB,
    dS: a.dS + b.dS * scaleB,
    dSS: a.dSS + b.dSS * scaleB,
    dVol: a.dVol + b.dVol * scaleB,
    dT: a.dT + b.dT * scaleB,
  };
}

function scaleSens(a: RawUsdSens, k: number): RawUsdSens {
  return { v: a.v * k, dS: a.dS * k, dSS: a.dSS * k, dVol: a.dVol * k, dT: a.dT * k };
}

function vanillaCallUsd(S: number, X: number, T: number, vol: number): RawUsdSens {
  const sqrtT = Math.sqrt(Math.max(0, T));
  const s = vol * sqrtT;
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S > X;
    return { v: itm ? S - X : 0, dS: itm ? 1 : 0, dSS: 0, dVol: 0, dT: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const pdf1 = normPdf(d1);
  const ds = S * pdf1;
  return {
    v: Math.max(0, S * normCdf(d1) - X * normCdf(d2)),
    dS: normCdf(d1),
    dSS: pdf1 / (S * s),
    dVol: ds * sqrtT,
    dT: ds * (vol / (2 * sqrtT)),
  };
}

function vanillaPutUsd(S: number, X: number, T: number, vol: number): RawUsdSens {
  const sqrtT = Math.sqrt(Math.max(0, T));
  const s = vol * sqrtT;
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S < X;
    return { v: itm ? X - S : 0, dS: itm ? -1 : 0, dSS: 0, dVol: 0, dT: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  const pdf1 = normPdf(d1);
  const ds = S * pdf1;
  return {
    v: Math.max(0, X * normCdf(-d2) - S * normCdf(-d1)),
    dS: -normCdf(-d1),
    dSS: pdf1 / (S * s),
    dVol: ds * sqrtT,
    dT: ds * (vol / (2 * sqrtT)),
  };
}

function qbtcCallUsd(S: number, X: number, T: number, vol: number): RawUsdSens {
  const sqrtT = Math.sqrt(Math.max(0, T));
  const s = vol * sqrtT;
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S > X;
    return { v: itm ? S * (S - X) : 0, dS: itm ? 2 * S - X : 0, dSS: itm ? 2 : 0, dVol: 0, dT: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d0 = d1 + s;
  const e2 = Math.exp(s * s);
  const nd0 = normCdf(d0);
  const nd1 = normCdf(d1);
  const pdf1 = normPdf(d1);
  const ds = 2 * s * S * S * e2 * nd0 + S * X * pdf1;
  return {
    v: Math.max(0, S * S * e2 * nd0 - S * X * nd1),
    dS: 2 * S * e2 * nd0 - X * nd1,
    dSS: 2 * e2 * nd0 + (X * pdf1) / (S * s),
    dVol: ds * sqrtT,
    dT: ds * (vol / (2 * sqrtT)),
  };
}

function qbtcPutUsd(S: number, X: number, T: number, vol: number): RawUsdSens {
  const sqrtT = Math.sqrt(Math.max(0, T));
  const s = vol * sqrtT;
  if (!(S > 0) || !(X > 0) || !(s > 0)) {
    const itm = S < X;
    return { v: itm ? S * (X - S) : 0, dS: itm ? X - 2 * S : 0, dSS: itm ? -2 : 0, dVol: 0, dT: 0 };
  }
  const d1 = (Math.log(S / X) + 0.5 * s * s) / s;
  const d0 = d1 + s;
  const e2 = Math.exp(s * s);
  const nmd0 = normCdf(-d0);
  const nmd1 = normCdf(-d1);
  const pdf1 = normPdf(d1);
  const ds = S * X * pdf1 - 2 * s * S * S * e2 * nmd0;
  return {
    v: Math.max(0, S * X * nmd1 - S * S * e2 * nmd0),
    dS: X * nmd1 - 2 * S * e2 * nmd0,
    dSS: (X * pdf1) / (S * s) - 2 * e2 * nmd0,
    dVol: ds * sqrtT,
    dT: ds * (vol / (2 * sqrtT)),
  };
}

function probAbove(S: number, X: number, T: number, vol: number): number {
  if (!(S > 0) || !(X > 0)) return 0;
  const s = vol * Math.sqrt(Math.max(0, T));
  if (!(s > 0)) return S > X ? 1 : 0;
  const d2 = (Math.log(S / X) - 0.5 * s * s) / s;
  return normCdf(d2);
}

function finalizeGreeks(input: {
  Q: number;
  S: number;
  side: OptionSide;
  clampedFrac: number;
  unit: RawUsdSens;
  probItm: number;
  includeUnderlying?: boolean;
  underlyingBtc?: number;
}): OptionGreeks {
  const { Q, S, side, clampedFrac, unit, probItm } = input;
  const fairBtc = Q * clampedFrac;
  const fairUsd = fairBtc * S;
  const sign = side === 1 ? 1 : -1;

  const saturated = unit.v <= 0 && clampedFrac === 0;
  const rawDelta = saturated ? 0 : Q * unit.dS;
  const rawGamma = saturated ? 0 : Q * unit.dSS;
  const rawVega = saturated ? 0 : Q * unit.dVol * 0.01;
  const rawTheta = saturated ? 0 : (-Q * unit.dT) / DAYS_PER_YEAR;
  const rawDeltaCoin = saturated ? 0 : (rawDelta - fairBtc) / S;
  const spotOffset = input.includeUnderlying ? (input.underlyingBtc ?? Q) : 0;

  return {
    fairBtc,
    fairUsd,
    delta: sign * rawDelta + spotOffset,
    deltaCoin: sign * rawDeltaCoin,
    gamma: sign * rawGamma,
    thetaUsdPerDay: sign * rawTheta,
    vegaUsdPerIvPt: sign * rawVega,
    probItm: Math.max(0, Math.min(1, probItm)),
  };
}

/** Exact closed-form Greeks for any bilateral OptionVault payoff kind (`0..7`). */
export function optionGreeks(input: {
  kind: BilateralKind;
  side: OptionSide;
  collateral: bigint | number;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
  limitVol?: number;
  includeUnderlying?: boolean;
  underlyingBtc?: number;
}): OptionGreeks {
  const Q = Number(input.collateral) / 1e8;
  const S = input.spotCents / 100;
  const K = input.strikeCents / 100;
  const L = input.limitCents / 100;
  const T = Math.max(0, input.years);
  const vol = Math.max(0, input.vol);
  const limitVol = Math.max(0, input.limitVol ?? vol);

  if (!(Q > 0) || !(S > 0) || !(K > 0)) {
    return {
      fairBtc: 0,
      fairUsd: 0,
      delta: 0,
      deltaCoin: 0,
      gamma: 0,
      thetaUsdPerDay: 0,
      vegaUsdPerIvPt: 0,
      probItm: 0,
    };
  }

  let unit: RawUsdSens = ZERO_SENS;
  let probItm = 0;

  if (input.kind === 0) {
    unit = vanillaCallUsd(S, K, T, vol);
    probItm = probAbove(S, K, T, vol);
  } else if (input.kind === 1) {
    unit = addSens(vanillaPutUsd(S, K, T, vol), vanillaPutUsd(S, K / 2, T, vol), -2);
    probItm = 1 - probAbove(S, K, T, vol);
  } else if (input.kind === 2) {
    if (L > 0 && L < K) {
      unit = scaleSens(addSens(qbtcPutUsd(S, K, T, vol), qbtcPutUsd(S, L, T, vol), -1), 1 / (K - L));
      probItm = 1 - probAbove(S, K, T, vol);
    }
  } else if (input.kind === 3) {
    if (L > K) {
      unit = scaleSens(addSens(qbtcCallUsd(S, K, T, vol), qbtcCallUsd(S, L, T, vol), -1), 1 / (L - K));
      probItm = probAbove(S, K, T, vol);
    }
  } else if (input.kind === 4) {
    if (L > 0 && L < K) {
      unit = scaleSens(
        addSens(scaleSens(vanillaPutUsd(S, K, T, vol), L), vanillaPutUsd(S, L, T, limitVol), -K),
        1 / (K - L),
      );
      probItm = 1 - probAbove(S, K, T, vol);
    }
  } else if (input.kind === 5) {
    if (L > K) {
      unit = scaleSens(addSens(vanillaCallUsd(S, K, T, vol), vanillaCallUsd(S, L, T, limitVol), -1), L / (L - K));
      probItm = probAbove(S, K, T, vol);
    }
  } else if (input.kind === 6) {
    if (L >= K) {
      const putLeg = addSens(vanillaPutUsd(S, K, T, vol), vanillaPutUsd(S, K / 2, T, vol), -2);
      const callLeg = vanillaCallUsd(S, L, T, limitVol);
      unit = addSens(putLeg, callLeg, 1);
      probItm = Math.min(1, 1 - probAbove(S, K, T, vol) + probAbove(S, L, T, limitVol));
    }
  } else if (input.kind === 7) {
    if (L > K) {
      unit = addSens(vanillaCallUsd(S, K, T, vol), vanillaCallUsd(S, L, T, limitVol), -1);
      probItm = probAbove(S, K, T, vol);
    }
  }

  const clampedFrac = optionFairFraction({
    kind: input.kind,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    years: T,
    vol,
    limitVol,
  });

  return finalizeGreeks({
    Q,
    S,
    side: input.side,
    clampedFrac,
    unit,
    probItm,
    includeUnderlying: input.includeUnderlying,
    underlyingBtc: input.underlyingBtc,
  });
}

/**
 * Closed-form Greeks for tokenized SeriesVault Long or Short token holdings (`kind 0` Call / Capped Call, `kind 1` Inverse Put).
 * Note: 1 Short token equals `1 Bitcoin spot - 1 Long token` (`delta_short = Q - delta_long`).
 */
export function seriesGreeks(input: {
  kind?: SeriesKind;
  tokenSide: "long" | "short";
  qtySats: bigint | number;
  spotCents: number;
  strike1Cents: number;
  strike2Cents: number;
  years: number;
  vol: number;
  limitVol?: number;
}): OptionGreeks {
  const kind: SeriesKind = input.kind ?? 0;
  const Q = Number(input.qtySats) / 1e8;
  const S = input.spotCents / 100;
  const K1 = input.strike1Cents / 100;
  const K2 = input.strike2Cents / 100;
  const T = Math.max(0, input.years);
  const vol = Math.max(0, input.vol);
  const limitVol = Math.max(0, input.limitVol ?? vol);

  if (!(Q > 0) || !(S > 0) || !(K1 > 0)) {
    return {
      fairBtc: 0,
      fairUsd: 0,
      delta: 0,
      deltaCoin: 0,
      gamma: 0,
      thetaUsdPerDay: 0,
      vegaUsdPerIvPt: 0,
      probItm: 0,
    };
  }

  let unit: RawUsdSens = ZERO_SENS;
  let probItm = 0;

  if (kind === 0) {
    unit = K2 > K1
      ? addSens(vanillaCallUsd(S, K1, T, vol), vanillaCallUsd(S, K2, T, limitVol), -1)
      : vanillaCallUsd(S, K1, T, vol);
    probItm = probAbove(S, K1, T, vol);
  } else {
    if (K2 <= 0 || K2 <= K1 / 2) {
      unit = addSens(vanillaPutUsd(S, K1, T, vol), vanillaPutUsd(S, K1 / 2, T, vol), -2);
    } else if (K2 < K1) {
      const base = addSens(vanillaPutUsd(S, K1, T, vol), vanillaPutUsd(S, K2, T, limitVol), -1);
      unit = addSens(base, vanillaPutUsd(S, K1 - K2, T, limitVol), -1);
    }
    probItm = 1 - probAbove(S, K1, T, vol);
  }

  const clampedFrac = seriesLongFairFraction({
    kind,
    spotCents: input.spotCents,
    strike1Cents: input.strike1Cents,
    strike2Cents: input.strike2Cents,
    years: T,
    vol,
    limitVol,
  });

  if (input.tokenSide === "long") {
    return finalizeGreeks({ Q, S, side: 1, clampedFrac, unit, probItm });
  }
  // Short token = 1x pooled Bitcoin collateral minus 1x Long token claim.
  const shortFrac = Math.max(0, 1 - clampedFrac);
  const longGreeks = finalizeGreeks({ Q, S, side: 1, clampedFrac, unit, probItm });
  return {
    fairBtc: Q * shortFrac,
    fairUsd: Q * shortFrac * S,
    delta: Q - longGreeks.delta,
    deltaCoin: -longGreeks.deltaCoin,
    gamma: -longGreeks.gamma,
    thetaUsdPerDay: -longGreeks.thetaUsdPerDay,
    vegaUsdPerIvPt: -longGreeks.vegaUsdPerIvPt,
    probItm: 1 - longGreeks.probItm,
  };
}

export type AggregateGreeks = {
  netFairBtc: number;
  netFairUsd: number;
  delta: number;
  deltaCoin: number;
  gamma: number;
  thetaUsdPerDay: number;
  vegaUsdPerIvPt: number;
};

/** Sum signed Greeks across a multi-leg strategy or portfolio. */
export function aggregateGreeks(
  legs: readonly { side: OptionSide; greeks: OptionGreeks }[],
  underlyingBtc = 0,
): AggregateGreeks {
  let netFairBtc = 0;
  let netFairUsd = 0;
  let delta = underlyingBtc;
  let deltaCoin = 0;
  let gamma = 0;
  let thetaUsdPerDay = 0;
  let vegaUsdPerIvPt = 0;
  for (const { side, greeks } of legs) {
    const sign = side === 1 ? 1 : -1;
    netFairBtc += sign * greeks.fairBtc;
    netFairUsd += sign * greeks.fairUsd;
    delta += greeks.delta;
    deltaCoin += greeks.deltaCoin;
    gamma += greeks.gamma;
    thetaUsdPerDay += greeks.thetaUsdPerDay;
    vegaUsdPerIvPt += greeks.vegaUsdPerIvPt;
  }
  return { netFairBtc, netFairUsd, delta, deltaCoin, gamma, thetaUsdPerDay, vegaUsdPerIvPt };
}
