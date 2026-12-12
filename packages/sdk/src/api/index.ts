import type { BilateralKind, SeriesKind, SeriesTradeQuoteCalc } from "@arkade-os/derivatives-pricing";

import {
  DEFAULT_EXIT_DELAY_S,
  hrpForNetwork,
  MAX_INTENT_DEADLINE_S,
} from "../constants.js";
import { bytesToHex, hexToBytes } from "../hex.js";
import type { DerivativeProgramScript, OperatorBindingOpts } from "../native.js";
import {
  bindOrderIntent,
  type BoundOrderIntent,
  type OrderRailSpec,
} from "../primitives/order-intent.js";
import type { BoundSeries } from "../series/contracts.js";
import { VerificationError } from "../series/verify.js";

/**
 * Product-neutral standard API wire schema and zero-trust verifiers for Arkade derivatives.
 *
 * Keeps core market catalogs, RFQs, limit orders (`OrderIntent`), positions, and oracle fixings
 * completely independent of any specific consumer UI or product packaging (such as NCL loans).
 */

export type WireInstrumentType = "series_token" | "bilateral_option" | "spot_or_custom";

export type WireGreeksSnapshot = {
  delta: number;
  gamma: number;
  vega_usd_per_iv_pt: number;
  theta_usd_per_day: number;
};

export type WireInstrumentDescriptor = {
  instrument_id: string;
  symbol: string;
  network: string;
  instrument_type: WireInstrumentType;
  series_kind?: SeriesKind;
  bilateral_kind?: BilateralKind;
  strike1_cents?: string;
  strike2_cents?: string;
  expiry?: number;
  base_asset_id: string | null; // null = native Bitcoin
  quote_asset_id: string | null; // null = native Bitcoin
  long_asset_id?: string;
  short_asset_id?: string;
  mark_price_fraction?: number;
  mark_iv?: number;
  greeks?: WireGreeksSnapshot;
  min_size?: string;
  max_size?: string;
  active: boolean;
};

export type WireOrderRail =
  | { kind: "btc"; amount: string }
  | { kind: "asset"; asset_id: string; amount: string };

export type WireQuoteRequest = {
  instrument_id: string;
  side: "buy" | "sell";
  give: WireOrderRail;
  want_kind: "btc" | "asset";
  want_asset_id?: string | null;
  allow_partial?: boolean;
  min_fill?: string;
  user_pk: string;
  user_payout_key?: string;
  preview?: boolean;
};

export type WireOrderQuoteBase = {
  maker_id: string;
  instrument_id: string;
  give: WireOrderRail;
  want: WireOrderRail;
  allow_partial: boolean;
  min_fill: string;
  valid_until: number;
  exit_delay?: number;
};

/** Indicative preview order quote (`preview: true`); execution fields are optional. */
export type WirePreviewOrderQuote = WireOrderQuoteBase & {
  preview: true;
  quote_id: string | null;
  order_address?: string;
  order_pk_script?: string;
  deadline?: number;
};

/** Firm executable order quote (`preview: false`); requires quote ID, Taproot escrow address/script, and deadline. */
export type WireFirmOrderQuote = WireOrderQuoteBase & {
  preview: false;
  quote_id: string;
  order_address: string;
  order_pk_script: string;
  deadline: number;
};

export type WireOrderQuote = WirePreviewOrderQuote | WireFirmOrderQuote;

export type VerifiedOrderQuote = {
  venueUrl: string;
  quoteId: string;
  makerId: string;
  instrumentId: string;
  give: OrderRailSpec;
  want: OrderRailSpec;
  allowPartial: boolean;
  minFill: bigint;
  orderAddress: string;
  orderPkScriptHex: string;
  userPkScriptHex: string;
  deadline: number;
  validUntil: number;
  exitDelay: bigint;
  script: DerivativeProgramScript;
};

export type WirePositionSummary = {
  position_id: string;
  instrument_id: string;
  symbol: string;
  side: "long" | "short";
  quantity: string;
  collateral_sats?: string;
  collateral_asset_id?: string | null;
  collateral_asset_units?: string;
  expiry?: number;
  status: "open" | "matured" | "settled" | "closed";
  greeks?: WireGreeksSnapshot;
};

