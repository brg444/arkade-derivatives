# Maintainer review decisions

The inventory covers handwritten code and tests. It records a proposed action for each file. The highest priority is an independently reproducible spend, followed by smaller changes that remove duplicate decisions. No public exports are scheduled for removal.

| Reference | Evidence | Decision |
| --- | --- | --- |
| [Compiler](https://github.com/arkade-os/compiler/tree/e8a463b13e907c86359873f19dd9a1ebb0b1df5e/examples/option) and [skills](https://github.com/arkade-os/skills/tree/ed36984e707831589b3d2e21fc54e94e0df37ac3/skills) | Option examples separate intent funding and vault settlement. Skills still mention older compiler defaults. | Keep the 0.2.0 compiler, committed artifacts and explicit operator mode. Record output indices and spend authorization before moving code. |
| [TypeScript SDK](https://github.com/arkade-os/ts-sdk/tree/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/src/arkade) | The artifact reader accepts singleOperatorKey. Upstream renewal has its own inputs and submission flow. | Keep programFromArtifact and the existing proof adapter until authorization, fee funding and indexer reconciliation agree. Retain node:test. |
| [Spellbook](https://github.com/arkade-os/ts-sdk/tree/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/spellbook) | DIA verifies a supplied signer and symbol. The derivatives contracts also enforce signer selection, BTC/USD, price bounds, timing and quorum policy. | Compare in isolation. Replacing the local library would require a new artifact review. |
| [Emulator](https://github.com/arkade-os/emulator/tree/fc547a8daba9c1b6f99c8556218d769c2089e337) and [arkd](https://github.com/arkade-os/arkd/tree/e271ff2713c4bc40ba304d49e328a35949ce3ee3/pkg/arkd-signer) | The release uses local ark-lib and emulator 0.2.0. Upstream has moved to 0.2.2. | Keep the release signer and forward VM results separate. Maintain Go as the VM until a published wrapper matches the fixture results. |

## Decisions after the independent reviews

1. Preserve already valid order addresses. Reject underfunding and invalid asset amounts, indices and change in a dedicated correctness change. Derive a safer omitted minimum only where previous defaults threw. A partial fill needs enough for both its fill and the remainder.
2. Trace an OrderIntent through the builder and VM before splitting tests. Verify cancellation locktime and input sequences on the transaction and checkpoint. Keep the four existing VM paths and exercise each pair in SDK tests.
3. Preserve funding truncation before linear scaling. The contract specifies that order and the baseline VM comparison passed all 1,188 cases. Include negative deltas and both maintenance boundaries on replay.
4. Consolidate shared funding and asset accounting after the correctness tests. Separate service persistence, peer agreement and renewal reconciliation tests. Retain unclear exports because a local search cannot establish usage across downstream apps.
5. Keep experiments with compiler changes, CLI templates, executor and WASM outside published source. Wait for evidence of a complete transition lifecycle before presenting stateful vaults as an example.

Gemini initially flagged possible cancellation and funding mismatches. The SDK tests explicitly assert the transaction and checkpoint fields, and the VM tests confirm the arithmetic. The order input and asset accounting gaps were confirmed in source. The second pass supported sequencing subject to a spend trace and boundary tests.
