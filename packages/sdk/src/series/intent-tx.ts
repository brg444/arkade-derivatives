import { DUST_SATS } from "@arkade-os/derivatives-pricing";

import {
  CARRIER_SATS,
  DEFAULT_MIN_COIN_RUNWAY_S,
} from "../constants.js";
import type {
  AssetCoin,
  AssetTransferPlan,
  CovenantTxPlan,
  SignedSpend,
} from "../tx-builder.js";
import type {
  BoundSeries,
  BoundSeriesExitIntent,
  BoundSeriesOpenIntent,
} from "./contracts.js";

/**
 * Guard against spending mint lanes or funding coins that are too close to VTXO batch expiry.
 * Refuses coins without a valid `expiresAt` or with less than `minRunwaySec` remaining.
 */
export function assertCoinRunway(
  label: string,
  expiresAtSec: number | undefined,
  nowSec: number,
  minRunwaySec: number = DEFAULT_MIN_COIN_RUNWAY_S,
): void {
  if (expiresAtSec === undefined || !Number.isFinite(expiresAtSec) || expiresAtSec <= 0) {
    throw new Error(`${label} missing valid VTXO expiresAt for runway check`);
  }
  const remaining = expiresAtSec - nowSec;
  if (remaining < minRunwaySec) {
    throw new Error(`${label} VTXO runway too short (${remaining}s < ${minRunwaySec}s); renew first`);
  }
}

function mergeSingleInputAssets(
  assets: readonly { assetId: string; amount: bigint }[] | undefined,
  vout: number,
  label: string,
): AssetTransferPlan[] {
  const merged = new Map<string, bigint>();
  for (const a of assets ?? []) {
    if (a.amount <= 0n) {
      throw new Error(`${label} asset amount must be positive for ${a.assetId}`);
    }
    const id = a.assetId.toLowerCase();
    merged.set(id, (merged.get(id) ?? 0n) + a.amount);
  }
  return [...merged.entries()].map(([assetId, amount]) => ({
    assetId,
    inputs: [{ vin: 0, amount }],
    outputs: [{ vout, amount }],
  }));
}

/**
 * Plan atomic series open (`SeriesMint.mint` at vin 0 + `SeriesOpenIntent.finalize` at vin 1 + MM inputs at vin 2+).
 * Enforces mandatory VTXO runway checks unless `skipRunwayCheck: true` (for offline unit tests only).
 */
