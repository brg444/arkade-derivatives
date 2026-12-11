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
  Vault -->|"reboard() (single-cosigner register proof)"| Vault
  Vault -->|"refund() (+7d void window)"| VoidSplit["Premium -> Holder, Remainder -> Writer"]
  Vault -->|"refundBackup() (L1 fallbackDelay)"| VoidSplit
  Vault -->|"unilateral() (L1 finalExitDelay, 2-of-2)"| L1Exit["Cooperative L1 Exit"]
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
| `close(writerSig, holderSig)` | Arkade Script (`OP⊕f`) | Both `writerPk` and `holderPk` over witness-masked `ArkadeTapSighash` | Reads 8-byte little-endian `closeDeadline` from `tx.extension.packet(33)` and requires `!checkTime(closeDeadline)` so stale close signatures cannot be replayed. |
| `reboard()` | Arkade Script (`OP⊕f`) | Permissionless batch renewal proof | `tx.version == 2`, `tx.proof.field("type") == "register"`, `!tx.proof.has("cosigners_public_keys.1")`, `this.tunnel(activeInputIndex - 1, { script: true, value: true, assets: false })`. |
| `refund()` | Arkade Script (`OP⊕f`) | Permissionless after `expiry + voidAfter` (`>= 7d`) | Returns `premium` to `holderScript` and `locked - premium` to `writerScript` if all oracles fail for 7+ days. |
| `refundBackup` | Tapscript CSV + Arkade Script (L1) | `older(fallbackDelay)` + `tweak(backupPk, refund)` | Binds `backupPk` cryptographically to the exact `refund()` covenant bytecode on L1. |
| `unilateral` | Pure Tapscript (L1) | `older(finalExitDelay)` + `writerPk` + `holderPk` | 2-of-2 L1 recovery after both parties agree. |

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
  Vault -->|"reboard() (single-cosigner proof)"| Vault
  Mint -->|"reboard() (controlAsset pinned)"| Mint
```

### Key Covenant Guarantees

- **Zero-trust series sealing (`SeriesGenesisVault` + `SeriesMint`):** `SeriesGenesisVault` stages genesis `controlAsset` lanes before `SeriesMint` exists (breaking the circular hash dependency). Once `bind()` moves every lane to `SeriesMint` and the 1-unit placeholder Long and Short tokens are burned, `@arkade-os/derivatives-sdk`'s `verifySeriesLive` verifies the full lineage and live indexer holders so no key outside `SeriesMint` can ever mint unbacked tokens.
- **Exact `controlAsset` pinning on `SeriesMint`:** Both `mint()` and `reboard()` check `tx.input.current.assets.lookup(controlAsset) == 1`, defeating decoy asset-packet attacks on v2 renewal proofs.
- **Borrower-funded carrier sats on `SeriesOpenIntent`:** `finalize()` requires `locked >= collateral + 330` and sends `locked - collateral` directly to the borrower's Long output (`vout 3`), eliminating market-maker dust subsidies on open while `SeriesExitIntent` returns 100% of the borrower's locked carrier sats (`minBtcOut + tx.input.current.value`) on exit.
- **Generalized multi-holder solvency (`SeriesPayoffs`):** Supports both `kind = 0` (Call / Non-Callable Loan, uncapped or capped at `strike2 > strike1`) and `kind = 1` (Inverse Put / Put Spread, unlimited or bounded at `0 < strike2 < strike1`). Independent floor division on Long and Short payoffs guarantees `sum(longPayoff(qi)) + sum(shortPayoff(mj)) <= Q_total` for any token split at a single canonical price enforced by a **2-of-3 oracle quorum**.
- **30-day 2-of-2 L1 emergency recovery:** `SeriesVault` and `SeriesMint` both require `emergencyDelay >= 2,591,744` seconds (~30 days BIP68) and two distinct guardian signatures (`backupPkA` + `backupPkB`) for L1 emergency sweeps.

---

## Design Comparison With `arkade-os/compiler` Examples & `0.3.0` Roadmap

Reviewing [`arkade-os/compiler`](https://github.com/arkade-os/compiler) (`v0.2.0` and `master`) surfaced three deliberate architectural comparisons:

1. **Oracle model (`DiaCsfs` vs `examples/option` TWAP):** The compiler repository's `examples/option/option_vault.ark` computes a 3-slice TWAP median across 5 independent oracle keys. Our `DiaCsfs` library instead verifies a pinned DIA Lasernet EIP-712 market print alongside a 2-of-3 quorum of BIP-340 oracle co-signers (`oraclePk`, `oracleB`, `oracleC`). That prevents even a colluding oracle quorum from fabricating an off-market settlement price while keeping the settlement verifier modular in `dia_csfs.ark`.
2. **Input-index guards (`examples/bonds` pattern):** Following `examples/bonds/bond_mint.ark`, `SeriesVault` (`this.activeInputIndex == 0`), `SeriesMint` (`this.activeInputIndex == 0`), and `SeriesOpenIntent` (`this.activeInputIndex == 1`) strictly pin input indices to eliminate multi-input output-sharing bugs and satisfy the compiler's `outputs-shared-across-inputs` lint with zero suppressions.
3. **Upcoming `@arkade-os/compiler@0.3.0` inheritance refactor:** Compiler `master` adds `abstract contract`, `is`, `virtual`, and `override` (targeted for `0.3.0`). Once `@arkade-os/compiler@0.3.0` is published to npm, the repeated `reboard()`, `emergencySweep`, and `refundToUser()` patterns across `OptionVault`, `SeriesVault`, `SeriesMint`, and the intent contracts can factor cleanly into shared abstract bases (`Renewable`, `EmergencyRecoverable`, `RefundableIntent`) without changing any external ABI or Taproot semantics.
