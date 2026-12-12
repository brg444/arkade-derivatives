import { DUST_SATS, ORDER_MAX_UNITS } from "@arkade-os/derivatives-pricing";
import {
  asset,
  networks,
  type CSVMultisigTapscript,
  type ExtensionPacket,
} from "@arkade-os/sdk";

import {
  CARRIER_SATS,
  DEFAULT_EXIT_DELAY_S,
  DUMMY_PAYOUT_ASSET_ID,
} from "../constants.js";
import {
  addressOf,
  assetIdArg,
  directPayout,
  exitSequence,
  payoutVtxo,
  scriptArg,
  xOnly,
} from "../hex.js";
import {
  buildCovenantTx,
  compileDerivativeScript,
  type AssetCoin,
  type BuiltOffchainTx,
  type DerivativeProgramScript,
  type OperatorBindingOpts,
  type SignedSpend,
} from "../native.js";

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset;

/** Unified cap across FoK and partial fills (`10^15`, $1B in 6-decimal USD assets; BigNum VM; audit M6 + P8). */
export { ORDER_MAX_UNITS };
/** Deprecated aliases kept for backwards compatibility; both equal `ORDER_MAX_UNITS`. */
export const ORDER_MAX_FOK_UNITS = ORDER_MAX_UNITS;
export const ORDER_MAX_PARTIAL_UNITS = ORDER_MAX_UNITS;

export type OrderRailSpec =
  | { kind: "btc"; amount: bigint }
  | { kind: "asset"; assetId: string; amount: bigint };

export type OrderIntentParams = OperatorBindingOpts & {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  /** Asset/Bitcoin offered by the order maker. */
  give: OrderRailSpec;
  /** Minimum Asset/Bitcoin requested by the order maker for a full fill. */
  want: OrderRailSpec;
  /** Allow pro-rata partial fills tunneling the unfilled remainder back to the same OrderIntent script. */
  allowPartial?: boolean;
  /** Minimum input units per partial fill AND minimum unfilled remainder (`remIn >= minFill`; audit M2 fix). */
  minFill?: bigint;
  deadline: bigint;
  exitDelay?: bigint;
};

export type BoundOrderIntent = {
  orderAddress: string;
  orderPkScript: Uint8Array;
  userPkScript: Uint8Array;
  give: OrderRailSpec;
  want: OrderRailSpec;
  allowPartial: boolean;
  minFill: bigint;
  deadline: bigint;
  args: Record<string, bigint | Uint8Array>;
  script: DerivativeProgramScript;
};

