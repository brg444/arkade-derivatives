import type { SeriesTradeQuoteCalc } from "@arkade-os/derivatives-pricing";

import { DEFAULT_EXIT_DELAY_S, hrpForNetwork } from "../constants.js";
import { bytesToHex } from "../hex.js";
import type { OperatorBindingOpts } from "../native.js";
import {
  bindOrderIntent,
  type BoundOrderIntent,
  type OrderRailSpec,
} from "../primitives/order-intent.js";
import type { WireOrderQuote, WireOrderQuoteBase, WireOrderRail } from "../primitives/order-quote.js";
import type { BoundSeries } from "./contracts.js";

const ASSET_ID_RE = /^[0-9a-f]{68}$/;

function toWireOrderRail(rail: OrderRailSpec): WireOrderRail {
  return rail.kind === "btc"
    ? { kind: "btc", amount: rail.amount.toString() }
    : { kind: "asset", asset_id: rail.assetId.toLowerCase(), amount: rail.amount.toString() };
}

/**
 * Bridge a `quoteSeriesTrade` calculation (`@arkade-os/derivatives-pricing`) to a bound `OrderIntent`
 * and `WireOrderQuote` across both series kinds, sides, token sides, and BTC/USD settlement rails.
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
