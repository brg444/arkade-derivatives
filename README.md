# Arkade derivatives

Build and inspect Bitcoin option transactions, tokenized series and conditional trades on Arkade. Use synthetic funds and keys while the contracts await human review and production deployment checks.

## Trace one spend

Use Node 22.21.1 and pnpm 10.33.3. From a clean checkout, run

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm example:order-intent
pnpm example:series-vault
```

Start with [OrderIntent](examples/order-intent/index.mjs). The wallet verifies a quote, then a solver fills 40,000 of 100,000 sats for 80,000 asset units. Follow output 1 to the two alternative spends. Check the [script](packages/contracts/ark/primitives/order_intent.ark) and [tests](packages/sdk/src/primitives/order-intent.test.ts) alongside the example.

The [series vault](examples/series-vault/index.mjs) example creates a series, burns the placeholder tokens and signs a binding to the mint. Its audit returns `structuralOnly=true`. Both examples run offline and submit nothing.

## Find the implementation

| Package | Start here |
| --- | --- |
| [Contracts](packages/contracts/ark) | Arkade Script, [compiled artifacts](packages/contracts/artifacts) and [Go VM tests](packages/contracts/go) |
| [Pricing](packages/pricing/src) | Integer payoffs, margin, [trade quotes](packages/pricing/src/series-pricing.ts) and [ranking](packages/pricing/src/ranking.ts) |
| [SDK](packages/sdk/src) | [Wire types](packages/sdk/src/api/index.ts), local verification, transaction builders and signing |
| [Infra](packages/infra/src) | Node services for oracle observations, fixings, alerts and renewal |

Read the [spend trace](docs/architecture.md) for the checks a wallet must make before funding. [Contributing](CONTRIBUTING.md) covers the pinned VM and signer tests. [Upstream references](docs/upstream.md) explain the integration choices.
