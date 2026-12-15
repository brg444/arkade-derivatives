# Working on Arkade derivatives

Start with CONTRIBUTING.md for the toolchain and checks. Keep changes small enough to trace a single behavior from a contract through the SDK to its VM test.

- Keep correctness changes separate from refactors. Preserve frozen `codeHash` baselines, Taproot leaf order, control blocks, and derived addresses. Treat an unintended baseline change as a review blocker.
- Edit reusable Arkade Script libraries under `packages/contracts/lib` and concrete entry contracts under `packages/contracts/contracts`. Never hand-edit generated artifacts or regenerate baselines to silence a failing check.
- Use `bigint` for amounts, explicit units, and Vitest for TypeScript tests. Keep all three packages (`contracts`, `pricing`, `sdk`) browser-safe with zero Node daemon, SQLite, HTTP server, or product-specific lending dependencies.
- Build every covenant transaction through upstream `ArkadeContract` and `ArkadeTransactionBuilder` (`composeCovenantTx`). Do not introduce parallel offchain PSBT builders.
- Test contract behavior in TypeScript with Vitest against `@arkade-os/vm` under `test/vm/`, and verify `arkd v0.9.27` release-signer, `reboard`, and L1 Tapscript parity with `pnpm test:signer`. Keep experiments with unreleased upstream code outside the three packages.
- Use synthetic keys and public recorded observations. Keep secrets, real funds, and deployment settings out of tests and review materials.
- Report separately which local checks passed, which Operator flows ran, and which claims remain untested.

Check [upstream responsibilities](docs/upstream.md#ownership-and-dependency-map) before adding wallet, storage, compiler, signing, or renewal infrastructure. Use published Arkade components and keep contract-specific policy here. When a shared interface is missing, supply a minimal reproducible example for its maintainer.
