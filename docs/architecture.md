# Tracing an Arkade derivatives spend

Start with [OrderIntent](../packages/contracts/ark/primitives/order_intent.ark). The constructor commits to the payout script, input and output assets, amounts, minimum fill and deadline. A solver can fill an order by satisfying those conditions. Both refund paths enforce the deadline and return funds to the committed recipient. The user can also sign a unilateral exit after the relative delay.

1. The wallet passes its own request and keys to [verifyOrderQuote](../packages/sdk/src/api/index.ts). It compares the venue address and script with a local derivation. Quote verification says nothing about the existence of a funded output.
2. [bindOrderIntent](../packages/sdk/src/primitives/order-intent.ts) binds the artifact through [native.ts](../packages/sdk/src/native.ts). The default uses the Operator key. Legacy fixtures also supply an emulator key. Switching modes changes the address.
3. For a partial fill, input 0 spends the order. Output 0 pays the user, output 1 returns the exact remainder to the original script, and output 2 pays the solver. The builder rounds the minimum payment up. Asset packets identify inputs and outputs by index.
4. [buildCovenantTx](../packages/sdk/src/native.ts) constructs the offchain transaction and its checkpoints. The next spend references the actual remainder outpoint through its checkpoint. Completing the trade and refunding that outpoint are mutually exclusive.
5. [VM tests](../packages/contracts/go/primitives_test.go) execute the compiled leaves. A local build cannot establish that an Operator accepted a transaction or that its outputs appear in the indexer.

## Evidence boundaries

The [signature hashes](../packages/sdk/src/sighash.ts) cover different messages for spends and renewal proofs. The release replay checks native and legacy derivations and hashes, then exercises native cooperative close and renewal signing. A successful registration still requires batch finalization and reconciliation of the replacement VTXOs.

A [series audit](../packages/sdk/src/series/audit.ts) marked `structuralOnly` checks supplied transactions. Use `verifySeriesLive` with an indexer to check current holdings. Callers must verify the availability, origin and freshness of each funding coin.

The [registry decoder](../packages/sdk/src/dia.ts) canonicalizes ECDSA signatures at ingestion. The [builder check](../packages/sdk/src/resolve-dia-key.ts) requires a low-S signature matching the selected DIA key. The [contract verifier](../packages/contracts/ark/dia_csfs.ark) checks that signed BTC/USD observation and one Schnorr signature on the fixing. OptionVault settlement uses the primary oracle or, after the backup delay, one permitted backup. SeriesVault redemption also checks a second fixing signature from a different oracle, so each redemption needs one DIA signature and two of the three fixing keys.

The [oracle service](../packages/infra/src/oracle/service.ts) signs a fixing after the sampling window closes, and a stored fixing prevents a replacement signature for its expiry. A split between two verified peers blocks signing across restarts. A single peer cannot choose the local fixing.

## Funding and recovery

For partial orders, both the fill and the remainder must meet `minFill`. An order smaller than twice that minimum can only fill in full. On a Bitcoin to asset fill, excess sats count toward the user's asset carrier. The solver supplies explicit change outputs and the builder checks balance. A refund preserves every asset, including an unexpected deposit. The CLTV path also needs the Operator to observe a mature block time.

A tokenized series starts with a control unit for each mint lane. The [publisher binding](../packages/sdk/src/series/tx.ts) sends each unit to SeriesMint. The [genesis checks](../packages/sdk/src/series/audit.ts) require the placeholder burn and distinct lane spends. A live audit trusts indexer completeness and checks the current control holders. It cannot establish Bitcoin reserves against outstanding tokens, guardian availability or future renewals.

Check [wallet policy](../packages/sdk/src/series/verify.ts) against locally pinned keys, payout scripts, asset identifiers, units and timing before funding. The generic trade path prices calls and inverse puts, while the [loan adapter](../packages/pricing/src/series-pricing.ts) only accepts call series. At redemption the long and short [payoffs](../packages/pricing/src/payoffs.ts) round down independently. A residual balance below dust needs a carrier top-up, so reconcile the actual recipient and vault outputs.

