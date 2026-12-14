import optionIntentArtifact from "../artifacts/option_intent.artifact.json" with { type: "json" };
import optionVaultArtifact from "../artifacts/option_vault.artifact.json" with { type: "json" };
import orderIntentArtifact from "../artifacts/order_intent.artifact.json" with { type: "json" };
import seriesExitIntentArtifact from "../artifacts/series_exit_intent.artifact.json" with { type: "json" };
import seriesGenesisVaultArtifact from "../artifacts/series_genesis_vault.artifact.json" with { type: "json" };
import seriesMintArtifact from "../artifacts/series_mint.artifact.json" with { type: "json" };
import seriesOpenIntentArtifact from "../artifacts/series_open_intent.artifact.json" with { type: "json" };
import seriesVaultArtifact from "../artifacts/series_vault.artifact.json" with { type: "json" };

export const OPTION_INTENT_ARTIFACT = optionIntentArtifact;
export const OPTION_VAULT_ARTIFACT = optionVaultArtifact;
export const ORDER_INTENT_ARTIFACT = orderIntentArtifact;
export const SERIES_EXIT_INTENT_ARTIFACT = seriesExitIntentArtifact;
export const SERIES_GENESIS_VAULT_ARTIFACT = seriesGenesisVaultArtifact;
export const SERIES_MINT_ARTIFACT = seriesMintArtifact;
export const SERIES_OPEN_INTENT_ARTIFACT = seriesOpenIntentArtifact;
export const SERIES_VAULT_ARTIFACT = seriesVaultArtifact;

export const ALL_CONTRACT_ARTIFACTS = {
  OptionIntent: OPTION_INTENT_ARTIFACT,
  OptionVault: OPTION_VAULT_ARTIFACT,
  SeriesGenesisVault: SERIES_GENESIS_VAULT_ARTIFACT,
  SeriesMint: SERIES_MINT_ARTIFACT,
  SeriesVault: SERIES_VAULT_ARTIFACT,
  SeriesOpenIntent: SERIES_OPEN_INTENT_ARTIFACT,
  SeriesExitIntent: SERIES_EXIT_INTENT_ARTIFACT,
  OrderIntent: ORDER_INTENT_ARTIFACT,
} as const;

export type DerivativeContractName = keyof typeof ALL_CONTRACT_ARTIFACTS;
export type DerivativeContractArtifact = (typeof ALL_CONTRACT_ARTIFACTS)[DerivativeContractName];
