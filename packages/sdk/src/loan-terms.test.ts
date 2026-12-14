import assert from "node:assert/strict";
import test from "node:test";

import { computeNclLoanTerms, quoteSeriesOpen } from "@arkade-os/derivatives-pricing";
import { DefaultVtxo } from "@arkade-os/sdk";

import {
  bindSeries,
  bindSeriesOpenIntent,
  bytesToHex,
  formatSeriesSymbol,
  seriesId,
  verifySeriesDescriptor,
  verifySeriesOpenQuote,
} from "./index.js";
import {
  OP_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  PAYOUT_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  EXPIRY,
} from "./test-fixtures.js";

test("wallet matches sub-hour APR consistently across pricing and quote verification", () => {
  // verifySeriesOpenQuote.simpleApr matches quoteSeriesOpen & computeNclLoanTerms below 1 hour (86400s, 3600s, 1800s, 600s)
  const nclTerms = { kind: 0 as const, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY };
  const nclSeries = bindSeries({
    operatorKey: OP_KEY,
    ...nclTerms,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const nclId = seriesId({ ...nclTerms, network: "mutinynet" });
  const verifiedNcl = verifySeriesDescriptor({
    wire: {
      series_id: nclId,
      network: "mutinynet",
      kind: 0,
      strike1: "5000000",
      strike2: "0",
      expiry: Number(EXPIRY),
      genesis_txid: GENESIS_TXID,
      control_asset_id: nclSeries.assetIds.controlAssetId,
      long_asset_id: nclSeries.assetIds.longAssetId,
      short_asset_id: nclSeries.assetIds.shortAssetId,
      vault_address: nclSeries.vaultAddress,
      mint_address: nclSeries.mintAddress,
      vault_pk_script: bytesToHex(nclSeries.vaultPkScript),
      mint_pk_script: bytesToHex(nclSeries.mintPkScript),
      oracle_pk: bytesToHex(ORACLE_A_KEY),
      oracle_b_pk: bytesToHex(ORACLE_B_KEY),
      oracle_c_pk: bytesToHex(ORACLE_C_KEY),
      backup_pk_a: bytesToHex(BACKUP_A_KEY),
      backup_pk_b: bytesToHex(BACKUP_B_KEY),
      keeper_pk_a: bytesToHex(KEEPER_A_KEY),
      keeper_pk_b: bytesToHex(KEEPER_B_KEY),
      lane_count: 1,
    },
    expectedNetwork: "mutinynet",
    operator: { operatorKey: OP_KEY },
  });
  for (const left of [86_400, 3_600, 1_800, 600]) {
    const nowSec = Number(EXPIRY) - left;
    const deadline = nowSec + 120;
    const env = { nowSec, spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05 };
    const priced = quoteSeriesOpen({ series: nclTerms, loanAmountCents: 100_000n, payoutRail: "btc", env });
    assert.equal(priced.ok, true);
    if (!priced.ok) continue;
    const intent = bindSeriesOpenIntent({
      operatorKey: OP_KEY,
      userPk: HOLDER_KEY,
      series: nclSeries,
      collateral: priced.quote.btcNotionalSats,
      payoutAmount: priced.quote.payoutAmount,
      deadline: BigInt(deadline),
    });
    const verified = verifySeriesOpenQuote({
      deskUrl: "https://desk.example.com",
      wire: {
        quote_id: "42".repeat(32),
        mm_id: "desk",
        series_id: nclId,
        preview: false,
        payout_rail: "btc",
        loan_amount_cents: "100000",
        btc_notional_sats: priced.quote.btcNotionalSats.toString(),
        payout_amount: priced.quote.payoutAmount.toString(),
        payout_asset_id: null,
        payout_pk_script: bytesToHex(intent.payoutPkScript),
        intent_address: intent.intentAddress,
        intent_pk_script: bytesToHex(intent.intentPkScript),
        valid_until: nowSec + 60,
        deadline,
      },
      series: verifiedNcl,
      expectedPayoutRail: "btc",
      expectedLoanAmountCents: 100_000n,
      expectedPayoutPkScriptHex: bytesToHex(intent.payoutPkScript),
      maxCollateralSats: 1_000_000_000n,
      walletSpotCents: 5_000_000,
      userPkHex: bytesToHex(HOLDER_KEY),
      operator: { operatorKey: OP_KEY },
      nowSec,
    });
    const summary = computeNclLoanTerms({
      ...nclTerms,
      btcNotionalSats: priced.quote.btcNotionalSats,
      spotCents: 5_000_000n,
      loanAmountCents: 100_000n,
      tenorSeconds: left,
    });
    assert.ok(Math.abs(verified.simpleApr - priced.quote.simpleApr) < 1e-10, `APR mismatch at left=${left}s`);
    assert.ok(
      Math.abs(verified.simpleApr - summary.simpleApr) < 1e-10,
      `summary APR mismatch at left=${left}s`,
    );
  }
});