The [keeper](../packages/infra/src/keeper/renewal.ts) registers signed proofs, joins a batch and can cancel a waiting registration before batch selection. A finalized commitment with missing indexer evidence needs reconciliation. Never register the spent coins again. Test the Operator fee schedule, batch expiry, cancellation and recovery on a disposable network before relying on any of these paths.

## Compiled contracts

The [compiler script](../packages/contracts/scripts/compile.mjs) derives each [artifact](../packages/contracts/artifacts) from the source filename, replacing `.ark` with `.artifact.json`. The Go harness is a separate test program.

| Flow | Entry points in spend order |
| --- | --- |
| Bilateral | [OptionIntent](../packages/contracts/ark/option_intent.ark) funds [OptionVault](../packages/contracts/ark/option_vault.ark) for close, settlement or recovery. |
| Series issuance | [SeriesGenesisVault](../packages/contracts/ark/series_genesis_vault.ark) binds each control unit to [SeriesMint](../packages/contracts/ark/series_mint.ark). |
| Series trade | [SeriesOpenIntent](../packages/contracts/ark/series_open_intent.ark) participates in the mint transaction that funds [SeriesVault](../packages/contracts/ark/series_vault.ark). [SeriesExitIntent](../packages/contracts/ark/series_exit_intent.ark) commits the terms of an exit. |
| Asset exchange | [OrderIntent](../packages/contracts/ark/primitives/order_intent.ark) handles full fills, partial fills, refunds and authorized renewal. |

## Renewal after a restart

Give [createArkadeRenewalSubmitter](../packages/infra/src/keeper/renewal.ts) a dedicated SDK `BatchRegistrationRepository` for each network and Operator. Use a persistent backend with one writer and protect its signed proofs like wallet data. Without this option the keeper only retains status in memory.

The submitter saves the signed registration and deletion proofs before contacting the Operator. The SDK owns the storage schema, input locks and batch handler. After the SDK checks membership and expiry, the keeper records the selected round before forwarding confirmation to the Operator. Losing the reply leaves the inputs reserved. A failure from a different round cannot release them. The keeper counts finalized legs in `renewed` and reports the subset awaiting evidence in `verificationPending`. Near expiry, the keeper emits `renewal_verification_pending` for unresolved finalized legs it still sees. A finalized batch alone cannot establish the new spendable balance.

After stopping the old writer, use the SDK’s `collectBatchRegistrations` and pass each outstanding proof ID to [recoverSeriesRenewal](../packages/infra/src/keeper/reconciliation.ts). It reads the original inputs from the indexer, checks the signed outputs and matches the replacement VTXOs against the commitment, script, value, assets and later expiry. It never signs or registers another proof.

- A verified receipt identifies the replacements. An output already spent, swept or unrolled appears in `historicalOutpoints` and must stay out of available inventory. Check the current status of `verifiedNewOutpoints` before spending.
- An absent receipt or pending verification leaves inventory unresolved. Retry observation. A missing indexer row does not release a lock. Recovery checks one renewal at a time. Trace later movements separately.
- To abandon a waiting registration, use [cancelPendingSeriesRenewal](../packages/infra/src/keeper/registration.ts) with the original Operator. A successful deletion releases the reservation. Once selected, the keeper waits for a matching batch failure or evidence of settlement. If the Operator loses the registration or a failure event never arrives, recovery can remain blocked. Investigate the original proof with the Operator before reusing any inputs.

The [recovery tests](../packages/infra/src/renewal-receipts.test.ts) simulate a lost response, delayed indexing and ambiguous replacements. The [funded example](../examples/series-trade/renew.mjs) reopens the database between finalization and observation. An interrupted signing session still requires independent Operator evidence.
