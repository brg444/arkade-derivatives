# Tracing an Arkade derivatives spend

Start with [OrderIntent](../packages/contracts/ark/primitives/order_intent.ark). The constructor commits to the payout script, input and output assets, amounts, minimum fill, and deadline. A solver can fill an order by satisfying those conditions. Both refund paths enforce the deadline and return funds to the committed recipient. The user can also sign a unilateral exit after the relative delay.

1. The wallet passes its own request and keys to [verifyOrderQuote](../packages/sdk/src/primitives/order-quote.ts). It compares the venue address and script with a local derivation. Quote verification says nothing about the existence of a funded output.
2. [bindOrderIntent](../packages/sdk/src/primitives/order-intent.ts) binds the artifact through [native.ts](../packages/sdk/src/native.ts) using native single-operator-key derivation (`OP⊕f`). Callers holding an `@arkade-os/sdk` `Arkade` client can instantiate the same contract via `openDerivativeContract(client, "OrderIntent", args)` and spend it with `ArkadeTransactionBuilder`.
3. For a partial fill, input 0 spends the order. Output 0 pays the user, output 1 returns the exact remainder to the original script, and output 2 pays the solver. The builder rounds the minimum payment up. Asset packets identify inputs and outputs by index.
4. [buildCovenantTx](../packages/sdk/src/native.ts) constructs the offchain transaction and its checkpoints offline, matching `ArkadeTransactionBuilder` byte-for-byte. The next spend references the actual remainder outpoint through its checkpoint. Completing the trade and refunding that outpoint are mutually exclusive.
5. [Go VM tests](../packages/contracts/go/order_intent_test.go) execute the compiled leaves. A local build cannot establish that an Operator accepted a transaction or that its outputs appear in the indexer.

## Evidence boundaries

The [signature hashes](../packages/sdk/src/sighash.ts) cover different messages for v3 spends and v2 renewal proofs. The release replay (`pnpm test:signer`) verifies all eight native Taproot trees, sighashes, cooperative close signing, and fee-funded renewal proofs against `arkd v0.9.27`. A successful batch registration still requires batch finalization and indexer reconciliation of the replacement VTXOs.

A [series audit](../packages/sdk/src/series/audit.ts) marked `structuralOnly` checks supplied transactions. Use `verifySeriesLive` with an indexer to check current control-asset holdings. Callers must verify the availability, origin, and freshness of each funding coin separately.

The [registry decoder](../packages/sdk/src/dia.ts) canonicalizes ECDSA signatures at ingestion, while `resolveDiaKey` in the same module requires a low-S signature matching the selected DIA key. The [contract verifier](../packages/contracts/ark/dia_csfs.ark) checks that signed BTC/USD observation and one Schnorr signature on the fixing. `OptionVault` settlement uses the primary oracle or, after the backup delay, one permitted backup. `SeriesVault` redemption checks a second fixing signature from a different oracle, so each redemption needs one DIA signature and two of the three fixing keys.

## Funding and recovery

For partial orders, both the fill and the remainder must meet `minFill`. An order smaller than twice that minimum can only fill in full. On a Bitcoin-to-asset fill, excess sats count toward the user's asset carrier. The solver supplies explicit change outputs and the builder checks balance. A refund preserves every asset, including an unexpected deposit. The CLTV path also requires the Operator to observe a mature block time.

A tokenized series starts with a control unit for each mint lane. The [publisher binding](../packages/sdk/src/series/tx.ts) sends each unit to `SeriesMint`. The [genesis checks](../packages/sdk/src/series/audit.ts) require the placeholder burn and distinct lane spends. A live audit trusts indexer completeness and checks the current control holders. It cannot establish Bitcoin reserves against outstanding tokens, guardian availability, or future renewals.

Check [series descriptors](../packages/sdk/src/series/verify.ts) against locally pinned keys (all seven on Bitcoin mainnet) and local Taproot script derivations before funding. At redemption the long and short [payoffs](../packages/pricing/src/payoffs.ts) round down independently. A residual balance below dust needs a carrier top-up (`seriesVaultRemainderTopUpSats`), so reconcile the actual recipient and vault outputs.

Authorized keepers sign v2 renewal proofs (`register` and `delete`) with [signReboardProof](../packages/sdk/src/native.ts) and participate in batches using `@arkade-os/sdk`'s `arkade.createArkadeBatchHandler`, `Batch.prime`, and `Batch.join` (see [examples/series-trade/renew.mjs](../examples/series-trade/renew.mjs)). Production keeper daemons, oracle HTTP servers, and lending-specific wallet approval policy live in downstream operator repositories (such as `lending`), not in this library.

## Compiled contracts

The [compiler script](../packages/contracts/scripts/compile.mjs) derives each [artifact](../packages/contracts/artifacts) from the source filename, replacing `.ark` with `.artifact.json`.

| Flow | Entry points in spend order |
| --- | --- |
| Bilateral | [OptionIntent](../packages/contracts/ark/option_intent.ark) funds [OptionVault](../packages/contracts/ark/option_vault.ark) for close, settlement, or recovery. |
| Series issuance | [SeriesGenesisVault](../packages/contracts/ark/series_genesis_vault.ark) binds each control unit to [SeriesMint](../packages/contracts/ark/series_mint.ark). |
| Series trade | [SeriesOpenIntent](../packages/contracts/ark/series_open_intent.ark) participates in the mint transaction that funds [SeriesVault](../packages/contracts/ark/series_vault.ark). [SeriesExitIntent](../packages/contracts/ark/series_exit_intent.ark) commits the terms of an exit. |
| Asset exchange | [OrderIntent](../packages/contracts/ark/primitives/order_intent.ark) handles full fills, partial fills, refunds, and authorized renewal. |
