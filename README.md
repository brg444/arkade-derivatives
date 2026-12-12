# `arkade-derivatives`

Core foundational monorepo for Bitcoin-settled options, structured payoffs, tokenized fungible derivative series, and composable low-level derivative primitives on Arkade (`arkd >= 0.9.27`, native single-operator-key Arkade Script `pragma arkade ^0.2.0`).

This repository consolidates the covenants, pricing models, Greeks, zero-trust wallet/counterparty verifiers, anti-equivocating oracle infrastructure, and keyless VTXO renewal primitives that previously evolved separately across `sovereign`, `lending`, and `arkade-wallet`. Every layer is built around one single source of truth so wallets, market makers, oracles, and independent keepers derive identical Taproot scripts, enforce identical security invariants, and share one battle-tested codebase.

---

## Table of Contents

1. [Architecture & Package Map](#architecture--package-map)
2. [Supported Financial Instruments](#supported-financial-instruments)
3. [Composable Low-Level Primitives](#composable-low-level-primitives)
4. [Protocol Mechanics & Security Model](#protocol-mechanics--security-model)
5. [Quick-Start Code Examples](#quick-start-code-examples)
6. [Development, Testing & Verification](#development-testing--verification)
7. [Compiler Standards & `0.3.0` Roadmap](#compiler-standards--030-roadmap)
8. [Downstream Adoption Path](#downstream-adoption-path)

---

## Architecture & Package Map

```mermaid
flowchart TD
  Contracts["@arkade-os/derivatives-contracts<br/>16 .ark covenants & primitives · 8 zero-warning artifacts · Go arkd-signer VM tests"]
  Pricing["@arkade-os/derivatives-pricing<br/>Pure TS (Browser + Node, zero IO) · BigInt payoffs & margin math · Black-76 · Greeks · IV surface · Quote ranking"]
  SDK["@arkade-os/derivatives-sdk<br/>Pure TS (Browser + Node) · Native OP⊕f binders · Primitive codecs & OrderIntent · Tx/proof builders · Zero-trust verifiers"]
  Infra["@arkade-os/derivatives-infra<br/>Node 22+ Ops · 3-oracle peer service · SQLite WAL store · Deribit/DIA feeds · Renewal keeper · Mainnet guards"]

  Wallet["Retail Wallets (Browser / Mobile)"]
  Desk["Market Maker Desks & Consoles"]
  Oracle["Oracle Quorum Nodes (A / B / C)"]
  Keeper["Redundant Keyless Renewal Keepers"]

  Contracts --> SDK
  Pricing --> SDK
  Contracts --> Infra
  Pricing --> Infra
  SDK --> Infra

  Contracts --> Wallet
  Pricing --> Wallet
  SDK --> Wallet

  SDK --> Desk
  Infra --> Desk
  Infra --> Oracle
  Infra --> Keeper
```

| Package | Runtime | Key Exports |
| :--- | :--- | :--- |
| [`@arkade-os/derivatives-contracts`](./packages/contracts) | Contracts + Artifacts + Go VM | `ALL_CONTRACT_ARTIFACTS`, `OPTION_INTENT_ARTIFACT`, `OPTION_VAULT_ARTIFACT`, `SERIES_GENESIS_VAULT_ARTIFACT`, `SERIES_MINT_ARTIFACT`, `SERIES_VAULT_ARTIFACT`, `SERIES_OPEN_INTENT_ARTIFACT`, `SERIES_EXIT_INTENT_ARTIFACT`, `ORDER_INTENT_ARTIFACT`, plus 5 composable `.ark` primitive libraries (`OracleStream`, `MarginMath`, `StatePacket`, `LinearVault`, `CovenantGuards`). Full specs live in [packages/contracts/README.md](./packages/contracts/README.md). |
| [`@arkade-os/derivatives-pricing`](./packages/pricing) | Pure TS (Browser + Node, zero IO) | `bilateralHolderPayoff`, `bilateralSettlementOutputs`, `seriesLongPayoff`, `seriesShortPayoff`, `seriesMaturitySplit`, `optionFairFraction`, `seriesLongFairFraction`, `seriesInversePutFairFractionBtc`, `quoteOptionPremium`, `optionGreeks`, `seriesGreeks`, `aggregateGreeks`, `interpolateSurfaceVol`, `forwardCentsForExpiry`, `priceSeriesIndicative`, `quoteSeriesTrade` (product-neutral), `quoteSeriesOpen` / `quoteSeriesExit` (NCL adapter), `rankSeriesOpenQuotes`, `rankSeriesUsdRepayQuotes`, `rankSeriesCashlessExitQuotes`, plus BigInt `MarginMath` mirrors (`inversePnlSats`, `linearPnlUnits`, `fundingPayment`, `clampEquity`, `isLiquidatable`, `liquidationBounty`). |
| [`@arkade-os/derivatives-sdk`](./packages/sdk) | Pure TS (Browser + Node, `@arkade-os/sdk@0.5.22`) | `compileDerivativeScript`, `buildCovenantTx`, `submitNativeOffchain`, `submitEmulatorOffchain`, `buildReboardProof`, `signReboardProof`, `calcArkadeTapSighash`, `calcArkadeProofSighash`, `bindBilateralOption`, `buildOptionFill`, `buildOptionSettle`, `buildOptionClose`, `signOptionClose`, `seriesId`, `formatSeriesSymbol`, `bindSeriesGenesisVault`, `bindSeries`, `bindSeriesOpenIntent`, `bindSeriesExitIntent`, `buildSeriesAtomicOpen`, `buildSeriesVaultBurn`, `buildSeriesVaultRedeem`, `buildSeriesVaultMerge`, `buildSeriesExitFill`, `buildSeriesTokenBurn`, `verifySeriesGenesis`, `verifySeriesLive`, `verifySeriesDescriptor`, `verifySeriesOpenQuote`, `verifySeriesExitQuote`, `verifySeriesSatoraSwapBinding`, `verifyFilledSatoraPayoutCoin`, standard product-neutral API types & `verifyOrderQuote` (`api/`), plus low-level primitives (`symbolHash`, `marketId`, `freshMarkDigest`, `fundingIndexDigest`, `verifyQuorum2of3`, `encodePositionState`, `decodePositionState`, `signPositionState`, `verifyPositionStateSigs`, `positionStateExtensionPacket`, `bindOrderIntent`, `buildOrderFill`, `buildOrderPartialFill`, `buildOrderCancel`). |
| [`@arkade-os/derivatives-infra`](./packages/infra) | Node 22+ Ops | `networkProfile`, `assertNetworkMatch`, `assertServerExit`, `assertDeskStartupConfig`, `createAlertWebhook`, `createDeribitFeed`, `fetchLatestDiaIntent`, `fetchPinnedDiaIntent`, `OracleStore`, `openOracleStore`, `parseOracleFixing`, `fetchOracleFixing`, `selectSeriesQuorumFixing`, `fetchSeriesQuorumFixing`, `createOracleService`, `createArkadeRenewalSubmitter`, `SeriesRenewalKeeper`. |

### Repository Layout

```text
arkade-derivatives/
├── packages/
│   ├── contracts/
│   │   ├── ark/            # 10 instrument .ark files + ark/primitives/ (6 low-level primitives)
│   │   ├── artifacts/      # 8 deterministic zero-warning JSON artifacts
│   │   ├── scripts/        # compile.mjs (zero-warning compiler + --check drift gate)
│   │   ├── src/            # Slim browser-safe artifacts.generated.ts + TS exports
│   │   └── go/             # Go arkd-signer VM tests + golden_native_pkscripts.json
│   ├── pricing/src/        # Pure TS payoffs, MarginMath, Black-76, Greeks, IV surface, quoting, ranking
│   ├── sdk/src/            # Native OP⊕f binders, tx/proof builders, primitives/, audit, verifiers
│   └── infra/src/          # Mainnet guards, alerts, Deribit/DIA RPC, 3-oracle service, renewal keeper
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## Supported Financial Instruments

All contracts settle strictly in Bitcoin on Arkade with bounded 64-bit integer arithmetic (`Q_MAX = 10` Bitcoin = `1,000,000,000` sats, `PRICE_MAX = $10,000,000` = `1,000,000,000` USD cents; `Q_MAX * PRICE_MAX = 10^18 < 2^63 - 1`, guaranteeing zero signed 64-bit overflow).

### 1. Bilateral Options (`OptionIntent` + `OptionVault`, kinds `0..7`)

Every bilateral vault locks full collateral `Q` (`DUST < Q <= 10` Bitcoin) in a single non-custodial covenant with zero liquidation risk. At expiry, integer division truncates toward the writer and sub-dust outputs (`<= 330` sats) fold cleanly into the surviving counterparty.

| Kind | Instrument | Strike / Limit Geometry | Holder Payoff `ph` (in sats, out of `Q`) |
| :---: | :--- | :--- | :--- |
| `0` | Covered Call / Bitcoin Discount Certificate | `strike > 0`, `limit == 0` | `0` if `S_T <= K`, else `floor(Q * (S_T - K) / S_T)` |
| `1` | Limited Inverse Put | `strike > 0`, `limit == 0` | `0` if `S_T >= K`, else `min(Q, floor(Q * (K - S_T) / S_T))` (caps at `Q` for `S_T <= K / 2`) |
| `2` | Bounded Put Spread (Bitcoin-linear) | `0 < limit < strike` | `Q` if `S_T <= L`, `0` if `S_T >= K`, else `floor(Q * (K - S_T) / (K - L))` |
| `3` | Bounded Call Spread (Bitcoin-linear) | `strike < limit <= PRICE_MAX` | `Q` if `S_T >= L`, `0` if `S_T <= K`, else `floor(Q * (S_T - K) / (L - K))` |
| `4` | Capped Inverse Put (USD-linear floor) | `0 < limit < strike` | `N = floor(Q * L / (K - L))`; `Q` if `S_T <= L`, `0` if `S_T >= K`, else `min(Q, floor(N * (K - S_T) / S_T))` |
| `5` | USD-Flat Vertical Call Spread | `strike < limit <= PRICE_MAX` | `N = floor(Q * L / (L - K))`; `0` if `S_T <= K`, else `min(Q, floor(N * (min(S_T, L) - K) / S_T))` |
| `6` | Single-Vault Straddle / Strangle | `0 < strike <= limit <= PRICE_MAX` | Put wing `min(Q, floor(Q * (K_p - S_T) / S_T))` for `S_T < K_p`; call wing `floor(Q * (S_T - K_c) / S_T)` for `S_T > K_c` |
| `7` | Capped Call on Full 1x Collateral | `strike < limit <= PRICE_MAX` | `0` if `S_T <= K`, else `floor(Q * (min(S_T, L) - K) / S_T)` (flat USD cap `Q * (L - K)` above `L`) |

Bilateral `OptionIntent` supports both standard funding (`fundingMode = 0`: Earn / Covered Call / Protect / Strangle, with optional chained swap payout on `side = 1`) and collateral-funded advances (`fundingMode = 1` on `side = 1`: user locks collateral `Q`, solver atomically advances exact `payoutAmount` Bitcoin to `payoutScript` such as a Satora USDC swap VHTLC).

### 2. Tokenized Fungible Derivative Series (`SeriesVault` + `SeriesMint`, kinds `0..1`)

Positions sharing `(network, kind, strike1, strike2, expiry)` pool their Bitcoin collateral into one `SeriesVault`. For every `1` Bitcoin (`100,000,000` sats) locked via `SeriesMint.mint()`, the protocol issues `100,000,000` fungible **Long** tokens and `100,000,000` fungible **Short** tokens. Any holder of equal Long and Short quantities can call `SeriesVault.burn()` at any time—before or after maturity, with zero oracle involvement—to redeem Bitcoin 1:1.

| Series Kind | Instrument | Strike Geometry | Long Payoff per `qty` | Short Payoff per `qty` | Exact Static Replication (per 1 Bitcoin) |
| :---: | :--- | :--- | :--- | :--- | :--- |
| `0` | **Call / Non-Callable Loan (NCL)** (uncapped or capped) | `strike1 > 0`; `strike2 == 0` or `strike2 > strike1` | `0` if `S_T <= K1`; else `floor(qty * (min(S_T, K2) - K1) / S_T)` | `qty` if `S_T <= K1`; `floor(qty * K1 / S_T)` on `(K1, K2]`; `floor(qty * (S_T - (K2 - K1)) / S_T)` above `K2` | Uncapped: `1 - PV(K1)/S0 + Put(K1)`; Capped: `1 - PV(K1)/S0 + Put(K1) - Call(K2)` |
| `1` | **Inverse Put / Put Spread** (unlimited or bounded) | `strike1 > 0`; `strike2 == 0` or `0 < strike2 < strike1` | Let `eff = max(S_T, K2)`, `diff = K1 - eff`: `0` if `eff >= K1`; `qty` if `diff >= S_T`; else `floor(qty * diff / S_T)` | `qty` if `eff >= K1`; `0` if `diff >= S_T`; else `floor(qty * (S_T - diff) / S_T)` | `K2 <= K1/2`: `Put(K1) - 2*Put(K1/2)`; `K2 > K1/2`: `Put(K1) - Put(K2) - Put(K1 - K2)` |

Both Long and Short maturity payoffs use independent floor division so that for any single canonical settlement price `S_T` (enforced by the 2-of-3 oracle quorum) and any arbitrary partition of tokens across holders:

```text
sum(seriesLongPayoff(S_T, q_i)) + sum(seriesShortPayoff(S_T, m_j)) <= Q_total
```

The pool is mathematically guaranteed to remain solvent through the final redeemer.

---

## Composable Low-Level Primitives

Options and tokenized series are concrete instruments; perpetual swaps, leveraged futures, synthetic dollars, linear USD-margined options, and prediction markets share a smaller set of reusable on-chain mechanics. Rather than shipping rigid monolithic contracts for every downstream product, this monorepo provides **six composable low-level primitives** across `.ark`, `@arkade-os/derivatives-pricing`, and `@arkade-os/derivatives-sdk`:

| # | Primitive | `.ark` Source | TypeScript Counterpart | What It Enables |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **`OracleStream`** | `ark/primitives/oracle_stream.ark` | `sdk/src/primitives/oracle.ts` | Multi-symbol DIA prints (`BTC/USD`, `ETH/USD`, FX, rates), reusable 2-of-3 BIP-340 quorums, monotonic fresh mark prices in `[time, time + maxAge)` (`time > minTime`), and DIA-backed monotonic `O(1)` cumulative funding indices (`epoch > prevEpoch`). |
| 2 | **`MarginMath`** | `ark/primitives/margin_math.ark` | `pricing/src/margin.ts` | BigNum-safe zero-sum inverse (Bitcoin-margined) and linear (USD-asset-margined) PnL, cumulative funding payments, bounded equity clamping, maintenance-margin liquidation checks with no artificial notional caps, and dust-folded keeper bounties. |
| 3 | **`StatePacket`** | `ark/primitives/state_packet.ark` | `sdk/src/primitives/state-packet.ts` | Canonical 64-byte extension `packet(34)` codec with strict re-encode validation (`validateCanonical`), vault-bound digests (`marketId + version + vaultScript.program + blob`), sequence monotonicity (`minSeq` / `requireNewerState`), and bilateral 2-of-2 signed state snapshots. |
| 4 | **`LinearVault`** | `ark/primitives/linear_vault.ark` | `sdk/src/native.ts` + `asset.Packet` | Input-0 pinned Arkade Asset-margined vault accounting (`USDT-W` / Arkade USD): exact single-asset locking, 2-way splits with carrier enforcement, exact-remainder (`== rem`) partial withdrawals, and authorized single-cosigner renewals pinning `marginAsset`. |
| 5 | **`CovenantGuards`** | `ark/primitives/covenant_guards.ark` | `sdk/src/native.ts` + `signReboardProof` | Authorized asset-preserving renewal guards (`requireAuthorizedReboard` always tunneling script, value, and assets + `delete` cleanup), fresh deadline-packet enforcement (`packet(33)`), v3 bilateral 2-of-2 `requireCoopAuth`, and `OP_TUNNEL` post-deadline refunds (`requireRefundTunnel`). |
| 6 | **`OrderIntent`** | `ark/primitives/order_intent.ark` | `sdk/src/primitives/order-intent.ts` + `sdk/src/api/` | Generic 4-rail (`BTC`/`Asset` × `BTC`/`Asset`) atomic RFQ and limit-order escrow up to `10^15` atomic units ($1B in 6-decimal USD) with Fill-or-Kill, recursive pro-rata partial fills (`remIn >= minFill`), overfunded BTC-in excess return, and maker-authorized `reboard(userSig)`. |

### Product-Neutral Standard API Layer (`@arkade-os/derivatives-sdk`)

Core market pricing (`quoteSeriesTrade`, failing closed above `ORDER_MAX_UNITS = 10^15`), generic ranking (`rankOrderQuotes`, plus issuance- and payout-comparable `rankSeriesOpenQuotes`), canonical Series RFQ mapping (`mapSeriesTradeToOrderQuote`), and wire schemas ([packages/sdk/src/api/index.ts](./packages/sdk/src/api/index.ts): `WireInstrumentDescriptor`, `WireQuoteRequest`, `WireOrderQuote`, `WirePositionSummary`, `WireFixingRecord`, `verifyOrderQuote` with `expectedMinFill`/`maxMinFill` and `valid_until` checks) are strictly application-agnostic. Product-specific adapters such as NCL Bitcoin-backed loans (`quoteSeriesOpen`, `verifySeriesOpenQuote`, restricted to `kind === 0`; `priceSeriesIndicative` sets loan fields to `null` for `kind === 1` puts) layer cleanly on top without coupling the core protocol to any single retail UI or venue.

### How Downstream Protocols Compose Them

- **Inverse or linear perpetual swaps:** Combine `OracleStream` (monotonic DIA-backed fresh mark + `O(1)` cumulative funding index, strict ascending `verifyQuorum2of3` / `canonicalizeQuorum2of3`) + `MarginMath` (uncapped BigNum PnL with sub-cent linear scaling, settlement-unit cumulative funding, maintenance margin, keeper bounty) + `StatePacket` (vault-bound, canonical, monotonic position state in `packet(34)`) + `LinearVault` (for USDT-margined perps) + `CovenantGuards` (`requireCoopAuth` for bilateral updates, `requireAuthorizedReboard` for batch renewals) + `OrderIntent` (limit/RFQ entries and exits). A production perpetual or rolling-futures contract must additionally persist `seq` and `prevEpoch` across transactions (via on-UTXO successor script rolls or a two-stage dispute challenge window), specify complete liquidation payout splits, and run a dedicated funding-index publisher.
- **Synthetic dollars (`1x` delta-neutral Bitcoin vaults):** Combine `OracleStream` (`verifyFreshMark`) + `MarginMath` (`inversePnlSats` at `1x` short + funding) + `SeriesMint` / `SeriesVault` tokenized asset issuance.
- **Linear USD-margined options & prediction markets:** Combine `LinearVault` (USDT-W locked collateral + 2-way split with `660`-sat carrier budget) + `OracleStream` (`verifyDiaPrint` / `verifyQuorum2of3` for any symbol or event digest) + `OrderIntent` (inventory-filled single-order limit/RFQ trades; direct crossing of two funded `OrderIntent` coins or atomic multi-leg spreads requires a dedicated composite matcher covenant because `OrderIntent` pins `activeInputIndex == 0`).

---

## Protocol Mechanics & Security Model

### Native Single-Operator-Key Covenants (`arkd >= 0.9.27`)

- **Zero external emulator sidecar:** Contracts compile with `@arkade-os/compiler@0.2.0` into native `<OPERATOR_KEY:fn>` (`OP⊕f`) and `<OPERATOR_EXIT_DELAY>` leaves, executed directly inside `arkd-signer`.
- **Automatic `OperatorKeyTweak` (`arkadetweak`) attachment:** Both `buildCovenantTx` and `buildReboardProof` compute sibling Arkade Script hashes via `ArkadeProgramScript.operatorKeyTweaks(fn)` and attach them to the PSBT input so `arkd-signer` validates the full contract tree without executing unspent branches.
- **Cross-language Taproot parity:** `packages/contracts/go/golden_parity_test.go` and `packages/sdk/src/sdk.test.ts` assert **byte-for-byte identical P2TR `pkScript` hex** across all 8 native contracts (`OptionVault`, `OptionIntent`, `SeriesGenesisVault`, `SeriesVault`, `SeriesMint`, `SeriesOpenIntent`, `SeriesExitIntent`, and `OrderIntent`) between Go `arkd-signer` (`ark-lib` + `emulator@v0.2.0`) and TypeScript `@arkade-os/derivatives-sdk`.
- **Optional legacy 2-key compatibility:** Every binder accepts `singleOperatorKey: false` + `emulatorKey` when targeting pre-`0.9.27` 2-key emulator deployments, using the exact same compiled `.artifact.json` files.

### Pinned DIA + 2-of-3 Quorum Anti-Equivocation Oracles

- **Dual cryptographic provenance:** Every settlement print carries a pinned DIA Lasernet EIP-712 ECDSA signature (`BTC/USD`, chain `1050`) verified in-script by `DiaCsfs`, paired with BIP-340 Schnorr co-signatures over `sha256("BTCUSD-FIX" || "fix" || le64(expiry) || le64(cents) || le64(time))` inside `[expiry, expiry + 60]`. Even a colluding oracle quorum cannot fabricate an off-market price.
- **Deterministic earliest-print consensus & DIA sample gossip:** Every oracle signs strictly the deterministic earliest DIA Lasernet print inside `[expiry, expiry + 60]` (tie-broken by lowest numeric `nonce`). Followers never blindly co-sign a single peer's fixing choice; instead, peers gossip raw DIA-signed prints via `GET /api/samples?expiry=...`, verify DIA Lasernet's EIP-712 signature locally, and finalize independently so no compromised primary can steer the 2-of-3 quorum inside the 60-second window.
- **Split-view equivocation halt:** Parallel peer fixing inspection still detects conflicting signed peer fixings (`byPrint.size > 1`), refuses to sign, fires `onEquivocationAlert` and `AlertWebhook`, and returns HTTP `409 peer equivocation detected`.
- **Crash-safe, permanent fixing retention:** `OracleStore` runs SQLite WAL with `PRAGMA synchronous = FULL` and `PRIMARY KEY (expiry)` anti-equivocation (`INSERT OR IGNORE`). Raw samples prune after 24 hours; signed fixings are **never** pruned so maturity redemptions and late settlements remain available indefinitely.

### Zero-Trust Series Sealing & Wallet Verifiers

- **Series genesis audit (`verifySeriesGenesis` & `verifySeriesLive`):** Because `SeriesGenesisVault.bind()` cannot hardcode `SeriesMint`'s circular hash, wallets and desks verify the complete genesis lineage: exact 3-group genesis packet (`controlAsset` fresh with no parent controller, `longAsset` and `shortAsset` referencing `ByGroup(0)`), required `placeholderBurnTx` burning `1 -> 0` of both placeholders, exact `laneCount` unique 1-input `bindTxs` covering every distinct genesis lane, and a live indexer snapshot asserting 100% of unspent `controlAsset` units sit strictly at `SeriesMint` (flagging offline audits as `structuralOnly: true`).
- **Borrower-funded carrier sats:** `SeriesOpenIntent.finalize()` requires `locked >= collateral + 330` sats and routes `locked - collateral` straight to the borrower's Long output (`vout 3`), eliminating market-maker dust subsidies on loan opening. On early exit (`cashless` or `usd_repay`), `SeriesExitIntent.finalize()` requires `outputs[0].value >= minBtcOut + tx.input.current.value`, returning 100% of the borrower's carrier sats cleanly.
- **Adversarial quote & swap verification (`series/verify.ts`):**
  - **Case A:** Mandatory caller-provided `expectedPayoutPkScriptHex` (zero fallback to desk response).
  - **Case B:** Rail A Bitcoin payouts checked against caller-verified `walletSpotCents` within a tight tolerance band (default `±200` bps) plus optional pinned `expectedPayoutAmount`.
  - **Case C & M2:** Hard `maxCollateralSats` cap (e.g. preview `+1%`) and optional `minOpeningLtv` floor (requires `walletSpotCents` on both rails; never surfaces desk-supplied LTV).
  - **Case D:** Rail B USD payouts checked against wallet-pinned `expectedUsdAssetId` and exact unit precision (`loanAmountCents * 10^(decimals - 2)`).
  - **Exit-delay pinning (M3):** Both open/exit and `verifyOrderQuote` pin `expectedExitDelay` from `arkd /v1/info` and reject any desk mismatch.
  - **Case E & Mainnet Pinning (P3-1):** `verifySeriesDescriptor` refuses any Bitcoin mainnet series unless all 7 oracle, guardian, and keeper keys (`oraclePk`, `oracleB`, `oracleC`, `backupPkA`, `backupPkB`, `keeperPkA`, `keeperPkB`) are explicitly pinned and match; `assertDeskStartupConfig` enforces pairwise-distinct mainnet keeper keys whenever `seriesEnabled` is active.
  - **Satora VHTLC Binding (`verifySeriesSatoraSwapBinding` + `verifyFilledSatoraPayoutCoin`):** Pre-fill checks funding window, VHTLC refund locktime bounds (`<= 7d`, outlasting intent deadline + 5m and EVM HTLC locktime), and funding coin expiry; post-fill `verifyFilledSatoraPayoutCoin` verifies the indexer-reported expiry of the actual filled VHTLC VTXO before releasing the Satora leg.

### L1 Recovery & Keyless Renewal

- **Bilateral `OptionVault` L1 recovery:** Primary DIA + `oraclePk` -> Tier-1 `+6h` backup DIA (`oracleB` or `oracleC`) -> `+7d` permissionless `refund()` -> L1 cooperative 2-of-2 `unilateral` (`writerPk + holderPk` after `finalExitDelay` ~30h) -> L1 2-of-2 guardian recovery (`recoverWithWriter` / `recoverWithHolder` after `fallbackDelay` ~30d; `backupPk` alone can never spend collateral).
- **Tokenized Series 30-day 2-of-2 L1 emergency sweep:** Both `SeriesVault` and `SeriesMint` enforce `emergencyDelay >= 2,591,744` seconds (~30 days BIP68) and require two distinct guardian keys (`backupPkA + backupPkB`) for L1 emergency sweeps. Because sweeping a `SeriesMint` lane transfers `controlAsset` (issuance authority), wallets MUST re-run `verifySeriesLive` before redemptions and halt if any `controlAsset` leaves `SeriesMint`.
- **Authorized `SeriesRenewalKeeper` with full batch completion & intent-fee guard (P3-2):** Renewals require a signature from one of two independent hot zero-custody keeper keys (`keeperPkA || keeperPkB`, blocking `arkd` script-ban DoS while preserving zero custody via `OP_TUNNEL`). Before registering any intent, `createArkadeRenewalSubmitter` evaluates the Operator's CEL fee schedule (`arkProvider.getInfo().fees.intentFee` via `estimateReboardIntentFee`) and fails closed if the proof underfunds required fees. Because all four `reboard` covenants tunnel `vin k+1 -> vout k` without capping `tx.numInputs`, `buildReboardProof` / `signReboardProof` and `SeriesRenewalKeeper` (`feeProvider`) also support an optional trailing keeper pure-Bitcoin fee VTXO (`ReboardFeeFunding`) with zero contract changes. Each batch retains a fresh `TreeSignerSession.random()` cosigner key through `Batch.join` + `arkade.createArkadeBatchHandler` + authenticated `deleteIntent` cleanup, records success strictly upon confirmed `BatchFinalized` + commitment txid, and fires critical alerts on any conviction or ban error.

---

## Quick-Start Code Examples

### 1. Pricing, Greeks, and Competitive Quote Ranking (`@arkade-os/derivatives-pricing`)

```ts
import {
  optionGreeks,
  priceSeriesIndicative,
  quoteSeriesOpen,
  rankSeriesOpenQuotes,
  seriesGreeks,
} from "@arkade-os/derivatives-pricing";

const nowSec = Math.floor(Date.now() / 1000);
const series = {
  kind: 0 as const, // 0 = Call / NCL, 1 = Inverse Put / Put Spread
  strike1: 2_400_000n, // $24,000 in USD cents
  strike2: 8_000_000n, // $80,000 cap (0n = uncapped)
  expiry: 1_806_048_000n,
};
const env = {
  spotCents: 6_800_000, // $68,000
  vol: 0.58,
  limitVol: 0.54,
  fundingRate: 0.04,
  financingSpreadBps: 75,
  extrinsicSpreadBps: 300,
  nowSec,
};

const indicative = priceSeriesIndicative(series, env);
const openQuote = quoteSeriesOpen({
  series,
  loanAmountCents: 100_000n, // $1,000.00
  payoutRail: "usd",
  usdDecimals: 6,
  env,
});

// Closed-form Greeks (works for kind 0 and kind 1, Long and Short, with skew)
const longRisk = seriesGreeks({
  kind: 0,
  tokenSide: "long",
  qtySats: 4_400_000n,
  spotCents: env.spotCents,
  strike1Cents: Number(series.strike1),
  strike2Cents: Number(series.strike2),
  years: 105 / 365,
  vol: env.vol,
  limitVol: env.limitVol,
});

// Exact-request multi-MM ranking (filters out mismatched seriesId/sizes and expired quotes)
const ranked = rankSeriesOpenQuotes(mmQuotes, {
  seriesId: "a1b2c3d4e5f60708",
  loanAmountCents: 100_000n,
  nowSec,
});
```

### 2. Native Zero-Trust Series Binding, Verification & Open Execution (`@arkade-os/derivatives-sdk`)

```ts
import {
  buildSeriesAtomicOpen,
  submitNativeOffchain,
  verifySeriesDescriptor,
  verifySeriesLive,
  verifySeriesOpenQuote,
} from "@arkade-os/derivatives-sdk";

// 1. Re-derive SeriesVault + SeriesMint locally and verify all 7 mainnet oracle, guardian, and keeper pins
const verifiedSeries = verifySeriesDescriptor({
  wire: deskSeriesJson,
  expectedNetwork: "bitcoin",
  operator: { operatorKey: arkdSignerPubkey, singleOperatorKey: true },
  pins: {
    oraclePkHex,
    oracleBPkHex,
    oracleCPkHex,
    backupPkAHex,
    backupPkBHex,
    keeperPkAHex,
    keeperPkBHex,
  },
});

// 2. Verify genesis sealing + live indexer controlAsset holders before trusting a series
const audit = await verifySeriesLive({
  indexer,
  genesisTxid: verifiedSeries.assetIds.genesisTxid,
  placeholderBurnTxid,
  bindTxids,
  genesisVaultPkScript,
  mintPkScript: verifiedSeries.mintPkScript,
});
if (!audit.ok || audit.structuralOnly) throw new Error(audit.errors.join("; "));

// 3. Zero-trust verify firm open quote (Cases A-E + local APR + borrower-funded carrier)
const verifiedQuote = verifySeriesOpenQuote({
  deskUrl,
  wire: deskFirmQuoteJson,
  series: verifiedSeries,
  expectedLoanAmountCents: 100_000n,
  expectedPayoutRail: "usd",
  expectedPayoutPkScriptHex: userWalletPkScriptHex,
  maxCollateralSats: previewNotionalSats + previewNotionalSats / 100n,
  expectedUsdAssetId: pinnedUsdAssetId,
  expectedUsdDecimals: 6,
  userPkHex,
  operator: { operatorKey: arkdSignerPubkey, singleOperatorKey: true },
  nowSec: Math.floor(Date.now() / 1000),
});

// Borrower funds `verifiedQuote.intentAddress` with `verifiedQuote.requiredFundingSats` (collateral + 330 sats).
// Market maker builds and submits directly to native `arkd >= 0.9.27` (zero external emulator sidecar):
const built = buildSeriesAtomicOpen({
  series: verifiedSeries,
  controlAssetId: verifiedSeries.assetIds.controlAssetId,
  mintLaneCoin,
  openIntent,
  intentCoin,
  mmSpends,
  mmShortPkScript,
  mmPayoutAssetInputs,
  checkpoint,
});
const { txid } = await submitNativeOffchain(built, arkProvider, mmIdentity);
```

### 3. Hardened 3-Oracle Quorum & Authorized Renewal Keeper (`@arkade-os/derivatives-infra`)

```ts
import {
  assertDeskStartupConfig,
  createAlertWebhook,
  createArkadeRenewalSubmitter,
  createOracleService,
  fetchSeriesQuorumFixing,
  SeriesRenewalKeeper,
} from "@arkade-os/derivatives-infra";

const alertWebhook = createAlertWebhook({ url: process.env.ALERT_WEBHOOK_URL, cooldownS: 300 });

// Fail-closed startup guard (enforces pairwise-distinct oracle/guardian/keeper keys + 2 HTTPS backup oracles on mainnet)
assertDeskStartupConfig({
  isMainnet: true,
  seriesEnabled: true,
  fundingRate: 0.04,
  deskPubkey,
  oraclePubkey,
  oracleBPubkey,
  oracleCPubkey,
  backupAPubkey,
  backupBPubkey,
  keeperAPubkey,
  keeperBPubkey,
  backupOracleUrls: ["https://oracle-b.example.com", "https://oracle-c.example.com"],
  voidAfterSeconds: 7 * 86_400,
  collateralMin: 1_000_000n,
  collateralMax: 50_000_000n,
});

// Independent oracle C with verified DIA sample gossip & split-view equivocation halt
const oracleC = await createOracleService({
  dataDir: "/data/oracle-c",
  oracleKey: oracleCPrivKey,
  network: "bitcoin",
  peerOracles: [
    { url: "https://oracle-a.example.com", pubkeyHex: oraclePkHex },
    { url: "https://oracle-b.example.com", pubkeyHex: oracleBPkHex },
  ],
  alertWebhook,
});

// Authorized renewal keeper (1-of-2 hot keeper signer, per-batch TreeSignerSession, <= 16 legs, <= 6h critical alerts)
const keeper = new SeriesRenewalKeeper({
  auth: { kind: "keeper", keeperIdx: 0, signer: keeperAPrivKey },
  batchSize: 4,
  renewalWindowS: 3 * 86_400,
  urgentWindowS: 6 * 3_600,
  network: "bitcoin",
  alertWebhook,
});
const submit = createArkadeRenewalSubmitter({ arkProvider, indexer, network: "bitcoin" });
```

---

## Development, Testing & Verification

### Prerequisites

- **Node.js** `>= 22.12.0` (uses built-in `node:sqlite` and `node:test`)
- **pnpm** `10.x`
- **Go** `>= 1.24` (for executing compiled `.artifact.json` contracts in the native `ark-lib` / `emulator@v0.2.0` VM)

### Commands

```bash
pnpm install              # Install all workspace dependencies
pnpm compile:contracts    # Compile all .ark files (fails on any compiler warning)
pnpm check:contracts      # Verify zero artifact drift against committed JSON and TS
pnpm build                # Build all 4 TypeScript packages
pnpm typecheck            # Run TypeScript typechecks across all 4 packages
pnpm test                 # Run all Node unit & integration suites
pnpm test:vm              # Run uncached Go VM execution & golden parity tests
```

### Verification Coverage

| Suite | Command | What It Proves |
| :--- | :--- | :--- |
| Compiler drift & lint gate | `pnpm check:contracts` | All 8 official artifacts (plus `primitives_harness`) recompile deterministically with 0 errors and 0 warnings. |
| Go VM execution (`arkd-signer`) | `pnpm test:vm` | Bilateral kinds `0..7` at extremes vs `big.Int` (`<= 10^18`), authorized `reboard` rejecting strangers (C1), sub-dust change rejection (L3); Series `kind 0` and `kind 1` atomic open, exit, burn solvency (L2), 2-of-3 quorum redeem, authorized `reboard` + `delete` + canonicalization; all 4 `OrderIntent` rails (`BTC -> BTC` without asset packet, `BTC -> Asset`, `Asset -> BTC`, `$100k` `Asset -> Asset` partial), `remIn >= minFill`, overfunded BTC-in partial, maker `reboard`, and cancel; plus `OracleStream` (DIA-backed monotonic `verifyFundingIndex`), `MarginMath` ($60M institutional liquidation), `StatePacket` (vault binding, `minSeq`, canonical rejection), `LinearVault` (long + short settlement), and `CovenantGuards` (asset-stripping blocked). |
| Cross-language Taproot parity | `pnpm test` + `pnpm test:vm` | Byte-for-byte identical P2TR `pkScript` hex across all 8 native contracts between Go `arkd-signer` and TypeScript `@arkade-os/derivatives-sdk` (`golden_native_pkscripts.json`). |
| Pricing, Greeks & margin math | `pnpm --filter @arkade-os/derivatives-pricing test` | Exact payoff bounds across all bilateral and series kinds, 20,000+ solvency fuzz checks, `kind 1` static replication convergence, central finite-difference Greeks with skew, Deribit surface/forward interpolation, product-neutral `quoteSeriesTrade`, M5 `kind 1` rejection in NCL adapter, M2 quote-ranking spoof rejections, and uncapped BigInt `MarginMath` vectors ($60M inverse & $10M 6-decimal linear). |
| Adversarial SDK, audit & primitives | `pnpm --filter @arkade-os/derivatives-sdk test` | `OperatorKeyTweak` (`arkadetweak`), `cancelCltv` lockTime/sequence, checkpoint & v2 proof `ArkadeTapSighash` signing, C1 & Case E genesis audit rejections, Cases A–D, M2–M6, L2 off-vault token burn, L5 legacy 2-key emulator flow, product-neutral `verifyOrderQuote`, vault-bound canonical `StatePacket`, and all `OrderIntent` builders. |
| Oracle quorum & keeper ops | `pnpm --filter @arkade-os/derivatives-infra test` | Mainnet & series NUMS/keeper startup guards, HTTPS alert deduplication, live 3-oracle earliest-print + DIA gossip convergence defeating rogue primary (H2), split-view equivocation HTTP `409` halt, permanent fixing retention past 30 days (M1), `expectedExpiry` binding (L4), and `SeriesRenewalKeeper` active `TreeSignerSession` + confirmed-finalization gating + conviction alerts (H1). |

### Live `arkd >= 0.9.27` Mutinynet Smoke-Test Gates

Before promoting packages to stable or migrating production desks and wallets, run live Mutinynet verification covering:
- **Core round & policy gates (`G1`–`G14`):** Authorized covenant batch renewal (`SeriesVault`, `SeriesMint` lane with `controlAsset`, `OptionVault`) completing `BatchFinalized` with post-finalization indexer lag reconciliation (`verificationPending`), intent fee checks, `unilateralExitDelay` validation, `arkadetweak` & `ArkadeTapSighash` parity, 4+ input atomic open checkpoints, intent canonicalization, real 3-oracle DIA Lasernet convergence across 20+ expiries (both keys 0 & 1, duplicate `(time, raw)` observation, staggered `peerWaitS`, and >8-day retrieval), live indexer `getVirtualTx` / pagination completeness for `verifySeriesLive`, Bitcoin mainnet bilateral `networkProfile("bitcoin")` smoke check, and an L1 VTXO unroll + 2-of-2 guardian emergency recovery dry-run on signet/Mutinynet.
- **Primitive gates (`P1`–`P9`):** All 12 SDK-built `OrderIntent` combinations (`4 rails × {FoK, partial, chained final}`) + maker `reboard`, `packet(34)` / `packet(33)` acceptance alongside asset packets, `arkd-signer` compute-limit verification (keeper batch sizes capped at `<= 16` legs, safely under the 64-op `OP_INSPECTINTENTMESSAGE` budget), and live DIA verification for any non-Bitcoin symbols.

---

## Compiler Standards & `0.3.0` Roadmap

Contract design incorporates conventions reviewed from [`arkade-os/compiler`](https://github.com/arkade-os/compiler) (`v0.2.0` and `master`), [`arkade-os/skills`](https://github.com/arkade-os/skills), and [`ArkLabsHQ/arkade-taxi`](https://github.com/ArkLabsHQ/arkade-taxi):

- **Zero compiler warnings:** `packages/contracts/scripts/compile.mjs` treats every compiler warning as a hard error; intentional permissionless covenant paths carry explicit `@allow(unsigned-spend-path, "...")` rationales.
- **Strict input-index pinning:** Following `examples/bonds/bond_mint.ark`, `SeriesVault` (`this.activeInputIndex == 0`), `SeriesMint` (`this.activeInputIndex == 0`), and `SeriesOpenIntent` (`this.activeInputIndex == 1`) prevent multi-input output sharing with zero `outputs-shared-across-inputs` lint suppressions.
- **Browser-safe artifact codegen:** Following `arkade-taxi`, `artifacts.generated.ts` strips non-deterministic metadata (`updatedAt`) and avoids `as const` readonly arrays that break `@arkade-os/sdk`'s `programFromArtifact`.
- **Upcoming `@arkade-os/compiler@0.3.0` refactor:** Once `abstract contract` (`is`, `virtual`, `override`) ships on npm in `@arkade-os/compiler@0.3.0`, shared `reboard()`, `emergencySweep`, and `refundToUser()` logic across vaults and intents can be factored into reusable abstract base contracts without changing external ABIs or Taproot outputs.

---

## Downstream Adoption Path

- **Market maker desk (`lending`):** Replace local protocol, pricing, oracle, and keeper modules with imports from `@arkade-os/derivatives-{contracts,pricing,sdk,infra}`. Keep `{ singleOperatorKey: false, emulatorKey }` while legacy 2-key emulator deployments remain live, then switch to native `{ singleOperatorKey: true }` once `arkd >= 0.9.27` native Arkade Script is deployed on Mutinynet and Bitcoin mainnet.
- **Retail wallet (`arkade-wallet`):** Import `@arkade-os/derivatives-contracts`, `@arkade-os/derivatives-pricing`, and `@arkade-os/derivatives-sdk` directly in the Vite bundle (all three are pure browser-safe ESM with zero Node-only dependencies) to eliminate duplicated artifacts and local `ncl.ts` verifier code.
- **Commercial PoC archive (`sovereign`):** Remains frozen as a historical reference; its bilateral payoff models and Black-76 Greeks are superseded by this monorepo.