/** Bind the generic 4-rail `OrderIntent` escrow primitive (BTC/BTC, BTC/Asset, Asset/BTC, Asset/Asset). */
export function bindOrderIntent(params: OrderIntentParams): BoundOrderIntent {
  const operatorKey = xOnly(params.operatorKey);
  const userPk = xOnly(params.userPk);
  const exitDelay = params.exitDelay ?? DEFAULT_EXIT_DELAY_S;
  const allowPartial = params.allowPartial ?? false;
  if (params.give.amount <= 0n || params.give.amount > ORDER_MAX_UNITS) {
    throw new Error(`give.amount out of range (0, ${ORDER_MAX_UNITS}]: ${params.give.amount}`);
  }
  if (params.want.amount <= 0n || params.want.amount > ORDER_MAX_UNITS) {
    throw new Error(`want.amount out of range (0, ${ORDER_MAX_UNITS}]: ${params.want.amount}`);
  }
  if (params.give.kind === "btc" && params.give.amount <= DUST_SATS) {
    throw new Error(`Bitcoin give.amount must exceed dust (${DUST_SATS})`);
  }
  if (params.want.kind === "btc" && params.want.amount <= DUST_SATS) {
    throw new Error(`Bitcoin want.amount must exceed dust (${DUST_SATS})`);
  }
  if (
    params.give.kind === "asset"
    && params.want.kind === "asset"
    && params.give.assetId.toLowerCase() === params.want.assetId.toLowerCase()
  ) {
    throw new Error("give.assetId and want.assetId must be distinct");
  }
  // Keep the historic default where valid. A BTC payout must clear dust even
  // at the minimum fill. A split requires room for two such fills.
  const inputFloor = params.give.kind === "btc" ? DUST_SATS + 1n : 1n;
  const payoutFloor = params.want.kind === "btc"
    ? DUST_SATS * params.give.amount / params.want.amount + 1n : 1n;
  const floor = inputFloor > payoutFloor ? inputFloor : payoutFloor;
  const defaultPartialMinFill = params.give.kind === "btc" && params.give.amount >= 1_000n && floor < 1_000n
    ? 1_000n : floor;
  const minFill = params.minFill ?? (allowPartial ? defaultPartialMinFill : params.give.amount);
  if (minFill <= 0n || minFill > params.give.amount) {
    throw new Error(`minFill out of range (0, ${params.give.amount}]: ${minFill}`);
  }
  if (allowPartial && params.give.kind === "btc" && minFill <= DUST_SATS) {
    throw new Error(`Bitcoin partial minFill (${minFill}) must exceed dust (${DUST_SATS})`);
  }
  if (allowPartial && params.want.kind === "btc" && params.want.amount * minFill <= DUST_SATS * params.give.amount) {
    throw new Error("minFill pro-rata Bitcoin payout must exceed dust so remainders are always fillable");
  }
  if (params.deadline < 500_000_000n || params.deadline > 0xffff_ffffn) {
    throw new Error("order deadline must be a CLTV timestamp in seconds");
  }

  const user = params.userPayoutKey
    ? directPayout(params.userPayoutKey)
    : payoutVtxo(userPk, operatorKey, exitDelay);

  const inAssetId = params.give.kind === "asset" ? params.give.assetId : DUMMY_PAYOUT_ASSET_ID;
  const outAssetId = params.want.kind === "asset" ? params.want.assetId : DUMMY_PAYOUT_ASSET_ID;

  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...assetIdArg("inAsset", inAssetId),
    inIsAsset: params.give.kind === "asset" ? 1n : 0n,
    totalIn: params.give.amount,
    ...assetIdArg("outAsset", outAssetId),
    outIsAsset: params.want.kind === "asset" ? 1n : 0n,
    minTotalOut: params.want.amount,
    allowPartial: allowPartial ? 1n : 0n,
    minFill,
    deadline: params.deadline,
    OPERATOR_EXIT_DELAY: exitSequence(exitDelay),
  };
  const script = compileDerivativeScript("OrderIntent", args, params);
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    orderAddress: addressOf(script, operatorKey, hrp),
    orderPkScript: script.pkScript,
    userPkScript: user.pkScript,
    give: params.give,
    want: params.want,
    allowPartial,
    minFill,
    deadline: params.deadline,
    args,
    script,
  };
}

function orderFunding(order: BoundOrderIntent, coin: AssetCoin, partial: boolean) {
  const locked = BigInt(coin.value);
  if (order.give.kind === "btc") {
    if (coin.assets?.length) throw new Error("expected pure BTC order coin");
    if (locked <= DUST_SATS || (!order.allowPartial && locked < order.give.amount)) {
      throw new Error("underfunded BTC order coin");
    }
    const availIn = locked > order.give.amount ? order.give.amount : locked;
    return { locked, availIn, returnedSats: locked - availIn };
  }
  const [entry] = coin.assets ?? [];
  if (!entry || coin.assets?.length !== 1 || entry.assetId.toLowerCase() !== order.give.assetId.toLowerCase()) {
    throw new Error("expected a single matching order asset");
  }
  if (entry.amount <= 0n || entry.amount > order.give.amount || (!order.allowPartial && entry.amount !== order.give.amount)) {
    throw new Error("invalid order asset balance");
  }
  if (partial && locked < CARRIER_SATS) throw new Error("insufficient remainder carrier");
  // The partial remainder retains the asset carrier until the final fill.
  return { locked, availIn: entry.amount, returnedSats: partial ? 0n : locked };
}

