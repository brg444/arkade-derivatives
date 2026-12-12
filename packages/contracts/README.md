# `@arkade-os/derivatives-contracts`

Native Arkade Script (`pragma arkade ^0.2.0`) covenants for Bitcoin-settled bilateral options and tokenized fungible derivative series on Arkade (`arkd >= 0.9.27`, single-operator-key `OP⊕f`).

Every contract compiles deterministically through `@arkade-os/compiler@0.2.0` with **zero warnings** (`scripts/compile.mjs` fails on any compiler diagnostic or lint warning) and executes in the Go VM (`github.com/arkade-os/emulator/pkg/arkade@v0.2.0` + `github.com/arkade-os/arkd/pkg/ark-lib`) with byte-for-byte Taproot script parity against `@arkade-os/derivatives-sdk`.

---

## Coin Model

| Contract | Role | Held Value | Held Assets |
| :--- | :--- | :--- | :--- |
| `OptionIntent` | Bilateral RFQ fill escrow | Writer collateral or holder premium (+ chained payout) | None (pure Bitcoin) |
| `OptionVault` | Bilateral option collateral vault (`kinds 0..7`) | Full option collateral (`Q <= 10` Bitcoin) | None (pure Bitcoin) |
| `SeriesGenesisVault` | One-shot genesis staging vault for mint lanes | Carrier sats (`330` sats per lane) | `1` unit `controlAsset` per lane |
| `SeriesMint` | Permanent 1:1 token minting covenant | Carrier sats (`330` sats per lane) | `1` unit `controlAsset` (pinned by `AssetId`) |
| `SeriesVault` | Pooled Bitcoin collateral for a fungible series (`kind 0` Call/NCL, `kind 1` Inverse Put) | Pooled Bitcoin collateral | None (pure Bitcoin) |
| `SeriesOpenIntent` | Atomic loan / series opening intent (Rail A Bitcoin or Rail B Arkade USD) | `>= collateral + 330` sats (borrower funds own Long carrier) | None (pure Bitcoin) |
| `SeriesExitIntent` | Atomic early exit / early repayment intent | User carrier sats (`>= 330` sats) | Long tokens (+ optional Arkade USD for early repayment) |
| `OrderIntent` | Generic 4-rail atomic RFQ / limit-order escrow (`BTC`/`Asset` in × `BTC`/`Asset` out, FOK or partial fills) | Order Bitcoin (`<= totalIn`) or maker carrier sats (`>= 330`) | None (pure Bitcoin give) or single `inAsset` (asset give) |

---

## Bilateral Options (`OptionIntent` + `OptionVault`)

### Transaction Flow

```mermaid
flowchart LR
  User["User VTXO"] -->|"fund"| Intent["OptionIntent"]
  Solver["Solver VTXO"] -->|"finalize() (v3)"| Vault["OptionVault"]
  Intent -->|"finalize() (v3)"| Vault
  Intent -->|"cancel() / cancelCltv() after deadline"| UserRefund["User Refund"]
  Intent -->|"unilateral() after operatorExitDelay (L1)"| UserRefund
  Vault -->|"settle() (DIA + oraclePk)"| Payouts["Holder + Writer Payouts"]
  Vault -->|"settleDiaBackup() (+6h, oracleB/C)"| Payouts
  Vault -->|"close() (writerSig + holderSig + packet 33)"| Payouts
  Vault -->|"reboard(partyIdx, partySig) (authorized renewal)"| Vault
  Vault -->|"refund() (+7d void window)"| VoidSplit["Premium -> Holder, Remainder -> Writer"]
  Vault -->|"unilateral() (L1 finalExitDelay, 2-of-2)"| L1Exit["Cooperative L1 Exit"]
  Vault -->|"recoverWithWriter / recoverWithHolder (L1 fallbackDelay, 2-of-2)"| GuardianExit["2-of-2 Guardian L1 Recovery"]
```

### `OptionIntent` Spend Paths