export type WireFixingRecord = {
  expiry: number;
  symbol: string;
  price_cents: string;
  sample_time: number;
  raw_price: string;
  nonce: string;
  intent_expiry: number;
  dia_key: number;
  dia_sig: string;
  quorum_signatures: { oracle_idx: 0 | 1 | 2; oracle_pk: string; sig: string }[];
};

const HEX64_RE = /^[0-9a-f]{64}$/;
const ASSET_ID_RE = /^[0-9a-f]{68}$/;

function parseOrderAmount(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value)) {
    throw new VerificationError("invalid_" + label, label + " must be a positive decimal amount");
  }
  return BigInt(value);
}

function parseWireRail(rail: WireOrderRail, label: string): OrderRailSpec {
  if (rail?.kind !== "btc" && rail?.kind !== "asset") {
    throw new VerificationError("invalid_" + label, label + " has an unknown payment kind");
  }
  const amount = parseOrderAmount(rail.amount, label + "_amount");
  if (rail.kind === "btc") return { kind: "btc", amount };
  const assetId = typeof rail.asset_id === "string" ? rail.asset_id.toLowerCase() : "";
  if (!ASSET_ID_RE.test(assetId)) {
    throw new VerificationError(`invalid_${label}_asset`, `${label}.asset_id is malformed`);
  }
  return { kind: "asset", assetId, amount };
}

function railsMatchKindAndAsset(a: OrderRailSpec, b: OrderRailSpec): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "asset" && b.kind === "asset") {
    return a.assetId.toLowerCase() === b.assetId.toLowerCase();
  }
  return true;
}

/**
 * Product-neutral zero-trust verifier for any 4-rail `OrderIntent` quote (`BTC`/`Asset` x `BTC`/`Asset`).
 * Enforces exact caller-requested `give` and `want` asset pins, minimum output floor, `expectedExitDelay`
 * from `arkd /v1/info`, deadline safety window, and local Taproot script parity.
 */
