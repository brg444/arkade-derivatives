# Arkade derivatives review plan

The first maintainer should be able to trace a spend from a quote to a specific contract leaf, see the outputs and failure cases, and tell what the Operator has accepted. Preserve existing economic behavior when the evidence for a change is inconclusive.

1. Add CI, contributor guidance, browser checks, immutable artifact and Taproot fixtures, and release signer replay. Correct DIA verification in a separate change. Require low-S signatures throughout, canonicalize only on registry decode and reject any mismatch between the verified signer and the requested witness index.
2. Compare the handwritten source with compiler examples and skills, the TypeScript SDK, Spellbook and the pinned emulator and arkd release. Rank changes by how much they reduce the effort of reviewing a real spend.
3. Use OrderIntent for the first complete example. Verify a quote, spend the actual partial fill remainder in two alternative branches, split focused tests and prepare a 15 minute maintainer review.
4. Consolidate contract specifications and pricing first. Compare the integer results with VM execution. Then simplify the SDK, oracle and keeper code and name tests after behavior. Keep exports unless an isolated change before 0.2.0 can demonstrate that removal is safe for all downstream consumers.
5. Test live arkd v0.9.27 in an isolated regtest environment. Track authorization, fee funding, cancellation and registration, indexer reconciliation, multi-input asset opening, redemption and recovery individually. Keep upstream experiments separate and prepare three small candidate fixtures.
6. Provide a series vault example, short repository entry points and a fresh maintainer walkthrough. Defer the stateful vault example until packet 34 continuity, transition, renewal and stale-state rejection have all been exercised together.

Gemini 4 Neon with xhigh reasoning reviews steps 1, 2, 3 and 6 twice. Each first pass receives scoped evidence without the implementation assessment. Each second pass challenges the assessment and any proposed fixes. Use source and reproducible tests to settle disagreements, with one focused pass for mechanical changes. Never substitute another model or treat a model review as a human audit.
