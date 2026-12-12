# What the Operator accepted

On December 12, 2026, an isolated local arkd v0.9.27 deployment ran the following checks using synthetic keys and regtest funds. The code under test included the DIA changes and the first OrderIntent fixes. The live runs preceded the final TypeScript refactors. The final checkout passed the local VM, signer, TypeScript and example suites separately.

| Flow | Observed result | Record |
| --- | --- | --- |
| Renewal | A keeper registered, deleted and registered again. The round finalized. The indexer showed a replacement worth 10,000 sats with a later expiry, and the old coin referenced the commitment. | [Receipt](evidence/live.log) |
| Fee funding | With 1,000 sats per offchain input, local preflight rejected an unfunded proof. Adding a 5,000 sat fee coin covered 2,000 sats and returned 3,000 sats of indexed change. | [Fee receipt](evidence/fee.log) |
| Series opening | Two four-input transactions paid 10,000 sats or 1,000,000 synthetic asset units. Each locked 100,000 sats and issued 100,000 long and 100,000 short units. | [Openings](evidence/open.log) |
| Genesis audit | After opening, the publisher burned the placeholder pair. The indexer supplied both binding lineages and two unspent control units at the mint. The audit returned structuralOnly=false. A wallet should require verified genesis and burn before funding. | [Audit](evidence/audit.log) |
| Redemption | Two public DIA samples fell inside the window. Local oracle services selected 4,743,728 cents. Both lanes paid 49,736 sats to the long recipient and 50,594 sats to the short recipient. | [Long](evidence/redeem.log) and [short](evidence/short.log) |
| OrderIntent | A 100,001 sat input and 660 solver sats produced 330 sats with 80,000 asset units, 60,000 sats at the original script, 40,000 solver sats and 331 sats change. The solver completed the same remainder for 120,000 units. | [Transactions](evidence/order2.log) |
| Recovery | The Operator rejected an order refund when the deadline was ahead of block time even though it had passed locally. A separate mature order returned 100,001 sats and a mature series intent returned 100,330 sats. | [Early refusal](evidence/order.log), [order refund](evidence/order2.log) and [series refund](evidence/refund.log) |

For each series pair, the contract floors paid 49,406 and 50,593 sats before carrier accounting. The long recipient also got 330 sats. The remaining one sat required a 329 sat top-up from the short carrier, leaving 330 sats in the vault. Both sides used the same test wallet. This run establishes neither independent counterparties nor an independent oracle network. All three signing services used the same public input, and the synthetic asset had no dollar backing.

## Reproduction conditions

The setup used [ts-sdk](https://github.com/arkade-os/ts-sdk/tree/1d70dc8be39f08f7efc4feb54801cf2dffd5c106) with regtest submodule `66554d968ecfa6320d23dbda9b46abb1ac8acb2d`. The test used the arkd, wallet and signer images from packages/sdk/.env.regtest with delay, expiry and fee settings from .env.regtest.executor. The SDK rejected the first 1,024 second batch because its minimum was 6,000 seconds. The disposable Operator then used a tree expiry of 8,192 seconds. For this short test only, the opening harness lowered the coin runway to 90 seconds.

The original deployment was removed. The [replay scripts](regtest/run.sh) consolidate the individual runs and have passed syntax checks. The combined launcher has yet to run end to end. It assumes an already initialized, disposable Colima context named `colima-deriv-ci-<digits>`, an arkd container with a funded faucet, a local regtest Operator on port 7070 and zero initial offchain input fees. It changes the test fee schedule temporarily, submits transactions and reads public DIA observations. Keep real credentials and funds out of this environment.

From a built derivatives checkout, set DOCKER_CONTEXT and REGTEST_FAUCET_PASSWORD for that disposable environment and run `bash /path/to/regtest/run.sh`. The replay waits for the next eligible expiry and requires a signed sample inside the call spread with a one sat rounding remainder. The recorded sample explains the historical outputs, which will vary with future prices. The logs also preserve both negative cases.

Live coverage still needed includes fee-funded multi-lane renewals, manual user-authorized order renewal, timeout recovery after interrupted finalization, independent oracle availability, long-duration monitoring and unilateral onchain recovery. The state packet lifecycle remains a separate prerequisite for a stateful vault example.
