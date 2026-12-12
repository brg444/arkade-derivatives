# Arkade derivatives maintainer review

Start with the [15 minute OrderIntent walkthrough](order-intent.md). The first review covers a Bitcoin to asset fill and two alternative spends of the remainder. Which parts would make a useful upstream TypeScript fixture for the Go VM?

The [implementation](https://github.com/brg444/arkade-derivatives/tree/e937232a1760b15572cf73542e980cb66d8fe3dc) starts at `90bbf11` and ends at `e937232`. Inspect the [changes](https://github.com/brg444/arkade-derivatives/compare/90bbf11...e937232) alongside the [six-step plan](plan.md), [maintainability decisions](backlog.md), [initial inventory](inventory.tsv) and [live observations](Regtest.md). The [review records](reviews) contain the scoped prompts and responses.

## What changed

| Step | Evidence and decision |
| --- | --- |
| 1. Baseline and DIA | CI freezes eight artifacts, the test harness, generated module and Taproot fixtures. Browser checks scan production imports and exercise compiled entry points. Only registry decoding converts high-S signatures. The verifier and builders reject invalid signatures, unknown keys and an explicit key that disagrees with the signature. Oracle conflict records survive restart. |
| 2. Upstream study | Keep native SDK bindings, node:test and one Go VM. The local spend trace came before consolidation. No public exports were removed, so downstream apps need no migration for removed names. |
| 3. OrderIntent | The builder checks balances, asset inputs, payment and change. The verifier requires a firm quote, decimal strings and an explicit timestamp deadline. Both completion and refund reference the real partial remainder. Existing valid default bindings retain their address. |
| 4. Consolidation | Shared the unrounded series fraction, order accounting and oracle sample selection. Separated post-finalization reconciliation from submission. The three original test files contained 305 assertion calls, all retained by count across the behavior suites. |
| 5. Operator and experiments | On isolated regtest, observed renewal finalization, fee change, two series openings, live control holders, both redemption sides, a partial trade, completion and deadline refunds. The live results exposed a short redemption test that spent too much Bitcoin. The corrected Go fixture funds the top-up from the carrier and checks conservation. |
| 6. Review entry points | Both examples report their offline limits. The contract map links eight programs and the guide distinguishes the DIA observation from the one or two signatures required on a fixing. |

## Independent cross-checks

Each pair used Gemini 4 Neon with xhigh reasoning and read-only, scoped files. The first successful pass of each pair received no implementation assessment. The second challenged the findings and changes in the same conversation. The last pair started in a fresh conversation. The reviewers did not run tests. The response files preserve external reviewer text with temporary file links shortened. An incomplete initial Step 1 session was excluded.

| Gate | First pass | Challenge and disposition |
| --- | --- | --- |
| CI and DIA | [Hold](reviews/1r.txt) on ingress, signing coverage, persistence and missing evidence. | [Pilot approved](reviews/1b.txt). Recorded registry logs confirmed the existing event offset. Added malformed-response handling, durable conflict checks, builder tests and read-only release replay. Live series redemptions subsequently exercised DIA with two inputs. |
| Upstream and backlog | [Hold](reviews/2a.txt) on order funding, accounting and missing context. | [Conditional go](reviews/2b.txt). Added the spend trace, minimum fill coverage and cancellation assertions before splitting the suites. VM comparisons preserved the existing funding division order. |
| OrderIntent | [Hold](reviews/3a.txt) on excess sats, malformed quotes and refunds. | [Ready for inspection](reviews/3b.txt). Fixed quote and output checks, including timestamp bounds for direct bindings. Kept the script's carrier minimum and exact return of unexpected deposits. Confirmed one excess sat with explicit solver change on regtest. |
| Maintainer handoff | [Hold](reviews/6a.txt) on offline wording, navigation and reproducibility. | [Conditional pass](reviews/6b.txt) for a short review. The reviewer withheld broader approval. The final docs now link the registry path, distinguish signature requirements and include focused settlement checks. The full local results below are separate evidence. |

## Verification and limits

A clean local checkout passed frozen installation, artifact compilation, build, type checking, browser checks, 56 TypeScript tests, both examples, 10 top-level VM tests, the v0.9.27 signer replay and the advisory v0.2.2 emulator run. The signer replay compared 16 Taproot trees, 74 leaves, 54 signed PSBTs and 294 sighashes. The [check summary](evidence/checks.txt) covers a local run with a pinned arkd archive. The [GitHub Actions run](https://github.com/brg444/arkade-derivatives/actions/runs/48981390483) records hosted results for this revision.

The isolated [math comparison](experiments/math.sh) matched 352 bilateral cases, 176 series pairs and 660 margin cases. The [Spellbook experiment](experiments/compare-spellbook.sh) passed the bilateral VM cases with both DIA signers but changed the contract hash. Keep the existing bytecode. Run the scripts from a built checkout and pass the pinned ts-sdk packages/spellbook/lib/dia.ark path to the latter.

Three small candidates for a future upstream test suite cover [the partial remainder](fixtures/order-remainder.json), [DIA signatures](fixtures/dia-signers.json) and [fee-funded registration and deletion](fixtures/fee-renewal.json). The first contains unsigned transactions and checkpoints, the second contains accepted and rejected signature forms, and the third contains native proofs with a 1,000 sat fee coin consumed in full.

Before any deployment, obtain human review of contract economics and recovery, verify custody and reserves independently, and test multiple operators and failure conditions. Operational follow-up includes peer response bounds, sample filtering before page limits, post-finalization conflict monitoring, quorum liveness and the outstanding [live cases](Regtest.md). A complete stateful renewal and transition test remains open. No stateful vault example or draft upstream dependency shipped.
