import { quoteOptionPremium } from "./black76.js";
import { SECONDS_PER_YEAR } from "./constants.js";
import { isCallLikeKind, type BilateralKind, type OptionSide } from "./kinds.js";

/**
 * Pure Deribit BTC option IV surface and dated futures curve parsing & interpolation.
 * Contains zero HTTP/fetch IO so it runs identically in browsers, workers, and Node.
 */

const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

export type SurfacePoint = {
  expiry: number;
  strike: number;
  call: boolean;
  mark: number;
  iv: number;
};

export type ForwardPoint = {
  expiry: number;
  markUsd: number;
};

const OPTION_NAME = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const FUTURE_NAME = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})$/;

/** Refuse extrapolating Deribit futures basis more than 90 days past the farthest listed future. */
export const MAX_FORWARD_EXTRAPOLATION_S = 90 * 86_400;
/** Cap annualized extrapolated basis rate at +/-50% when extending past the last listed future. */
export const MAX_EXTRAPOLATED_BASIS_RATE = 0.50;

export function parseDeribitInstrument(
  name: string,
  now = Math.floor(Date.now() / 1000),
): SurfacePoint | null {
  const match = OPTION_NAME.exec(name);
  if (!match) return null;
  const month = MONTHS[match[2] ?? ""];
  if (month == null) return null;
  const day = Number(match[1]);
  const year = 2000 + Number(match[3]);
  const expiry = Math.floor(Date.UTC(year, month, day, 8, 0, 0) / 1000);
  if (!Number.isFinite(expiry) || expiry <= now) return null;
  const strike = Number(match[4]);
  if (!(strike > 0)) return null;
  return { expiry, strike, call: match[5] === "C", mark: 0, iv: 0 };
}

export function parseDeribitOptionBook(
  body: unknown,
  now = Math.floor(Date.now() / 1000),
): SurfacePoint[] {
  const rows = Array.isArray(body) ? body : (body as { result?: unknown })?.result;
  if (!Array.isArray(rows)) return [];
  const byKey = new Map<string, SurfacePoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as { instrument_name?: unknown; mark_price?: unknown; mark_iv?: unknown };
    if (typeof record.instrument_name !== "string") continue;
    const point = parseDeribitInstrument(record.instrument_name, now);
    if (!point) continue;
    const mark = Number(record.mark_price);
    const iv = Number(record.mark_iv);
    if (!Number.isFinite(mark) || mark < 0) continue;
    point.mark = mark;
    point.iv = Number.isFinite(iv) && iv > 0 ? iv / 100 : 0;
    byKey.set(`${point.expiry}:${point.strike}:${point.call ? "C" : "P"}`, point);
  }
  return [...byKey.values()];
}

export function parseDeribitFuturesCurve(
  body: unknown,
  now = Math.floor(Date.now() / 1000),
): ForwardPoint[] {
  const rows = Array.isArray(body) ? body : (body as { result?: unknown })?.result;
  if (!Array.isArray(rows)) return [];
  const byExpiry = new Map<number, ForwardPoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as { instrument_name?: unknown; mark_price?: unknown };
    if (typeof rec.instrument_name !== "string") continue;
    const match = FUTURE_NAME.exec(rec.instrument_name);
    if (!match) continue;
    const month = MONTHS[match[2] ?? ""];
    if (month == null) continue;
    const expiry = Math.floor(Date.UTC(2000 + Number(match[3]), month, Number(match[1]), 8, 0, 0) / 1000);
    if (!Number.isFinite(expiry) || expiry <= now) continue;
    const markUsd = Number(rec.mark_price);
    if (!Number.isFinite(markUsd) || markUsd <= 0) continue;
    byExpiry.set(expiry, { expiry, markUsd });
  }
  return [...byExpiry.values()].sort((a, b) => a.expiry - b.expiry);
}

function ivAtExpiry(points: readonly SurfacePoint[], expiry: number, strike: number): number | null {
  const slice = points
    .filter((point) => point.expiry === expiry && point.iv > 0)
    .sort((a, b) => a.strike - b.strike);
  if (slice.length === 0) return null;
  const exact = slice.find((point) => Math.abs(point.strike - strike) < 0.5);
  if (exact) return exact.iv;
  const higher = slice.findIndex((point) => point.strike > strike);
  if (higher === 0) return slice[0]!.iv;
  if (higher === -1) return slice[slice.length - 1]!.iv;
  const lo = slice[higher - 1]!;
  const hi = slice[higher]!;
  const weight = (strike - lo.strike) / (hi.strike - lo.strike);
  return lo.iv * (1 - weight) + hi.iv * weight;
}