| Function / Leaf | Layer | Authorization | Key Invariants |
| :--- | :--- | :--- | :--- |
| `finalize()` | Arkade Script (`OP⊕f`) | Permissionless before `deadline` | `activeInputIndex == 0`, `!checkTime(deadline)`. Enforces side `0` (writer), side `1` standard, or side `1` `fundingMode == 1` (collateral-funded advance) output scripts and exact amounts; rejects `payoutScript` aliasing `optionScript` or `solverScript`. |
| `cancel()` | Arkade Script (`OP⊕f`) | Permissionless after `deadline` | `tx.numInputs == 1`, `checkTime(deadline)`, returns `>= input.value` to `userScript`. |
| `cancelCltv` / `cancelAuto()` | Tapscript CLTV + Arkade Script | `after(deadline)` + `OP⊕cancelAuto` | Same refund invariants as `cancel()`, gated by consensus `OP_CHECKLOCKTIMEVERIFY`. |
| `unilateral` | Pure Tapscript (L1) | `older(operatorExitDelay)` + `userPk` | Unilateral L1 escape hatch if the Arkade operator halts. |

### `OptionVault` Spend Paths

| Function / Leaf | Layer | Authorization | Key Invariants |
| :--- | :--- | :--- | :--- |
| `settle(...)` | Arkade Script (`OP⊕f`) | Pinned DIA EIP-712 print + `oraclePk` Schnorr fixing | `tx.numInputs == 1`, `time in [expiry, expiry + 60]`. Computes bounded `Payoffs.holderPayoff(kind, st, strike, limit, collateral)` for kinds `0..7` and enforces dust-folded payouts (`<= 330` sats folded into surviving counterparty). |
| `settleDiaBackup(...)` | Arkade Script (`OP⊕f`) | After `expiry + 6h`, pinned DIA print + `oracleB` or `oracleC` | Independent Tier-1 backup fixing path; enforces distinct oracle keys that never alias `writerPk` or `holderPk`. |
| `close(writerSig, holderSig)` | Arkade Script (`OP⊕f`) | Both `writerPk` and `holderPk` over witness-masked `ArkadeTapSighash` | Mandatory 8-byte little-endian `closeDeadline` in `tx.extension.packet(33)` with `!checkTime(closeDeadline)` so stale close signatures cannot be replayed. |
| `reboard(partyIdx, partySig)` | Arkade Script (`OP⊕f`) | Authorized party (`writerPk`, `holderPk`, or `backupPk`) | `tx.version == 2`, `checkSig(partySig, renewerPk)` (defeats `arkd` script-ban DoS); on `register`, enforces `onchain_output_indexes == "[]"`, single cosigner, and `this.tunnel(activeInputIndex - 1)` (flags 7: script, value, and assets); also supports authenticated `delete` cleanup. |
| `refund()` | Arkade Script (`OP⊕f`) | Permissionless after `expiry + voidAfter` (`>= 7d`) | Returns `premium` to `holderScript` and `locked - premium` to `writerScript` on any still-unspent vault once `expiry + voidAfter` elapses (regardless of oracle availability); desks/writers MUST settle before `voidAfter` elapses. |
| `unilateral` | Pure Tapscript (L1) | `older(finalExitDelay)` + `writerPk` + `holderPk` | Cooperative 2-of-2 L1 recovery (~30 hours), unlocking strictly before guardian recovery. |
| `recoverWithWriter` / `recoverWithHolder` | Pure Tapscript (L1) | `older(fallbackDelay)` + 2-of-2 (`writerPk + backupPk` or `holderPk + backupPk`) | Eliminates single-key `backupPk` sweep completely; unlocks strictly after `finalExitDelay` (default ~30 days) only if one counterparty disappears. |

---

## Tokenized Fungible Series (`SeriesGenesisVault`, `SeriesMint`, `SeriesVault`, `SeriesOpenIntent`, `SeriesExitIntent`)

### Transaction Flow

```mermaid
flowchart LR
  Genesis["Genesis Tx 0 (3 Asset Groups)"] -->|"lane outputs 0..L-1"| GenVault["SeriesGenesisVault"]
  GenVault -->|"bind(mintScript, sig)"| Mint["SeriesMint (controlAsset pinned)"]
  UserOpen["User (collateral + 330 sats)"] -->|"fund"| OpenIntent["SeriesOpenIntent"]
  Mint -->|"vin 0: mint()"| MintNext["SeriesMint (tunneled lane)"]
  OpenIntent -->|"vin 1: finalize()"| Vault["SeriesVault (pooled Bitcoin)"]
  MM["Market Maker (BTC or USD)"] -->|"vin 2+"| OpenIntent
  OpenIntent -->|"vout 2"| Payout["Upfront Payout (Rail A BTC / Rail B USD)"]
  OpenIntent -->|"vout 3"| UserLong["User Long Tokens (borrower-funded carrier)"]
  OpenIntent -->|"vout 4"| MMShort["MM Short Tokens"]
  UserLong -->|"fund early exit"| ExitIntent["SeriesExitIntent"]
  ExitIntent -->|"finalize() (cashless or usd_repay)"| UserBack["User Bitcoin + Own Carrier"]
  Vault -->|"burn() (anytime, oracle-free)"| PairRelease["1:1 Bitcoin Release (Long + Short burned)"]
  Vault -->|"redeemLong() / redeemShort() (2-of-3 quorum)"| MaturityPayout["Pro-Rata Maturity Bitcoin"]
  Vault -->|"merge() (2-to-1 pure Bitcoin)"| Vault
  Vault -->|"reboard(keeperIdx, keeperSig) (1-of-2 hot keeper)"| Vault
  Mint -->|"reboard(keeperIdx, keeperSig) (controlAsset pinned)"| Mint
```

