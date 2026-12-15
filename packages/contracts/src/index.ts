import covenantGuardsSource from "../lib/covenant_guards.ark";
import diaCsfsSource from "../lib/dia_csfs.ark";
import payoffsSource from "../lib/payoffs.ark";
import seriesPayoffsSource from "../lib/series_payoffs.ark";
import contractManifest from "../contract-manifest.json" with { type: "json" };
import optionIntentArtifact from "../artifacts/option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "../artifacts/option_vault.artifact.json" with { type: "json" };
import orderIntentArtifact from "../artifacts/order_intent.artifact.json" with { type: "json" };
import seriesExitIntentArtifact from "../artifacts/series_exit_intent.artifact.json" with { type: "json" };
import seriesGenesisVaultArtifact from "../artifacts/series_genesis_vault.artifact.json" with { type: "json" };
import seriesMintArtifact from "../artifacts/series_mint.artifact.json" with { type: "json" };
import seriesOpenIntentArtifact from "../artifacts/series_open_intent.artifact.json" with { type: "json" };
import seriesVaultArtifact from "../artifacts/series_vault.artifact.json" with { type: "json" };

/**
 * Reusable Arkade Script library sources keyed by package import path, matching the
 * `@arkade-os/spellbook` and `arkade init --kind lib` convention:
 *
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { files } from "@arkade-os/derivatives-contracts";
 *
 * // Consumer contract writes:
 * // import "@arkade-os/derivatives-contracts/lib/covenant_guards.ark";
 * await compile({ entry, files: { [entry]: source, ...files } }, { singleOperatorKey: true });
 * ```
 */
export const files: Record<string, string> = {
  "@arkade-os/derivatives-contracts/lib/covenant_guards.ark": covenantGuardsSource,
  "@arkade-os/derivatives-contracts/lib/dia_csfs.ark": diaCsfsSource,
  "@arkade-os/derivatives-contracts/lib/payoffs.ark": payoffsSource,
  "@arkade-os/derivatives-contracts/lib/series_payoffs.ark": seriesPayoffsSource,
};

export type CompilerArtifactParam = { name: string; type: string };
export type CompilerArtifactStruct = { name: string; fields: CompilerArtifactParam[] };
export type CompilerArtifactWitnessElement = {
  name: string;
  type: string;
  encoding?: string;
  injected?: boolean;
};
export type CompilerArtifactLeaf = {
  name: string;
  witness?: CompilerArtifactWitnessElement[];
  asm: string[];
};
export type CompilerArtifactFunction = {
  name: string;
  arkade?: { inputs: CompilerArtifactParam[]; asm: string[] };
  leaves: CompilerArtifactLeaf[];
};
export type CompilerArtifact = {
  formatVersion: number;
  contractName: string;
  constructorInputs: CompilerArtifactParam[];
  structs?: CompilerArtifactStruct[];
  functions: CompilerArtifactFunction[];
  contracts?: Record<string, string>;
  codeHash: string;
  fingerprint: string;
  compiler?: Record<string, unknown>;
  source?: Record<string, unknown>;
};

export const OPTION_INTENT_ARTIFACT: CompilerArtifact = optionIntentArtifact;
export const OPTION_VAULT_ARTIFACT: CompilerArtifact = optionVaultArtifact;
export const ORDER_INTENT_ARTIFACT: CompilerArtifact = orderIntentArtifact;
export const SERIES_EXIT_INTENT_ARTIFACT: CompilerArtifact = seriesExitIntentArtifact;
export const SERIES_GENESIS_VAULT_ARTIFACT: CompilerArtifact = seriesGenesisVaultArtifact;
export const SERIES_MINT_ARTIFACT: CompilerArtifact = seriesMintArtifact;
export const SERIES_OPEN_INTENT_ARTIFACT: CompilerArtifact = seriesOpenIntentArtifact;
export const SERIES_VAULT_ARTIFACT: CompilerArtifact = seriesVaultArtifact;

export const ALL_CONTRACT_ARTIFACTS = {
  OptionIntent: OPTION_INTENT_ARTIFACT,
  OptionVault: OPTION_VAULT_ARTIFACT,
  SeriesGenesisVault: SERIES_GENESIS_VAULT_ARTIFACT,
  SeriesMint: SERIES_MINT_ARTIFACT,
  SeriesVault: SERIES_VAULT_ARTIFACT,
  SeriesOpenIntent: SERIES_OPEN_INTENT_ARTIFACT,
  SeriesExitIntent: SERIES_EXIT_INTENT_ARTIFACT,
  OrderIntent: ORDER_INTENT_ARTIFACT,
} as const satisfies Record<string, CompilerArtifact>;

export type DerivativeContractName = keyof typeof ALL_CONTRACT_ARTIFACTS;
export type DerivativeContractArtifact = (typeof ALL_CONTRACT_ARTIFACTS)[DerivativeContractName];

export type ContractManifestEntry = {
  name: string;
  source: string;
  sourceSha256: string;
  artifact: string;
  artifactSha256: string;
  codeHash: string;
  fingerprint: string;
  constructorInputs: number;
  entrypoints: string[];
};

export type ContractManifestLibrary = {
  source: string;
  sha256: string;
};

export type ContractManifest = {
  compiler: string;
  contracts: ContractManifestEntry[];
  libraries: ContractManifestLibrary[];
};

export const CONTRACT_MANIFEST: ContractManifest = contractManifest;
