# Comparison with `ArkLabsHQ/arkade-options`

This note compares the bilateral and swap contracts in `arkade-derivatives` against [`ArkLabsHQ/arkade-options`](https://github.com/ArkLabsHQ/arkade-options) (checked at `master`, last pushed `2026-12-02`, deployed at `arkade.trade`). Both repositories build fully funded, Bitcoin-settled options on Arkade Script; they differ sharply on compiler generation, onchain recovery safety, multi-week batch renewals, oracle architecture, and pooled token issuance.

## Contract-level comparison

| Dimension | `ArkLabsHQ/arkade-options` | `arkade-derivatives` |
| --- | --- | --- |
| **Compiler & `arkd` target** | `pragma arkade ^0.1.0` (two-key emulator era, `num2bin`, no `OP_TUNNEL`, no `tx.proof.field`) | `pragma arkade ^0.3.0`, native `arkd >= 0.9.27` single-operator-key signing (`{ singleOperatorKey: true }`), verified on 8 Taproot trees and 35 signed PSBTs against `arkd v0.9.29` |
| **L1 escape safety (`OptionVault`)** | `unilateral(writerSig)` (`contracts/option_vault.ark:129-132`) lets `writerPk` alone sweep 100% of locked Bitcoin onchain after `exit`—even if the option settled in-the-money for the holder | `unilateral(writerSig, holderSig)` requires 2-of-2 (`finalExitDelay`); `recoverWithWriter` and `recoverWithHolder` require 2-of-2 with `backupPk` (`fallbackDelay >= 30d`). Neither writer nor backup can sweep alone ([option_vault.ark](../packages/contracts/contracts/option_vault.ark)) |
| **Batch renewal (`reboard`)** | No `reboard` entrypoint on `OptionVault`, `OptionIntent`, or `StandingVault`; maturities longer than one Operator batch cannot roll cleanly | Authorized zero-custody `reboard` with `OP_TUNNEL` on `OptionVault`, `SeriesVault`, `SeriesMint`, and `OrderIntent`, preserving exact script, Bitcoin, and control assets across batches |
| **Oracle architecture** | Stateful `AttestationBeacon` coin (`contracts/attestation_beacon.ark`): every settlement must spend one shared global beacon coin at `inputs[1]`, pays `readFee`, evicts older expiries after 8 rolling slots, exposes `adminPk` unilateral sweep/migration, pins one DIA key, and has no void refund | Stateless direct `DiaCsfs.verifyFixing` (`checkSigFromStack` inside each vault): zero shared coin contention, zero read fee, zero slot eviction, zero `adminPk`, pins both DIA Lasernet keys plus primary + 2 backup oracle keys (`expiry + 6h`), and provides permissionless `refund()` after `voidAfter >= 7d` ([dia_csfs.ark](../packages/contracts/lib/dia_csfs.ark)) |
| **Bilateral payoffs** | 2 kinds only: Covered Call (`kind 0`) and Uncapped Limited Put (`kind 1`) | 8 bounded Bitcoin-settled kinds (`0..7` in [payoffs.ark](../packages/contracts/lib/payoffs.ark)): Covered Call, Limited Put, Linear Put/Call Spreads, Capped Inverse Put, USD-Flat Call Spread, Inverse Straddle/Strangle, and 1x Capped Call; plus `OptionIntent` collateral-funded mode and `packet 33` close-deadline replay protection |
| **Swap / open-offer primitive** | `NonInteractiveSwap` (`contracts/non_interactive_swap.ark`): asset-to-asset only, fill-or-kill, maker-only cancel, single `SingleSig` output; `StandingLeg` + `StandingVault` allow unnamed-holder open offers (unused on live page) | `OrderIntent` ([order_intent.ark](../packages/contracts/contracts/order_intent.ark)): all 4 rails (`BTC`/`Asset` × `BTC`/`Asset`), optional recursive pro-rata partial fills with anti-stranding (`remIn >= minFill`), maker-authorized `reboard`, and permissionless post-deadline refunds |
| **Pooled fungible series** | None (every position is an isolated bilateral vault) | `SeriesGenesisVault`, `SeriesMint`, `SeriesVault`, `SeriesOpenIntent`, `SeriesExitIntent`: 1:1 fungible Long/Short claims backed by pooled Bitcoin, permissionless oracle-free `burn()`, and 2-of-3 oracle quorum maturity redemption |

## Where `arkade-options` leads today

1. **Live public deployment:** `arkade-options` already runs a public Mutinynet UI, RFQ desk, oracle service, and settler at `arkade.trade`.
2. **Standing bilateral offers:** `StandingLeg` + `StandingVault` let a bilateral writer post an open offer without naming a holder ahead of time (`packet 33` binds the holder at match time). In `arkade-derivatives`, open anonymous liquidity is served by fungible `SeriesVault` tokens traded over `OrderIntent` instead.

## How the two fit together

`arkade-derivatives` retains its bilateral contracts because they upgrade `arkade-options`'s `0.1.0` bilateral design onto native `^0.3.0` (`arkd v0.9.29`), close the single-key writer L1 sweep and 8-slot beacon eviction risks, add batch renewals, and add pooled fungible series plus 4-rail partial-fill swaps on the same upstream `ArkadeContract` / `ArkadeTransactionBuilder` foundation.
