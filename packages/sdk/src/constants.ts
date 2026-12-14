import { asset, ASSET_CARRIER_SATS } from "@arkade-os/sdk";

/** Carrier satoshis required by Arkade for asset-carrying VTXOs (`330n`). */
export const CARRIER_SATS = BigInt(ASSET_CARRIER_SATS);

/** Canonical Arkade / DIA protocol timing & grid constants. */
export const LEGACY_V1_PROGRAM_VERSION = "ncl_v1" as const;
export const NATIVE_SERIES_PROGRAM_VERSION = "series_native_v1" as const;
export type SeriesProgramVersion =
  | typeof LEGACY_V1_PROGRAM_VERSION
  | typeof NATIVE_SERIES_PROGRAM_VERSION;

export const EXPIRY_GRID_S = 300;
export const FIX_GRID_S = 300n;
export const FIX_EXPIRY_LAG = 60n;
export const CLOSE_DEADLINE_PACKET_TYPE = 33;
export const CLOSE_QUOTE_TTL_S = 30;
export const CLOSE_CUTOFF_S = 900; // 15m before expiry
export const MAX_INTENT_DEADLINE_S = 10 * 60; // 10m wallet safety ceiling on intent deadline

/** Default Arkade server unilateral exit delay (multiple of 512s for BIP68). */
export const DEFAULT_EXIT_DELAY_S = 2048n;
/** Script-enforced minimum void refund delay on OptionVault (7 days). */
export const MIN_VOID_AFTER_S = 7n * 86_400n;
export const DEFAULT_VOID_AFTER_S = 7n * 86_400n;
/** Script-enforced Tier-1 DIA backup oracle delay on OptionVault (6 hours). */
export const DIA_BACKUP_DELAY_S = 21_600n;
/** BIP68 512s-aligned cooperative 2-of-2 unilateral exit (~30h) and 2-of-2 guardian recovery (~30d, strictly > unilateral). */
export const FINAL_EXIT_DELAY_S = 108_032n;
export const FALLBACK_DELAY_S = 2_591_744n;
/** Script-enforced minimum BIP68-aligned L1 2-of-2 emergency sweep delay on SeriesVault & SeriesMint (~30 days). */
export const MIN_EMERGENCY_DELAY_S = 2_591_744n;
/** Default minimum remaining VTXO lifetime required when funding/opening a tokenized series position (24h). */
export const DEFAULT_MIN_COIN_RUNWAY_S = 24 * 3_600;

/** Canonical group indices inside a Series genesis transaction's asset packet. */
export const GENESIS_CONTROL_GIDX = 0;
export const GENESIS_LONG_GIDX = 1;
export const GENESIS_SHORT_GIDX = 2;

/** Placeholder non-zero AssetId used in Rail A (Bitcoin payout) where `payoutAssetAmount == 0`. */
export const DUMMY_PAYOUT_ASSET_ID = asset.AssetId.create(
  "0000000000000000000000000000000000000000000000000000000000000001",
  0,
).toString();

/**
 * Provably unspendable NUMS x-only secp256k1 pubkeys (`sha256("sovereign:testnet:unused-oracle-b:0")`
 * and `sha256("sovereign:testnet:unused-oracle-c:1")`) used only on non-mainnet networks when
 * backup oracles are not configured. Bitcoin mainnet MUST always pin real distinct oracle keys.
 */
export const TESTNET_UNUSED_ORACLE_B_PUBKEY =
  "ac7af4600606284cdea4b5d4d47edc09dcfe99ef8ddf778548a17abb33cf21a9";
export const TESTNET_UNUSED_ORACLE_C_PUBKEY =
  "c64e76cee6211357e6da117fe514cd785ee5f7403723b281fedbd389aaa5dd29";

export function isMainnetNetwork(network: string): boolean {
  const n = network.trim().toLowerCase();
  return n === "bitcoin" || n === "mainnet";
}

export function resolveBackupOraclePubkeys(
  network: string,
  oracleB?: string,
  oracleC?: string,
): { oracleB?: string; oracleC?: string } {
  const cleanB = oracleB?.trim().toLowerCase() || undefined;
  const cleanC = oracleC?.trim().toLowerCase() || undefined;
  if (isMainnetNetwork(network)) {
    return { oracleB: cleanB, oracleC: cleanC };
  }
  return {
    oracleB: cleanB ?? TESTNET_UNUSED_ORACLE_B_PUBKEY,
    oracleC: cleanC ?? TESTNET_UNUSED_ORACLE_C_PUBKEY,
  };
}

export function hrpForNetwork(network: string): string {
  return isMainnetNetwork(network) ? "ark" : "tark";
}

/** Satora Arkade-to-USDC VHTLC safety bounds (M-3 / M-4 invariants). */
export const SATORA_MAX_FUNDING_WINDOW_S = 10 * 60;
export const SATORA_MAX_VHTLC_REFUND_LOCKTIME_S = 7 * 86_400;
export const SATORA_MIN_INTENT_TO_VHTLC_MARGIN_S = 5 * 60;
export const SATORA_MIN_COIN_EXPIRY_MARGIN_S = 30 * 60;
export const DEFAULT_SPOT_TOLERANCE_BPS = 200;
export const MIN_OPENING_LTV = 0.05;
