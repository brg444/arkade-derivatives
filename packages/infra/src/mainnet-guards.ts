import { MIN_MINT_SATS } from "@arkade-os/derivatives-pricing";
import {
  MIN_VOID_AFTER_S,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
} from "@arkade-os/derivatives-sdk";

const HEX64 = /^[0-9a-f]{64}$/;

function cleanHex64(name: string, value: string | undefined): string {
  const clean = value?.trim().toLowerCase() ?? "";
  if (!HEX64.test(clean)) throw new Error(`${name} must be 64-hex x-only`);
  return clean;
}

export type MainnetDeskConfigInput = {
  isMainnet: boolean;
  fundingRate: number | undefined;
  deskPubkey: string;
  oraclePubkey: string | null;
  oracleBPubkey: string | undefined;
  oracleCPubkey: string | undefined;
  backupAPubkey: string;
  /** Independent second guardian key for SeriesVault/SeriesMint 2-of-2 L1 emergency recovery. */
  backupBPubkey?: string;
  /** Optional zero-custody hot keeper keys authorized for `reboard` renewals (audit C1 fix). */
  keeperAPubkey?: string;
  keeperBPubkey?: string;
  /** True when tokenized 2-of-3 series are enabled (forbids testnet NUMS placeholder oracle keys on any network). */
  seriesEnabled?: boolean;
  /** Optional legacy 2-key emulator pubkey (omitted in native `arkd >= 0.9.27` single-operator mode). */
  emulatorXOnlyPubkey?: string;
  backupOracleUrls: readonly string[];
  voidAfterSeconds: number;
  collateralMin: bigint;
  collateralMax: bigint;
};

/**
 * Fail-closed startup invariants for derivative desks.
 * On Bitcoin mainnet, refuses to boot unless carry pricing, independent backup DIA oracles (B & C),
 * distinct L1 guardian keys (A & B), distinct hot keeper keys (A & B when tokenized series are enabled),
 * and pairwise-distinct role keys are configured.
 */
