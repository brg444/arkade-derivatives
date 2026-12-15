import type { SeriesKind } from "@arkade-os/derivatives-pricing";

import {
  hrpForNetwork,
  isMainnetNetwork,
  MIN_EMERGENCY_DELAY_S,
  NATIVE_SERIES_PROGRAM_VERSION,
} from "../constants.js";
import { VerificationError } from "../errors.js";
import { bytesToHex, parseXOnlyPubkey } from "../hex.js";
import type { OperatorBindingOpts } from "../programs.js";
import { bindSeries, type BoundSeries } from "./contracts.js";
import { formatSeriesSymbol, seriesId } from "./id.js";

const HEX64_RE = /^[0-9a-f]{64}$/;

export { VerificationError };

export type WireSeriesDescriptor = {
  program_version?: string;
  series_id: string;
  symbol?: string;
  network: string;
  kind?: SeriesKind;
  strike1: string;
  strike2: string;
  expiry: number | string;
  genesis_txid: string;
  control_asset_id: string;
  long_asset_id: string;
  short_asset_id: string;
  vault_address: string;
  mint_address: string;
  vault_pk_script: string;
  mint_pk_script: string;
  oracle_pk: string;
  oracle_b_pk: string;
  oracle_c_pk: string;
  backup_pk_a: string;
  backup_pk_b: string;
  keeper_pk_a: string;
  keeper_pk_b: string;
  emergency_delay?: number | string;
  lane_count: number;
};

export type SeriesKeyPins = {
  oraclePkHex?: string;
  oracleBPkHex?: string;
  oracleCPkHex?: string;
  backupPkAHex?: string;
  backupPkBHex?: string;
  keeperPkAHex?: string;
  keeperPkBHex?: string;
};

export type VerifiedSeries = BoundSeries & {
  programVersion: typeof NATIVE_SERIES_PROGRAM_VERSION;
  genesisTxid: string;
  network: string;
  seriesId: string;
  symbol: string;
  emergencyDelay: bigint;
  laneCount: number;
  oracleKeys: {
    oraclePkHex: string;
    oracleBPkHex: string;
    oracleCPkHex: string;
  };
  backupKeys: {
    backupPkAHex: string;
    backupPkBHex: string;
  };
  keeperKeys: {
    keeperPkAHex: string;
    keeperPkBHex: string;
  };
};

function assertNativeProgramVersion(raw: string | undefined, required: boolean): void {
  if (raw === undefined) {
    if (required) {
      throw new VerificationError("program_version_missing", `explicit program_version "${NATIVE_SERIES_PROGRAM_VERSION}" is required`);
    }
    return;
  }
  if (typeof raw !== "string" || raw.trim() !== NATIVE_SERIES_PROGRAM_VERSION) {
    throw new VerificationError(
      "program_version_mismatch",
      `expected program_version "${NATIVE_SERIES_PROGRAM_VERSION}", got "${String(raw)}"`,
    );
  }
}

/**
 * Independent client-side verification of an advertised series descriptor:
 * re-derives `seriesId`, `symbol`, `assetIds`, `SeriesVault`, and `SeriesMint` locally from scratch.
 * On Bitcoin mainnet (`bitcoin`/`mainnet`), refuses any series unless all 7 oracle, guardian, and
 * keeper keys (`oraclePk`, `oracleB`, `oracleC`, `backupPkA`, `backupPkB`, `keeperPkA`, `keeperPkB`)
 * are explicitly pinned and match.
 */
function parseUintBigInt(raw: string | number, field: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new VerificationError("invalid_series_terms", `series ${field} must be a non-negative integer`);
    }
    return BigInt(raw);
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new VerificationError("invalid_series_terms", `series ${field} must be a non-negative integer string`);
  }
  return BigInt(raw.trim());
}