export function planSeriesAtomicOpen(input: {
  series: BoundSeries;
  controlAssetId: string;
  mintLaneCoin: AssetCoin;
  openIntent: BoundSeriesOpenIntent;
  intentCoin: AssetCoin;
  mmSpends: (SignedSpend & { expiresAt?: number })[];
  mmShortPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  mmPayoutAssetInputs?: { mmSpendIndex: number; amount: bigint }[];
  mmPayoutAssetChange?: { changeOutputIndex: number; amount: bigint };
  payoutCarrierSats?: bigint;
  shortCarrierSats?: bigint;
  nowSec?: number;
  minCoinRunwaySec?: number;
  skipRunwayCheck?: boolean;
}): CovenantTxPlan {
  if (!input.skipRunwayCheck) {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const minRunway = input.minCoinRunwaySec ?? DEFAULT_MIN_COIN_RUNWAY_S;
    assertCoinRunway("mintLaneCoin", input.mintLaneCoin.expiresAt, nowSec, minRunway);
    assertCoinRunway("intentCoin", input.intentCoin.expiresAt, nowSec, minRunway);
    input.mmSpends.forEach((sp, i) => {
      assertCoinRunway(`mmSpends[${i}]`, sp.expiresAt, nowSec, minRunway);
    });
  }

  const collateral = input.openIntent.collateral;
  const locked = BigInt(input.intentCoin.value);
  const minRequired = collateral + CARRIER_SATS;
  if (locked < minRequired) {
    throw new Error(
      `intent coin underfunded: ${locked} < ${minRequired} (collateral ${collateral} + user carrier ${CARRIER_SATS})`,
    );
  }
  const userLongSats = locked - collateral;
  const shortCarrierSats = input.shortCarrierSats ?? CARRIER_SATS;
  if (shortCarrierSats < DUST_SATS) throw new Error("shortCarrierSats below dust");

  const payoutSats = input.openIntent.rail === "btc"
    ? input.openIntent.payoutAmount
    : (input.payoutCarrierSats ?? CARRIER_SATS);
  if (payoutSats < DUST_SATS) throw new Error("payoutSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.series.mintPkScript, amount: BigInt(input.mintLaneCoin.value) },
    { script: input.series.vaultPkScript, amount: collateral },
    { script: input.openIntent.payoutPkScript, amount: payoutSats },
    { script: input.openIntent.userPkScript, amount: userLongSats },
    { script: input.mmShortPkScript, amount: shortCarrierSats },
    ...(input.mmChangeOutputs ?? []),
  ];

  const totalIn = BigInt(input.mintLaneCoin.value)
    + locked
    + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced atomic open Bitcoin: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const assets: AssetTransferPlan[] = [
    {
      assetId: input.controlAssetId,
      inputs: [{ vin: 0, amount: 1n }],
      outputs: [{ vout: 0, amount: 1n }],
    },
    {
      assetId: input.series.assetIds.longAssetId,
      inputs: [],
      outputs: [{ vout: 3, amount: collateral }],
    },
    {
      assetId: input.series.assetIds.shortAssetId,
      inputs: [],
      outputs: [{ vout: 4, amount: collateral }],
    },
  ];

  if (input.openIntent.rail === "asset") {
    const assetIns = input.mmPayoutAssetInputs ?? [];
    if (assetIns.length === 0) throw new Error("Rail B atomic open requires mmPayoutAssetInputs");
    let totalAssetIn = 0n;
    for (const x of assetIns) {
      if (!Number.isInteger(x.mmSpendIndex) || x.mmSpendIndex < 0 || x.mmSpendIndex >= input.mmSpends.length) {
        throw new Error(`mmPayoutAssetInputs spend index out of range: ${x.mmSpendIndex}`);
      }
      if (x.amount <= 0n) throw new Error("mmPayoutAssetInputs amount must be positive");
      totalAssetIn += x.amount;
    }
    const payoutOuts: { vout: number; amount: bigint }[] = [
      { vout: 2, amount: input.openIntent.payoutAssetAmount },
    ];
    let totalAssetOut = input.openIntent.payoutAssetAmount;
    if (input.mmPayoutAssetChange && input.mmPayoutAssetChange.amount > 0n) {
      const changeCount = input.mmChangeOutputs?.length ?? 0;
      const idx = input.mmPayoutAssetChange.changeOutputIndex;
      if (!Number.isInteger(idx) || idx < 0 || idx >= changeCount) {
        throw new Error(`mmPayoutAssetChange index out of range: ${idx}`);
      }
      payoutOuts.push({
        vout: 5 + idx,
        amount: input.mmPayoutAssetChange.amount,
      });
      totalAssetOut += input.mmPayoutAssetChange.amount;
    }
    if (totalAssetIn !== totalAssetOut) {
      throw new Error(
        `unbalanced Rail B payout asset: inputs=${totalAssetIn} != outputs=${totalAssetOut}`,
      );
    }
    assets.push({
      assetId: input.openIntent.payoutAssetId,
      inputs: assetIns.map((x) => ({ vin: 2 + x.mmSpendIndex, amount: x.amount })),
      outputs: payoutOuts,
    });
  }

  return {
    spends: [
      { script: input.series.mintScript, fn: "mint", coin: input.mintLaneCoin },
      { script: input.openIntent.script, fn: "finalize", coin: input.intentCoin },
    ],
    funding: input.mmSpends,
    outputs,
    assets,
  };
}

