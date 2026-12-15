import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { asset } from "@arkade-os/sdk";
import { bindOrderIntent } from "@arkade-os/derivatives-sdk";

import {
  buildV3Tx,
  execContractLeaf,
  makeAssetId,
  makeExtensionOutput,
  p2trScript,
  privKeyFromByte,
  scriptNumHex,
  TEST_OPERATOR_EXIT_DELAY,
  txidFromTag,
  xOnlyPub,
} from "./helpers.js";

describe("OrderIntent 4-rail VM execution (@arkade-os/vm)", () => {
  const opPub = xOnlyPub(privKeyFromByte(0x41));
  const userPub = xOnlyPub(privKeyFromByte(0x42));
  const takerPub = xOnlyPub(privKeyFromByte(0x43));
  const userScript = p2trScript(userPub);
  const takerScript = p2trScript(takerPub);

  const usdAsset = asset.AssetId.create(
    "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211",
    0,
  );
  const tokAsset = asset.AssetId.create(
    "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
    1,
  );
  const deadline = 1_750_000_600n;

  test("BTC -> BTC rail: overfunded partialFill and chained final fill", async () => {
    const order = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "btc", amount: 100_000n },
      want: { kind: "btc", amount: 100_000n },
      allowPartial: true,
      minFill: 10_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });

    const partialTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x01), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 40_330n, script: userScript },
        { amount: 60_000n, script: order.orderPkScript },
        { amount: 40_000n, script: takerScript },
      ],
    });
    const partialRes = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: partialTx,
      inputIndex: 0,
      prevouts: [
        { amount: 100_330n, script: order.orderPkScript },
        { amount: 40_000n, script: takerScript },
      ],
      stack: [scriptNumHex(40_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(partialRes.valid, true, `BTC->BTC partialFill failed: ${partialRes.error}`);

    const finalTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x01), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 60_000n, script: userScript },
        { amount: 60_000n, script: takerScript },
      ],
    });
    const finalRes = await execContractLeaf({
      contract: order.script,
      fnName: "fill",
      tx: finalTx,
      inputIndex: 0,
      prevouts: [
        { amount: 60_000n, script: order.orderPkScript },
        { amount: 60_000n, script: takerScript },
      ],
      clockUnix: Number(deadline) - 30,
    });
    assert.equal(finalRes.valid, true, `BTC->BTC final fill failed: ${finalRes.error}`);
  });

  test("BTC -> Asset rail: partialFill guards, limit price, remainder inflation, final fill, and cancel", async () => {
    const order = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "btc", amount: 100_000n },
      want: { kind: "asset", assetId: usdAsset.toString(), amount: 200_000n },
      allowPartial: true,
      minFill: 10_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });

    const mkAssetOut = (amount: bigint) =>
      makeExtensionOutput([
        asset.Packet.create([
          asset.AssetGroup.create(
            usdAsset,
            null,
            [asset.AssetInput.create(1, amount)],
            [asset.AssetOutput.create(0, amount)],
            [],
          ),
        ]),
      ]);

    const partialTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x10), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 60_000n, script: order.orderPkScript },
        { amount: 40_000n, script: takerScript },
        mkAssetOut(80_000n),
      ],
    });
    const prevs = [
      { amount: 100_000n, script: order.orderPkScript },
      { amount: 330n, script: takerScript },
    ];

    const okPartial = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: partialTx,
      inputIndex: 0,
      prevouts: prevs,
      stack: [scriptNumHex(40_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(okPartial.valid, true, `BTC->Asset partialFill failed: ${okPartial.error}`);

    const belowMinFill = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: partialTx,
      inputIndex: 0,
      prevouts: prevs,
      stack: [scriptNumHex(5_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(belowMinFill.valid, false, "expected partialFill below minFill to fail");

    const tinyRemTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x10), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 5_000n, script: order.orderPkScript },
        { amount: 95_000n, script: takerScript },
        mkAssetOut(190_000n),
      ],
    });
    const tinyRem = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: tinyRemTx,
      inputIndex: 0,
      prevouts: prevs,
      stack: [scriptNumHex(95_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(tinyRem.valid, false, "expected partialFill leaving remIn < minFill to fail");

    const belowLimitTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x10), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 60_000n, script: order.orderPkScript },
        { amount: 40_000n, script: takerScript },
        mkAssetOut(79_999n),
      ],
    });
    const belowLimit = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: belowLimitTx,
      inputIndex: 0,
      prevouts: prevs,
      stack: [scriptNumHex(40_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(belowLimit.valid, false, "expected partialFill below limit price to fail");

    const inflatedTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x10), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 100_001n, script: order.orderPkScript },
        { amount: 40_000n, script: takerScript },
        mkAssetOut(80_000n),
      ],
    });
    const inflated = await execContractLeaf({
      contract: order.script,
      fnName: "partialFill",
      tx: inflatedTx,
      inputIndex: 0,
      prevouts: prevs,
      stack: [scriptNumHex(40_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(inflated.valid, false, "expected partialFill inflating remainder above remIn to fail");

    // Final fill of remaining 60,000 sats -> 120,000 USD units
    const finalTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x12), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 60_000n, script: takerScript },
        mkAssetOut(120_000n),
      ],
    });
    const prevsFinal = [
      { amount: 60_000n, script: order.orderPkScript },
      { amount: 330n, script: takerScript },
    ];
    const okFinal = await execContractLeaf({
      contract: order.script,
      fnName: "fill",
      tx: finalTx,
      inputIndex: 0,
      prevouts: prevsFinal,
      clockUnix: Number(deadline) - 30,
    });
    assert.equal(okFinal.valid, true, `OrderIntent final fill failed: ${okFinal.error}`);

    // Cancel after deadline
    const cancelTx = buildV3Tx({
      inputs: [{ txid: txidFromTag(0x12), index: 0 }],
      outputs: [{ amount: 60_000n, script: userScript }],
    });
    const okCancel = await execContractLeaf({
      contract: order.script,
      fnName: "cancel",
      tx: cancelTx,
      inputIndex: 0,
      prevouts: [{ amount: 60_000n, script: order.orderPkScript }],
      clockUnix: Number(deadline) + 1,
    });
    assert.equal(okCancel.valid, true, `OrderIntent.cancel failed: ${okCancel.error}`);
  });

  test("Asset -> BTC and Asset -> Asset institutional $100k partialFill", async () => {
    const assetToBtc = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "asset", assetId: tokAsset.toString(), amount: 1_000_000n },
      want: { kind: "btc", amount: 1_000_000n },
      allowPartial: true,
      minFill: 10_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const a2bTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x14), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 400_000n, script: userScript },
        { amount: 330n, script: assetToBtc.orderPkScript },
        { amount: 330n, script: takerScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(
              tokAsset,
              null,
              [asset.AssetInput.create(0, 1_000_000n)],
              [
                asset.AssetOutput.create(1, 600_000n),
                asset.AssetOutput.create(2, 400_000n),
              ],
              [],
            ),
          ]),
        ]),
      ],
    });
    const a2bRes = await execContractLeaf({
      contract: assetToBtc.script,
      fnName: "partialFill",
      tx: a2bTx,
      inputIndex: 0,
      prevouts: [
        { amount: 330n, script: assetToBtc.orderPkScript },
        { amount: 400_330n, script: takerScript },
      ],
      stack: [scriptNumHex(400_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(a2bRes.valid, true, `Asset->BTC partialFill failed: ${a2bRes.error}`);

    const assetToAsset = bindOrderIntent({
      operatorKey: opPub,
      userPk: userPub,
      userPayoutKey: userPub,
      give: { kind: "asset", assetId: tokAsset.toString(), amount: 200_000_000n },
      want: { kind: "asset", assetId: usdAsset.toString(), amount: 100_000_000_000n },
      allowPartial: true,
      minFill: 20_000_000n,
      deadline,
      exitDelay: TEST_OPERATOR_EXIT_DELAY,
    });
    const a2aTx = buildV3Tx({
      inputs: [
        { txid: txidFromTag(0x15), index: 0 },
        { txid: txidFromTag(0x02), index: 0 },
      ],
      outputs: [
        { amount: 330n, script: userScript },
        { amount: 330n, script: assetToAsset.orderPkScript },
        { amount: 330n, script: takerScript },
        makeExtensionOutput([
          asset.Packet.create([
            asset.AssetGroup.create(
              tokAsset,
              null,
              [asset.AssetInput.create(0, 200_000_000n)],
              [
                asset.AssetOutput.create(1, 120_000_000n),
                asset.AssetOutput.create(2, 80_000_000n),
              ],
              [],
            ),
            asset.AssetGroup.create(
              usdAsset,
              null,
              [asset.AssetInput.create(1, 40_000_000_000n)],
              [asset.AssetOutput.create(0, 40_000_000_000n)],
              [],
            ),
          ]),
        ]),
      ],
    });
    const a2aRes = await execContractLeaf({
      contract: assetToAsset.script,
      fnName: "partialFill",
      tx: a2aTx,
      inputIndex: 0,
      prevouts: [
        { amount: 330n, script: assetToAsset.orderPkScript },
        { amount: 660n, script: takerScript },
      ],
      stack: [scriptNumHex(80_000_000n)],
      clockUnix: Number(deadline) - 60,
    });
    assert.equal(a2aRes.valid, true, `Asset->Asset $100k partialFill failed: ${a2aRes.error}`);

    // Verify tag-derived AssetId helper parity
    assert.equal(makeAssetId(0xbb, 0).groupIndex, 0);
  });
});
