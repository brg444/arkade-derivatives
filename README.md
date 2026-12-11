# `arkade-derivatives`

Canonical foundational monorepo for Bitcoin-settled options and tokenized fungible derivative series on Arkade (`arkd >= 0.9.27`, native single-operator-key Arkade Script `pragma arkade ^0.2.0`).

This workspace unifies the contracts, pricing math, zero-trust SDK verifiers, and hardened oracle/keeper infrastructure that previously lived in separate product repositories (`sovereign`, `lending`, and `arkade-wallet`) into four versioned, independently consumable TypeScript packages backed by a Go VM parity suite.

---

## Packages

| Package | Runtime | Responsibilities |
| :--- | :--- | :--- |
| [`@arkade-os/derivatives-contracts`](./packages/contracts) | Contracts + Artifacts + Go VM | Ten native `pragma arkade ^0.2.0` `.ark` sources, deterministic zero-warning artifact compiler (`scripts/compile.mjs`), slim browser-safe `artifacts.generated.ts`, Go `arkd-signer` VM test suite, and golden native Taproot script vectors. See [packages/contracts/README.md](./packages/contracts/README.md). |
| [`@arkade-os/derivatives-pricing`](./packages/pricing) | Pure TS (Browser + Node, zero IO) | Exact BigInt payoff parity for Bilateral kinds `0..7` and Tokenized Series kinds `0..1`, Black-76 inverse pricing (including exact static replication for capped calls and bounded inverse put spreads), closed-form USD and coin-settled Greeks with skew support, Deribit IV surface & forward curve math, series open/exit quoting, and exact-request multi-MM quote ranking. |
| [`@arkade-os/derivatives-sdk`](./packages/sdk) | Pure TS (Browser + Node, `@arkade-os/sdk@0.5.22`) | Native `singleOperatorKey: true` (`OP⊕f`) contract compilation (with optional `singleOperatorKey: false` fallback), `OperatorKeyTweak` (`arkadetweak`) PSBT builders, witness-masked `ArkadeTapSighash` helpers, bilateral and series transaction builders (`buildSeriesAtomicOpen`, `buildSeriesVaultRedeem`, `buildReboardProof`, etc.), canonical zero-trust genesis audit (`verifySeriesGenesis` / `verifySeriesLive`), and adversarial wallet verifiers (`verifySeriesDescriptor`, `verifySeriesOpenQuote`, `verifySeriesExitQuote`, `verifySeriesSatoraSwapBinding`). |
| [`@arkade-os/derivatives-infra`](./packages/infra) | Node 22+ Ops | Network profiles (`bitcoin`, `mutinynet`, `regtest`), fail-closed mainnet 6-key startup guards, deduplicated HTTPS operational alert webhooks, Deribit HTTP surface/forward feed, DIA Lasernet JSON-RPC fetcher, crash-safe `node:sqlite` WAL oracle store, 2-of-3 quorum fixing fetcher, staggered peer-agreement HTTP oracle service with equivocation halting, and keyless separated-batch `SeriesRenewalKeeper`. |

---

## Key Architecture & Hardening Upgrades

1. **Native `arkd >= 0.9.27` single-operator-key covenants (zero external emulator sidecar):** Every contract compiles with `@arkade-os/compiler@0.2.0` (`<OPERATOR_KEY:fn>` and `<OPERATOR_EXIT_DELAY>`) and binds via `@arkade-os/sdk@0.5.22` (`singleOperatorKey: true`), automatically attaching `OperatorKeyTweak` (`arkadetweak`) PSBT fields. Cross-language tests assert byte-for-byte Taproot `pkScript` parity between Go `arkd-signer` and TypeScript across all 7 contracts.
2. **Borrower-funded Long token carrier sats:** `SeriesOpenIntent` enforces `locked >= collateral + 330`, funding the borrower's 330-sat Long token carrier directly from the borrower's intent coin rather than requiring a market-maker dust subsidy, while `SeriesExitIntent` returns 100% of the borrower's carrier sats (`minBtcOut + locked`) on early exit.
3. **Generalized Tokenized Series (`kind 0` Call/NCL + `kind 1` Inverse Put / Put Spread):** `SeriesVault`, `SeriesPayoffs`, Black-76 pricing, closed-form Greeks, and `buildSeriesVaultRedeem` support both Call/Non-Callable Loan series and Inverse Put / Put Spread series under the same 2-of-3 quorum, floor-both-sides multi-holder solvency guarantee.
4. **Single canonical zero-trust verification layer:** Both wallets and market makers share one audited implementation of series genesis verification (blocking duplicate bind transactions, missing placeholder burns, foreign control assets, and leaked `controlAsset` holders), mainnet 5-key guardian/oracle pinning, and open/exit/Satora quote verification (Cases A–E).
5. **Production-hardened oracle and renewal infrastructure:** The oracle service enforces pinned-HTTPS peers, queries all peers in parallel, halts signing with HTTP `409` plus webhook alerting on split-view equivocation, and the keyless `SeriesRenewalKeeper` renews vault coins and mint lanes in separate small batches with per-leg fallback and urgent expiry alerts.

---

## Workspace Commands

```bash
pnpm install              # Install workspace dependencies
pnpm compile:contracts    # Compile all .ark contracts (fails on any compiler warning)
pnpm check:contracts      # Verify zero artifact drift against committed JSON/TS
pnpm build                # Build all 4 TypeScript packages
pnpm typecheck            # Run TypeScript typechecks across all packages
pnpm test                 # Run all Node test suites (contracts, pricing, sdk, infra)
pnpm test:vm              # Run Go VM parity & adversarial tests (uncached)
```

---

## Downstream Adoption Path

- **Market maker desk (`lending`):** Replace local copies of `protocol/{payoff,pricing,deribit,dia,fixing,arkade-sighash,mainnet-guards,alerts,ncl-*}.ts`, `oracle/*`, `settle/option-oracle.ts`, and `scripts/ncl-keeper.ts` with imports from `@arkade-os/derivatives-{contracts,pricing,sdk,infra}` once the Mutinynet and mainnet `arkd` deployments are upgraded to native Arkade Script (`arkd >= 0.9.27`). While any legacy 2-key emulator deployment remains active, pass `{ singleOperatorKey: false, emulatorKey }` to the SDK binders.
- **Retail wallet (`arkade-wallet`):** Import `@arkade-os/derivatives-contracts`, `@arkade-os/derivatives-pricing`, and `@arkade-os/derivatives-sdk` directly (all three are pure browser-safe ESM with zero Node-only imports), replacing duplicated local artifacts and `src/lib/usdc/ncl.ts` cryptographic verifiers.
- **Commercial PoC archive (`sovereign`):** Remains frozen as a historical reference; its Black-76 Greeks and bilateral payoff models are superseded by this monorepo.
