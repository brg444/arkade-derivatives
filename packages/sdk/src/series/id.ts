import { validateSeriesPayoffParams, type SeriesKind } from "@arkade-os/derivatives-pricing";
import { asset } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";

import {
  EXPIRY_GRID_S,
  GENESIS_CONTROL_GIDX,
  GENESIS_LONG_GIDX,
  GENESIS_SHORT_GIDX,
} from "../constants.js";
import { bytesToHex } from "../hex.js";

export type SeriesSpec = {
  /** Network identifier (`bitcoin`, `mutinynet`, `regtest`). */
  network: string;
  /** Series payoff kind (`0` = Call / Capped call default; `1` = Inverse Put / Put Spread). */
  kind?: SeriesKind;
  /** Primary strike K1 in USD cents per Bitcoin. */
  strike1: bigint;
  /** Optional secondary strike K2 in USD cents (`0n` = uncapped/unlimited). */
  strike2: bigint;
  /** Maturity Unix timestamp aligned to the 5-minute DIA fixing grid. */
  expiry: bigint;
};

export type SeriesAssetIds = {
  genesisTxid: string;
  controlAssetId: string;
  longAssetId: string;
  shortAssetId: string;
};

export type SeriesDescriptor = SeriesSpec & {
  kind: SeriesKind;
  seriesId: string;
  symbol: string;
  genesisTxid: string;
  controlAssetId: string;
  longAssetId: string;
  shortAssetId: string;
  vaultAddress: string;
  mintAddress: string;
  vaultPkScriptHex: string;
  mintPkScriptHex: string;
  laneCount: number;
};

function formatStrikeUsd(cents: bigint): string {
  const whole = cents / 100n;
  const rem = cents % 100n;
  return rem === 0n ? whole.toString() : `${whole}.${rem.toString().padStart(2, "0")}`;
}

/**
 * Format a deterministic human-readable symbol (`CALL-20270326-K25000-C80000` or
 * `PUT-20270326-K50000-F30000`). Downstream products may pass a custom `prefix`
 * (for example `"NCL"`) when rendering product-branded tickers.
 */
export function formatSeriesSymbol(
  spec: Pick<SeriesSpec, "kind" | "strike1" | "strike2" | "expiry">,
  prefix?: string,
): string {
  const kind: SeriesKind = spec.kind ?? 0;
  validateSeriesPayoffParams({ kind, strike1: spec.strike1, strike2: spec.strike2 });
  const iso = new Date(Number(spec.expiry) * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const k1 = formatStrikeUsd(spec.strike1);
  if (kind === 0) {
    const tag = prefix?.trim() || "CALL";
    if (spec.strike2 === 0n) return `${tag}-${iso}-K${k1}`;
    return `${tag}-${iso}-K${k1}-C${formatStrikeUsd(spec.strike2)}`;
  }
  const tag = prefix?.trim() || "PUT";
  if (spec.strike2 === 0n) return `${tag}-${iso}-K${k1}`;
  return `${tag}-${iso}-K${k1}-F${formatStrikeUsd(spec.strike2)}`;
}

/**
 * Deterministic canonical series ID (16-hex prefix of SHA-256 over canonical series fields).
 * Preserves canonical `ncl:v1:...` hashes for `kind = 0` call series and `put:v1:...` for `kind = 1` put series.
 */
export function seriesId(spec: SeriesSpec): string {
  const kind: SeriesKind = spec.kind ?? 0;
  validateSeriesPayoffParams({ kind, strike1: spec.strike1, strike2: spec.strike2 });
  if (spec.expiry <= 1800n || spec.expiry % BigInt(EXPIRY_GRID_S) !== 0n) {
    throw new Error(`expiry must be > 1800 and aligned to ${EXPIRY_GRID_S}s grid: ${spec.expiry}`);
  }
  const prefix = kind === 0 ? "ncl:v1" : "put:v1";
  const canonical = `${prefix}:${spec.network.trim().toLowerCase()}:${spec.strike1}:${spec.strike2}:${spec.expiry}`;
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 16);
}

/** Derive the canonical control/long/short Arkade AssetIds for a series from its genesis txid. */
export function deriveSeriesAssetIds(genesisTxid: string): SeriesAssetIds {
  const clean = genesisTxid.trim().toLowerCase();
  return {
    genesisTxid: clean,
    controlAssetId: asset.AssetId.create(clean, GENESIS_CONTROL_GIDX).toString(),
    longAssetId: asset.AssetId.create(clean, GENESIS_LONG_GIDX).toString(),
    shortAssetId: asset.AssetId.create(clean, GENESIS_SHORT_GIDX).toString(),
  };
}
