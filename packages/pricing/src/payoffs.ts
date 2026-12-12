import {
  DUST_SATS,
  MIN_MINT_SATS,
  PRICE_MAX,
  Q_MAX,
  SATS_PER_BTC,
  SECONDS_PER_YEAR,
} from "./constants.js";
import {
  isBilateralKind,
  isSeriesKind,
  validBilateralStrikeLimit,
  validSeriesStrikeLimit,
  type BilateralKind,
  type SeriesKind,
} from "./kinds.js";

// -----------------------------------------------------------------------------
// Bilateral OptionVault Payoffs (exact BigInt mirror of `ark/payoffs.ark`)
// -----------------------------------------------------------------------------

export function validateBilateralPayoffParams(input: {
  kind: BilateralKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): void {
  const { kind, strike, limit, collateral } = input;
  if (!isBilateralKind(kind)) {
    throw new Error(`unsupported bilateral kind ${kind}`);
  }
  if (strike <= 0n || strike > PRICE_MAX) {
    throw new Error(`strike out of range: ${strike}`);
  }
  if (collateral <= DUST_SATS || collateral > Q_MAX) {
    throw new Error(`collateral out of range: ${collateral}`);
  }
  if (!validBilateralStrikeLimit(kind, strike, limit)) {
    if (kind === 0 || kind === 1) throw new Error(`limit must be 0 for kind ${kind}`);
    if (kind === 2 || kind === 4) throw new Error(`put limit must sit in (0, strike): ${limit}`);
    if (kind === 3 || kind === 5 || kind === 7) {
      throw new Error(`call cap must sit in (strike, PRICE_MAX]: ${limit}`);
    }
    throw new Error(`strangle call strike must sit in [strike, PRICE_MAX]: ${limit}`);
  }
}

export function bilateralHolderPayoff(input: {
  kind: BilateralKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): bigint {
  validateBilateralPayoffParams(input);
  const { kind, price: st, strike, limit, collateral } = input;
  if (st <= 0n || st > PRICE_MAX) {
    throw new Error(`settlement price out of range: ${st}`);
  }
  let ph = 0n;
  if (kind === 0) {
    if (st > strike) ph = (collateral * (st - strike)) / st;
  } else if (kind === 1) {
    if (st < strike) {
      ph = (collateral * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 2) {
    if (st <= limit) ph = collateral;
    else if (st < strike) ph = (collateral * (strike - st)) / (strike - limit);
  } else if (kind === 3) {
    if (st >= limit) ph = collateral;
    else if (st > strike) ph = (collateral * (st - strike)) / (limit - strike);
  } else if (kind === 4) {
    if (st <= limit) ph = collateral;
    else if (st < strike) {
      const notional = (collateral * limit) / (strike - limit);
      ph = (notional * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 5) {
    if (st > strike) {
      const capped = st > limit ? limit : st;
      const notional = (collateral * limit) / (limit - strike);
      ph = (notional * (capped - strike)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 6) {
    if (st < strike) {
      ph = (collateral * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    } else if (st > limit) {
      ph = (collateral * (st - limit)) / st;
    }
  } else if (kind === 7) {
    if (st > strike) {
      const capped = st > limit ? limit : st;
      ph = (collateral * (capped - strike)) / st;
    }
  }
  if (ph < 0n || ph > collateral) {
    throw new Error(`payoff out of bounds: ${ph}`);
  }
  return ph;
}

export type SettlementSplit =
  | { mode: "split"; holder: bigint; writer: bigint }
  | { mode: "writer"; holder: 0n; writer: bigint }
  | { mode: "holder"; holder: bigint; writer: 0n };

/** Dust-folded settlement split matching `OptionVault.settle`. */
export function bilateralSettlementOutputs(holderAmount: bigint, locked: bigint): SettlementSplit {
  if (locked <= 0n) throw new Error("locked must be positive");
  const phPay = holderAmount > locked ? locked : holderAmount;
  const writerAmt = locked - phPay;
  if (phPay <= DUST_SATS) {
    return { mode: "writer", holder: 0n, writer: locked };
  }
  if (writerAmt <= DUST_SATS) {
    return { mode: "holder", holder: locked, writer: 0n };
  }
  return { mode: "split", holder: phPay, writer: writerAmt };
}

/** Exact output list matching `OptionVault.settle` across all 8 payoff kinds. */
export function bilateralSettlePayouts(input: {
  kind: BilateralKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  locked: bigint;
  holderScript: Uint8Array;
  writerScript: Uint8Array;
}): { script: Uint8Array; amount: bigint }[] {
  const ph = bilateralHolderPayoff({
    kind: input.kind,
    price: input.price,
    strike: input.strike,
    limit: input.limit,
    collateral: input.collateral,
  });
  const split = bilateralSettlementOutputs(ph, input.locked);
  if (split.mode === "writer") return [{ script: input.writerScript, amount: split.writer }];
  if (split.mode === "holder") return [{ script: input.holderScript, amount: split.holder }];
  return [
    { script: input.holderScript, amount: split.holder },
    { script: input.writerScript, amount: split.writer },
  ];
}

/**
 * Raw pre-dust-folding payoff for a kind 0 discount certificate / covered call.
 * Note (A11): on-chain `OptionVault.settle` folds outputs `<= DUST_SATS` (`330` sats) into the
 * surviving counterparty. Settlement builders and client UIs displaying executable maturity
 * payouts MUST pass `holderPay` through `bilateralSettlementOutputs` or `bilateralSettlePayouts`.
 */
export function discountCertificatePayoff(input: {
  collateral: bigint;
  strike: bigint;
  settlementPrice: bigint;
}): { holderPay: bigint; writerPay: bigint } {
  const holderPay = bilateralHolderPayoff({
    kind: 0,
    price: input.settlementPrice,
    strike: input.strike,
    limit: 0n,
    collateral: input.collateral,
  });
  return { holderPay, writerPay: input.collateral - holderPay };
}

// -----------------------------------------------------------------------------
// Tokenized SeriesVault Payoffs (exact BigInt mirror of `ark/series_payoffs.ark`)
// -----------------------------------------------------------------------------

export type SeriesPayoffParams = {
  /** Series kind: `0` = Call / NCL, `1` = Inverse Put / Put Spread. Defaults to `0` when omitted in helpers. */
  kind?: SeriesKind;
  /** Primary strike K1 in USD cents per Bitcoin (`1 <= strike1 <= PRICE_MAX`). */
  strike1: bigint;
  /** Optional secondary strike K2 in USD cents (`0n` = uncapped/unlimited; > strike1 for kind 0; < strike1 for kind 1). */
  strike2: bigint;
};

export function validateSeriesPayoffParams(input: SeriesPayoffParams): void {
  const kind: SeriesKind = input.kind ?? 0;
  if (!isSeriesKind(kind)) {
    throw new Error(`unsupported series kind: ${kind}`);
  }
  if (!validSeriesStrikeLimit(kind, input.strike1, input.strike2)) {
    throw new Error(
      `invalid series strikes for kind=${kind}: strike1=${input.strike1}, strike2=${input.strike2}`,
    );
  }
}

function validateSeriesQtyAndPrice(price: bigint, qty: bigint): void {
  if (price <= 0n || price > PRICE_MAX) {
    throw new Error(`settlement price out of range: ${price}`);
  }
  if (qty <= 0n || qty > Q_MAX) {
    throw new Error(`token quantity out of range: ${qty}`);
  }
}

/**
 * Exact BigInt mirror of `SeriesPayoffs.longPayoff` in `packages/contracts/ark/series_payoffs.ark`.
 * 1 Long token unit = 1 satoshi of Bitcoin notional (`100_000_000n` units = 1 Bitcoin).
 */
export function seriesLongPayoff(input: SeriesPayoffParams & {
  price: bigint;
  qty: bigint;
}): bigint {
  const kind: SeriesKind = input.kind ?? 0;
  validateSeriesPayoffParams({ kind, strike1: input.strike1, strike2: input.strike2 });
  validateSeriesQtyAndPrice(input.price, input.qty);
  const { price: st, strike1, strike2, qty } = input;

  let pay = 0n;
  if (kind === 0) {
    if (st > strike1) {
      const eff = strike2 > 0n && st > strike2 ? strike2 : st;
      pay = (qty * (eff - strike1)) / st;
    }
  } else {
    const eff = strike2 > 0n && st < strike2 ? strike2 : st;
    if (eff < strike1) {
      const diff = strike1 - eff;
      pay = diff >= st ? qty : (qty * diff) / st;
    }
  }
  if (pay < 0n || pay > qty) {
    throw new Error(`series long payoff out of bounds: ${pay}`);
  }
  return pay;
}

/**
 * Exact BigInt mirror of `SeriesPayoffs.shortPayoff` in `packages/contracts/ark/series_payoffs.ark`.
 * Uses independent floor division so for any canonical price `st` and any token split:
 *   `sum(seriesLongPayoff(st, qi)) + sum(seriesShortPayoff(st, mj)) <= Q_total`.
 */
export function seriesShortPayoff(input: SeriesPayoffParams & {
  price: bigint;
  qty: bigint;
}): bigint {
  const kind: SeriesKind = input.kind ?? 0;
  validateSeriesPayoffParams({ kind, strike1: input.strike1, strike2: input.strike2 });
  validateSeriesQtyAndPrice(input.price, input.qty);
  const { price: st, strike1, strike2, qty } = input;

  let pay = qty;
  if (kind === 0) {
    if (st > strike1) {
      if (strike2 > 0n && st > strike2) {
        pay = (qty * (st - (strike2 - strike1))) / st;
      } else {
        pay = (qty * strike1) / st;
      }
    }
  } else {
    const eff = strike2 > 0n && st < strike2 ? strike2 : st;
    if (eff < strike1) {
      const diff = strike1 - eff;
      pay = diff >= st ? 0n : (qty * (st - diff)) / st;
    }
  }
  if (pay < 0n || pay > qty) {
    throw new Error(`series short payoff out of bounds: ${pay}`);
  }
  return pay;
}

export type SeriesMaturitySplit = {
  longSats: bigint;
  shortSats: bigint;
  /** Unclaimed integer-division rounding dust remaining in the vault (`0n` or `1n` sat per full pair). */
  roundingDustSats: bigint;
};

/** Compute both sides' pro-rata Bitcoin payouts at maturity for `qty` units at canonical `price`. */
export function seriesMaturitySplit(input: SeriesPayoffParams & {
  price: bigint;
  qty: bigint;
}): SeriesMaturitySplit {
  const longSats = seriesLongPayoff(input);
  const shortSats = seriesShortPayoff(input);
  const roundingDustSats = input.qty - longSats - shortSats;
  if (roundingDustSats < 0n) {
    throw new Error(
      `solvency invariant violated: long(${longSats}) + short(${shortSats}) > qty(${input.qty})`,
    );
  }
  return { longSats, shortSats, roundingDustSats };
}

// -----------------------------------------------------------------------------
// NCL (Call Series, kind = 0) Loan Display Helpers
// -----------------------------------------------------------------------------

export function nclRepaymentCents(strike1: bigint, btcNotionalSats: bigint): bigint {
  return (strike1 * btcNotionalSats + SATS_PER_BTC / 2n) / SATS_PER_BTC;
}

export function nclCapCents(strike2: bigint, btcNotionalSats: bigint): bigint | null {
  if (strike2 <= 0n) return null;
  return (strike2 * btcNotionalSats + SATS_PER_BTC / 2n) / SATS_PER_BTC;
}

export type NclLoanTermsSummary = {
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  spotCents: bigint;
  openingLtv: number;
  repaymentAmountCents: bigint;
  capAmountCents: bigint | null;
  simpleApr: number;
  financingCostCents: bigint;
};

export function computeNclLoanTerms(input: {
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  spotCents: bigint;
  strike1: bigint;
  strike2: bigint;
  tenorSeconds: number;
}): NclLoanTermsSummary {
  validateSeriesPayoffParams({ kind: 0, strike1: input.strike1, strike2: input.strike2 });
  if (input.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  if (input.btcNotionalSats < MIN_MINT_SATS || input.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range [${MIN_MINT_SATS}, ${Q_MAX}]: ${input.btcNotionalSats}`);
  }
  if (input.spotCents <= 0n || input.spotCents > PRICE_MAX) {
    throw new Error(`spotCents out of range: ${input.spotCents}`);
  }
  if (!Number.isFinite(input.tenorSeconds) || input.tenorSeconds <= 0) {
    throw new Error(`tenorSeconds must be positive: ${input.tenorSeconds}`);
  }

  const collateralUsdCents = (Number(input.btcNotionalSats) / Number(SATS_PER_BTC)) * Number(input.spotCents);
  const openingLtv = Number(input.loanAmountCents) / collateralUsdCents;
  const repaymentAmountCents = nclRepaymentCents(input.strike1, input.btcNotionalSats);
  const capAmountCents = nclCapCents(input.strike2, input.btcNotionalSats);
  const financingCostCents = repaymentAmountCents - input.loanAmountCents;
  const simpleApr = (Number(financingCostCents) / Number(input.loanAmountCents)) * (SECONDS_PER_YEAR / input.tenorSeconds);

  return {
    loanAmountCents: input.loanAmountCents,
    btcNotionalSats: input.btcNotionalSats,
    spotCents: input.spotCents,
    openingLtv,
    repaymentAmountCents,
    capAmountCents,
    simpleApr,
    financingCostCents,
  };
}

/** Derive Strike 2 (USD cents per Bitcoin) for capped Call/NCL series from a USD Cap and Bitcoin notional. */
export function strike2FromCap(
  capAmountCents: bigint,
  btcNotionalSats: bigint,
  opts?: { strike1?: bigint; gridStepCents?: bigint },
): bigint {
  if (capAmountCents <= 0n) throw new Error("capAmountCents must be positive");
  if (btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${btcNotionalSats}`);
  }
  let strike2 = (capAmountCents * SATS_PER_BTC + btcNotionalSats / 2n) / btcNotionalSats;
  if (opts?.gridStepCents !== undefined) {
    if (opts.gridStepCents <= 0n) throw new Error("gridStepCents must be positive");
    strike2 = ((strike2 + opts.gridStepCents - 1n) / opts.gridStepCents) * opts.gridStepCents;
  }
  if (strike2 <= 0n || strike2 > PRICE_MAX) {
    throw new Error(`derived strike2 out of range: ${strike2}`);
  }
  if (opts?.strike1 !== undefined && strike2 <= opts.strike1) {
    throw new Error(`derived strike2 (${strike2}) must exceed strike1 (${opts.strike1})`);
  }
  return strike2;
}

/** Round a USD-cents strike to a standardized catalog grid step (default `$1,000` = `100_000n` cents). */
export function roundStrikeToGrid(strikeCents: bigint, stepCents: bigint = 100_000n): bigint {
  if (stepCents <= 0n) throw new Error("stepCents must be positive");
  if (strikeCents <= 0n) throw new Error("strikeCents must be positive");
  const rounded = ((strikeCents + stepCents / 2n) / stepCents) * stepCents;
  return rounded > 0n ? rounded : stepCents;
}
