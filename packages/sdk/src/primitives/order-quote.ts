import {
  DEFAULT_EXIT_DELAY_S,
  hrpForNetwork,
  MAX_INTENT_DEADLINE_S,
} from "../constants.js";
import { VerificationError } from "../errors.js";
import { bytesToHex, hexToBytes } from "../hex.js";
import type { DerivativeProgramScript, OperatorBindingOpts } from "../programs.js";
import {
  bindOrderIntent,
  type BoundOrderIntent,
  type OrderRailSpec,
} from "./order-intent.js";

export type WireOrderRail =
  | { kind: "btc"; amount: string }
  | { kind: "asset"; asset_id: string; amount: string };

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

const HEX64_RE = /^[0-9a-f]{64}$/;
const ASSET_ID_RE = /^[0-9a-f]{68}$/;

/**
 * Shared structural validation for `WireOrderQuote` metadata, used by both quote builders
 * (`mapSeriesTradeToOrderQuote`) and independent verifiers (`verifyOrderQuote`).
 */
export function validateOrderQuoteMetadata(input: {
  preview: unknown;
  quoteId: unknown;
  makerId: unknown;
  instrumentId: unknown;
  validUntil: unknown;
  deadline?: unknown;
}): {
  preview: boolean;
  quoteId: string | null;
  makerId: string;
  instrumentId: string;
  validUntil: number;
  deadline?: number;
} {
  if (typeof input.preview !== "boolean") {
    throw new VerificationError("invalid_quote_id", "quote preview flag must be a boolean");
  }
  let normalizedQuoteId: string | null = null;
  if (!input.preview) {
    if (typeof input.quoteId !== "string" || !HEX64_RE.test(input.quoteId.toLowerCase())) {
      throw new VerificationError("invalid_quote_id", "expected firm order quote with 64-hex quote_id");
    }
    normalizedQuoteId = input.quoteId.toLowerCase();
  } else if (input.quoteId !== null && input.quoteId !== undefined) {
    if (typeof input.quoteId !== "string" || !HEX64_RE.test(input.quoteId.toLowerCase())) {
      throw new VerificationError("invalid_quote_id", "preview quote_id must be null or 64-hex");
    }
    normalizedQuoteId = input.quoteId.toLowerCase();
  }
  if (typeof input.makerId !== "string" || !input.makerId.trim()) {
    throw new VerificationError("invalid_quote", "missing maker_id");
  }
  if (typeof input.instrumentId !== "string" || !input.instrumentId.trim()) {
    throw new VerificationError("invalid_quote", "missing instrument_id");
  }
  if (typeof input.validUntil !== "number" || !Number.isSafeInteger(input.validUntil) || input.validUntil <= 0) {
    throw new VerificationError("quote_expired", `order quote valid_until ${String(input.validUntil)} must be a positive integer`);
  }
  let validatedDeadline: number | undefined;
  if (input.deadline !== undefined || !input.preview) {
    if (
      typeof input.deadline !== "number"
      || !Number.isSafeInteger(input.deadline)
      || input.deadline < 500_000_000
      || input.deadline > 0xffff_ffff
    ) {
      throw new VerificationError("invalid_deadline", `order deadline ${String(input.deadline)} must be a valid CLTV timestamp`);
    }
    validatedDeadline = input.deadline;
  }
  if (validatedDeadline !== undefined && input.validUntil > validatedDeadline) {
    throw new VerificationError(
      "valid_until_after_deadline",
      `order quote valid_until (${input.validUntil}) exceeds contractual deadline (${validatedDeadline})`,
    );
  }
  return {
    preview: input.preview,
    quoteId: normalizedQuoteId,
    makerId: input.makerId.trim(),
    instrumentId: input.instrumentId.trim(),
    validUntil: input.validUntil,
    ...(validatedDeadline !== undefined ? { deadline: validatedDeadline } : {}),
  };
}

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
 * Verify a 4-rail `OrderIntent` quote (`BTC`/`Asset` x `BTC`/`Asset`) against caller limits,
 * asset pins, `expectedExitDelay` from `arkd /v1/info`, deadline window, and local Taproot derivation.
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
  /** Optional exact `min_fill` required from the venue. */
  expectedMinFill?: bigint;
  /** Optional upper bound on venue `min_fill` when partial fills are requested. */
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
  if (wire?.preview !== false) {
    throw new VerificationError("invalid_quote_id", "expected firm order quote with 64-hex quote_id");
  }
  if (typeof wire.allow_partial !== "boolean") {
    throw new VerificationError("invalid_quote", "missing maker or invalid partial fill policy");
  }
  if (typeof wire.quote_id !== "string" || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new VerificationError("invalid_quote_id", "expected firm order quote with 64-hex quote_id");
  }
  if (typeof wire.maker_id !== "string" || !wire.maker_id.trim()) {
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
  const meta = validateOrderQuoteMetadata({
    preview: wire.preview,
    quoteId: wire.quote_id,
    makerId: wire.maker_id,
    instrumentId: wire.instrument_id,
    validUntil: wire.valid_until,
    deadline,
  });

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
    quoteId: meta.quoteId!,
    makerId: meta.makerId,
    instrumentId: meta.instrumentId,
    give,
    want,
    allowPartial: wire.allow_partial,
    minFill,
    orderAddress: bound.orderAddress,
    orderPkScriptHex: derivedPkScriptHex,
    userPkScriptHex: bytesToHex(bound.userPkScript),
    deadline,
    validUntil: meta.validUntil,
    exitDelay: expectedExitDelay,
    script: bound.script,
  };
}
