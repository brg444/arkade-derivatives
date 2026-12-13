# Arkade Derivatives

Product-neutral Bitcoin financial contracts, pricing, independent client-side verification, and oracle/renewal infrastructure built on Arkade Script (`pragma arkade ^0.2.0`, targeting native `arkd >= 0.9.27`). A writer and a holder can lock Bitcoin in a bilateral vault, or an issuer can pool Bitcoin and mint fungible long and short tokens that trade independently against Bitcoin or an Arkade asset.

> **Review status:** Deterministic compilation, Go VM execution, browser-safety checks, and `arkd v0.9.27` release-signer parity pass in [CI](.github/workflows/ci.yml) on synthetic keys and funds. The funded example ran on an isolated `arkd v0.9.27` regtest deployment and on Mutinynet. It exercises a matched burn before expiry. Human contract review, independent reserve checks, and production recovery drills remain separate gates before mainnet funds.

[Quick start](#five-minute-quick-start) · [Packages](#packages) · [Instruments](#financial-instruments) · [Six primitives](#composable-low-level-primitives) · [Security & trust](#security-and-trust-model) · [TypeScript](#typescript-usage) · [Verification](#verification)

---

## Five-minute quick start

Use Node `22.21.1`, pnpm `10.33.3`, and Go `1.27.4` (for VM and signer checks).

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm example:order-intent
pnpm example:series-vault
```

- **[OrderIntent walkthrough](examples/order-intent/index.mjs):** Verifies a firm quote for `100,000` sats against `200,000` asset units, builds a `40,000`-sat partial fill returning `60,000` sats to the same script (`vout 1`), and constructs two mutually exclusive follow-up spends (final fill and CLTV refund) referencing that remainder. Read alongside [order_intent.ark](packages/contracts/ark/primitives/order_intent.ark) and [order-intent.test.ts](packages/sdk/src/primitives/order-intent.test.ts).
- **[Series genesis walkthrough](examples/series-vault/index.mjs):** Issues a control lane and placeholder pair, burns the placeholders, signs the publisher binding to `SeriesMint`, and runs `verifySeriesGenesis` (`structuralOnly=true`, since an offline trace cannot prove who holds the control unit today).

Both examples run offline with synthetic inputs and submit nothing to an Operator.

For a funded exercise, [run the two-wallet regtest](CONTRIBUTING.md#two-wallet-regtest). The keeper renews a mint lane. Alice uses that lane to open a series, Bob funds the advance, and the keeper renews the vault. After reopening the SDK database, Bob buys Alice’s long tokens and burns both sides to release the Bitcoin.

For a read-only preview, run `pnpm example:mutinynet`. It checks the Mutinynet Operator and a signed DIA observation, prices a synthetic series and rejects a quote for the wrong token. The separate [funded Mutinynet test](CONTRIBUTING.md#funded-mutinynet-test) uses dedicated test coins for issuance, renewal, transfer and redemption.

---

## Packages

| Package | Runtime | Responsibility | Start here |
| --- | --- | --- | --- |
| [`@arkade-os/derivatives-contracts`](packages/contracts/README.md) | Compiled scripts + Go VM | Eight Arkade Script contracts, six primitives, frozen artifacts, Go VM suites | [ark/](packages/contracts/ark), [artifacts/](packages/contracts/artifacts), [go/](packages/contracts/go) |
| [`@arkade-os/derivatives-pricing`](packages/pricing/src/index.ts) | Browser & Node | Contract-matching BigInt payoffs, Black-76 pricing and Greeks, margin math, quote ranking | [payoffs.ts](packages/pricing/src/payoffs.ts), [series-pricing.ts](packages/pricing/src/series-pricing.ts), [ranking.ts](packages/pricing/src/ranking.ts) |
| [`@arkade-os/derivatives-sdk`](packages/sdk/src/index.ts) | Browser & Node | Native/legacy binding, v3 spend & v2 renewal builders, sighashes, DIA & wallet verifiers, wire API | [native.ts](packages/sdk/src/native.ts), [api/index.ts](packages/sdk/src/api/index.ts), [series/verify.ts](packages/sdk/src/series/verify.ts) |
| [`@arkade-os/derivatives-infra`](packages/infra/src/index.ts) | Node (`node:sqlite`) | DIA RPC/WS oracle service, earliest-print gossip, durable conflict locks, renewal keeper, alerts | [oracle/service.ts](packages/infra/src/oracle/service.ts), [keeper/renewal.ts](packages/infra/src/keeper/renewal.ts) |

`pnpm check:browser` verifies that `@arkade-os/derivatives-pricing` and `@arkade-os/derivatives-sdk` import zero `node:*` built-ins and load cleanly under `--conditions=browser`.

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
| `0` | Call, bull call spread, or non-callable loan (NCL) | `strike2 = 0` for an uncapped call, or `strike2 > strike1` for a capped spread. The NCL adapter prices advances against `kind = 0`. |
| `1` | Inverse put or bear put spread | `strike2 = 0` for a limited inverse put, or `0 < strike2 < strike1` for a put spread. Long claims remain capped by the backing Bitcoin. |

- **Opening & early exit:** [SeriesOpenIntent](packages/contracts/ark/series_open_intent.ark) supports Bitcoin payouts (including Satora VHTLC swaps) and pinned Arkade USD payouts with borrower-funded carrier sats. [SeriesExitIntent](packages/contracts/ark/series_exit_intent.ark) supports cashless exits and USD repayments; fund it from a dedicated VTXO holding only the exact exit tokens, as the covenant forwards every asset on that input and returns the user's carrier sats.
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

## Composable low-level primitives

[OrderIntent](packages/contracts/ark/primitives/order_intent.ark) is a spendable contract; the other five primitives in [`packages/contracts/ark/primitives/`](packages/contracts/ark/primitives) are reusable Arkade Script libraries:

| Primitive | Source | What it enforces |
| --- | --- | --- |
| `OrderIntent` | [order_intent.ark](packages/contracts/ark/primitives/order_intent.ark) | 4-rail (`BTC`/`Asset` × `BTC`/`Asset`) atomic RFQ and recursive partial-fill escrow up to `10^15` atomic units, exact remainder tunneling, and deadline refunds |
| `OracleStream` | [oracle_stream.ark](packages/contracts/ark/primitives/oracle_stream.ark) | Multi-symbol DIA EIP-712 verification, strict ascending 2-of-3 BIP-340 quorum, rolling fresh marks, and bounded cumulative funding indices across strictly increasing epochs |
| `MarginMath` | [margin_math.ark](packages/contracts/ark/primitives/margin_math.ark) | Arbitrary-precision inverse (Bitcoin-margined) and linear (USD-asset-margined) PnL, funding payments, maintenance thresholds, and liquidation bounties |
| `StatePacket` | [state_packet.ark](packages/contracts/ark/primitives/state_packet.ark) | Canonical 64-byte position-state codec (`packet 34`) with vault-bound signed digests and monotonic sequence checks |
| `LinearVault` | [linear_vault.ark](packages/contracts/ark/primitives/linear_vault.ark) | Margin-asset identity and conservation across 2-way splits, exact partial withdrawals, and pinned-asset authorized renewal |
| `CovenantGuards` | [covenant_guards.ark](packages/contracts/ark/primitives/covenant_guards.ark) | Authorized single-cosigner `reboard` (`register` + `delete`), fresh `packet 33` cooperative close auth, and post-deadline refund tunnels |

A stateful futures or perpetuals vault can compose `OracleStream`, `StatePacket`, `MarginMath`, and `LinearVault`. The [Go VM harness](packages/contracts/go/primitives_harness.ark) tests these library checks individually; a complete stateful lifecycle covering renewal, the next valid transition, and rejection of superseded state remains an open engineering milestone and is not used by the eight shipped contracts.

---

## Security and trust model

- **Operator signing mode:** [Native mode](packages/sdk/src/native.ts) defaults to `arkd >= 0.9.27` single-operator-key derivation (`singleOperatorKey: true`, `OP⊕f`), with release-signer checks pinned to `v0.9.27`. Legacy two-key emulator mode changes the Taproot address, so confirm the target Operator's mode before funding.
- **DIA Lasernet + oracle quorum:** `decodeIntent` ([dia.ts](packages/sdk/src/dia.ts)) canonicalizes high-S ECDSA signatures at registry ingress, while `diaKeyIndex` and settlement builders strictly enforce low-S and reject mismatched `diaKey` values to match `emulator`'s VM verifier. [DiaCsfs](packages/contracts/ark/dia_csfs.ark) verifies a pinned BTC/USD print inside `[expiry, expiry + 60]` paired with one oracle signature for `OptionVault` (primary, or backup after `+6h`) or a 2-of-3 quorum over the same `(expiry, price, time)` for `SeriesVault`. [OracleService](packages/infra/src/oracle/service.ts) selects the deterministic earliest print across gossiped samples and persists split-view conflict locks in [SQLite](packages/infra/src/oracle/conflicts.ts) across restarts.
- **Series identity & wallet pins:** On Bitcoin mainnet, [verifySeriesDescriptor](packages/sdk/src/series/verify.ts) requires all seven wallet-pinned keys (`3` oracles, `2` guardians, `2` keepers). Before funding, require `ok && !structuralOnly` from [verifySeriesLive](packages/sdk/src/series/audit.ts), which verifies the placeholder burn, mint bindings, and current control holders while relying on indexer completeness. Reconcile `SeriesVault` Bitcoin reserves against circulating supply separately.
- **Authorized renewal.** Either authorized keeper (`keeperPkA || keeperPkB`) can renew `SeriesVault` or `SeriesMint` via `reboard` (`register` and `delete`), while `OP_TUNNEL` preserves the script, value and assets. [SeriesRenewalKeeper](packages/infra/src/keeper/renewal.ts) evaluates `arkProvider.getInfo().fees.intentFee` with `Estimator` before registering, supports an optional trailing keeper-owned Bitcoin VTXO (`ReboardFeeFunding`) to pay non-zero intent fees without modifying contract bytecode, and checks replacement outpoints after `BatchFinalized`. Supply an [SDK registration repository](docs/architecture.md#renewal-after-a-restart) for recovery across restarts.
- **Onchain recovery.** The [SDK](packages/sdk/src/series/contracts.ts) enforces a minimum relative delay of ~30 days (`MIN_EMERGENCY_DELAY_S`), while `SeriesVault` and `SeriesMint` enforce their configured `emergencyDelay` for the 2-of-2 guardian sweep (`backupPkA + backupPkB`). Token holders depend on those guardians for this fallback path. [OptionVault](packages/contracts/ark/option_vault.ark) provides separate writer+holder cooperative (`unilateral`) and writer/holder+backup (`recoverWithWriter` / `recoverWithHolder`) L1 recovery leaves.

---

## TypeScript usage

### Price a series trade, loan advance, Greeks, and maturity split

After `pnpm build`, run this snippet from a workspace consumer of `@arkade-os/derivatives-pricing` such as `packages/sdk` (for example, `node --experimental-strip-types packages/sdk/quote.mts` with a temporary file removed afterwards, or piped into `node --experimental-strip-types --input-type=module-typescript`). Prices and strikes are in USD cents per Bitcoin; volatility and funding rates are annual decimals.

```ts
import {
  quoteSeriesOpen, quoteSeriesTrade, seriesGreeks, seriesMaturitySplit, SECONDS_PER_YEAR,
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

const loan = quoteSeriesOpen({ series, env, loanAmountCents: 100_000n, payoutRail: "btc" });
if (!loan.ok) throw new Error(loan.reason);

const risk = seriesGreeks({
  kind: series.kind, tokenSide: "long", qtySats, spotCents: env.spotCents, vol: env.vol,
  strike1Cents: Number(series.strike1), strike2Cents: Number(series.strike2),
  years: (Number(series.expiry) - env.nowSec) / SECONDS_PER_YEAR,
});

console.log(trade.quote.priceSats, loan.quote.btcNotionalSats, risk.delta);
console.log(seriesMaturitySplit({ ...series, qty: qtySats, price: 6_000_000n }));
```

At these inputs, buying `100,000` long units quotes `16,417` sats, a separate `$1,000` advance requires `2,000,001` sats of collateral (plus a `330`-sat borrower carrier), and the integer maturity split matches `{ longSats: 16666n, shortSats: 83333n, roundingDustSats: 1n }`.

### Verify a series and firm quotes against independent wallet limits

A venue maps `quoteSeriesTrade` into a wire quote with `mapSeriesTradeToOrderQuote`. Before funding, a wallet verifies the series descriptor (all 7 mainnet pins) and live genesis audit separately, then verifies each firm quote against the user's own limits using the Operator key and exit delay from `/v1/info`:

```ts
import {
  verifyOrderQuote, verifySeriesDescriptor, verifySeriesLive, verifySeriesOpenQuote,
  type OperatorBindingOpts, type SeriesIndexer, type SeriesKeyPins,
  type VerifiedSeries, type WireOrderQuote, type WireSeriesDescriptor, type WireSeriesOpenQuote,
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

export function checkAdvance(
  wire: WireSeriesOpenQuote, series: VerifiedSeries, wallet: Wallet,
  payoutScriptHex: string, spotCents: number,
) {
  return verifySeriesOpenQuote({
    ...wallet, series, wire, deskUrl: "https://desk.example",
    expectedLoanAmountCents: 100_000n, expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: payoutScriptHex, walletSpotCents: spotCents,
    maxCollateralSats: 2_050_000n,
  });
}

export function checkLongPurchase(wire: WireOrderQuote, series: VerifiedSeries, wallet: Wallet) {
  return verifyOrderQuote({
    ...wallet, wire, venueUrl: "https://desk.example", network: series.network,
    expectedInstrumentId: series.seriesId, expectedAllowPartial: false,
    expectedGive: { kind: "btc", amount: 16_417n },
    expectedWant: { kind: "asset", assetId: series.assetIds.longAssetId },
    minAcceptableWantAmount: 100_000n,
  });
}
```

Both quote verifiers throw on any mismatch. Compare verified offers for the same instrument, input amount, and asset pair with [rankOrderQuotes](packages/pricing/src/ranking.ts). For USD payouts, pin both the asset ID and decimals; for Satora swaps, also verify the VHTLC refund locktime and filled payout coin expiry ([series/verify.ts](packages/sdk/src/series/verify.ts)). See [loan-terms.test.ts](packages/sdk/src/loan-terms.test.ts) and [trade-quotes.test.ts](packages/sdk/src/trade-quotes.test.ts) for complete fixtures.

---

## Verification

Run these checks from the repository root (Go suites use Go `1.27.4`):

| Command | Coverage |
| --- | --- |
| `pnpm check:contracts` | Frozen artifact hashes (`scripts/artifacts.json`), zero-warning recompilation of all 8 contracts + harness + generated TS |
| `pnpm build && pnpm typecheck` | TypeScript build and type-check across all four packages |
| `pnpm check:browser` | Scans `pricing` and `sdk` for `node:*` imports and loads both compiled entry points under `--conditions=browser` |
| `pnpm test` | Run `node:test` across all four packages, including SDK registration recovery after reopening SQLite |
| `pnpm example:order-intent` / `pnpm example:series-vault` | Offline end-to-end transaction construction and structural audit walkthroughs |
| `pnpm test:vm` | Executes compiled leaves in the Go VM (`emulator@v0.2.0`, `-mod=readonly`) |
| `pnpm test:signer` | Replays Taproot trees, sighashes, bilateral close, and fee-funded renewals against pinned [arkd v0.9.27](scripts/arkd/test.sh) |
| `bash scripts/test-emulator-next.sh` | Advisory forward-compatibility check against `emulator@v0.2.2` |

---

## Further documentation

- [docs/architecture.md](docs/architecture.md) — Spend trace, evidence boundaries, funding, recovery, and contract map
- [packages/contracts/README.md](packages/contracts/README.md) — Full coin model, transaction diagrams, and leaf-by-leaf spend tables
- [docs/upstream.md](docs/upstream.md) — Pinned upstream revisions (`compiler`, `ts-sdk`, `spellbook`, `emulator`, `arkd`) and deliberate divergences
- [CONTRIBUTING.md](CONTRIBUTING.md) — Toolchain setup, verification order, and PR review rules
- [AGENTS.md](AGENTS.md) — Working rules for contributors and automated agents