export function verifySeriesDescriptor(input: {
  wire: WireSeriesDescriptor;
  expectedNetwork: string;
  operator: OperatorBindingOpts;
  pins?: SeriesKeyPins;
  expectedGenesisTxid?: string;
  expectedEmergencyDelay?: bigint;
  requireExplicitProgramVersion?: boolean;
  /** Optional product-branded symbol prefix (defaults to `"CALL"` / `"PUT"`). */
  expectedSymbolPrefix?: string;
}): VerifiedSeries {
  const { wire } = input;
  assertNativeProgramVersion(wire.program_version, Boolean(input.requireExplicitProgramVersion));
  if (typeof wire.network !== "string") {
    throw new VerificationError("invalid_series_terms", "series network must be a string");
  }
  const network = wire.network.trim().toLowerCase();
  if (network !== input.expectedNetwork.trim().toLowerCase()) {
    throw new VerificationError("network_mismatch", `series network ${network} != expected ${input.expectedNetwork}`);
  }
  const kind: SeriesKind = wire.kind ?? 0;
  const strike1 = parseUintBigInt(wire.strike1, "strike1");
  const strike2 = parseUintBigInt(wire.strike2, "strike2");
  const expiry = parseUintBigInt(wire.expiry, "expiry");

  let expectedId: string;
  let symbol: string;
  try {
    expectedId = seriesId({ network, kind, strike1, strike2, expiry });
    symbol = formatSeriesSymbol({ kind, strike1, strike2, expiry }, input.expectedSymbolPrefix);
  } catch (err) {
    throw new VerificationError("invalid_series_terms", err instanceof Error ? err.message : "invalid series terms");
  }
  if (typeof wire.series_id !== "string" || wire.series_id.trim().toLowerCase() !== expectedId) {
    throw new VerificationError("series_id_mismatch", `series_id ${wire.series_id} != derived ${expectedId}`);
  }
  if (wire.symbol && wire.symbol !== symbol) {
    throw new VerificationError("symbol_mismatch", `symbol ${wire.symbol} != derived ${symbol}`);
  }

  const oraclePk = parseXOnlyPubkey(wire.oracle_pk);
  const oracleBPk = parseXOnlyPubkey(wire.oracle_b_pk);
  const oracleCPk = parseXOnlyPubkey(wire.oracle_c_pk);
  const backupPkA = parseXOnlyPubkey(wire.backup_pk_a);
  const backupPkB = parseXOnlyPubkey(wire.backup_pk_b);
  const keeperPkA = parseXOnlyPubkey(wire.keeper_pk_a);
  const keeperPkB = parseXOnlyPubkey(wire.keeper_pk_b);
  if (!oraclePk || !oracleBPk || !oracleCPk || !backupPkA || !backupPkB || !keeperPkA || !keeperPkB) {
    throw new VerificationError("invalid_series_keys", "series carries malformed oracle, backup, or keeper pubkey");
  }

  const wireKeys = {
    oraclePkHex: bytesToHex(oraclePk),
    oracleBPkHex: bytesToHex(oracleBPk),
    oracleCPkHex: bytesToHex(oracleCPk),
    backupPkAHex: bytesToHex(backupPkA),
    backupPkBHex: bytesToHex(backupPkB),
    keeperPkAHex: bytesToHex(keeperPkA),
    keeperPkBHex: bytesToHex(keeperPkB),
  };

  const pins = input.pins ?? {};
  const requiredMainnetPins: Array<[keyof SeriesKeyPins, string]> = [
    ["oraclePkHex", wireKeys.oraclePkHex],
    ["oracleBPkHex", wireKeys.oracleBPkHex],
    ["oracleCPkHex", wireKeys.oracleCPkHex],
    ["backupPkAHex", wireKeys.backupPkAHex],
    ["backupPkBHex", wireKeys.backupPkBHex],
    ["keeperPkAHex", wireKeys.keeperPkAHex],
    ["keeperPkBHex", wireKeys.keeperPkBHex],
  ];
  const mainnet = isMainnetNetwork(network);
  for (const [field, actual] of requiredMainnetPins) {
    const pinned = pins[field]?.trim().toLowerCase();
    if (mainnet && !pinned) {
      throw new VerificationError("mainnet_pin_required", `mainnet series requires pinned ${field}`);
    }
    if (pinned) {
      const parsedPin = parseXOnlyPubkey(pinned);
      if (!parsedPin || bytesToHex(parsedPin) !== actual) {
        throw new VerificationError("key_pin_mismatch", `series ${field} does not match pinned key`);
      }
    }
  }

  const emergencyDelay = wire.emergency_delay !== undefined
    ? parseUintBigInt(wire.emergency_delay, "emergency_delay")
    : MIN_EMERGENCY_DELAY_S;
  if (input.expectedEmergencyDelay !== undefined && emergencyDelay !== input.expectedEmergencyDelay) {
    throw new VerificationError(
      "emergency_delay_mismatch",
      `series emergency_delay ${emergencyDelay} != expected ${input.expectedEmergencyDelay}`,
    );
  }
  const genesisTxid = typeof wire.genesis_txid === "string" ? wire.genesis_txid.trim().toLowerCase() : "";
  if (!HEX64_RE.test(genesisTxid)) {
    throw new VerificationError("invalid_genesis_txid", "series genesis_txid must be 64 lowercase hex chars");
  }
  if (input.expectedGenesisTxid && genesisTxid !== input.expectedGenesisTxid.trim().toLowerCase()) {
    throw new VerificationError(
      "genesis_mismatch",
      `series genesis_txid ${genesisTxid} != expected ${input.expectedGenesisTxid.trim().toLowerCase()}`,
    );
  }
  let bound: BoundSeries;
  try {
    bound = bindSeries({
      ...input.operator,
      hrp: input.operator.hrp ?? hrpForNetwork(network),
      kind,
      strike1,
      strike2,
      expiry,
      genesisTxid,
      oraclePk,
      oracleBPk,
      oracleCPk,
      backupPkA,
      backupPkB,
      keeperPkA,
      keeperPkB,
      emergencyDelay,
    });
  } catch (err) {
    throw new VerificationError("invalid_series_terms", err instanceof Error ? err.message : "invalid series binding");
  }

  if (wire.control_asset_id.toLowerCase() !== bound.assetIds.controlAssetId.toLowerCase()) {
    throw new VerificationError("control_asset_mismatch", "control_asset_id does not match genesis_txid:0");
  }
  if (wire.long_asset_id.toLowerCase() !== bound.assetIds.longAssetId.toLowerCase()) {
    throw new VerificationError("long_asset_mismatch", "long_asset_id does not match genesis_txid:1");
  }
  if (wire.short_asset_id.toLowerCase() !== bound.assetIds.shortAssetId.toLowerCase()) {
    throw new VerificationError("short_asset_mismatch", "short_asset_id does not match genesis_txid:2");
  }
  if (wire.vault_address !== bound.vaultAddress || wire.vault_pk_script.toLowerCase() !== bytesToHex(bound.vaultPkScript)) {
    throw new VerificationError("vault_script_mismatch", "SeriesVault address/script failed local verification");
  }
  if (wire.mint_address !== bound.mintAddress || wire.mint_pk_script.toLowerCase() !== bytesToHex(bound.mintPkScript)) {
    throw new VerificationError("mint_script_mismatch", "SeriesMint address/script failed local verification");
  }
  if (!Number.isInteger(wire.lane_count) || wire.lane_count < 1 || wire.lane_count > 64) {
    throw new VerificationError("invalid_lane_count", `lane_count out of range: ${wire.lane_count}`);
  }

  return {
    ...bound,
    programVersion: NATIVE_SERIES_PROGRAM_VERSION,
    genesisTxid,
    network,
    seriesId: expectedId,
    symbol,
    emergencyDelay,
    laneCount: wire.lane_count,
    oracleKeys: {
      oraclePkHex: wireKeys.oraclePkHex,
      oracleBPkHex: wireKeys.oracleBPkHex,
      oracleCPkHex: wireKeys.oracleCPkHex,
    },
    backupKeys: {
      backupPkAHex: wireKeys.backupPkAHex,
      backupPkBHex: wireKeys.backupPkBHex,
    },
    keeperKeys: {
      keeperPkAHex: wireKeys.keeperPkAHex,
      keeperPkBHex: wireKeys.keeperPkBHex,
    },
  };
}
