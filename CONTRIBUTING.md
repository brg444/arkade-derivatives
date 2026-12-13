# Contributing

Use Node 22.21.1, pnpm 10.33.3 and Go 1.27.4. From the repository root, run the following checks in order.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check:contracts
pnpm build
pnpm typecheck
pnpm check:browser
pnpm test
pnpm example:order-intent
pnpm example:series-vault
pnpm test:vm
pnpm test:signer
test -z "$(git status --porcelain)"
```

Build before running the browser check, examples, tests or signer replay because they use emitted JavaScript in dist. Run the final status check in a clean checkout. The infra tests open local loopback ports. The browser check scans production imports and loads both compiled entry points under browser conditions in Node.

The compiler rejects warnings and compares eight artifacts, the VM harness and the generated TypeScript module. The frozen digests in scripts/artifacts.json also catch coordinated changes to source and output. Keep the original address and leaf commitments in scripts/arkd/trees.json intact.

The VM suite executes compiled leaves. The signer suite checks native and legacy trees and sighashes against the pinned arkd v0.9.27 release. The release signer co-signs the native OptionVault.close checkpoint and verifies renewal proofs. The separate Go VM suite checks DIA settlement and asset redemption. The [signer script](scripts/arkd/test.sh) fetches the release from GitHub and runs Go tests with `-mod=readonly` in a temporary directory. To use a local clone containing the pinned commit, set `ARKD_REPO` to its absolute path. A cold Go cache still requires network access. Test live Operator flows separately.

Run `bash scripts/test-emulator-next.sh` to try emulator v0.2.2 in a disposable module. This check is advisory.

In a pull request, name the behavior under review, link the corresponding tests, and describe any remaining limitations. Submit correctness changes separately from code movement.

For a focused review, run `pnpm example:order-intent`, then `node --test packages/sdk/dist/primitives/order-intent.test.js` and `(cd packages/contracts/go && go test -mod=readonly -count=1 -run TestPrimitivesOrderIntentNativeVM)`. Run `pnpm example:series-vault` to check a publisher signature and see why the wallet still needs live evidence.

After the build, these focused checks follow the two settlement paths through the SDK and VM. The complete VM suite also covers shared primitives and Taproot parity.

```sh
node --test packages/sdk/dist/{dia,native}.test.js
(cd packages/contracts/go && go test -mod=readonly -count=1 -run '^TestBilateralOptionIntentAndVaultNativeArkd$')
node --test packages/sdk/dist/{series-genesis,series-transactions,series-verification}.test.js
(cd packages/contracts/go && go test -mod=readonly -count=1 -run '^TestSeriesAtomicOpen')
```

## Two-wallet regtest

After building, use a fresh Colima profile with Docker Compose and unused local ports. The [launcher](scripts/regtest/run.sh) fetches the same [arkade-regtest revision](https://github.com/ArkLabsHQ/arkade-regtest/tree/66554d968ecfa6320d23dbda9b46abb1ac8acb2d) as the pinned SDK. It starts the upstream stack with the [v0.9.27 images](scripts/regtest/arkd.env). Keep this disposable environment isolated from real wallets.

```sh
profile=deriv-ci-$(date +%s)
colima start --profile "$profile" --cpu 4 --memory 5 --disk 32 --activate=false
DOCKER_CONTEXT="colima-$profile" pnpm test:regtest
```

[The example](examples/series-trade/trade.mjs) uses two independent signing identities in one process. It checks the placeholder burn and current control holder before funding. It opens a position with a renewed mint lane, renews the vault, fills an order and burns 100,000 pairs. It renews the remaining control carrier and checks the sole holder. The example reopens the SDK database before verifying each renewal and uses ephemeral keys. The burn releases 100,660 sats including two 330 sat carriers. The local profile uses zero fees, an 8,192 second batch expiry and a one-hour minimum runway for this exercise. Separate tests cover positive fees and oracle settlement.

To rerun, use the same `DOCKER_CONTEXT` command. To remove only this disposable VM and its data after inspection, run `colima delete --profile "$profile"` and confirm the profile name.

## Funded Mutinynet test

Use a dedicated Mutinynet test key with no other activity. Run the read-only `pnpm example:mutinynet` for a model quote with live DIA data. The command below spends test coins using fixed terms. Keep the file containing one 32-byte hex key and the new run directory outside the checkout.

```sh
MUTINYNET_TEST_KEY_FILE="$HOME/.config/derivatives/mutinynet-test.key" \
MUTINYNET_RUN_DIR="$HOME/mutinynet-trade-$(date +%s)" \
pnpm test:mutinynet
```

The published SDK wallet selects up to eight pure Bitcoin test VTXOs, smallest first, with more than 24 hours and ten minutes remaining and at most three days to expiry. The [funding example](examples/series-trade/funding.mjs) caps inputs at 20,000 sats. It needs 13,962 sats plus either zero change or at least 330 sats. It stops if that selection fails or the pinned Operator settings change. The tested renewal incurs zero fees under the current conditional schedule.

The run opens 10,000 units on each side, renews the vault, reopens SQLite, fills the order and burns the matched pair. After returning the Bitcoin, it renews the mint lane and verifies that the sole holder still has one control unit and a later expiry. The two signing identities share one process. The test checks that 13,632 sats return to the source wallet, with 330 sats remaining on the control asset’s mint lane. The public Operator did not advertise a version during the test. This exercise leaves oracle settlement at maturity, paid renewal and external wallet approval untested.

If the process stops, preserve the run directory and original test key. The salt identifies the derived keys, the log records transaction IDs and deadlines, and the database holds signed registration proofs. Inspect the original outputs and [reconcile any renewal](docs/architecture.md#renewal-after-a-restart) before spending again. A new run creates a separate issuance. There is no automatic refund or replay after interruption.

## Portable fixtures

Run `node scripts/export-fixtures.mjs` after the build. The printed temporary directory contains three independent inputs for upstream review.

| File | Check |
| --- | --- |
| `order-remainder.json` | Both continuation checkpoints spend output 1 of the same partial fill. The refund preserves the 60,000 sat remainder and deadline. |
| `dia-signers.json` | Both published observations reproduce the signing digest. The alternate high-S signature fails strict verification. |
| `fee-renewal.json` | Register and delete use distinct proof messages with a 1,000 sat fee. Compare messages and signature hashes. Fresh witnesses can change the serialized transactions. |
