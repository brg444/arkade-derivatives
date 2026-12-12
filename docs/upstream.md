# Upstream references

These revisions anchor the examples and compatibility checks. Changes to a compiler, signer or VM require a new comparison with the committed artifacts and Taproot trees.

| Reference | What to compare |
| --- | --- |
| [Compiler option example](https://github.com/arkade-os/compiler/tree/e8a463b13e907c86359873f19dd9a1ebb0b1df5e/examples/option) and [skills](https://github.com/arkade-os/skills/tree/ed36984e707831589b3d2e21fc54e94e0df37ac3/skills) | Follow the separation between funding an intent and settling a vault. This repository builds with compiler 0.2.0 and rejects warnings. |
| [TypeScript SDK](https://github.com/arkade-os/ts-sdk/tree/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/src/arkade) | SDK 0.5.22 reads compiled programs. Compare the native single Operator tree and legacy two-key fixtures, then check renewal authorization and fee inputs. |
| [Spellbook DIA](https://github.com/arkade-os/ts-sdk/blob/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/spellbook/lib/dia.ark) | Compare the EIP-712 message for a supplied symbol and signer. Derivatives also pin the feed, select a key and constrain the observation window and price. SeriesVault requires the DIA signature plus two of three oracle signatures on the same fixing. |
| [Emulator](https://github.com/arkade-os/emulator/tree/fc547a8daba9c1b6f99c8556218d769c2089e337) and [arkd signer](https://github.com/arkade-os/arkd/tree/e271ff2713c4bc40ba304d49e328a35949ce3ee3/pkg/arkd-signer) | Release tests use arkd v0.9.27 and emulator v0.2.0. The v0.2.2 compatibility job runs separately and is advisory. |

Keep TypeScript tests on `node:test` and execute compiled scripts in the Go VM. A future TypeScript wrapper around that VM should accept the same inputs and reproduce the same acceptance, rejection and signature hashes. Keep CLI, WASM and executor experiments outside the packages until a published interface passes those comparisons.
