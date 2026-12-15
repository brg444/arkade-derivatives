import { DUST_SATS, ORDER_MAX_UNITS } from "./constants.js";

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
