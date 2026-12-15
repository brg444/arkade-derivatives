import assert from "node:assert/strict";
import { test } from "vitest";

import { quoteSeriesBuyBySpend, quoteSeriesTrade, rankOrderQuotes } from "@arkade-os/derivatives-pricing";
import { DefaultVtxo, networks } from "@arkade-os/sdk";

import {
  bindOrderIntent,
  bindSeries,
  buildPlannedCovenantTx,
  planOrderFill,
  planSeriesMint,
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
  dummyCoin,
  testCheckpoint,
} from "./test-fixtures.js";

test("all 32 trade combinations bind to fillable orders with explicit minimums", { timeout: 15_000 }, async () => {
  const cp = testCheckpoint();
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

          // Deadline / validUntil consistency across all 32 combinations:
          // - builder refuses validUntil > deadline
          assert.throws(
            () =>
              mapSeriesTradeToOrderQuote({
                network: "mutinynet",
                instrumentId: instId,
                makerId: "desk-1",
                quoteId: "55".repeat(32),
                series: bound,
                trade: priced.quote,
                usdAssetId: USD_ASSET_ID,
                userPk: HOLDER_KEY,
                operator: { operatorKey: OP_KEY },
                deadline: baseNow + 30,
                validUntil: baseNow + 60,
              }),
            (err: unknown) => err instanceof VerificationError && err.code === "valid_until_after_deadline",
          );
          assert.equal(mapped.wire.preview, false);
          if (mapped.wire.preview) continue;
          // - verifier refuses wire quote with valid_until > deadline
          assert.throws(
            () =>
              verifyOrderQuote({
                venueUrl: "https://desk.example.com",
                network: "mutinynet",
                wire: { ...mapped.wire, deadline: baseNow + 120, valid_until: baseNow + 180 },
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
              }),
            (err: unknown) => err instanceof VerificationError && err.code === "valid_until_after_deadline",
          );
          // - ranking accepts live verified quote at baseNow and excludes expired deadline (30s) at 31s even with validUntil=60s
          const rankTarget = {
            instrumentId: instId,
            give: mapped.give,
            want: mapped.want.kind === "btc" ? { kind: "btc" as const } : { kind: "asset" as const, assetId: mapped.want.assetId },
            expectedAllowPartial: false,
          };
          assert.equal(rankOrderQuotes([verified], { ...rankTarget, nowSec: baseNow }).length, 1);
          assert.equal(
            rankOrderQuotes(
              [{ ...verified, deadline: baseNow + 30, validUntil: baseNow + 60 }],
              { ...rankTarget, nowSec: baseNow + 31 },
            ).length,
            0,
          );
          assert.equal(
            rankOrderQuotes(
              [{ ...verified, deadline: baseNow + 30, validUntil: baseNow + 60 }],
              { ...rankTarget, nowSec: baseNow + 10 },
            ).length,
            0,
          );

          const orderCoin = {
            ...dummyCoin(
              "71",
              mapped.order.orderPkScript,
              mapped.give.kind === "btc" ? mapped.give.amount : CARRIER_SATS,
            ),
            assets:
              mapped.give.kind === "asset"
                ? [{ assetId: mapped.give.assetId, amount: mapped.give.amount }]
                : [],
          };
          const contribution = mapped.want.kind === "btc" ? mapped.want.amount + CARRIER_SATS : CARRIER_SATS;
          const built = await buildPlannedCovenantTx(
            planOrderFill({
              order: mapped.order,
              orderCoin,
              takerSpends: [
                {
                  coin: dummyCoin("72", mmDefault.pkScript, contribution),
                  tapLeafScript: mmDefault.forfeit(),
                  tapTree: mmDefault.encode(),
                },
              ],
              takerReceivePkScript: mmDefault.pkScript,
              takerWantAssetInputs:
                mapped.want.kind === "asset" ? [{ takerSpendIndex: 0, amount: mapped.want.amount }] : undefined,
            }),
            { checkpoint: cp, network: networks.mutinynet },
          );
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
    // Builder and verifier share exact metadata validation: 64-hex firm quoteId, non-empty makerId/instrumentId.
    const badCases: { quoteId?: string | null; makerId?: string; instrumentId?: string; code: string }[] = [
      { quoteId: null, code: "invalid_quote_id" },
      { quoteId: "not-hex-quote-id", code: "invalid_quote_id" },
      { quoteId: "55".repeat(31), code: "invalid_quote_id" },
      { makerId: "", code: "invalid_quote" },
      { makerId: "   ", code: "invalid_quote" },
      { instrumentId: "", code: "invalid_quote" },
    ];
    for (const bad of badCases) {
      assert.throws(
        () =>
          mapSeriesTradeToOrderQuote({
            network: "mutinynet",
            instrumentId: bad.instrumentId ?? "inst-1",
            makerId: bad.makerId ?? "desk-1",
            quoteId: bad.quoteId !== undefined ? bad.quoteId : "55".repeat(32),
            preview: false,
            series: feeSeries,
            trade: sampleTrade.quote,
            userPk: HOLDER_KEY,
            operator: { operatorKey: OP_KEY },
            deadline: baseNow + 120,
            validUntil: baseNow + 60,
          }),
        (err: unknown) => err instanceof VerificationError && err.code === bad.code,
      );
    }
    assert.throws(
      () =>
        mapSeriesTradeToOrderQuote({
          network: "mutinynet",
          instrumentId: "inst-1",
          makerId: "desk-1",
          quoteId: "non-hex-preview",
          preview: true,
          series: feeSeries,
          trade: sampleTrade.quote,
          userPk: HOLDER_KEY,
          operator: { operatorKey: OP_KEY },
          deadline: baseNow + 120,
          validUntil: baseNow + 60,
        }),
      (err: unknown) => err instanceof VerificationError && err.code === "invalid_quote_id",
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

test("fixed-spend buy quotes rank highest notional on identical give and settle via planSeriesMint -> planOrderFill", async () => {
  const cp = testCheckpoint();
  const baseNow = Number(EXPIRY) - 90 * 86_400;
  const freshExpiry = baseNow + 7 * 86_400;
  const spec = { kind: 0 as const, strike1: 5_000_000n, strike2: 9_000_000n, expiry: EXPIRY };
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
  const envBase = { nowSec: baseNow, spotCents: 7_000_000, vol: 0.6, fundingRate: 0.05 };

  // 1. Competing BTC-rail fixed-spend quotes: identical give.amount, ranked highest want.amount (Long notional) first
  const spendSats = 10_000_000n;
  const qA = quoteSeriesBuyBySpend({
    series: spec,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats,
    env: { ...envBase, financingSpreadBps: 50, extrinsicSpreadBps: 150 },
  });
  const qB = quoteSeriesBuyBySpend({
    series: spec,
    tokenSide: "long",
    settlementRail: "btc",
    spendSats,
    env: { ...envBase, financingSpreadBps: 200, extrinsicSpreadBps: 450 },
  });
  assert.equal(qA.ok, true);
  assert.equal(qB.ok, true);
  if (!qA.ok || !qB.ok) return;

  const mapA = mapSeriesTradeToOrderQuote({
    network: "mutinynet",
    instrumentId: instId,
    makerId: "mm-tight",
    quoteId: "aa".repeat(32),
    series: bound,
    trade: qA.quote,
    userPk: HOLDER_KEY,
    operator: { operatorKey: OP_KEY },
    deadline: baseNow + 120,
    validUntil: baseNow + 60,
  });
  const mapB = mapSeriesTradeToOrderQuote({
    network: "mutinynet",
    instrumentId: instId,
    makerId: "mm-wide",
    quoteId: "bb".repeat(32),
    series: bound,
    trade: qB.quote,
    userPk: HOLDER_KEY,
    operator: { operatorKey: OP_KEY },
    deadline: baseNow + 120,
    validUntil: baseNow + 60,
  });
  const verA = verifyOrderQuote({
    venueUrl: "https://mm-a.example",
    network: "mutinynet",
    wire: mapA.wire,
    expectedInstrumentId: instId,
    expectedGive: { kind: "btc", amount: spendSats },
    expectedWant: { kind: "asset", assetId: bound.assetIds.longAssetId },
    minAcceptableWantAmount: qB.quote.qtySats,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec: baseNow,
  });
  const verB = verifyOrderQuote({
    venueUrl: "https://mm-b.example",
    network: "mutinynet",
    wire: mapB.wire,
    expectedInstrumentId: instId,
    expectedGive: { kind: "btc", amount: spendSats },
    expectedWant: { kind: "asset", assetId: bound.assetIds.longAssetId },
    minAcceptableWantAmount: qB.quote.qtySats,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec: baseNow,
  });
  const ranked = rankOrderQuotes([verB, verA], {
    instrumentId: instId,
    give: { kind: "btc", amount: spendSats },
    want: { kind: "asset", assetId: bound.assetIds.longAssetId },
    nowSec: baseNow,
    expectedAllowPartial: false,
  });
  assert.deepEqual(
    ranked.map((q) => q.makerId),
    ["mm-tight", "mm-wide"],
  );
  const winner = mapA;
  const notional = qA.quote.qtySats;

  // Tx 1: Winning MM mints exact `notional` Long + Short via standalone planSeriesMint
  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const mintBuilt = await buildPlannedCovenantTx(
    planSeriesMint({
      series: bound,
      mintLaneCoin: {
        ...dummyCoin("c1", bound.mintPkScript, CARRIER_SATS),
        assets: [{ assetId: bound.assetIds.controlAssetId, amount: 1n }],
        expiresAt: freshExpiry,
      },
      fundingSpends: [
        {
          coin: { ...dummyCoin("c2", mmDefault.pkScript, notional + 2n * CARRIER_SATS), expiresAt: freshExpiry },
          tapLeafScript: mmDefault.forfeit(),
          tapTree: mmDefault.encode(),
        },
      ],
      mintQty: notional,
      longPkScript: mmDefault.pkScript,
      shortPkScript: mmDefault.pkScript,
      nowSec: baseNow,
    }),
    { checkpoint: cp, network: networks.mutinynet },
  );

  // Tx 2: Winning MM feeds freshly minted Long output (vout 2) directly into OrderIntent.fill
  const mintedLongCoin = {
    txid: mintBuilt.arkTx.id,
    vout: 2,
    value: CARRIER_SATS,
    prevTx: mintBuilt.arkTx.unsignedTx,
    assets: [{ assetId: bound.assetIds.longAssetId, amount: notional }],
  };
  const fillBuilt = await buildPlannedCovenantTx(
    planOrderFill({
      order: winner.order,
      orderCoin: dummyCoin("c3", winner.order.orderPkScript, spendSats),
      takerSpends: [{ coin: mintedLongCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode() }],
      takerReceivePkScript: mmDefault.pkScript,
      takerWantAssetInputs: [{ takerSpendIndex: 0, amount: notional }],
    }),
    { checkpoint: cp, network: networks.mutinynet },
  );
  assert.equal(fillBuilt.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(fillBuilt.arkTx.getOutput(1).amount, spendSats);

  // 2. USD-rail fixed-spend quote preserves exact sub-cent spendUsdUnits through map + verify + rank
  const subCentSpend = 500_123_456n; // $500.123456 in 6-dec USD
  const qUsd = quoteSeriesBuyBySpend({
    series: spec,
    tokenSide: "long",
    settlementRail: "usd",
    spendUsdUnits: subCentSpend,
    usdDecimals: 6,
    env: envBase,
  });
  assert.equal(qUsd.ok, true);
  if (!qUsd.ok) return;
  const mapUsd = mapSeriesTradeToOrderQuote({
    network: "mutinynet",
    instrumentId: instId,
    makerId: "mm-usd",
    quoteId: "cc".repeat(32),
    series: bound,
    trade: qUsd.quote,
    usdAssetId: USD_ASSET_ID,
    userPk: HOLDER_KEY,
    operator: { operatorKey: OP_KEY },
    deadline: baseNow + 120,
    validUntil: baseNow + 60,
  });
  assert.deepEqual(mapUsd.give, { kind: "asset", assetId: USD_ASSET_ID, amount: subCentSpend });
  const verUsd = verifyOrderQuote({
    venueUrl: "https://mm-usd.example",
    network: "mutinynet",
    wire: mapUsd.wire,
    expectedInstrumentId: instId,
    expectedGive: { kind: "asset", assetId: USD_ASSET_ID, amount: subCentSpend },
    expectedWant: { kind: "asset", assetId: bound.assetIds.longAssetId },
    minAcceptableWantAmount: qUsd.quote.qtySats,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec: baseNow,
  });
  assert.equal(
    rankOrderQuotes([verUsd], {
      instrumentId: instId,
      give: { kind: "asset", assetId: USD_ASSET_ID, amount: subCentSpend },
      want: { kind: "asset", assetId: bound.assetIds.longAssetId },
      nowSec: baseNow,
      expectedAllowPartial: false,
    }).length,
    1,
  );
});