/**
 * Interpolate annualized implied volatility on the BTC option surface for `(expiry, strikeUsd)`.
 * Uses linear strike interpolation on each bracketing expiry and total-variance interpolation in time.
 * Clamped to `[0.20, 2.00]`.
 */
export function interpolateSurfaceVol(input: {
  points: readonly SurfacePoint[];
  strikeUsd: number;
  expiry: number;
  call: boolean;
  now: number;
}): number | null {
  const { points, strikeUsd, expiry, call, now } = input;
  if (!(strikeUsd > 0) || !Number.isFinite(expiry - now) || expiry <= now) return null;
  const filtered = points.filter((p) => p.call === call && p.iv > 0 && p.expiry >= now + 6 * 3600);
  const usable = filtered.length > 0
    ? filtered
    : points.filter((p) => p.iv > 0 && p.expiry >= now + 6 * 3600);
  if (usable.length === 0) return null;

  const expiries = [...new Set(usable.map((p) => p.expiry))].sort((a, b) => a - b);
  const clamp = (v: number) => Math.min(2, Math.max(0.2, v));

  const exact = expiries.find((e) => e === expiry);
  if (exact != null) {
    const iv = ivAtExpiry(usable, exact, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }

  const hiIdx = expiries.findIndex((e) => e > expiry);
  if (hiIdx === 0) {
    const iv = ivAtExpiry(usable, expiries[0]!, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }
  if (hiIdx === -1) {
    const iv = ivAtExpiry(usable, expiries[expiries.length - 1]!, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }

  const eLo = expiries[hiIdx - 1]!;
  const eHi = expiries[hiIdx]!;
  const ivLo = ivAtExpiry(usable, eLo, strikeUsd);
  const ivHi = ivAtExpiry(usable, eHi, strikeUsd);
  if (ivLo == null && ivHi == null) return null;
  if (ivLo == null) return clamp(ivHi!);
  if (ivHi == null) return clamp(ivLo);

  const tLo = Math.max(eLo - now, 1);
  const tHi = Math.max(eHi - now, tLo + 1);
  const tTarget = Math.max(expiry - now, 1);
  const w = (tTarget - tLo) / (tHi - tLo);
  const varLo = ivLo * ivLo * tLo;
  const varHi = ivHi * ivHi * tHi;
  const varTarget = varLo * (1 - w) + varHi * w;
  if (varTarget > 0) return clamp(Math.sqrt(varTarget / tTarget));
  return clamp(ivLo * (1 - w) + ivHi * w);
}

/**
 * Interpolate live BTC/USD forward price in cents for any target `expiry` using
 * piecewise-constant annualized basis (log-linear in time) anchored at `(now, spotCents)`.
 */
export function forwardCentsForExpiry(input: {
  curve: readonly ForwardPoint[];
  spotCents: number;
  expiry: number;
  now: number;
}): number | undefined {
  const { curve, spotCents, expiry, now } = input;
  if (!(spotCents > 0) || expiry <= now || curve.length === 0) return undefined;
  const usable = curve.filter((pt) => pt.expiry > now && pt.markUsd > 0).sort((a, b) => a.expiry - b.expiry);
  if (!usable.length) return undefined;
  const exact = usable.find((pt) => pt.expiry === expiry);
  if (exact) return Math.round(exact.markUsd * 100);
  const spotUsd = spotCents / 100;
  const hiIdx = usable.findIndex((pt) => pt.expiry > expiry);
  if (hiIdx === 0) {
    const first = usable[0]!;
    const frac = (expiry - now) / (first.expiry - now);
    const fwdUsd = spotUsd * Math.exp(Math.log(first.markUsd / spotUsd) * frac);
    return Math.round(fwdUsd * 100);
  }
  if (hiIdx === -1) {
    const last = usable[usable.length - 1]!;
    if (expiry - last.expiry > MAX_FORWARD_EXTRAPOLATION_S) return undefined;
    const rawAnnualRate = (Math.log(last.markUsd / spotUsd) * SECONDS_PER_YEAR) / (last.expiry - now);
    const annualRate = Math.max(
      -MAX_EXTRAPOLATED_BASIS_RATE,
      Math.min(MAX_EXTRAPOLATED_BASIS_RATE, rawAnnualRate),
    );
    const fwdUsd = spotUsd * Math.exp(annualRate * ((expiry - now) / SECONDS_PER_YEAR));
    return Math.round(fwdUsd * 100);
  }
  const lo = usable[hiIdx - 1]!;
  const hi = usable[hiIdx]!;
  const w = (expiry - lo.expiry) / (hi.expiry - lo.expiry);
  const fwdUsd = Math.exp(Math.log(lo.markUsd) * (1 - w) + Math.log(hi.markUsd) * w);
  return Math.round(fwdUsd * 100);
}

/**
 * Resolve separate liquid OTM implied volatilities `(vol, limitVol)` for any bilateral kind.
 * Uses OTM puts below spot and OTM calls above spot to avoid deep-ITM mark IV distortion.
 */
export function resolveTwoStrikeVols(input: {
  kind: BilateralKind;
  strikeCents: number;
  limitCents: number;
  spotCents?: number;
  expiry: number;
  now: number;
  points: readonly SurfacePoint[];
}): { vol: number; limitVol?: number } | null {
  const { kind, strikeCents, limitCents, spotCents, expiry, now, points } = input;
  const strikeUsd = strikeCents / 100;
  const limitUsd = limitCents / 100;
  const spotUsd = spotCents && spotCents > 0 ? spotCents / 100 : null;
  if (kind === 4 || kind === 5 || kind === 6 || kind === 7) {
    const lowerCall = kind === 4 || kind === 6
      ? false
      : (spotUsd != null ? strikeUsd >= spotUsd : isCallLikeKind(kind));
    const upperCall = kind === 4 ? false : (spotUsd != null ? limitUsd >= spotUsd : true);
    const vLo = interpolateSurfaceVol({ points, strikeUsd, expiry, call: lowerCall, now });
    const vHi = interpolateSurfaceVol({ points, strikeUsd: limitUsd, expiry, call: upperCall, now });
    if (vLo == null || vHi == null) return null;
    return { vol: vLo, limitVol: vHi };
  }
  const useCall = spotUsd != null && kind === 0 ? strikeUsd >= spotUsd : isCallLikeKind(kind);
  const vol = interpolateSurfaceVol({ points, strikeUsd, expiry, call: useCall, now });
  if (vol == null) return null;
  return { vol };
}

/** Quote a bilateral option premium from a pre-fetched IV surface (or explicit override `vol`). */
export function priceBilateralFromSurface(input: {
  kind: BilateralKind;
  side: OptionSide;
  collateral: bigint;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  spotCents: number;
  points: readonly SurfacePoint[];
  vol?: number | null;
  limitVol?: number | null;
  spreadBps?: number;
  fundingRate?: number;
  forwardCents?: number;
  btcFundingRate?: number;
}): {
  fairSats: bigint;
  premiumSats: bigint;
  advanceSats: bigint;
  fairFraction: number;
  vol: number;
  limitVol?: number;
} | null {
  if (!Number.isFinite(input.expiry - input.now) || input.expiry <= input.now) return null;
  let vol = input.vol ?? null;
  let limitVol = input.limitVol ?? undefined;
  if (vol == null) {
    const resolved = resolveTwoStrikeVols({
      kind: input.kind,
      strikeCents: input.strikeCents,
      limitCents: input.limitCents,
      spotCents: input.spotCents,
      expiry: input.expiry,
      now: input.now,
      points: input.points,
    });
    if (!resolved) return null;
    vol = resolved.vol;
    limitVol = resolved.limitVol;
  }
  if (vol == null) return null;
  const quoted = quoteOptionPremium({
    kind: input.kind,
    side: input.side,
    collateral: input.collateral,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    years: Math.max(input.expiry - input.now, 1) / SECONDS_PER_YEAR,
    vol,
    limitVol,
    spreadBps: input.spreadBps,
    fundingRate: input.fundingRate,
    forwardCents: input.forwardCents,
    btcFundingRate: input.btcFundingRate,
  });
  if (!quoted) return null;
  return { ...quoted, vol, ...(limitVol != null ? { limitVol } : {}) };
}
