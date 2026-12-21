# Tracing an Arkade derivatives spend

Start with [OrderIntent](../packages/contracts/contracts/order_intent.ark). The constructor commits to the payout script, input and output assets, amounts, minimum fill, and deadline. A solver can fill an order by satisfying those conditions. Both refund paths enforce the deadline and return funds to the committed recipient. The user can also sign a unilateral exit after the relative delay.

1. The wallet passes its own request and keys to [verifyOrderQuote](../packages/sdk/src/primitives/order-quote.ts). It compares the venue address and script with a local derivation. Quote verification says nothing about the existence of a funded output.
2. [bindOrderIntent](../packages/sdk/src/primitives/order-intent.ts) binds the artifact through [programs.ts](../packages/sdk/src/programs.ts) using native single-operator-key derivation (`OP⊕f`). Callers holding an `@arkade-os/sdk` `Arkade` client instantiate the same contract via `openDerivativeContract(client, "OrderIntent", args)`.
3. For a partial fill, input 0 spends the order. Output 0 pays the user, output 1 returns the exact remainder to the original script, and output 2 pays the solver. [planOrderPartialFill](../packages/sdk/src/primitives/order-intent.ts) rounds the minimum payment up and returns a pure `CovenantTxPlan`.
4. [composeCovenantTx](../packages/sdk/src/tx-builder.ts) translates any `CovenantTxPlan` directly onto upstream `ArkadeTransactionBuilder` (`client.transaction()`). Callers holding a live `Arkade` client chain `.build()` or `.send()`, while `buildPlannedCovenantTx(plan, opts)` accepts `{ client }`, cached `{ operatorInfo }`, or an offline `{ checkpoint, network }` fallback for sighash signing and tests. The next spend references the actual remainder outpoint through its checkpoint, making completion and refund mutually exclusive.
5. [Contract VM tests](../test/vm/order-intent.test.ts) execute the compiled leaves in `@arkade-os/vm` (`emulator@v0.2.2` WASM). A local build cannot establish that an Operator accepted a transaction or that its outputs appear in the indexer.

## Evidence boundaries

The [signature hashes](../packages/sdk/src/sighash.ts) cover different messages for v3 spends and v2 renewal proofs. The release replay (`pnpm test:signer`) verifies all eight native Taproot trees, sighashes, cooperative close signing, and fee-funded renewal proofs against `arkd v0.9.29`. A successful batch registration still requires batch finalization and indexer reconciliation of the replacement VTXOs.

A [series audit](../packages/sdk/src/series/audit.ts) marked `structuralOnly` checks supplied transactions. Use `verifySeriesLive` with an indexer to check current control-asset holdings. Callers must verify the availability, origin, and freshness of each funding coin separately.

The [registry decoder](../packages/sdk/src/dia.ts) canonicalizes ECDSA signatures at ingestion, while `resolveDiaKey` in the same module requires a low-S signature matching the selected DIA key. The [contract verifier](../packages/contracts/lib/dia_csfs.ark) checks that signed BTC/USD observation and one Schnorr signature on the fixing. `OptionVault` settlement uses the primary oracle or, after the backup delay, one permitted backup. `SeriesVault` redemption checks a second fixing signature from a different oracle, so each redemption needs one DIA signature and two of the three fixing keys.

## Funding, renewal, and recovery

For partial orders, both the fill and the remainder must meet `minFill`. An order smaller than twice that minimum can only fill in full. On a Bitcoin-to-asset fill, excess sats count toward the user's asset carrier. The solver supplies explicit change outputs and the planner checks balance. A refund preserves every asset, including an unexpected deposit. The CLTV path also requires the Operator to observe a mature block time.

A tokenized series starts with a control unit for each mint lane. The [publisher binding](../packages/sdk/src/series/vault-tx.ts) sends each unit to `SeriesMint`. The [genesis checks](../packages/sdk/src/series/audit.ts) require the placeholder burn and distinct lane spends. A live audit trusts indexer completeness and checks the current control holders. It cannot establish Bitcoin reserves against outstanding tokens, guardian availability, or future renewals.

Check [series descriptors](../packages/sdk/src/series/verify.ts) against locally pinned keys (all seven on Bitcoin mainnet) and local Taproot script derivations before funding. At redemption the long and short [payoffs](../packages/pricing/src/payoffs.ts) round down independently. A residual balance below dust needs a carrier top-up (`seriesVaultRemainderTopUpSats`), so reconcile the actual recipient and vault outputs.

Authorized keepers sign v2 renewal proofs (`register` and `delete`) with [signReboardProof](../packages/sdk/src/reboard.ts) and participate in batches using `@arkade-os/sdk`'s `arkade.createArkadeBatchHandler`, `Batch.prime`, and `Batch.join` (see [examples/series-trade/renew.mjs](../examples/series-trade/renew.mjs)).

For self-custody recovery against stock `arkd` and the indexer, the SDK exports permissionless planners for every exit path (`planOrderCancel`, `planSeriesOpenCancel`, `planSeriesExitCancel`, `planSeriesVaultBurn`, and `planSeriesVaultRedeem`), all composed through `composeCovenantTx` or `buildPlannedCovenantTx`. End-user receipt formats and standalone operator/borrower recovery CLIs live in downstream application repositories (such as `lending`).

## Compiled contracts

The [compiler script](../packages/contracts/scripts/compile.mjs) compiles every contract in `packages/contracts/contracts/` via `@arkade-os/sdk/compiler` (`{ singleOperatorKey: true, debug: false }`) against the reusable libraries in `packages/contracts/lib/`, writing each [artifact](../packages/contracts/artifacts) and [contract-manifest.json](../packages/contracts/contract-manifest.json).

| Flow | Entry points in spend order |
| --- | --- |
| Bilateral | [OptionIntent](../packages/contracts/contracts/option_intent.ark) funds [OptionVault](../packages/contracts/contracts/option_vault.ark) for close, settlement, or recovery. |
| Series issuance | [SeriesGenesisVault](../packages/contracts/contracts/series_genesis_vault.ark) binds each control unit to [SeriesMint](../packages/contracts/contracts/series_mint.ark). |
| Series trade | [SeriesOpenIntent](../packages/contracts/contracts/series_open_intent.ark) participates in the mint transaction that funds [SeriesVault](../packages/contracts/contracts/series_vault.ark). [SeriesExitIntent](../packages/contracts/contracts/series_exit_intent.ark) commits the terms of an exit. |
| Asset exchange | [OrderIntent](../packages/contracts/contracts/order_intent.ark) handles full fills, partial fills, refunds, and authorized renewal. |
