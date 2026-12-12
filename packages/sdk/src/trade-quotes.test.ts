import assert from "node:assert/strict";
import test from "node:test";

import { quoteSeriesTrade } from "@arkade-os/derivatives-pricing";
import { DefaultVtxo } from "@arkade-os/sdk";

import {
  bindOrderIntent,
  bindSeries,
  buildOrderFill,
  bytesToHex,
  CARRIER_SATS,
  mapSeriesTradeToOrderQuote,
  seriesId,
  VerificationError,
  verifyOrderQuote,
} from "./index.js";
import {
  testSeries,
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  USD_ASSET_ID,
  EXPIRY,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("all 32 trade combinations bind to fillable orders with explicit minimums", () => {
  const cp = testCheckpoint();
  // P8 + REVIEW.md:104: exported mapSeriesTradeToOrderQuote bridges all 32 series trades through verifyOrderQuote + buildOrderFill,
  //                     and verifyOrderQuote enforces expectedMinFill & maxMinFill
  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2048n },
  });
  const baseNow = Number(EXPIRY) - 30 * 86_400;
  const tradeEnv = { nowSec: baseNow, spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05 };
  let tradeCount = 0;
  for (const [kind, strike1, strike2] of [
    [0, 5_000_000n, 0n],
    [0, 4_000_000n, 6_000_000n],
    [1, 4_500_000n, 0n],
    [1, 4_500_000n, 3_500_000n],
  ] as const) {
    const spec = { kind, strike1, strike2, expiry: EXPIRY };
    const bound = bindSeries({
      operatorKey: OP_KEY,
      ...spec,
      genesisTxid: GENESIS_TXID,
      oraclePk: ORACLE_A_KEY,
      oracleBPk: ORACLE_B_KEY,
      oracleCPk: ORACLE_C_KEY,
      backupPkA: BACKUP_A_KEY,
      backupPkB: BACKUP_B_KEY,
      keeperPkA: KEEPER_A_KEY,
      keeperPkB: KEEPER_B_KEY,
    });
    const instId = seriesId({ ...spec, network: "mutinynet" });
    for (const side of ["buy", "sell"] as const) {
      for (const tokenSide of ["long", "short"] as const) {
        for (const settlementRail of ["btc", "usd"] as const) {
          const priced = quoteSeriesTrade({
            series: spec,
            side,
            tokenSide,
            qtySats: 10_000_000n,
            settlementRail,
            usdDecimals: 6,
            env: tradeEnv,
          });
          assert.equal(priced.ok, true);
          if (!priced.ok) continue;
          const mapped = mapSeriesTradeToOrderQuote({
            network: "mutinynet",
            instrumentId: instId,
            makerId: "desk-1",
            quoteId: "55".repeat(32),
            series: bound,
            trade: priced.quote,
            usdAssetId: USD_ASSET_ID,
            userPk: HOLDER_KEY,
            operator: { operatorKey: OP_KEY },
            deadline: baseNow + 120,
            validUntil: baseNow + 60,
          });
          const verified = verifyOrderQuote({
            venueUrl: "https://desk.example.com",
            network: "mutinynet",
            wire: mapped.wire,
            expectedInstrumentId: instId,
            expectedGive: mapped.give,
            expectedWant:
              mapped.want.kind === "btc" ? { kind: "btc" } : { kind: "asset", assetId: mapped.want.assetId },
            minAcceptableWantAmount: mapped.want.amount,
            expectedAllowPartial: false,
            expectedMinFill: mapped.give.amount,
            userPkHex: bytesToHex(HOLDER_KEY),
            operator: { operatorKey: OP_KEY },
            nowSec: baseNow,
          });
          assert.equal(verified.minFill, mapped.give.amount);
          const orderCoin = {
            txid: "71".repeat(32),
            vout: 0,
            value: mapped.give.kind === "btc" ? mapped.give.amount : CARRIER_SATS,
            prevTx: dummyPrevTx(
              mapped.order.orderPkScript,
              mapped.give.kind === "btc" ? mapped.give.amount : CARRIER_SATS,
            ),
            assets:
              mapped.give.kind === "asset"
                ? [{ assetId: mapped.give.assetId, amount: mapped.give.amount }]
                : [],
          };
          const contribution = mapped.want.kind === "btc" ? mapped.want.amount + CARRIER_SATS : CARRIER_SATS;
          const built = buildOrderFill({
            order: mapped.order,
            orderCoin,
            takerSpends: [
              {
                coin: {
                  txid: "72".repeat(32),
                  vout: 0,
                  value: contribution,
                  prevTx: dummyPrevTx(mmDefault.pkScript, contribution),
                },
                tapLeafScript: mmDefault.forfeit(),
                tapTree: mmDefault.encode(),
              },
            ],
            takerReceivePkScript: mmDefault.pkScript,
            takerWantAssetInputs:
              mapped.want.kind === "asset" ? [{ takerSpendIndex: 0, amount: mapped.want.amount }] : undefined,
            checkpoint: cp,
          });
          assert.ok(built.arkTx.outputsLength >= 2);
          tradeCount++;
        }
      }
    }
  }
  assert.equal(tradeCount, 32);

  // verifyOrderQuote rejects min_fill_mismatch and min_fill_too_high
  const partialOrder = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    allowPartial: true,
    minFill: 25_000n,
    deadline: BigInt(baseNow + 120),
  });
  const partialWire = {
    quote_id: "56".repeat(32),
    maker_id: "desk-1",
    instrument_id: "BTC-USD",
    preview: false as const,
    give: { kind: "btc" as const, amount: "100000" },
    want: { kind: "asset" as const, asset_id: USD_ASSET_ID, amount: "50000000" },
    allow_partial: true,
    min_fill: "25000",
    order_address: partialOrder.orderAddress,
    order_pk_script: bytesToHex(partialOrder.orderPkScript),
    deadline: baseNow + 120,
    valid_until: baseNow + 60,
  };
  assert.throws(
    () =>
      verifyOrderQuote({
        venueUrl: "https://desk.example.com",
        network: "mutinynet",
        wire: partialWire,
        expectedInstrumentId: "BTC-USD",
        expectedGive: { kind: "btc", amount: 100_000n },
        expectedWant: { kind: "asset", assetId: USD_ASSET_ID },
        minAcceptableWantAmount: 50_000_000n,
        expectedAllowPartial: true,
        expectedMinFill: 10_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec: baseNow,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "min_fill_mismatch",
  );
  assert.throws(
    () =>
      verifyOrderQuote({
        venueUrl: "https://desk.example.com",
        network: "mutinynet",
        wire: partialWire,
        expectedInstrumentId: "BTC-USD",
        expectedGive: { kind: "btc", amount: 100_000n },
        expectedWant: { kind: "asset", assetId: USD_ASSET_ID },
        minAcceptableWantAmount: 50_000_000n,
        expectedAllowPartial: true,
        maxMinFill: 20_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec: baseNow,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "min_fill_too_high",
  );
  const feeSeries = testSeries();
  // Discriminated preview vs firm WireOrderQuote in mapSeriesTradeToOrderQuote
  const sampleTrade = quoteSeriesTrade({
    series: { kind: 0, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY },
    side: "buy",
    tokenSide: "long",
    qtySats: 10_000_000n,
    settlementRail: "btc",
    env: tradeEnv,
  });
  assert.equal(sampleTrade.ok, true);
  if (sampleTrade.ok) {
    assert.throws(
      () =>
        mapSeriesTradeToOrderQuote({
          network: "mutinynet",
          instrumentId: "inst-1",
          makerId: "desk-1",
          quoteId: null,
          preview: false,
          series: feeSeries,
          trade: sampleTrade.quote,
          userPk: HOLDER_KEY,
          operator: { operatorKey: OP_KEY },
          deadline: baseNow + 120,
          validUntil: baseNow + 60,
        }),
      /requires a non-empty quoteId/,
    );
    const prevMapped = mapSeriesTradeToOrderQuote({
      network: "mutinynet",
      instrumentId: "inst-1",
      makerId: "desk-1",
      quoteId: null,
      preview: true,
      series: feeSeries,
      trade: sampleTrade.quote,
      userPk: HOLDER_KEY,
      operator: { operatorKey: OP_KEY },
      deadline: baseNow + 120,
      validUntil: baseNow + 60,
    });
    assert.equal(prevMapped.wire.preview, true);
    assert.equal(prevMapped.wire.quote_id, null);
  }
});
