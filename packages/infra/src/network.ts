import { MIN_MINT_SATS, Q_MAX } from "@arkade-os/derivatives-pricing";
import {
  DEFAULT_EXIT_DELAY_S,
  DEFAULT_VOID_AFTER_S,
  FALLBACK_DELAY_S,
  FINAL_EXIT_DELAY_S,
} from "@arkade-os/derivatives-sdk";
import { networks, RestArkProvider, type Network } from "@arkade-os/sdk";

export type NetworkId = "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";

export type NetworkProfile = {
  id: NetworkId;
  label: string;
  isMainnet: boolean;
  network: Network;
  hrp: string;
  arkUrl: string;
  /** Optional legacy 2-key emulator URL (not required on native `arkd >= 0.9.27`). */
  emulatorUrl?: string;
  executorUrl: string;
  explorerTxUrl: string;
  exitDelay: bigint;
  voidAfter: bigint;
  fallbackDelay: bigint;
  finalExitDelay: bigint;
  qMax: bigint;
  collateralMin: bigint;
  collateralMax: bigint;
  deskStrikeCap: bigint;
  deskTotalCap: bigint;
};

export const MAINNET_EXIT_DELAY = 605_184n;
// Strictly > MAINNET_FINAL_EXIT_DELAY (691_200n) and aligned with MIN_EMERGENCY_DELAY_S (~30d BIP68, A03 fix).
export const MAINNET_FALLBACK_DELAY = FALLBACK_DELAY_S;
export const MAINNET_FINAL_EXIT_DELAY = 691_200n;
export const MAINNET_COLLATERAL_MIN = 1_000_000n; // 0.01 Bitcoin
export const MAINNET_COLLATERAL_MAX = 50_000_000n; // 0.50 Bitcoin
export const MAINNET_DESK_STRIKE_CAP = 500_000_000n; // 5 Bitcoin per strike
export const MAINNET_DESK_TOTAL_CAP = 1_000_000_000n; // 10 Bitcoin total book

const BY_NAME: Record<string, Network> = {
  bitcoin: networks.bitcoin,
  mainnet: networks.bitcoin,
  testnet: networks.testnet,
  signet: networks.signet,
  mutinynet: networks.mutinynet,
  regtest: networks.regtest,
};

const PROFILES: Record<NetworkId, NetworkProfile> = {
  bitcoin: {
    id: "bitcoin",
    label: "Bitcoin",
    isMainnet: true,
    network: networks.bitcoin,
    hrp: networks.bitcoin.hrp,
    arkUrl: "https://arkade.computer",
    emulatorUrl: "https://emulator.arkade.computer",
    executorUrl: "https://executor.arkade.sh",
    explorerTxUrl: "https://explorer.arkade.sh/tx/",
    exitDelay: MAINNET_EXIT_DELAY,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: MAINNET_FALLBACK_DELAY,
    finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
    qMax: Q_MAX,
    collateralMin: MAINNET_COLLATERAL_MIN,
    collateralMax: MAINNET_COLLATERAL_MAX,
    deskStrikeCap: MAINNET_DESK_STRIKE_CAP,
    deskTotalCap: MAINNET_DESK_TOTAL_CAP,
  },
  mutinynet: {
    id: "mutinynet",
    label: "Mutinynet",
    isMainnet: false,
    network: networks.mutinynet,
    hrp: networks.mutinynet.hrp,
    arkUrl: "https://mutinynet.arkade.sh",
    emulatorUrl: "https://emulator.mutinynet.arkade.sh",
    executorUrl: "https://executor.mutinynet.arkade.sh",
    explorerTxUrl: "https://explorer.mutinynet.arkade.sh/tx/",
    exitDelay: DEFAULT_EXIT_DELAY_S,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: FALLBACK_DELAY_S,
    finalExitDelay: FINAL_EXIT_DELAY_S,
    qMax: Q_MAX,
    collateralMin: MIN_MINT_SATS,
    collateralMax: Q_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  regtest: {
    id: "regtest",
    label: "Regtest",
    isMainnet: false,
    network: networks.regtest,
    hrp: networks.regtest.hrp,
    arkUrl: "http://127.0.0.1:7070",
    emulatorUrl: "http://127.0.0.1:7073",
    executorUrl: "http://127.0.0.1:7080",
    explorerTxUrl: "",
    exitDelay: DEFAULT_EXIT_DELAY_S,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: FALLBACK_DELAY_S,
    finalExitDelay: FINAL_EXIT_DELAY_S,
    qMax: Q_MAX,
    collateralMin: MIN_MINT_SATS,
    collateralMax: Q_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  testnet: {
    id: "testnet",
    label: "Testnet",
    isMainnet: false,
    network: networks.testnet,
    hrp: networks.testnet.hrp,
    arkUrl: "https://mutinynet.arkade.sh",
    emulatorUrl: "https://emulator.mutinynet.arkade.sh",
    executorUrl: "https://executor.mutinynet.arkade.sh",
    explorerTxUrl: "",
    exitDelay: DEFAULT_EXIT_DELAY_S,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: FALLBACK_DELAY_S,
    finalExitDelay: FINAL_EXIT_DELAY_S,
    qMax: Q_MAX,
    collateralMin: MIN_MINT_SATS,
    collateralMax: Q_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  signet: {
    id: "signet",
    label: "Signet",
    isMainnet: false,
    network: networks.signet,
    hrp: networks.signet.hrp,
    arkUrl: "https://mutinynet.arkade.sh",
    emulatorUrl: "https://emulator.mutinynet.arkade.sh",
    executorUrl: "https://executor.mutinynet.arkade.sh",
    explorerTxUrl: "",
    exitDelay: DEFAULT_EXIT_DELAY_S,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: FALLBACK_DELAY_S,
    finalExitDelay: FINAL_EXIT_DELAY_S,
    qMax: Q_MAX,
    collateralMin: MIN_MINT_SATS,
    collateralMax: Q_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
};

export function normalizeNetwork(raw: string | undefined): NetworkId {
  const key = (raw ?? "mutinynet").trim().toLowerCase();
  if (key === "mainnet" || key === "bitcoin") return "bitcoin";
  if (key === "mutinynet" || key === "regtest" || key === "testnet" || key === "signet") return key;
  throw new Error(`unsupported NETWORK "${raw}"`);
}

export function networkProfile(raw?: string | null): NetworkProfile {
  return PROFILES[normalizeNetwork(raw ?? undefined)];
}

export function assertNetworkMatch(expected: string | undefined, actual: string): NetworkProfile {
  const actualProfile = networkProfile(actual);
  if (expected?.trim()) {
    const wanted = networkProfile(expected);
    if (wanted.id !== actualProfile.id) {
      throw new Error(`NETWORK=${wanted.id} does not match arkd network ${actualProfile.id}`);
    }
  }
  return actualProfile;
}

export function networkByName(name: string): Network {
  const network = BY_NAME[name.trim().toLowerCase()];
  if (!network) throw new Error(`unsupported ark network ${name}`);
  return network;
}

/** Verify the live `arkd` server's `unilateralExitDelay` matches the expected contract exit delay. */
export async function assertServerExit(arkUrl: string, expectedExit: bigint): Promise<void> {
  const info = await new RestArkProvider(arkUrl).getInfo();
  const delay = BigInt(info.unilateralExitDelay);
  if (delay !== expectedExit) {
    throw new Error(`arkd unilateralExitDelay is ${delay}; contracts expect ${expectedExit}`);
  }
}
