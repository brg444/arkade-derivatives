# Working on Arkade derivatives

Start with CONTRIBUTING.md for the toolchain and checks. Keep changes small enough to trace a single behavior from a contract through the SDK to its VM test.

- Keep correctness changes separate from refactors. Preserve exports, contract bytes, Taproot leaf order, control blocks and addresses. Treat a changed baseline as a review blocker.
- Edit Arkade Script sources under packages/contracts/ark. Never hand-edit generated artifacts or regenerate baselines to silence a failing check.
- Use bigint for amounts, explicit units, and node:test for TypeScript tests. Keep all three packages (`contracts`, `pricing`, `sdk`) safe for browser wallets with zero Node daemon, SQLite, or HTTP server dependencies.
- Test contract behavior with the pinned Go VM. Keep experiments with unreleased upstream code outside the three packages.
- Use synthetic keys and public recorded observations. Keep secrets, real funds and deployment settings out of tests and review materials.
- Report separately which local checks passed, which Operator flows ran and which claims remain untested.

Check [upstream responsibilities](docs/upstream.md#ownership-and-dependency-map) before adding wallet, storage, compiler, signing or renewal infrastructure. Use published Arkade components and keep contract-specific policy here. When a shared interface is missing, supply a minimal reproducible example for its maintainer.