export function assertDeskStartupConfig(input: MainnetDeskConfigInput): void {
  if (!Number.isInteger(input.voidAfterSeconds) || BigInt(input.voidAfterSeconds) < MIN_VOID_AFTER_S) {
    throw new Error(`voidAfterSeconds must be >= ${MIN_VOID_AFTER_S} (7 days)`);
  }
  if (input.collateralMin < MIN_MINT_SATS) {
    throw new Error(`collateralMin must be >= ${MIN_MINT_SATS}`);
  }
  if (input.collateralMin > input.collateralMax) {
    throw new Error(`collateralMin (${input.collateralMin}) exceeds collateralMax (${input.collateralMax})`);
  }

  const deskPk = cleanHex64("DESK_PUBKEY", input.deskPubkey);
  const backupAPk = cleanHex64("BACKUP_A_PUBKEY", input.backupAPubkey);
  const backupBPk = input.backupBPubkey ? cleanHex64("BACKUP_B_PUBKEY", input.backupBPubkey) : null;
  const emulatorPk = input.emulatorXOnlyPubkey ? cleanHex64("EMULATOR_PUBKEY", input.emulatorXOnlyPubkey) : null;
  const oraclePk = input.oraclePubkey ? cleanHex64("ORACLE_PUBKEY", input.oraclePubkey) : null;

  if (backupAPk === deskPk) throw new Error("BACKUP_A_PUBKEY must not match DESK_PUBKEY");
  if (oraclePk && backupAPk === oraclePk) throw new Error("BACKUP_A_PUBKEY must not match ORACLE_PUBKEY");
  if (backupBPk && backupBPk === backupAPk) throw new Error("BACKUP_B_PUBKEY must not match BACKUP_A_PUBKEY");

  let keeperAPk: string | null = null;
  let keeperBPk: string | null = null;
  if (input.keeperAPubkey || input.keeperBPubkey) {
    keeperAPk = cleanHex64("KEEPER_A_PUBKEY", input.keeperAPubkey);
    keeperBPk = cleanHex64("KEEPER_B_PUBKEY", input.keeperBPubkey);
    if (keeperAPk === keeperBPk) throw new Error("KEEPER_A_PUBKEY must not match KEEPER_B_PUBKEY");
    if (keeperAPk === backupAPk || keeperBPk === backupAPk || (backupBPk && (keeperAPk === backupBPk || keeperBPk === backupBPk))) {
      throw new Error("hot keeper keys must not alias cold L1 backup keys");
    }
  }

  if (input.seriesEnabled) {
    for (const [name, raw] of [
      ["ORACLE_B_PUBKEY", input.oracleBPubkey],
      ["ORACLE_C_PUBKEY", input.oracleCPubkey],
    ] as const) {
      const k = cleanHex64(name, raw);
      if (k === TESTNET_UNUSED_ORACLE_B_PUBKEY || k === TESTNET_UNUSED_ORACLE_C_PUBKEY) {
        throw new Error(`${name} cannot use an unspendable NUMS placeholder when 2-of-3 tokenized series are enabled`);
      }
    }
  }

  if (!input.isMainnet) return;

  if (
    input.fundingRate === undefined
    || !Number.isFinite(input.fundingRate)
    || input.fundingRate <= 0
    || input.fundingRate > 1
  ) {
    throw new Error("fundingRate is required on Bitcoin mainnet and must be in (0, 1]");
  }
  if (!oraclePk) throw new Error("ORACLE_PUBKEY is required on Bitcoin mainnet");
  if (!backupBPk) throw new Error("BACKUP_B_PUBKEY is required on Bitcoin mainnet");
  if (input.seriesEnabled && (!keeperAPk || !keeperBPk)) {
    throw new Error("KEEPER_A_PUBKEY and KEEPER_B_PUBKEY are required on Bitcoin mainnet when tokenized series are enabled");
  }

  const oracleBPk = cleanHex64("ORACLE_B_PUBKEY", input.oracleBPubkey);
  const oracleCPk = cleanHex64("ORACLE_C_PUBKEY", input.oracleCPubkey);
  for (const [name, key] of [
    ["ORACLE_B_PUBKEY", oracleBPk],
    ["ORACLE_C_PUBKEY", oracleCPk],
  ] as const) {
    if (key === TESTNET_UNUSED_ORACLE_B_PUBKEY || key === TESTNET_UNUSED_ORACLE_C_PUBKEY) {
      throw new Error(`${name} cannot use a testnet NUMS placeholder on Bitcoin mainnet`);
    }
  }

  const labeled: Array<[string, string]> = [
    ["DESK_PUBKEY", deskPk],
    ["ORACLE_PUBKEY", oraclePk],
    ["ORACLE_B_PUBKEY", oracleBPk],
    ["ORACLE_C_PUBKEY", oracleCPk],
    ["BACKUP_A_PUBKEY", backupAPk],
    ["BACKUP_B_PUBKEY", backupBPk],
  ];
  if (keeperAPk) labeled.push(["KEEPER_A_PUBKEY", keeperAPk]);
  if (keeperBPk) labeled.push(["KEEPER_B_PUBKEY", keeperBPk]);
  if (emulatorPk) labeled.push(["EMULATOR_PUBKEY", emulatorPk]);

  const seen = new Map<string, string>();
  for (const [label, key] of labeled) {
    const existing = seen.get(key);
    if (existing) {
      throw new Error(`Bitcoin mainnet requires pairwise-distinct keys: ${label} collides with ${existing}`);
    }
    seen.set(key, label);
  }

  const normalizedUrls = new Set<string>();
  for (const raw of input.backupOracleUrls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid backup oracle URL: ${raw}`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(`backupOracleUrls must use https:// on Bitcoin mainnet, got ${raw}`);
    }
    normalizedUrls.add(parsed.origin);
  }
  if (normalizedUrls.size < 2) {
    throw new Error("backupOracleUrls must list at least 2 distinct https:// backup DIA relayers on Bitcoin mainnet");
  }
}