function paymentSats(input: OrderFill, paidOut: bigint, returnedSats: bigint): bigint {
  const { order, takerSpends, takerWantAssetChange: change } = input;
  if (paidOut > ORDER_MAX_UNITS || paidOut <= (order.want.kind === "btc" ? DUST_SATS : 0n)) {
    throw new Error("order payment out of bounds");
  }
  if (order.give.kind === "asset" && (input.takerReceiveCarrierSats ?? CARRIER_SATS) < CARRIER_SATS) {
    throw new Error("insufficient asset receive carrier");
  }
  if (input.takerChangeOutputs?.some(output => output.amount < DUST_SATS)) {
    throw new Error("change output below dust");
  }
  if (order.want.kind === "btc") return paidOut + returnedSats;

  let total = 0n;
  const seen = new Set<number>();
  for (const { takerSpendIndex: index, amount } of input.takerWantAssetInputs ?? []) {
    if (!Number.isInteger(index) || index < 0 || index >= takerSpends.length || seen.has(index) || amount <= 0n) {
      throw new Error("invalid taker asset input");
    }
    seen.add(index);
    total += amount;
  }
  if (change && (change.amount < 0n || (change.amount > 0n && (
    !Number.isInteger(change.changeOutputIndex) || change.changeOutputIndex < 0 ||
    change.changeOutputIndex >= (input.takerChangeOutputs?.length ?? 0)
  )))) throw new Error("invalid asset change output");
  if (total !== paidOut + (change?.amount ?? 0n)) throw new Error("unbalanced order asset payment");
  // Excess sats count toward the carrier. The solver must request any change.
  return returnedSats >= CARRIER_SATS ? returnedSats : CARRIER_SATS;
}

function assetPayment(input: OrderFill, paidOut: bigint, firstChange: number) {
  const { want } = input.order;
  if (want.kind === "btc") return;
  const ins = (input.takerWantAssetInputs ?? []).map(({ takerSpendIndex, amount }) =>
    AssetInput.create(1 + takerSpendIndex, amount)
  );
  const outs = [AssetOutput.create(0, paidOut)];
  const change = input.takerWantAssetChange;
  if (change && change.amount > 0n) {
    outs.push(AssetOutput.create(firstChange + change.changeOutputIndex, change.amount));
  }
  return AssetGroup.create(AssetId.fromString(want.assetId), null, ins, outs, []);
}

type OrderFill = {
  order: BoundOrderIntent;
  orderCoin: AssetCoin;
  takerSpends: SignedSpend[];
  takerReceivePkScript: Uint8Array;
  takerChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  /** Asset inputs provided by taker (relative to `takerSpends`, index 0 -> tx vin 1) when `want.kind === "asset"`. */
  takerWantAssetInputs?: { takerSpendIndex: number; amount: bigint }[];
  /** Amount of `want` paid to maker (defaults to exact pro-rata minimum). */
  paidOutAmount?: bigint;
  takerWantAssetChange?: { changeOutputIndex: number; amount: bigint };
  takerReceiveCarrierSats?: bigint;
  checkpoint: CSVMultisigTapscript.Type;
};

/** Build `OrderIntent.fill()` (full fill or final remaining balance fill). */
export function buildOrderFill(input: OrderFill): BuiltOffchainTx {
  const { order, orderCoin, takerSpends } = input;
  const { locked, availIn, returnedSats } = orderFunding(order, orderCoin, false);
  const minReqOut = order.allowPartial
    ? (order.want.amount * availIn + order.give.amount - 1n) / order.give.amount
    : order.want.amount;
  const paidOut = input.paidOutAmount ?? minReqOut;
  if (paidOut < minReqOut) throw new Error(`paidOutAmount (${paidOut}) below required (${minReqOut})`);

  const userOutSats = paymentSats(input, paidOut, returnedSats);
  const takerReceiveSats = order.give.kind === "btc"
    ? availIn
    : (input.takerReceiveCarrierSats ?? CARRIER_SATS);

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: order.userPkScript, amount: userOutSats }, // vout 0: maker payout
    { script: input.takerReceivePkScript, amount: takerReceiveSats }, // vout 1: taker receives maker's give
    ...(input.takerChangeOutputs ?? []),
  ];

  const totalInSats = locked + takerSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOutSats = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalInSats !== totalOutSats) {
    throw new Error(`unbalanced OrderIntent.fill Bitcoin: inputs=${totalInSats} != outputs=${totalOutSats}`);
  }

  const groups: asset.AssetGroup[] = [];
  if (order.give.kind === "asset") {
    groups.push(
      AssetGroup.create(
        AssetId.fromString(order.give.assetId),
        null,
        [AssetInput.create(0, availIn)],
        [AssetOutput.create(1, availIn)],
        [],
      ),
    );
  }
  const payment = assetPayment(input, paidOut, 2);
  if (payment) groups.push(payment);

  return buildCovenantTx(
    [{ script: order.script, fn: "fill", coin: orderCoin }, ...takerSpends],
    outputs,
    groups.length > 0 ? [Packet.create(groups)] : [],
    input.checkpoint,
  );
}

