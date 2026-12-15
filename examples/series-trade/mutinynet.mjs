// Read-only. The Operator and DIA observation are live. The issuance, wallet,
// volatility, funding rate and venue are examples. There is no funding step.
import assert from "node:assert/strict";
import { RestOperatorProvider } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { quoteSeriesTrade, seriesMaturitySplit } from "@arkade-os/derivatives-pricing";
import {
  bytesToHex, centsOf, deriveSeriesAssetIds, hexToBytes, mapSeriesTradeToOrderQuote,
  seriesId, verifyOrderQuote, xOnly,
} from "@arkade-os/derivatives-sdk";
import {
  decodeIntent, DIA_PUBKEYS, DIA_REGISTRY, DIA_RPC, diaKeyIndex, latestIntentCall,
} from "@arkade-os/derivatives-sdk/dia";

async function fetchLatestPinnedDiaIntent(signal) {
  const res = await fetch(DIA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"] }),
    signal,
  });
  if (!res.ok) throw Error(`DIA RPC HTTP ${res.status}`);
  const body = await res.json();
  if (body.error || typeof body.result !== "string") throw Error(body.error?.message ?? "DIA RPC empty result");
  const intent = decodeIntent(body.result);
  assert.ok(diaKeyIndex(intent, DIA_PUBKEYS) >= 0, "DIA signer key is not pinned");
  return intent;
}

const network = "mutinynet";
const server = new RestOperatorProvider("https://mutinynet.arkade.sh");
const [info, observation] = await Promise.all([
  server.getInfo(),
  fetchLatestPinnedDiaIntent(AbortSignal.timeout(15_000)),
]);
assert.equal(info.network, network);
// Revisit after a signer rotation. Do not auto-accept an unfamiliar Operator.
assert.equal(info.signerPubkey, "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a");
const operator = { operatorKey: xOnly(hexToBytes(info.signerPubkey)) };
const nowSec = Math.floor(Date.now() / 1000);
assert.ok(observation.time <= nowSec && nowSec - observation.time <= 300, "need a current DIA print");
const spot = centsOf(observation.price);
const qtySats = 100_000n;
const series = {
  network, kind: /** @type {const} */ (0), strike1: spot * 9n / 10n, strike2: spot * 12n / 10n,
  expiry: BigInt(Math.ceil((nowSec + 30 * 86400) / 300) * 300),
};
const expectedInstrumentId = seriesId(series);
const assetIds = deriveSeriesAssetIds("11".repeat(32));
const userPk = schnorr.getPublicKey(new Uint8Array(32).fill(2));
const priced = quoteSeriesTrade({
  series, qtySats, side: "buy", tokenSide: "long", settlementRail: "btc",
  env: { nowSec, spotCents: Number(spot), vol: 0.55, fundingRate: 0.05 },
});
if (!priced.ok) throw Error("reason" in priced ? priced.reason : "quote failed");
const { wire } = mapSeriesTradeToOrderQuote({
  network, instrumentId: expectedInstrumentId, series: { assetIds }, trade: priced.quote,
  makerId: "example", quoteId: "55".repeat(32), userPk, operator, exitDelay: info.unilateralExitDelay,
  validUntil: nowSec + 60, deadline: nowSec + 120,
});

// The wallet sets a maximum spend, token identity and minimum quantity before
// accepting the quoted price. A swapped token must fail even at the same price.
const price = priced.quote.priceSats;
assert.ok(price > 0n && price <= 20_000n, "outside the example wallet budget");
function check(offer) {
  return verifyOrderQuote({
    network, operator, nowSec, expectedInstrumentId, wire: offer,
    venueUrl: "https://example.invalid", userPkHex: bytesToHex(userPk),
    expectedExitDelay: info.unilateralExitDelay, expectedAllowPartial: false,
    expectedGive: { kind: "btc", amount: price },
    expectedWant: { kind: "asset", assetId: assetIds.longAssetId },
    minAcceptableWantAmount: qtySats,
  });
}
check(wire);
assert.throws(() => check({ ...wire, want: { ...wire.want, asset_id: assetIds.shortAssetId } }),
  error => error instanceof Error && "code" in error && error.code === "want_asset_mismatch");
console.log("Mutinynet preview with synthetic tokens. Nothing signed or funded.");
console.log("Operator version", info.version || "undisclosed", "exit delay (seconds)", info.unilateralExitDelay);
console.log("DIA BTC/USD (cents)", spot, "sample", new Date(observation.time * 1000).toISOString());
console.log("Long units", qtySats, "model cost (sats)", price, "wrong token rejected");
console.table([series.strike1, spot, series.strike2].map(price => ({
  fixingCents: price, ...seriesMaturitySplit({ ...series, qty: qtySats, price }),
})));