/** Plan `SeriesOpenIntent.cancel` or `cancelCltv` (`cancelAuto`) refunding full sats + any assets to `userPkScript`. */
export function planSeriesOpenCancel(input: {
  openIntent: Pick<BoundSeriesOpenIntent, "script" | "userPkScript">;
  intentCoin: AssetCoin;
  auto?: boolean;
}): CovenantTxPlan {
  return {
    spends: [{ script: input.openIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    outputs: [{ script: input.openIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    assets: mergeSingleInputAssets(input.intentCoin.assets, 0, "SeriesOpenIntent cancel"),
  };
}

/** Plan atomic early exit `SeriesExitIntent.finalize()` delivering `btcOutSats + lockedSats` to `userPkScript`. */
export function planSeriesExitFill(input: {
  exitIntent: BoundSeriesExitIntent;
  intentCoin: AssetCoin;
  mmSpends: SignedSpend[];
  btcOutSats?: bigint;
  mmTokenPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  mmTokenCarrierSats?: bigint;
  /** Optional strict 1-to-1 check of exact asset IDs and amounts required on `intentCoin`. */
  expectedAssets?: readonly { assetId: string; amount: bigint }[];
}): CovenantTxPlan {
  const assets = input.intentCoin.assets ?? [];
  if (assets.length === 0) {
    throw new Error("SeriesExitIntent fill requires intentCoin to carry Long (and optional quote) tokens");
  }
  if (input.expectedAssets !== undefined) {
    const actualByAsset = new Map<string, bigint>();
    for (const a of assets) {
      const id = a.assetId.toLowerCase();
      actualByAsset.set(id, (actualByAsset.get(id) ?? 0n) + a.amount);
    }
    const wantByAsset = new Map<string, bigint>();
    for (const e of input.expectedAssets) {
      if (e.amount <= 0n) throw new Error(`expectedAssets amount must be positive for ${e.assetId}`);
      const id = e.assetId.toLowerCase();
      wantByAsset.set(id, (wantByAsset.get(id) ?? 0n) + e.amount);
    }
    if (actualByAsset.size !== wantByAsset.size) {
      throw new Error(
        `SeriesExitIntent asset count mismatch: intentCoin carries ${actualByAsset.size} distinct asset(s), expected ${wantByAsset.size}`,
      );
    }
    for (const [id, wantAmt] of wantByAsset) {
      const gotAmt = actualByAsset.get(id);
      if (gotAmt !== wantAmt) {
        throw new Error(
          `SeriesExitIntent asset mismatch for ${id}: intentCoin carries ${gotAmt ?? 0n}, expected ${wantAmt}`,
        );
      }
    }
  }
  const btcOutSats = input.btcOutSats ?? input.exitIntent.minBtcOut;
  if (btcOutSats < input.exitIntent.minBtcOut) {
    throw new Error(`btcOutSats (${btcOutSats}) below minBtcOut (${input.exitIntent.minBtcOut})`);
  }
  const lockedSats = BigInt(input.intentCoin.value);
  const mmTokenCarrierSats = input.mmTokenCarrierSats ?? CARRIER_SATS;
  if (mmTokenCarrierSats < DUST_SATS) throw new Error("mmTokenCarrierSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.exitIntent.userPkScript, amount: btcOutSats + lockedSats },
    { script: input.mmTokenPkScript, amount: mmTokenCarrierSats },
    ...(input.mmChangeOutputs ?? []),
  ];
  const totalIn = lockedSats + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced exit fill Bitcoin: inputs=${totalIn} != outputs=${totalOut}`);
  }

  return {
    spends: [{ script: input.exitIntent.script, fn: "finalize", coin: input.intentCoin }],
    funding: input.mmSpends,
    outputs,
    assets: mergeSingleInputAssets(assets, 1, "SeriesExitIntent fill"),
  };
}

/** Plan `SeriesExitIntent.cancel` or `cancelCltv` (`cancelAuto`) tunneling 100% of sats + tokens back to `userPkScript`. */
export function planSeriesExitCancel(input: {
  exitIntent: Pick<BoundSeriesExitIntent, "script" | "userPkScript">;
  intentCoin: AssetCoin;
  auto?: boolean;
}): CovenantTxPlan {
  return {
    spends: [{ script: input.exitIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    outputs: [{ script: input.exitIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    assets: mergeSingleInputAssets(input.intentCoin.assets, 0, "SeriesExitIntent cancel"),
  };
}