### Key Covenant Guarantees

- **Zero-trust series sealing (`SeriesGenesisVault` + `SeriesMint`):** `SeriesGenesisVault` stages genesis `controlAsset` lanes before `SeriesMint` exists (breaking the circular hash dependency). Once `bind()` moves every lane to `SeriesMint` and the 1-unit placeholder Long and Short tokens are burned, `@arkade-os/derivatives-sdk`'s `verifySeriesLive` verifies the full lineage and current indexer `controlAsset` holders so no key outside `SeriesMint` can mint unbacked tokens offchain (assuming indexer completeness, active vault renewal before batch expiry, and intact 2-of-2 guardian custody; `verifySeriesLive` does not independently reconcile live `SeriesVault` Bitcoin balances against circulating supply).
- **Exact `controlAsset` pinning on `SeriesMint`:** Both `mint()` and `reboard()` check `tx.input.current.assets.lookup(controlAsset) == 1`, defeating decoy asset-packet attacks on v2 renewal proofs.
- **Borrower-funded carrier sats & exit-intent asset hygiene:** `SeriesOpenIntent.finalize()` requires `locked >= collateral + 330` and sends `locked - collateral` directly to the borrower's Long output (`vout 3`), eliminating market-maker dust subsidies on open while `SeriesExitIntent` returns 100% of the borrower's locked carrier sats (`minBtcOut + tx.input.current.value`) on exit. Because `SeriesExitIntent` is asset-agnostic and forwards all assets on `intentCoin` to the counterparty, wallets MUST fund `SeriesExitIntent` from a dedicated VTXO containing only the exact exit tokens, and market makers MUST pass `expectedAssets` to `buildSeriesExitFill`.
- **Generalized multi-holder solvency (`SeriesPayoffs`):** Supports both `kind = 0` (Call / Non-Callable Loan, uncapped or capped at `strike2 > strike1`) and `kind = 1` (Inverse Put / Put Spread, unlimited or bounded at `0 < strike2 < strike1`). Independent floor division on Long and Short payoffs guarantees `sum(longPayoff(qi)) + sum(shortPayoff(mj)) <= Q_total` for any token split at a single canonical price enforced by a **2-of-3 oracle quorum**. Because total circulating supply is not stored on-chain, a sub-dust vault remainder (`1..329` sats) MUST be topped up to `330` sats rather than swept; wallets can inspect `seriesVaultRemainderTopUpSats(locked, payout)` to prefer coins with zero top-up cost.
- **Authorized zero-custody renewal (`keeperPkA || keeperPkB`):** Both `SeriesVault.reboard` and `SeriesMint.reboard` require a witness-masked signature from one of two distinct hot keeper keys (distinct from cold `backupPkA`/`backupPkB`), defeating `arkd` script-ban DoS attacks while keeping keeper custody strictly zero via `OP_TUNNEL`.
- **30-day 2-of-2 L1 emergency recovery & `controlAsset` custody note:** `SeriesVault` and `SeriesMint` both require `emergencyDelay >= 2,591,744` seconds (~30 days BIP68) and two distinct guardian signatures (`backupPkA` + `backupPkB`) for L1 emergency sweeps. Sweeping a `SeriesMint` lane transfers its `controlAsset` unit (and issuance right) to the guardians; wallets MUST re-run `verifySeriesLive` before redemptions and halt if any `controlAsset` unit leaves `SeriesMint`.

---

## Low-Level Composable Primitives (`ark/primitives/`)