export function verifyOrderQuote(input: {
  venueUrl: string;
  network: string;
  wire: WireOrderQuote;
  expectedInstrumentId: string;
  expectedGive: OrderRailSpec;
  expectedWant: { kind: "btc" } | { kind: "asset"; assetId: string };
  minAcceptableWantAmount: bigint;
  expectedAllowPartial?: boolean;
  /** Optional exact `min_fill` required from the venue (P8 fix). */
  expectedMinFill?: bigint;
  /** Optional upper bound on venue `min_fill` when partial fills are requested (P8 fix). */
  maxMinFill?: bigint;
  maxDeadlineS?: number;
  /** Expected server unilateral exit delay from `arkd /v1/info` (defaults to `DEFAULT_EXIT_DELAY_S`). */
  expectedExitDelay?: bigint;
  userPkHex: string;
  userPayoutKeyHex?: string;
  operator: OperatorBindingOpts;
  nowSec: number;
}): VerifiedOrderQuote {
  const { wire } = input;
  if (wire?.preview !== false || typeof wire.quote_id !== "string" || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new VerificationError("invalid_quote_id", "expected firm order quote with 64-hex quote_id");
  }
  if (typeof wire.allow_partial !== "boolean" || typeof wire.maker_id !== "string" || !wire.maker_id.trim()) {
    throw new VerificationError("invalid_quote", "missing maker or invalid partial fill policy");
  }
  if (wire.instrument_id !== input.expectedInstrumentId) {
    throw new VerificationError("instrument_mismatch", "quote instrument_id mismatch");
  }

  const give = parseWireRail(wire.give, "give");
  const want = parseWireRail(wire.want, "want");
  if (!railsMatchKindAndAsset(give, input.expectedGive) || give.amount !== input.expectedGive.amount) {
    throw new VerificationError("give_mismatch", "quote give rail or amount does not match caller request");
  }
  if (
    want.kind !== input.expectedWant.kind
    || (want.kind === "asset"
      && input.expectedWant.kind === "asset"
      && want.assetId.toLowerCase() !== input.expectedWant.assetId.toLowerCase())
  ) {
    throw new VerificationError("want_asset_mismatch", "quote want rail or asset does not match caller pin");
  }
  if (want.amount < input.minAcceptableWantAmount) {
    throw new VerificationError(
      "want_below_floor",
      `quote want amount (${want.amount}) below caller floor (${input.minAcceptableWantAmount})`,
    );
  }
  if (input.expectedAllowPartial !== undefined && wire.allow_partial !== input.expectedAllowPartial) {
    throw new VerificationError("allow_partial_mismatch", "quote allow_partial does not match caller request");
  }

  const minFill = parseOrderAmount(wire.min_fill, "min_fill");
  if (minFill <= 0n || minFill > give.amount) {
    throw new VerificationError("invalid_min_fill", `min_fill out of bounds: ${minFill}`);
  }
  if (input.expectedMinFill !== undefined && minFill !== input.expectedMinFill) {
    throw new VerificationError(
      "min_fill_mismatch",
      `quote min_fill (${minFill}) does not match requested expectedMinFill (${input.expectedMinFill})`,
    );
  }
  if (input.maxMinFill !== undefined && minFill > input.maxMinFill) {
    throw new VerificationError(
      "min_fill_too_high",
      `quote min_fill (${minFill}) exceeds caller maxMinFill (${input.maxMinFill})`,
    );
  }

  if (!Number.isSafeInteger(wire.valid_until) || wire.valid_until <= input.nowSec) {
    throw new VerificationError("quote_expired", `order quote valid_until ${wire.valid_until} is not in the future (now=${input.nowSec})`);
  }
  const deadline = wire.deadline;
  const maxWindow = input.maxDeadlineS ?? MAX_INTENT_DEADLINE_S;
  if (!Number.isSafeInteger(input.nowSec) || !Number.isSafeInteger(maxWindow) ||
      !Number.isSafeInteger(deadline) || deadline < 500_000_000 || deadline > 0xffff_ffff ||
      deadline <= input.nowSec || deadline > input.nowSec + maxWindow) {
    throw new VerificationError("invalid_deadline", `order deadline ${deadline} outside (now, now + ${maxWindow}s]`);
  }

  const expectedExitDelay = input.expectedExitDelay ?? DEFAULT_EXIT_DELAY_S;
  if (wire.exit_delay !== undefined) {
    if (!Number.isSafeInteger(wire.exit_delay) || wire.exit_delay <= 0 || BigInt(wire.exit_delay) !== expectedExitDelay) {
      throw new VerificationError(
        "exit_delay_mismatch",
        `venue exit_delay (${wire.exit_delay}) does not match expected unilateralExitDelay (${expectedExitDelay})`,
      );
    }
  }

  let bound: BoundOrderIntent;
  try {
    bound = bindOrderIntent({
      ...input.operator,
      hrp: input.operator.hrp ?? hrpForNetwork(input.network),
      userPk: hexToBytes(input.userPkHex),
      ...(input.userPayoutKeyHex ? { userPayoutKey: hexToBytes(input.userPayoutKeyHex) } : {}),
      give,
      want,
      allowPartial: wire.allow_partial,
      minFill,
      deadline: BigInt(deadline),
      exitDelay: expectedExitDelay,
    });
  } catch (error) {
    throw new VerificationError("invalid_order", error instanceof Error ? error.message : "invalid order");
  }

  const derivedPkScriptHex = bytesToHex(bound.orderPkScript);
  if (!wire.order_address || wire.order_address !== bound.orderAddress) {
    throw new VerificationError("order_address_mismatch", "venue order_address failed local Taproot verification");
  }
  if (typeof wire.order_pk_script !== "string" || wire.order_pk_script.toLowerCase() !== derivedPkScriptHex) {
    throw new VerificationError("order_script_mismatch", "venue order_pk_script failed local Taproot verification");
  }

  return {
    venueUrl: input.venueUrl,
    quoteId: wire.quote_id.toLowerCase(),
    makerId: wire.maker_id,
    instrumentId: wire.instrument_id,
    give,
    want,
    allowPartial: wire.allow_partial,
    minFill,
    orderAddress: bound.orderAddress,
    orderPkScriptHex: derivedPkScriptHex,
    userPkScriptHex: bytesToHex(bound.userPkScript),
    deadline,
    validUntil: wire.valid_until,
    exitDelay: expectedExitDelay,
    script: bound.script,
  };
}

