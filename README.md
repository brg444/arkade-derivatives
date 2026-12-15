# Arkade Derivatives

Product-neutral Bitcoin financial contracts, pricing math, and independent client-side SDK bindings built on Arkade Script (`pragma arkade ^0.2.0`, targeting native `arkd >= 0.9.27` single-operator-key signing). A writer and a holder can lock Bitcoin in a bilateral vault, or an issuer can pool Bitcoin and mint fungible long and short tokens that trade independently against Bitcoin or an Arkade asset.

> **Review status:** Deterministic compilation, Go VM execution, browser-safety checks across all three packages, upstream `ArkadeContract`/`ArkadeTransactionBuilder` parity, and `arkd v0.9.27` release-signer parity pass in [CI](.github/workflows/ci.yml) on synthetic keys and funds. Human contract review, independent reserve checks, and production recovery drills remain separate gates before mainnet funds.

[Quick start](#five-minute-quick-start) · [Packages](#packages) · [Instruments](#financial-instruments) · [OrderIntent](#orderintent-escrow) · [Security & trust](#security-and-trust-model) · [TypeScript](#typescript-usage) · [Verification](#verification)

---

## Five-minute quick start

Use Node `22.21.1`, pnpm `10.33.3`, and Go `1.27.4` (for VM and signer checks).

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm example:order-intent
pnpm example:series-vault
```

- **[OrderIntent walkthrough](examples/order-intent/index.mjs):** Verifies a firm quote for `100,000` sats against `200,000` asset units, opens `OrderIntent` via `openDerivativeContract` on `@arkade-os/sdk`'s `Arkade` client, builds a `40,000`-sat partial fill and `60,000`-sat completion through `ArkadeTransactionBuilder` (asserting byte-for-byte serialized PSBT parity with the offline builders), and constructs a mutually exclusive CLTV refund on the remainder. Read alongside [order_intent.ark](packages/contracts/ark/primitives/order_intent.ark) and [order-intent.test.ts](packages/sdk/src/primitives/order-intent.test.ts).
- **[Series genesis walkthrough](examples/series-vault/index.mjs):** Issues a control lane and placeholder pair, burns the placeholders, signs the publisher binding to `SeriesMint`, and runs `verifySeriesGenesis` (`structuralOnly=true`, since an offline trace cannot prove who holds the control unit today).

Both examples run offline with synthetic inputs and submit nothing to an Operator.

### 15-minute maintainer tour

1. **Package map (3 min):** Read the three browser-safe packages below (`contracts`, `pricing`, `sdk`) and [docs/upstream.md](docs/upstream.md) to confirm what is adopted from `@arkade-os/sdk` versus derivatives-specific.
2. **Trace one contract end-to-end (6 min):** Run `pnpm example:order-intent`, then read [order_intent.ark](packages/contracts/ark/primitives/order_intent.ark), [native.ts](packages/sdk/src/native.ts), and [order_intent_test.go](packages/contracts/go/order_intent_test.go).
3. **Verify options, series, and release-signer parity (6 min):** Run `pnpm test:vm` and `pnpm test:signer` (replaying all 8 native single-operator Taproot trees and 35 signed PSBTs against `arkd v0.9.27`).

For a funded exercise, [run the two-wallet regtest](CONTRIBUTING.md#two-wallet-regtest). For a read-only preview against Mutinynet and live DIA observations, run `pnpm example:mutinynet`.

---

## Packages

All three packages are 100% browser-compatible with zero Node daemon, SQLite, or HTTP server dependencies. Application-specific lending desks, oracle HTTP servers, Deribit feeds, and keeper services live outside this library in downstream consumer repositories (such as `lending`).

| Package | Runtime | Responsibility | Start here |
| --- | --- | --- | --- |
| [`@arkade-os/derivatives-contracts`](packages/contracts/README.md) | Browser, Node, & Go VM | Eight frozen Arkade Script contracts, direct JSON artifacts, [contract-manifest.json](packages/contracts/contract-manifest.json), Go VM suites | [ark/](packages/contracts/ark), [artifacts/](packages/contracts/artifacts), [contract-manifest.json](packages/contracts/contract-manifest.json), [go/](packages/contracts/go) |
| [`@arkade-os/derivatives-pricing`](packages/pricing/src/index.ts) | Browser & Node | Contract-matching BigInt payoffs, Black-76 pricing and Greeks, quote ranking | [payoffs.ts](packages/pricing/src/payoffs.ts), [series-pricing.ts](packages/pricing/src/series-pricing.ts), [ranking.ts](packages/pricing/src/ranking.ts) |
| [`@arkade-os/derivatives-sdk`](packages/sdk/src/index.ts) | Browser & Node | Native `ArkadeContract` bindings, v3 spend & v2 renewal builders, sighashes, DIA & series/order verifiers | [native.ts](packages/sdk/src/native.ts), [order-quote.ts](packages/sdk/src/primitives/order-quote.ts), [series/verify.ts](packages/sdk/src/series/verify.ts) |

`pnpm check:browser` verifies that all three packages import zero `node:*` built-ins and load cleanly under `--conditions=browser`.

---

## Financial instruments

### Bilateral options (`OptionIntent` + `OptionVault`)

[OptionIntent](packages/contracts/ark/option_intent.ark) commits the opening terms (standard or collateral-funded fills, with post-deadline `cancel` / `cancelCltv` refunds and L1 `unilateral` escape). [OptionVault](packages/contracts/ark/option_vault.ark) locks the Bitcoin and fixes both payout scripts. At maturity, [payoffs.ark](packages/contracts/ark/payoffs.ark) rounds the holder's share down to whole sats and assigns the balance to the writer. If the holder's share is `<= 330` sats, the writer receives all locked Bitcoin; otherwise, if the writer's share is `<= 330` sats, the holder receives all locked Bitcoin.

| Kind | Instrument | Holder payout at maturity |
| --- | --- | --- |
| `0` | Covered call / Bitcoin discount certificate | Above strike: `collateral × (price - strike) / price`. |
| `1` | Limited inverse put | Below strike: `collateral × (strike - price) / price`, capped at `collateral`. |
| `2` | Bitcoin-linear put spread | Linear in Bitcoin from `0` at strike to `collateral` at the lower limit. |
| `3` | Bitcoin-linear call spread | Linear in Bitcoin from `0` at strike to `collateral` at the upper limit. |
| `4` | Capped inverse put | USD value rises as price falls from strike to lower limit; full `collateral` at or below limit. |
| `5` | USD-flat vertical call spread | USD value rises from strike to cap and stays flat above the cap (Bitcoin payout tapers as price rises). |
| `6` | Inverse straddle or strangle | Put below lower strike and call above upper strike; equal strikes form a straddle. |
| `7` | Capped call on 1× collateral | Kind `0` payout with the numerator capped at `limit - strike`, still divided by fixing price. |

Both parties can close cooperatively before expiry (`packet 33` deadline). Once the configured void delay elapses (at least seven days after expiry), anyone can trigger a permissionless `refund()` on an unspent vault, returning the premium to the holder and the remainder to the writer even if a fixing exists. See [packages/contracts/README.md](packages/contracts/README.md) for every spend path and diagram.

### Tokenized fungible series (`SeriesGenesisVault`, `SeriesMint`, `SeriesVault`, `SeriesOpenIntent`, `SeriesExitIntent`)

[SeriesMint](packages/contracts/ark/series_mint.ark) mints one long unit and one short unit for every satoshi locked in [SeriesVault](packages/contracts/ark/series_vault.ark). Units are fungible within one side of one issuance. Because two issuers can advertise identical terms with the same [series ID](packages/sdk/src/series/id.ts), wallets must distinguish issuances by the asset IDs derived from their genesis transaction.

| Kind | Instrument | Strike configuration |
| --- | --- | --- |
| `0` | Call, bull call spread, or non-callable loan (NCL) | `strike2 = 0` for an uncapped call, or `strike2 > strike1` for a capped spread. |
| `1` | Inverse put or bear put spread | `strike2 = 0` for a limited inverse put, or `0 < strike2 < strike1` for a put spread. Long claims remain capped by the backing Bitcoin. |

- **Opening & early exit:** [SeriesOpenIntent](packages/contracts/ark/series_open_intent.ark) supports Bitcoin payouts and pinned Arkade USD payouts with borrower-funded carrier sats. [SeriesExitIntent](packages/contracts/ark/series_exit_intent.ark) supports cashless exits and USD repayments; fund it from a dedicated VTXO holding only the exact exit tokens, as the covenant forwards every asset on that input and returns the user's carrier sats.
- **Oracle-free matched-pair burn:** Burning equal quantities of long and short tokens releases `1` sat per pair directly from `SeriesVault` at any time — before or after expiry — without an oracle.

### How the same call settles

Consider a call backed by `100,000` sats with a `$50,000` strike and a `$60,000` BTC/USD fixing (`1/6` of collateral before rounding, excluding token carriers and any dust top-up):

| Settlement path | Holder or long | Writer or short | Remainder before top-up |
| --- | ---: | ---: | ---: |
| Bilateral `OptionVault` | `16,666` sats | `83,334` sats | `0` sats |
| Separate `SeriesVault` redemptions | `16,666` sats | `83,333` sats | `1` sat |
| Matched-pair `SeriesVault.burn()` (`100k` long + `100k` short) | `100,000` sats combined | — | `0` sats |

[SeriesPayoffs](packages/contracts/ark/series_payoffs.ark) floors each side independently so splitting tokens across multiple holders can never increase their combined payout at a fixed price. When a standalone vault coin has `1..329` sats remaining, the redeemer must preserve it by topping up to the `330`-sat minimum or merging compatible vault coins first.

---

## `OrderIntent` escrow

[OrderIntent](packages/contracts/ark/primitives/order_intent.ark) (paired with shared lifecycle guards in [covenant_guards.ark](packages/contracts/ark/primitives/covenant_guards.ark)) is a standalone 4-rail (`BTC`/`Asset` × `BTC`/`Asset`) atomic RFQ and recursive partial-fill escrow supporting up to `10^15` atomic units, exact remainder tunneling (`remIn >= minFill`), maker-authorized `reboard(userSig)` renewal, and post-deadline refunds.

---

## Security and trust model

### Enforcement is not price truth

| What the native contracts check | What applications and users still rely on |
| --- | --- |
| Exact Taproot continuation scripts (`OP_TUNNEL`), Bitcoin and asset conservation, payout floors, dust remainders, and 1:1 `Long`/`Short` mint and burn symmetry. | Offchain price feed honesty, exchange median quality, and independent operation of the three oracle signers and DIA Lasernet publisher. |
| Valid low-S DIA EIP-712 signature inside `[expiry, expiry + 60]` paired with 2-of-3 pinned oracle Schnorr signatures (`SeriesVault`) or primary/backup oracle (`OptionVault`). | Independent wallet verification of all seven mainnet key pins (`3` oracles, `2` guardians, `2` keepers) and live indexer completeness before funding. |
| Exact limit prices, partial-fill minimums, post-deadline CLTV/wall-clock refunds (`OrderIntent`, `SeriesOpenIntent`, `SeriesExitIntent`), and authorized 1-of-2 keeper renewal (`reboard`). | Arkade Operator, signer, and indexer availability for offchain spends, renewals, and standalone recovery; persisting public receipts and txids before retrying uncertain submissions. |
| Explicit onchain escape timelocks: `unilateral` (`operatorExitDelay`) on single-holder intents and `emergencySweep` (`emergencyDelay`, SDK floor `>= 30` days) on pooled vaults and mint lanes. | The two pinned guardians (`backupPkA + backupPkB`) for pooled `SeriesVault`/`SeriesMint` onchain emergency sweeps, plus external reserve reconciliation of vault Bitcoin against circulating supply. |

- **Native single-operator signing:** [native.ts](packages/sdk/src/native.ts) compiles every artifact with `{ singleOperatorKey: true }` (`OP⊕f`, targeting `arkd >= 0.9.27`, zero external emulator sidecar) and exposes `openDerivativeContract(client, name, args)` returning first-class `@arkade-os/sdk` `ArkadeContract` instances usable directly with `ArkadeTransactionBuilder`.
- **Published contract identity:** [contract-manifest.json](packages/contracts/contract-manifest.json) (exported as `CONTRACT_MANIFEST` and `@arkade-os/derivatives-contracts/manifest.json`) records SHA-256 hashes of every `.ark` source, compiled `.artifact.json`, `codeHash`, `fingerprint`, constructor count, and entrypoint list. Matching hashes prove file identity only; they do not establish an audit or production readiness.
- **Standalone recovery:** [examples/recovery/recover.mjs](examples/recovery/recover.mjs) ([docs/recovery.md](docs/recovery.md)) inspects and executes permissionless intent cancels, matched-pair burns, and 2-of-3 quorum maturity redemptions directly from public JSON receipts against stock `arkd` and the indexer, dry-run by default with `--execute` opt-in.
- **DIA Lasernet + oracle quorum:** `decodeIntent` ([dia.ts](packages/sdk/src/dia.ts)) canonicalizes high-S ECDSA signatures at registry ingress, while `diaKeyIndex` and settlement builders strictly enforce low-S and reject mismatched `diaKey` values to match `emulator`'s VM verifier.
- **Authorized renewal:** Either authorized keeper (`keeperPkA || keeperPkB`) can sign v2 `register` and `delete` renewal proofs via `signReboardProof` ([native.ts](packages/sdk/src/native.ts)), while `OP_TUNNEL` preserves the script, value, and assets. An optional trailing pure-Bitcoin VTXO (`ReboardFeeFunding`) pays non-zero Operator intent fees without modifying contract bytecode.

---

## TypeScript usage

### Price a series trade, Greeks, and maturity split

```ts
import {
  quoteSeriesTrade, seriesGreeks, seriesMaturitySplit, SECONDS_PER_YEAR,
} from "@arkade-os/derivatives-pricing";

const series = { kind: 0, strike1: 5_000_000n, strike2: 7_000_000n, expiry: 1_806_048_000n } as const;
const env = {
  nowSec: Number(series.expiry) - 30 * 86_400,
  spotCents: 6_000_000, vol: 0.55, fundingRate: 0.05,
};
const qtySats = 100_000n;

const trade = quoteSeriesTrade({
  series, env, side: "buy", tokenSide: "long", qtySats, settlementRail: "btc",
});
if (!trade.ok) throw new Error(trade.reason);

const risk = seriesGreeks({
  kind: series.kind, tokenSide: "long", qtySats, spotCents: env.spotCents, vol: env.vol,
  strike1Cents: Number(series.strike1), strike2Cents: Number(series.strike2),
  years: (Number(series.expiry) - env.nowSec) / SECONDS_PER_YEAR,
});

console.log(trade.quote.priceSats, risk.delta);
console.log(seriesMaturitySplit({ ...series, qty: qtySats, price: 6_000_000n }));
```

At these inputs, buying `100,000` long units quotes `16,417` sats, and the integer maturity split matches `{ longSats: 16666n, shortSats: 83333n, roundingDustSats: 1n }`.

### Verify a series and firm order quote against independent wallet limits

A venue maps `quoteSeriesTrade` into a wire quote with `mapSeriesTradeToOrderQuote`. Before funding, a wallet verifies the series descriptor (all 7 mainnet pins) and live genesis audit separately, then verifies each firm order quote against the user's own limits using the Operator key and exit delay from `/v1/info`:

```ts
import {
  verifyOrderQuote, verifySeriesDescriptor, verifySeriesLive,
  type OperatorBindingOpts, type SeriesIndexer, type SeriesKeyPins,
  type VerifiedSeries, type WireOrderQuote, type WireSeriesDescriptor,
} from "@arkade-os/derivatives-sdk";

type Wallet = {
  operator: OperatorBindingOpts;
  expectedExitDelay: bigint;
  userPkHex: string;
  nowSec: number;
};

export async function verifyMainnetSeries(
  wire: WireSeriesDescriptor,
  operator: OperatorBindingOpts,
  pins: SeriesKeyPins,
  indexer: SeriesIndexer,
  genesisVaultPkScript: Uint8Array,
  placeholderBurnTxid: string,
  bindTxids: readonly string[],
) {
  const series = verifySeriesDescriptor({ wire, expectedNetwork: "bitcoin", operator, pins });
  const audit = await verifySeriesLive({
    indexer, genesisTxid: wire.genesis_txid, placeholderBurnTxid, bindTxids,
    genesisVaultPkScript, mintPkScript: series.mintPkScript,
  });
  if (!audit.ok || audit.structuralOnly) throw new Error(audit.errors.join("; "));
  return series;
}

export function checkLongPurchase(wire: WireOrderQuote, series: VerifiedSeries, wallet: Wallet) {
  return verifyOrderQuote({
    ...wallet, wire, venueUrl: "https://venue.example", network: series.network,
    expectedInstrumentId: series.seriesId, expectedAllowPartial: false,
    expectedGive: { kind: "btc", amount: 16_417n },
    expectedWant: { kind: "asset", assetId: series.assetIds.longAssetId },
    minAcceptableWantAmount: 100_000n,
  });
}
```

Compare verified offers for the same instrument, input amount, and asset pair with [rankOrderQuotes](packages/pricing/src/ranking.ts). See [trade-quotes.test.ts](packages/sdk/src/trade-quotes.test.ts) and [native.test.ts](packages/sdk/src/native.test.ts) for complete fixtures, including instantiating `OrderIntent` via `openDerivativeContract` and spending it with `@arkade-os/sdk`'s `ArkadeTransactionBuilder`.

---

## Verification

Run these checks from the repository root (Go suites use Go `1.27.4`):

| Command | Coverage |
| --- | --- |
| `pnpm check:contracts` | Frozen artifact hashes (`scripts/artifacts.json`), zero-warning recompilation of all 8 contracts, and deterministic `contract-manifest.json` |
| `pnpm build && pnpm typecheck` | TypeScript build and type-check across all three packages |
| `pnpm check:examples` | Type-checks every `.mjs` example against published `@arkade-os/sdk` and workspace types |
| `pnpm check:browser` | Scans `contracts`, `pricing`, and `sdk` for `node:*` imports and loads compiled entry points under `--conditions=browser` |
| `pnpm test` | Runs `node:test` across all three packages, including `ArkadeTransactionBuilder` byte-for-byte parity |
| `pnpm example:order-intent` / `pnpm example:series-vault` | Offline end-to-end transaction construction and structural audit walkthroughs |
| `node --test examples/series-trade/funding.test.mjs examples/series-trade/renew.test.mjs examples/recovery/recover.test.mjs` | Regtest funding selection, renewal interruption/reconciliation lifecycle, and standalone recovery CLI tests |
| `pnpm test:vm` | Executes compiled leaves in the Go VM (`emulator@v0.2.0`, `-mod=readonly`) |
| `pnpm test:signer` | Replays all 8 native Taproot trees, sighashes, bilateral close, and fee-funded renewals against pinned [arkd v0.9.27](scripts/arkd/test.sh) |
| `bash scripts/test-emulator-next.sh` | Advisory forward-compatibility check against `emulator@v0.2.2` |

---

## Further documentation

- [docs/architecture.md](docs/architecture.md) — Spend trace, evidence boundaries, funding, recovery, and contract map
- [docs/recovery.md](docs/recovery.md) — Standalone receipt-driven recovery CLI (`inspect`, `cancel`, `burn`, `redeem`)
- [packages/contracts/README.md](packages/contracts/README.md) — Full coin model, transaction diagrams, and leaf-by-leaf spend tables
- [packages/contracts/contract-manifest.json](packages/contracts/contract-manifest.json) — Published source/artifact SHA-256 hashes, `codeHash`, and ABI summary
- [docs/upstream.md](docs/upstream.md) — Pinned upstream revisions (`compiler`, `ts-sdk`, `spellbook`, `emulator`, `arkd`) and ownership map
- [CONTRIBUTING.md](CONTRIBUTING.md) — Toolchain setup, verification order, and PR review rules
- [AGENTS.md](AGENTS.md) — Working rules for contributors and automated agents