Beyond fixed-expiry bilateral options and tokenized series, `ark/primitives/` ships six general-purpose building blocks so downstream protocols can compose perpetual swaps, leveraged futures, synthetic dollars, linear USD-margined options, or prediction markets without re-implementing core Arkade Script mechanics:

| Primitive | File | Kind | Purpose |
| :--- | :--- | :--- | :--- |
| `OracleStream` | `ark/primitives/oracle_stream.ark` | Library | Generalized multi-symbol DIA EIP-712 print verification (`verifyDiaPrint(symbolHash, ...)`), reusable strict ascending (`idx1 < idx2`) 2-of-3 BIP-340 quorum verification (`verifyQuorum2of3`, mirrored 1-for-1 in SDK alongside `canonicalizeQuorum2of3`), monotonic rolling fresh mark prices in `[time, time + maxAge)` (`verifyFreshMark` with `time > minTime`), and DIA-backed monotonic `O(1)` cumulative funding-index attestations (`verifyFundingIndex` with `epoch > prevEpoch`). Note: DIA keys `0`/`1` and chain `1050` are verified for `BTC/USD`; verify live DIA prints for other symbols before mainnet launch. |
| `MarginMath` | `ark/primitives/margin_math.ark` | Library | Arbitrary-precision BigNum integer margin math (zero artificial size/notional caps so institutional positions always liquidate) for both inverse (Bitcoin-margined) and linear (USD-asset-margined) vaults: zero-sum `inversePnlSats`, zero-sum sub-cent-precise `linearPnlUnits` (`trunc(sizeSats * diff * usdScale / 1e8)`), `O(1)` `fundingPayment` (`1e-8` fractional notional for inverse; USD cents per 1 Bitcoin for linear), bounded `clampEquity`, ceiling `isLiquidatable`, and dust-folded `liquidationBounty`. |
| `StatePacket` | `ark/primitives/state_packet.ark` | Library | Canonical 64-byte position-state codec over extension `packet(34)` (`8 × 8`-byte LE slots: `version`, `mode`, `seq`, `size`, `entryPrice`, `entryFunding`, `collateral`, `maintBps`), strict byte-for-byte canonical check (`validateCanonical`, rejecting negative-zero/sign-bit tampering), vault-bound digests (`stateDigest` hashing `marketId + version + vaultScript.program + blob`), sequence monotonicity (`minSeq` / `requireNewerState`), and `requirePublished` (read from the first extension output only, matching `ark-lib`). Note: rolling perpetual/futures contracts MUST persist `seq`/`prevEpoch` across transactions via on-UTXO successor script rolls or a two-stage dispute challenge window rather than accepting unconstrained witness arguments. |
| `LinearVault` | `ark/primitives/linear_vault.ark` | Library | Arkade Asset-margined vault accounting pinned strictly to `activeInputIndex == 0`: `requireAssetLocked`, exact 2-way `requireAssetSplit` with carrier-sat enforcement (requires `660` total sats for a 2-way split, supplied via vault pre-funding or an external `330`-sat carrier input), exact-remainder (`== rem`) `requireAssetRemainder`, and authorized single-cosigner `requireAssetReboard(marginAsset, renewerPk, renewerSig)` pinning the exact `marginAsset`. |
| `CovenantGuards` | `ark/primitives/covenant_guards.ark` | Library | Reusable lifecycle guards ready for `@arkade-os/compiler@0.3.0` inheritance: `requireAuthorizedReboard(renewerPk, renewerSig)` (ALWAYS tunnels `{ script: true, value: true, assets: true }` to prevent asset stripping, plus authenticated `delete` cleanup), `requireFreshDeadlinePacket`, v3 bilateral `requireCoopAuth` (`packet(33)` deadline + 2-of-2 `ArkadeTapSighash`), and `requireRefundTunnel`. |
| `OrderIntent` | `ark/primitives/order_intent.ark` | Contract | Standalone 4-rail atomic RFQ / limit-order escrow (`BTC -> BTC`, `BTC -> Asset`, `Asset -> BTC`, `Asset -> Asset`) supporting Fill-or-Kill (`allowPartial = 0`) and recursive pro-rata partial fills (`allowPartial = 1`) up to `10^15` atomic units ($1B in 6-decimal USD), `remIn >= minFill` anti-stranding, overfunded BTC-in excess return, and maker-authorized `reboard(userSig)`. Note: both `fill()` and `partialFill()` pin `activeInputIndex == 0` to prevent cross-input output aliasing, so two funded `OrderIntent` coins cannot cross directly in one transaction (inventory-backed fills work natively; direct crossing or atomic multi-leg spreads require a dedicated composite matcher covenant). |

