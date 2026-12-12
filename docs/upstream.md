# Upstream references

These revisions anchor the examples and compatibility checks. Changes to a compiler, signer or VM require a new comparison with the committed artifacts and Taproot trees.

| Reference | What to compare |
| --- | --- |
| [Compiler option example](https://github.com/arkade-os/compiler/tree/e8a463b13e907c86359873f19dd9a1ebb0b1df5e/examples/option) and [skills](https://github.com/arkade-os/skills/tree/ed36984e707831589b3d2e21fc54e94e0df37ac3/skills) | Follow the separation between funding an intent and settling a vault. This repository builds with compiler 0.2.0 and rejects warnings. |
| [TypeScript SDK](https://github.com/arkade-os/ts-sdk/tree/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/src/arkade) | SDK 0.5.22 reads compiled programs. Compare the native single Operator tree and legacy two-key fixtures, then check renewal authorization and fee inputs. |
| [Spellbook DIA](https://github.com/arkade-os/ts-sdk/blob/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/spellbook/lib/dia.ark) | Compare the EIP-712 message for a supplied symbol and signer. Derivatives also pin the feed, select a key and constrain the observation window and price. SeriesVault requires the DIA signature plus two of three oracle signatures on the same fixing. |
| [Emulator](https://github.com/arkade-os/emulator/tree/fc547a8daba9c1b6f99c8556218d769c2089e337) and [arkd signer](https://github.com/arkade-os/arkd/tree/e271ff2713c4bc40ba304d49e328a35949ce3ee3/pkg/arkd-signer) | Release tests use arkd v0.9.27 and emulator v0.2.0. The v0.2.2 compatibility job runs separately and is advisory. |

Keep TypeScript tests on `node:test` and execute compiled scripts in the Go VM. A future TypeScript wrapper around that VM should accept the same inputs and reproduce the same acceptance, rejection and signature hashes. Keep CLI, WASM and executor experiments outside the packages until a published interface passes those comparisons.

## Integration boundaries

Derivatives owns the paired claims, payoff rounding, fixing policy and wallet limits. A change to a shared component belongs with its upstream maintainer. Reproduce the gap with a small fixture first.

| Capability | Reuse | What stays here |
| --- | --- | --- |
| Compilation and execution | Compiler, emitted artifacts, SDK artifact reader, native signer and the Go VM | Payoff and authorization rules, rejection vectors and frozen Taproot fixtures. Run identical vectors through a released TypeScript VM runner when available. |
| Positions and orders | [Prediction](https://github.com/ArkLabsHQ/arkade-prediction) supplies the two-wallet recovery test pattern. [CoinFlip](https://github.com/ArkLabsHQ/coinflip/blob/master/docs/TOKEN_VAULT.md) demonstrates share accounting. | One long and one short per sat, separate claims at a fixing, matched burns and separate mint lanes. A share of changing pool equity has different economics. |
| Wallet and storage | SDK identities, transactions, checkpoints, indexer, batch registration repository and SQLite adapter | Derive the exact series scripts and amounts from wallet policy. Keep keys and signing in the wallet. |
| Renewal | Prefer [Executor](https://github.com/arkade-os/executor) for compatible templates. Use the SDK batch handler for existing signed proofs. | A frozen series requires an authorized keeper signature on `reboard`. Prove register, delete, positive fees, asset preservation and replacement tracking before switching. |
| Market data | Compare against Spellbook DIA and use the SDK to assemble transactions. | Pin the feed and signer, enforce the sampling window and collect the required signatures over one fixing. A randomness beacon cannot attest to BTC/USD. |

### Open proposals

- [Spellbook #1379](https://github.com/arkade-os/ts-sdk/pull/1379) proposes [renewal tracking](https://github.com/arkade-os/ts-sdk/blob/56a64bcf371798ccdc2ac86436a13b5914966dfc/packages/spellbook/src/renewal.ts). Its template targets a zero-fee `renew` leaf. Its [TokenVault](https://github.com/arkade-os/ts-sdk/blob/56a64bcf371798ccdc2ac86436a13b5914966dfc/packages/spellbook/lib/token_vault.ark) needs compiler 0.3 inheritance. Keep deployed addresses bound to their original artifacts.
- [Connect #1380](https://github.com/arkade-os/ts-sdk/pull/1380) demonstrates wallet approval for an asset-free spend. Series approval also needs asset IDs, quantities, carriers, payout scripts and collateral limits. The [funded test](../CONTRIBUTING.md#funded-mutinynet-test) uses the published SDK wallet for test inputs and local signing identities for the participants. External wallet approval through Connect still needs asset support.
- [SDK templates #1377](https://github.com/arkade-os/ts-sdk/pull/1377) and the [compiler](https://github.com/arkade-os/compiler) are the first places to check before adding tooling. Test any candidate release outside the four packages before updating a pin. [Portable fixtures](../CONTRIBUTING.md#portable-fixtures) cover payment remainders, DIA keys and fee-funded proofs.

Keep the demonstrations as consumers of these components. The repository needs no wallet service, execution daemon, price feed network or exchange of its own.