function toWireOrderRail(rail: OrderRailSpec): WireOrderRail {
  return rail.kind === "btc"
    ? { kind: "btc", amount: rail.amount.toString() }
    : { kind: "asset", asset_id: rail.assetId.toLowerCase(), amount: rail.amount.toString() };
}

/**
 * Canonical Series RFQ mapper bridging `quoteSeriesTrade` (`@arkade-os/derivatives-pricing`) directly
 * to a bound `OrderIntent` and product-neutral `WireOrderQuote` (Phase-2 REVIEW.md:104).
 *
 * Works across both series kinds (`0` Call/NCL, `1` Inverse Put), both sides (`buy` / `sell`),
 * both token sides (`long` / `short`), and both settlement rails (`btc` / `usd` Arkade asset).
 */
export function mapSeriesTradeToOrderQuote(input: {
  network: string;
  instrumentId: string;
  makerId: string;
  quoteId: string | null;
  preview?: boolean;
  series: Pick<BoundSeries, "assetIds">;
  trade: SeriesTradeQuoteCalc;
  /** Required when `trade.settlementRail === "usd"`. */
  usdAssetId?: string;
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  operator: OperatorBindingOpts;
  allowPartial?: boolean;
  minFill?: bigint;
  deadline: number;
  validUntil: number;
  exitDelay?: bigint;
}): {
  give: OrderRailSpec;
  want: OrderRailSpec;
  order: BoundOrderIntent;
  wire: WireOrderQuote;
} {
  const { trade, series } = input;
  let money: OrderRailSpec;
  if (trade.settlementRail === "btc") {
    money = { kind: "btc", amount: trade.priceSats };
  } else {
    const cleanUsd = input.usdAssetId?.trim().toLowerCase() ?? "";
    if (!ASSET_ID_RE.test(cleanUsd)) {
      throw new Error("mapSeriesTradeToOrderQuote requires valid 68-hex usdAssetId for USD settlement rail");
    }
    money = { kind: "asset", assetId: cleanUsd, amount: trade.priceUsdUnits };
  }
  const tokenAssetId = trade.tokenSide === "long"
    ? series.assetIds.longAssetId.toLowerCase()
    : series.assetIds.shortAssetId.toLowerCase();
  const token: OrderRailSpec = { kind: "asset", assetId: tokenAssetId, amount: trade.qtySats };
  const [give, want] = trade.side === "buy" ? [money, token] : [token, money];

  const exitDelay = input.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const order = bindOrderIntent({
    ...input.operator,
    hrp: input.operator.hrp ?? hrpForNetwork(input.network),
    userPk: input.userPk,
    ...(input.userPayoutKey ? { userPayoutKey: input.userPayoutKey } : {}),
    give,
    want,
    allowPartial: input.allowPartial ?? false,
    ...(input.minFill !== undefined ? { minFill: input.minFill } : {}),
    deadline: BigInt(input.deadline),
    exitDelay,
  });

  const isPreview = input.preview ?? false;
  if (!isPreview && (!input.quoteId || !input.quoteId.trim())) {
    throw new Error("mapSeriesTradeToOrderQuote requires a non-empty quoteId when preview is false");
  }
  const baseWire: WireOrderQuoteBase = {
    maker_id: input.makerId,
    instrument_id: input.instrumentId,
    give: toWireOrderRail(give),
    want: toWireOrderRail(want),
    allow_partial: order.allowPartial,
    min_fill: order.minFill.toString(),
    valid_until: input.validUntil,
    exit_delay: Number(exitDelay),
  };
  const wire: WireOrderQuote = isPreview
    ? {
        ...baseWire,
        preview: true,
        quote_id: input.quoteId,
        order_address: order.orderAddress,
        order_pk_script: bytesToHex(order.orderPkScript),
        deadline: input.deadline,
      }
    : {
        ...baseWire,
        preview: false,
        quote_id: input.quoteId!,
        order_address: order.orderAddress,
        order_pk_script: bytesToHex(order.orderPkScript),
        deadline: input.deadline,
      };

  return { give, want, order, wire };
}