### `OrderIntent` Spend Paths

| Function / Leaf | Layer | Authorization | Key Invariants |
| :--- | :--- | :--- | :--- |
| `fill()` | Arkade Script (`OP⊕f`) | Permissionless before `deadline` | `activeInputIndex == 0`, `!checkTime(deadline)`. Asset introspection is guarded behind `inIsAsset`/`outIsAsset` so pure `BTC -> BTC` executes with no asset packet. Supports Fill-or-Kill (`allowPartial == 0`), final remainder fills (`allowPartial == 1`), and returns 100% of maker carrier sats and any overfunded BTC excess to `userScript`. |
| `partialFill(fillIn)` | Arkade Script (`OP⊕f`) | Permissionless before `deadline` (`allowPartial == 1`) | Enforces `fillIn >= minFill` AND `remIn >= minFill` (with `minTotalOut * minFill > DUST * totalIn` on BTC payouts so remainders are always fillable); pays `outputs[0]` to `userScript` at `>=` limit price and tunnels `outputs[1]` back into `tx.input.current.script` with **exact** `== remIn`. |
| `reboard(userSig)` | Arkade Script (`OP⊕f`) | Maker (`userPk`) | Delegates to `CovenantGuards.requireAuthorizedReboard(userPk, userSig)` so the maker can always renew an active partial-fill remainder if a taker used a short-expiry coin. |
| `cancel()` | Arkade Script (`OP⊕f`) | Permissionless after `deadline` | Delegates to `CovenantGuards.requireRefundTunnel(userScript, deadline)` (`OP_TUNNEL({ value: true, assets: true })`). |
| `cancelCltv` / `cancelAuto()` | Tapscript CLTV + Arkade Script | `after(deadline)` + `OP⊕cancelAuto` | Consensus CLTV refund preserving 100% of remaining Bitcoin and assets to `userScript`. |
| `unilateral` | Pure Tapscript (L1) | `older(operatorExitDelay)` + `userPk` | Unilateral L1 escape hatch if the Arkade operator halts. |

All five primitive libraries are compiled and exercised end-to-end inside Go's native `arkd-signer` VM via the test-only harness `go/primitives_harness.ark` (`TestPrimitivesLibrariesNativeVM`), while `OrderIntent` is verified directly via `TestPrimitivesOrderIntentNativeVM` and `TestGoldenNativeTaprootParity`.

---

## Design Comparison With `arkade-os/compiler` Examples & `0.3.0` Roadmap

Reviewing [`arkade-os/compiler`](https://github.com/arkade-os/compiler) (`v0.2.0` and `master`) surfaced three deliberate architectural comparisons:

1. **Oracle model (`DiaCsfs` vs `examples/option` TWAP):** The compiler repository's `examples/option/option_vault.ark` computes a 3-slice TWAP median across 5 independent oracle keys. Our `DiaCsfs` library instead verifies a pinned DIA Lasernet EIP-712 market print alongside a 2-of-3 quorum of BIP-340 oracle co-signers (`oraclePk`, `oracleB`, `oracleC`). That prevents even a colluding oracle quorum from fabricating an off-market settlement price while keeping the settlement verifier modular in `dia_csfs.ark`.
2. **Input-index guards (`examples/bonds` pattern):** Following `examples/bonds/bond_mint.ark`, `SeriesVault` (`this.activeInputIndex == 0`), `SeriesMint` (`this.activeInputIndex == 0`), and `SeriesOpenIntent` (`this.activeInputIndex == 1`) strictly pin input indices to eliminate multi-input output-sharing bugs and satisfy the compiler's `outputs-shared-across-inputs` lint with zero suppressions.
3. **Upcoming `@arkade-os/compiler@0.3.0` inheritance refactor:** Compiler `master` adds `abstract contract`, `is`, `virtual`, and `override` (targeted for `0.3.0`). Once `@arkade-os/compiler@0.3.0` is published to npm, the repeated `reboard()`, `emergencySweep`, and `refundToUser()` patterns across `OptionVault`, `SeriesVault`, `SeriesMint`, and the intent contracts can factor cleanly into shared abstract bases (`Renewable`, `EmergencyRecoverable`, `RefundableIntent`) without changing any external ABI or Taproot semantics.