/** Build pro-rata `OrderIntent.partialFill(fillIn)` tunneling the unfilled remainder (`>= minFill`) to `order.orderPkScript`. */
export function buildOrderPartialFill(input: OrderFill & { fillIn: bigint }): BuiltOffchainTx {
  const { order, orderCoin, fillIn, takerSpends } = input;
  if (!order.allowPartial) throw new Error("OrderIntent has allowPartial=false");
  const { locked, availIn, returnedSats } = orderFunding(order, orderCoin, true);
  const remIn = availIn - fillIn;
  if (fillIn < order.minFill || remIn < order.minFill) {
    throw new Error(`fillIn (${fillIn}) and remainder (${remIn}) must both be >= minFill (${order.minFill})`);
  }
  const minReqOut = (order.want.amount * fillIn + order.give.amount - 1n) / order.give.amount;
  const paidOut = input.paidOutAmount ?? minReqOut;
  if (paidOut < minReqOut) throw new Error(`paidOutAmount (${paidOut}) below pro-rata minimum (${minReqOut})`);

  const remOutSats = order.give.kind === "btc" ? remIn : locked;
  const userOutSats = paymentSats(input, paidOut, returnedSats);
  const takerReceiveSats = order.give.kind === "btc"
    ? fillIn
    : (input.takerReceiveCarrierSats ?? CARRIER_SATS);

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: order.userPkScript, amount: userOutSats }, // vout 0: user payment including any excess sats
    { script: order.orderPkScript, amount: remOutSats }, // vout 1: unfilled remainder tunneled to self
    { script: input.takerReceivePkScript, amount: takerReceiveSats }, // vout 2: taker receives fillIn
    ...(input.takerChangeOutputs ?? []),
  ];

  const totalInSats = locked + takerSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOutSats = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalInSats !== totalOutSats) {
    throw new Error(`unbalanced OrderIntent.partialFill Bitcoin: inputs=${totalInSats} != outputs=${totalOutSats}`);
  }

  const groups: asset.AssetGroup[] = [];
  if (order.give.kind === "asset") {
    groups.push(
      AssetGroup.create(
        AssetId.fromString(order.give.assetId),
        null,
        [AssetInput.create(0, availIn)],
        [AssetOutput.create(1, remIn), AssetOutput.create(2, fillIn)],
        [],
      ),
    );
  }
  const payment = assetPayment(input, paidOut, 3);
  if (payment) groups.push(payment);

  return buildCovenantTx(
    [{ script: order.script, fn: "partialFill", callArgs: { fillIn }, coin: orderCoin }, ...takerSpends],
    outputs,
    groups.length > 0 ? [Packet.create(groups)] : [],
    input.checkpoint,
  );
}

/** Build `OrderIntent.cancel` or `cancelCltv` (`cancelAuto`) refunding full remaining sats and assets to `userPkScript`. */
export function buildOrderCancel(input: {
  order: Pick<BoundOrderIntent, "script" | "userPkScript">;
  orderCoin: AssetCoin;
  auto?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  // Refund even a misfunded order. The covenant returns every asset unchanged.
  const assets = input.orderCoin.assets ?? [];
  if (BigInt(input.orderCoin.value) <= 0n || assets.some(a => a.amount <= 0n) ||
      new Set(assets.map(a => a.assetId.toLowerCase())).size !== assets.length) {
    throw new Error("invalid refund balance");
  }
  const packets: ExtensionPacket[] = assets.length > 0
    ? [
        Packet.create(
          assets.map((a) =>
            AssetGroup.create(
              AssetId.fromString(a.assetId),
              null,
              [AssetInput.create(0, a.amount)],
              [AssetOutput.create(0, a.amount)],
              [],
            ),
          ),
        ),
      ]
    : [];
  return buildCovenantTx(
    [{ script: input.order.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.orderCoin }],
    [{ script: input.order.userPkScript, amount: BigInt(input.orderCoin.value) }],
    packets,
    input.checkpoint,
  );
}
