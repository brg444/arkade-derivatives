# Upstream references and ownership map

These revisions anchor the contracts, SDK bindings, and compatibility checks. Any change to the compiler, signer, or VM requires a new comparison against the frozen artifacts and Taproot trees.

| Reference | Published / PR | What to compare |
| --- | --- | --- |
| [Compiler](https://github.com/arkade-os/compiler/tree/d35d95e9) & [skills](https://github.com/arkade-os/skills/tree/ed36984e) | Published `0.2.0` | Intent-to-vault separation, deterministic artifact JSON with `updatedAt` stripped, zero-warning compilation. |
| [TypeScript SDK](https://github.com/arkade-os/ts-sdk/tree/1994db4e/packages/sdk/src/arkade) | Published `0.5.22` | `arkade.isCompilerArtifact`, `arkade.programFromArtifact(artifact, { singleOperatorKey })`, `ArkadeProgramScript`, `createArkadeBatchHandler`, `Batch.join`, `Estimator`. |
| [Spellbook DIA](https://github.com/arkade-os/ts-sdk/blob/1994db4e/packages/spellbook/lib/dia.ark) | In `ts-sdk` master | EIP-712 `OracleUpdate` verification for any `(signer, symbol)`. Derivatives keeps frozen `dia_csfs.ark` untouched until a separate contract revision adopts `DIA.verify` + pinned feed selection + 2-of-3 quorum. |
| [Emulator](https://github.com/arkade-os/emulator/tree/fc547a8d) & [arkd signer](https://github.com/arkade-os/arkd/tree/e271ff27/pkg/arkd-signer) | `arkd v0.9.27`, `emulator v0.2.0` | Release signer parity (`pnpm test:signer`) and Go VM execution (`pnpm test:vm`). `emulator@v0.2.2` runs as an advisory job. |
| [Executor](https://github.com/arkade-os/executor/tree/4a83a02c) | Published (`drop emulator` merged) | Non-interactive `collabSpend` and `template/v1` automation (`@strata/executor-wallet` delegates standard renewals directly). |
| [Strata](https://github.com/ArkLabsHQ/strata), [Portcullis](https://github.com/ArkLabsHQ/portcullis), [Prediction](https://github.com/ArkLabsHQ/arkade-prediction), [CoinFlip](https://github.com/ArkLabsHQ/coinflip), [Heroes](https://github.com/Kukks/Arkade-Heroes) | Downstream reference apps | Direct JSON artifact imports, pure economics packages, thin SDK adapters, and `arkade-regtest` / multi-process recovery patterns. |

## Ownership and dependency map

| Component | Classification | Current home | Relationship to upstream stack |
| --- | --- | --- | --- |
| 8 compiled contracts + 6 financial primitives | **Retain** | `packages/contracts/ark/` | Derivatives-specific bilateral payoffs, 1:1 paired Long/Short claims, 4-rail partial-fill `OrderIntent`, inverse/linear margin math, and 64-byte state packets. |
| Artifact loading & codecs | **Adopt** | `packages/contracts/src/index.ts`, `packages/sdk/src/{hex,native,sighash}.ts` | Imports frozen JSON artifacts directly (no generated TS copy); uses `arkade.isCompilerArtifact`, `arkade.programFromArtifact`, `@scure/base` `hex`, `@scure/btc-signer` `RawWitness`/`CompactSize`, and `@noble/hashes` `concatBytes`. |
| Payoffs, Black-76, Greeks, surface, margin, ranking | **Retain** | `packages/pricing/src/` | Pure browser-safe derivatives math with zero Node or SDK dependencies (parallel to Strata's `@strata/economics`). |
| Contract bindings, builders, series audit & verification | **Retain** | `packages/sdk/src/{bilateral,series,primitives}/` | Derivatives-specific Taproot binding, v3 spend builders, live control-holder audit (`verifySeriesLive`), order/series quote verification, and unsigned funding payload checks. |
| Witness-masked `ArkadeTapSighash` & DIA helpers | **Extract** | `packages/sdk/src/{sighash,dia}.ts` | Reusable outside derivatives; candidates for small upstream contributions to `@arkade-os/sdk` (`calcArkadeTapSighash` / `calcArkadeProofSighash`) and `@arkade-os/spellbook` (DIA RPC decode + low-S checks). |
| 2-of-3 canonical BTC/USD fixing oracle | **Retain** | `packages/infra/src/oracle/` | Derivatives-specific anti-equivocation gossip and durable SQLite conflict locks; emits alerts via plain `AlertSink` callback. |
| Authorized fee-funded `reboard` keeper | **Adapt / Defer** | `packages/infra/src/keeper/` | Thin adapter over `@arkade-os/sdk`'s `createArkadeBatchHandler`, `BatchRegistrationRepository`, and `Estimator` until `Executor` / Spellbook `#1379` supports keeper-authorized fee-paying renewals. |
| Go VM test suite (`packages/contracts/go/`) | **Defer** | `packages/contracts/go/` | Canonical Go VM execution today; designed to transition cleanly to Mihael's `@arkade-os/vm` (`ts-sdk#1382`, Go `js/wasm` build of `emulator/pkg/arkade`) once published on npm. |
| Lending-desk startup guards, Satora vendor checks, webhook client, speculative wire API | **Remove** | Removed in consolidation | Belong in downstream applications (`lending`, wallets), not in a product-neutral derivatives library. |

## Open upstream proposals (isolated until published)

- [`ts-sdk#1382` (`@arkade-os/vm`)](https://github.com/arkade-os/ts-sdk/pull/1382) — Go `js/wasm` build of `emulator/pkg/arkade` exposing `execute({ script, stack, tx, inputIndex, prevouts, expiry, assetPacket, leaf })` for TypeScript-native contract testing against the single Go VM truth.
- [`ts-sdk#1381` (`@arkade-os/sdk/template`)](https://github.com/arkade-os/ts-sdk/pull/1381) & [`ts-sdk#1377` (`@arkade-os/cli`)](https://github.com/arkade-os/ts-sdk/pull/1377) — TypeScript `template/v1` spend builder matching Executor byte-for-byte plus `arkade init/build/test/node/deploy/call`. Keep derivatives artifacts and fixtures ready to plug straight into `arkade` once released.
- [`ts-sdk#1380` (`@arkade-os/connect`)](https://github.com/arkade-os/ts-sdk/pull/1380) — External wallet pairing for web apps. Currently covers asset-free payments (`ark_pay`) and single-`CHECKSIG` contract returns (`ark_sign_tx`); `assertConnectSupportsSeriesApproval` fails closed until Connect adds asset-bearing outputs and typed series approvals.
- [`ts-sdk#1379` (`@arkade-os/spellbook`)](https://github.com/arkade-os/ts-sdk/pull/1379) — Adds `Quicknet`, `TokenVault`, `BeaconBatch`, and zero-fee `renew` tracking (inheritance targets compiler `0.3`). Keep deployed addresses bound to their frozen `0.2.0` artifacts.
- [`ts-sdk#1362`](https://github.com/arkade-os/ts-sdk/pull/1362) — Makes `singleOperatorKey` mandatory on `programFromArtifact()`. Derivatives already passes `{ singleOperatorKey }` explicitly.

This repository carries no wallet daemon, execution service, price-feed network, or commercial desk policy of its own.
