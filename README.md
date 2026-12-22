# Arkade Derivatives

Product-neutral Bitcoin financial contracts, pricing mathematics, and independent client-side SDK bindings built on Arkade Script (`pragma arkade ^0.3.0`, native `arkd >= 0.9.27` single-operator-key signing). Writers and holders can lock Bitcoin in bilateral option vaults, issuers can pool Bitcoin to mint 1:1 fungible long and short tokens, and counterparties can settle four-rail atomic swaps with recursive partial fills.

> **Review status:** Deterministic compilation via `@arkade-os/sdk/compiler` (`@arkade-os/compiler@0.3.0`), Vitest unit and `@arkade-os/vm` WASM contract-execution suites, browser-safety checks across all three packages, upstream `ArkadeContract`/`ArkadeTransactionBuilder` composition (`@arkade-os/sdk@0.5.24`), and `arkd v0.9.29` release-signer parity pass in [CI](.github/workflows/ci.yml) on synthetic keys and funds. Human contract review, independent reserve checks, and production recovery drills remain separate gates before mainnet funds.

---

## Five-minute quick start

Use Node `22.21.1` and pnpm `10.33.3` (plus Go `1.27.4` only for the optional `arkd v0.9.29` release-signer replay).

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm test
pnpm example:order-intent
pnpm example:series-vault
```

- **15-minute `OrderIntent` trace:** Run `pnpm example:order-intent`, then read [order_intent.ark](packages/contracts/contracts/order_intent.ark), [programs.ts](packages/sdk/src/programs.ts), [tx-builder.ts](packages/sdk/src/tx-builder.ts), and [order-intent.ts](packages/sdk/src/primitives/order-intent.ts).
- **VM & release-signer parity:** `pnpm test` runs all Vitest unit suites plus `@arkade-os/vm` (`emulator@v0.2.2` WASM) contract execution across all 8 contracts (`pnpm test:vm` runs `test/vm/` alone). Run `pnpm test:signer` to replay all 8 Taproot trees, 35 signed PSBTs, `reboard` proofs, and L1 Tapscript exits against `arkd v0.9.29`.

---

## Packages

All four packages are 100% browser-safe with zero Node daemon, SQLite, or HTTP server dependencies. Application-specific lending desks, oracle HTTP servers, Deribit feeds, keeper services, and standalone operator CLIs live in downstream application repositories (such as `lending`).

| Package | Responsibility | Subpath exports | Start here |
| --- | --- | --- | --- |
| [`@arkade-os/derivatives-contracts`](packages/contracts/README.md) | 4 reusable `.ark` libraries (`files`), 8 frozen contracts + JSON artifacts, [contract-manifest.json](packages/contracts/contract-manifest.json) | `.`, `./lib/*`, `./contracts/*`, `./artifacts/*`, `./manifest.json` | [lib/](packages/contracts/lib), [contracts/](packages/contracts/contracts) |
| [`@arkade-os/derivatives-pricing`](packages/pricing/src/index.ts) | Contract-matching BigInt payoffs, Black-76 pricing, Greeks, vol surface, product-neutral `OrderIntent` quote ranking | `.`, `./constants`, `./kinds`, `./payoffs`, `./black76`, `./greeks`, `./surface`, `./quotes`, `./ranking` | [payoffs.ts](packages/pricing/src/payoffs.ts), [series-pricing.ts](packages/pricing/src/series-pricing.ts) |
| [`@arkade-os/derivatives-sdk`](packages/sdk/src/index.ts) | `ArkadeContract` bindings, `ArkadeTransactionBuilder` composition (`composeCovenantTx`), BIP-322 renewals, DIA & genesis verifiers | `.`, `./programs`, `./tx-builder`, `./reboard`, `./order-intent`, `./bilateral`, `./series`, `./dia`, `./sighash`, `./hex` | [tx-builder.ts](packages/sdk/src/tx-builder.ts), [order-quote.ts](packages/sdk/src/primitives/order-quote.ts) |
| [`@arkade-os/options-pool`](packages/options-pool/README.md) | Asset-free sharded pooled options for both Bitcoin L1 UTXOs (`OptionShard` + `FundingCoin`) and offchain VTXOs (`OptionShardVtxo`) | `.` | [option_shard.ark](packages/options-pool/contracts/option_shard.ark), [option_shard_vtxo.ark](packages/options-pool/contracts/option_shard_vtxo.ark) |

---

## Instruments at a glance

Downstream applications compose these product-neutral primitives into non-callable Bitcoin-backed loans (built on `kind 0` call / capped-call series), structured yield vaults, protective hedges, and atomic RFQ or partial-fill order venues (built on `OrderIntent`).

- **Bilateral options (`OptionIntent` + `OptionVault`):** Eight Bitcoin-settled payoff kinds (`0..7` in [payoffs.ark](packages/contracts/lib/payoffs.ark)), primary and backup DIA + oracle settlement, cooperative `close()` (`packet 33` deadline), void `refund()`, authorized `reboard()`, and 2-of-2 L1 recovery.
- **Tokenized fungible series (`SeriesGenesisVault`, `SeriesMint`, `SeriesVault`, `SeriesOpenIntent`, `SeriesExitIntent`):** 1:1 paired Long and Short tokens for `kind 0` Call / Capped call and `kind 1` Inverse put / Put spread series ([series_payoffs.ark](packages/contracts/lib/series_payoffs.ark)). Matched pairs burn for `1` sat per pair anytime without an oracle; post-maturity redemptions require one pinned DIA print plus a 2-of-3 oracle quorum.
- **Four-rail escrow (`OrderIntent` + `CovenantGuards`):** Atomic `BTC`/`Asset` × `BTC`/`Asset` RFQ and recursive partial-fill escrow up to `10^15` atomic units with exact remainder tunneling (`remIn >= minFill`), maker-authorized `reboard()`, and post-deadline refunds.
- **Asset-free sharded option pools (`@arkade-os/options-pool`: `OptionShard`, `FundingCoin`, `OptionShardVtxo`):** Fungible pooled option shards committing `(longPk, longProgram, shortPk, shortProgram)` in 128-byte Extension packet `32` with no Arkade Asset dependency — supporting `transfer`, atomic `fillSale`, `split`, `merge`, collaborative `burn`, cross-counterparty `netBurn`, and permissionless DIA + 2-of-3 / 3-of-3 fallback settlement on both Bitcoin L1 UTXOs and offchain Arkade VTXOs (with signed `reboard()` batch renewal).

### Example: plan and compose on `ArkadeTransactionBuilder`

```ts
import { bindOrderIntent, planOrderFill, verifyOrderQuote } from "@arkade-os/derivatives-sdk/order-intent";
import { composeCovenantTx } from "@arkade-os/derivatives-sdk/tx-builder";

const order = bindOrderIntent({ operatorKey, userPk, give, want, deadline });
verifyOrderQuote({
  venueUrl, network, wire, expectedInstrumentId, expectedGive: give, expectedWant: want,
  nowSec: Math.floor(Date.now() / 1000),
  minAcceptableWantAmount: want.amount, userPkHex, operator: { operatorKey },
});
const plan = planOrderFill({ order, orderCoin, takerSpends, takerReceivePkScript, takerWantAssetInputs });
const { arkTx, checkpoints } = await composeCovenantTx(client, plan).build();
```

Full runnable examples live in [examples/order-intent/index.mjs](examples/order-intent/index.mjs), [examples/series-vault/index.mjs](examples/series-vault/index.mjs), and [examples/series-trade/trade.mjs](examples/series-trade/trade.mjs).

---

## Security boundaries

| Enforced by Arkade Script | Relies on external actors or offchain checks |
| --- | --- |
| Exact continuation scripts (`OP_TUNNEL`), Bitcoin and asset conservation, floored payoffs, dust remainders, and 1:1 Long/Short accounting. | Honest BTC/USD reporting by DIA Lasernet and independent operation of the three oracle signers. |
| Low-S DIA EIP-712 print in `[expiry, expiry + 60]` paired with 2-of-3 pinned oracle signatures (`SeriesVault`) or primary/backup oracle (`OptionVault`). | Wallets pinning all seven mainnet keys (`3` oracles, `2` guardians, `2` keepers) and checking live indexer completeness before funding. |
| Exact order limit prices, partial-fill minimums, permissionless post-deadline refunds, and 1-of-2 keeper renewal (`reboard`). | Reachable Arkade Operator, signer, and indexer for offchain spends, renewals, and recovery, plus saving public receipts before retrying uncertain sends. |
| Onchain escape timelocks: `unilateral` (`operatorExitDelay`) on intents and `emergencySweep` (`>= 30` days) on pooled vaults and mint lanes. | The two pinned guardians (`backupPkA + backupPkB`) executing L1 emergency sweeps for pooled coins, and offchain reserve reconciliation. |

---

## Verification

| Command | Coverage |
| --- | --- |
| `pnpm check:contracts` | Frozen `codeHash` and artifact digests (`scripts/artifacts.json`), zero-warning `@arkade-os/sdk/compiler` compilation, and `contract-manifest.json` |
| `pnpm build && pnpm lint && pnpm typecheck` | Build (`tsup` for contracts, `tsc` for pricing/sdk), Biome lint (`--error-on-warnings`), and strict type-check |
| `pnpm check:examples` | Type-checks every `.mjs` example against published `@arkade-os/sdk` and workspace types |
| `pnpm check:browser` | Scans all three packages for `node:*` built-ins and imports compiled dist under `--conditions=browser` |
| `pnpm test` | Vitest suite across `contracts`, `pricing`, `sdk`, example helpers, and `@arkade-os/vm` contract execution (`test/vm/`) |
| `pnpm test:vm` | `@arkade-os/vm` (`emulator@v0.2.2` WASM) contract execution suite across all 8 compiled contracts (`test/vm/`) |
| `pnpm example:order-intent` / `pnpm example:series-vault` | Offline end-to-end `ArkadeTransactionBuilder` and genesis-audit walkthroughs |
| `pnpm test:signer` | Replays all 8 native Taproot trees, 35 signed PSBTs, `reboard` canonicalization checks, and L1 Tapscript exits against pinned `arkd v0.9.29` |

---

## Further documentation

- [docs/architecture.md](docs/architecture.md) — Spend trace, evidence boundaries, funding, recovery builders, and contract map
- [docs/upstream.md](docs/upstream.md) — Pinned upstream revisions, ownership map, and deferred Spellbook / compiler `0.3` / `@arkade-os/vm` upgrade triggers
- [docs/arkade-options-comparison.md](docs/arkade-options-comparison.md) — Contract-level comparison against `ArkLabsHQ/arkade-options` (`^0.1.0` vs `^0.3.0`)
- [packages/contracts/README.md](packages/contracts/README.md) — Coin model, flow diagrams, and leaf-by-leaf spend tables
- [CONTRIBUTING.md](CONTRIBUTING.md) — Toolchain setup, focused checks, regtest, and Mutinynet runs
- [AGENTS.md](AGENTS.md) — Working rules for contributors and automated agents
