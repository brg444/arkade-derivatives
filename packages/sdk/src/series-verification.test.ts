import assert from "node:assert/strict";
import { test } from "vitest";

import {
  bindSeries,
  bytesToHex,
  formatSeriesSymbol,
  NATIVE_SERIES_PROGRAM_VERSION,
  seriesId,
  VerificationError,
  verifySeriesDescriptor,
} from "./index.js";
import {
  p2trFromKey,
  OP_KEY,
  WRITER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  EXPIRY,
} from "./test-fixtures.js";

test("verifySeriesDescriptor enforces all 7 mainnet key pins, explicit program version, and local script derivation", () => {
  const boundMainnet = bindSeries({
    operatorKey: OP_KEY,
    hrp: "ark",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const sid = seriesId({
    network: "bitcoin",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
  });
  const wireSeries = {
    series_id: sid,
    symbol: formatSeriesSymbol({ kind: 0, strike1: 2_400_000n, strike2: 8_000_000n, expiry: EXPIRY }),
    network: "bitcoin",
    kind: 0 as const,
    strike1: "2400000",
    strike2: "8000000",
    expiry: Number(EXPIRY),
    genesis_txid: GENESIS_TXID,
    control_asset_id: boundMainnet.assetIds.controlAssetId,
    long_asset_id: boundMainnet.assetIds.longAssetId,
    short_asset_id: boundMainnet.assetIds.shortAssetId,
    vault_address: boundMainnet.vaultAddress,
    mint_address: boundMainnet.mintAddress,
    vault_pk_script: bytesToHex(boundMainnet.vaultPkScript),
    mint_pk_script: bytesToHex(boundMainnet.mintPkScript),
    oracle_pk: bytesToHex(ORACLE_A_KEY),
    oracle_b_pk: bytesToHex(ORACLE_B_KEY),
    oracle_c_pk: bytesToHex(ORACLE_C_KEY),
    backup_pk_a: bytesToHex(BACKUP_A_KEY),
    backup_pk_b: bytesToHex(BACKUP_B_KEY),
    keeper_pk_a: bytesToHex(KEEPER_A_KEY),
    keeper_pk_b: bytesToHex(KEEPER_B_KEY),
    lane_count: 8,
  };

  const all7Pins = {
    oraclePkHex: bytesToHex(ORACLE_A_KEY),
    oracleBPkHex: bytesToHex(ORACLE_B_KEY),
    oracleCPkHex: bytesToHex(ORACLE_C_KEY),
    backupPkAHex: bytesToHex(BACKUP_A_KEY),
    backupPkBHex: bytesToHex(BACKUP_B_KEY),
    keeperPkAHex: bytesToHex(KEEPER_A_KEY),
    keeperPkBHex: bytesToHex(KEEPER_B_KEY),
  };

  for (const field of Object.keys(all7Pins) as Array<keyof typeof all7Pins>) {
    const omitted = { ...all7Pins };
    delete omitted[field];
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: omitted,
        }),
      (err) => err instanceof VerificationError && err.code === "mainnet_pin_required",
      `mainnet must require pinned ${field}`,
    );
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: { ...all7Pins, [field]: bytesToHex(WRITER_KEY) },
        }),
      (err) => err instanceof VerificationError && err.code === "key_pin_mismatch",
      `mainnet must reject mismatched ${field}`,
    );
  }

  const verifiedSeries = verifySeriesDescriptor({
    wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION },
    expectedNetwork: "bitcoin",
    operator: { operatorKey: OP_KEY },
    pins: all7Pins,
    requireExplicitProgramVersion: true,
  });
  assert.equal(verifiedSeries.seriesId, sid);
  assert.equal(verifiedSeries.symbol, "CALL-20270326-K24000-C80000");
  assert.equal(verifiedSeries.programVersion, NATIVE_SERIES_PROGRAM_VERSION);

  // Downstream products can verify custom display prefixes (e.g. "NCL") without changing the default CALL ticker.
  const customPrefix = verifySeriesDescriptor({
    wire: { ...wireSeries, symbol: "NCL-20270326-K24000-C80000" },
    expectedNetwork: "bitcoin",
    operator: { operatorKey: OP_KEY },
    pins: all7Pins,
    expectedSymbolPrefix: "NCL",
  });
  assert.equal(customPrefix.symbol, "NCL-20270326-K24000-C80000");

  const evilScriptHex = bytesToHex(p2trFromKey(WRITER_KEY));
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: wireSeries,
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "program_version_missing",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: "ncl_v1" },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "program_version_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION, vault_pk_script: evilScriptHex },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "vault_script_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION, mint_pk_script: evilScriptHex },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "mint_script_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, program_version: NATIVE_SERIES_PROGRAM_VERSION, emergency_delay: 5_000_000 },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
        expectedEmergencyDelay: verifiedSeries.emergencyDelay,
        requireExplicitProgramVersion: true,
      }),
    (err) => err instanceof VerificationError && err.code === "emergency_delay_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: { ...wireSeries, strike1: "not-a-number" },
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: all7Pins,
      }),
    (err) => err instanceof VerificationError && err.code === "invalid_series_terms",
  );
});
