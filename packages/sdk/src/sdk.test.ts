import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  computeNclLoanTerms,
  quoteSeriesOpen,
  quoteSeriesTrade,
} from "@arkade-os/derivatives-pricing";
import {
  ArkAddress,
  asset,
  CSVMultisigTapscript,
  DefaultVtxo,
  Extension,
  getArkPsbtFields,
  OperatorKeyTweak,
  Proof,
  SingleKey,
  Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindBilateralOption,
  bindOrderIntent,
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesGenesisVault,
  bindSeriesOpenIntent,
  buildOptionClose,
  buildOptionFill,
  buildOptionIntentCancel,
  buildOptionSettle,
  buildOptionSettleDiaBackup,
  buildOrderCancel,
  buildOrderFill,
  buildOrderPartialFill,
  buildSeriesAtomicOpen,
  buildSeriesExitFill,
  buildSeriesGenesisOutputs,
  buildSeriesGenesisVaultBind,
  buildSeriesOpenCancel,
  buildSeriesTokenBurn,
  buildSeriesVaultBurn,
  buildSeriesVaultMerge,
  buildSeriesVaultRedeem,
  btcUsdFixDigest,
  bytesToHex,
  calcArkadeProofSighash,
  canonicalizeQuorum2of3,
  CARRIER_SATS,
  decodePositionState,
  encodePositionState,
  formatSeriesSymbol,
  freshMarkDigest,
  fundingIndexDigest,
  hexToBytes,
  mapSeriesTradeToOrderQuote,
  marketId,
  POSITION_MODE_LINEAR_LONG,
  positionStateExtensionPacket,
  requiredOpenIntentFundingSats,
  seriesId,
  seriesVaultRemainderTopUpSats,
  signOptionClose,
  signPositionState,
  signReboardProof,
  signSeriesGenesisBind,
  STATE_PACKET_BYTES,
  STATE_PACKET_TYPE,
  submitEmulatorOffchain,
  symbolHash,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  VerificationError,
  verifyFilledSatoraPayoutCoin,
  verifyOrderQuote,
  verifyPositionStateSigs,
  verifyQuorum2of3,
  verifySeriesDescriptor,
  verifySeriesExitQuote,
  verifySeriesGenesis,
  verifySeriesOpenQuote,
  verifySeriesSatoraSwapBinding,
} from "./index.js";

function privFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return raw;
}

function xOnlyFromByte(b: number): Uint8Array {
  return schnorr.getPublicKey(privFromByte(b));
}

function p2trFromKey(xOnlyKey: Uint8Array): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 0x51;
  out[1] = 0x20;
  out.set(xOnlyKey, 2);
  return out;
}

const OP_KEY = xOnlyFromByte(0x01);
const WRITER_KEY = xOnlyFromByte(0x02);
const HOLDER_KEY = xOnlyFromByte(0x03);
const ORACLE_A_KEY = xOnlyFromByte(0x04);
const ORACLE_B_KEY = xOnlyFromByte(0x05);
const ORACLE_C_KEY = xOnlyFromByte(0x06);
const BACKUP_A_KEY = xOnlyFromByte(0x07);
const BACKUP_B_KEY = xOnlyFromByte(0x08);
const PUBLISHER_KEY = xOnlyFromByte(0x09);
const PAYOUT_KEY = xOnlyFromByte(0x0a);
const KEEPER_A_KEY = xOnlyFromByte(0x0b);
const KEEPER_B_KEY = xOnlyFromByte(0x0c);

const GENESIS_TXID = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const USD_ASSET_ID = asset.AssetId.create(
  "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211",
  0,
).toString();
const EXPIRY = 1_806_048_000n;
const DEADLINE = 1_750_000_600n;

function dummyPrevTx(pkScript: Uint8Array, amount: bigint): Uint8Array {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: "00".repeat(32), index: 0 });
  tx.addOutput({ script: pkScript, amount });
  return tx.unsignedTx;
}

function testCheckpoint(): CSVMultisigTapscript.Type {
  return CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: 2_048n },
    pubkeys: [OP_KEY],
  });
}

test("cross-language Go vs TypeScript native arkd Taproot pkScript parity across all 8 contracts", () => {
  const goldenPath = new URL("../../contracts/go/golden_native_pkscripts.json", import.meta.url);
  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Record<string, string>;

  const option = bindBilateralOption({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    side: 1,
    kind: 7,
    strike: 2_400_000n,
    limit: 8_000_000n,
    collateral: 5_000_000n,
    premium: 3_000_000n,
    fundingMode: 1,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAmount: 2_000_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    exitDelay: 2_048n,
    writerPk: WRITER_KEY,
    writerPayoutKey: WRITER_KEY,
    holderPk: HOLDER_KEY,
    holderPayoutKey: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });

  const genVault = bindSeriesGenesisVault({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    publisherPk: PUBLISHER_KEY,
    exitDelay: 2_048n,
  });

  const series = bindSeries({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });

  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  const exitIntent = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  const orderIntent = bindOrderIntent({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 200_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline: DEADLINE,
    exitDelay: 2_048n,
  });

  assert.equal(bytesToHex(option.vaultPkScript), golden.OptionVault, "OptionVault pkScript mismatch");
  assert.equal(bytesToHex(option.intentPkScript), golden.OptionIntent, "OptionIntent pkScript mismatch");
  assert.equal(bytesToHex(genVault.pkScript), golden.SeriesGenesisVault, "SeriesGenesisVault pkScript mismatch");
  assert.equal(bytesToHex(series.vaultPkScript), golden.SeriesVault, "SeriesVault pkScript mismatch");
  assert.equal(bytesToHex(series.mintPkScript), golden.SeriesMint, "SeriesMint pkScript mismatch");
  assert.equal(bytesToHex(openIntent.intentPkScript), golden.SeriesOpenIntent, "SeriesOpenIntent pkScript mismatch");
  assert.equal(bytesToHex(exitIntent.intentPkScript), golden.SeriesExitIntent, "SeriesExitIntent pkScript mismatch");
  assert.equal(bytesToHex(orderIntent.orderPkScript), golden.OrderIntent, "OrderIntent pkScript mismatch");
});

test("native arkd covenant spends attach OperatorKeyTweak and cancelCltv sets lockTime + sequence", async () => {
  const option = bindBilateralOption({
    operatorKey: OP_KEY,
    side: 1,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });
  const cp = testCheckpoint();

  // cancelCltv on OptionIntent must set lockTime = deadline and sequence = 0xfffffffe on both arkTx and checkpoint
  const intentCoin = {
    txid: "aa".repeat(32),
    vout: 0,
    value: 500_000n,
    prevTx: dummyPrevTx(option.intentPkScript, 500_000n),
  };
  const cancelAuto = buildOptionIntentCancel({ option, intentCoin, auto: true, checkpoint: cp });
  assert.equal(cancelAuto.arkTx.lockTime, Number(DEADLINE));
  assert.equal(cancelAuto.checkpoints[0]!.lockTime, Number(DEADLINE));
  assert.equal(cancelAuto.arkTx.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelAuto.checkpoints[0]!.getInput(0).sequence, 0xfffffffe);

  // Native OptionIntent spend carries deduplicated OperatorKeyTweak hashes for sibling covenant leaves
  // (cancel and cancelAuto share identical refundToUser bytecode, so cancelCltv reveals finalize's hash = 1).
  const tweaks = getArkPsbtFields(cancelAuto.arkTx, 0, OperatorKeyTweak);
  assert.ok(tweaks.length > 0 && tweaks[0]!.length === 1, "expected arkadetweak hash for sibling finalize covenant path");

  // Cooperative close signing produces valid BIP-340 signatures over checkpoint-bound ArkadeTapSighash
  const vaultCoin = {
    txid: "bb".repeat(32),
    vout: 0,
    value: 5_000_000n,
    prevTx: dummyPrevTx(option.vaultPkScript, 5_000_000n),
  };
  const closeOuts = [
    { script: option.holderPkScript, amount: 2_000_000n },
    { script: option.writerPkScript, amount: 3_000_000n },
  ];
  const settlement = {
    vault: { script: option.vaultScript, coin: vaultCoin },
    fixing: { price: 1n, time: EXPIRY, intentExpiry: EXPIRY + 60n, nonce: 1n,
      sig: new Uint8Array(64), oracleSig: new Uint8Array(64), diaKey: 0n },
    payouts: closeOuts,
    checkpoint: cp,
  };
  assert.throws(() => buildOptionSettle(settlement), /DIA signature/);
  assert.throws(() => buildOptionSettleDiaBackup({ ...settlement, backupIdx: 0 }), /DIA signature/);

  const wSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: DEADLINE,
    signer: privFromByte(0x02),
    checkpoint: cp,
  });
  const hSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: DEADLINE,
    signer: privFromByte(0x03),
    checkpoint: cp,
  });
  assert.deepEqual(wSign.sighash, hSign.sighash);
  assert.equal(schnorr.verify(wSign.signature, wSign.sighash, WRITER_KEY), true);
  assert.equal(schnorr.verify(hSign.signature, hSign.sighash, HOLDER_KEY), true);
  const closed = buildOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    writerSig: wSign.signature,
    holderSig: hSign.signature,
    closeDeadline: DEADLINE,
    checkpoint: cp,
  });
  assert.equal(getArkPsbtFields(closed.arkTx, 0, OperatorKeyTweak)[0]!.length >= 4, true);
});

test("borrower-funded 330-sat Long carrier, kind 0 & kind 1 quorum redeem, exit, burn, merge, and genesis bind signing", async () => {
  const cp = testCheckpoint();
  const genVault = bindSeriesGenesisVault({ operatorKey: OP_KEY, publisherPk: PUBLISHER_KEY });
  const series = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });

  // signSeriesGenesisBind signs exact checkpoint-bound ArkadeTapSighash
  const laneCoin = {
    txid: GENESIS_TXID,
    vout: 0,
    value: CARRIER_SATS,
    prevTx: dummyPrevTx(genVault.pkScript, CARRIER_SATS),
  };
  const signedBind = await signSeriesGenesisBind({
    genesisVault: genVault,
    laneCoin,
    controlAssetId: series.assetIds.controlAssetId,
    mintPkScript: series.mintPkScript,
    mintProgramKey: series.mintProgramKey,
    publisherSigner: privFromByte(0x09),
    checkpoint: cp,
  });
  assert.equal(schnorr.verify(signedBind.signature, signedBind.sighash, PUBLISHER_KEY), true);

  // SeriesOpenIntent requires collateral + 330 sats (borrower-funded carrier)
  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: DEADLINE,
  });
  assert.equal(openIntent.requiredFundingSats, requiredOpenIntentFundingSats(4_400_000n));

  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const mmCoin = {
    txid: "cc".repeat(32),
    vout: 0,
    value: 660n, // 330 payout USD carrier + 330 MM Short carrier (ZERO MM dust subsidy for user Long!)
    prevTx: dummyPrevTx(mmDefault.pkScript, 660n),
  };
  const mintLane = {
    txid: "dd".repeat(32),
    vout: 0,
    value: CARRIER_SATS,
    prevTx: dummyPrevTx(series.mintPkScript, CARRIER_SATS),
    expiresAt: 1_760_000_000,
  };

  // Rejects locked == collateral (missing 330-sat borrower Long carrier)
  assert.throws(
    () =>
      buildSeriesAtomicOpen({
        series,
        controlAssetId: series.assetIds.controlAssetId,
        mintLaneCoin: mintLane,
        openIntent,
        intentCoin: {
          txid: "ee".repeat(32),
          vout: 0,
          value: 4_400_000n,
          prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n),
          expiresAt: 1_760_000_000,
        },
        mmSpends: [{ coin: mmCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode(), expiresAt: 1_760_000_000 }],
        mmShortPkScript: mmDefault.pkScript,
        mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
        nowSec: 1_750_000_000,
        checkpoint: cp,
      }),
    /underfunded/,
  );

  // Accepts locked == collateral + 330n with exact balanced Bitcoin outputs (zero MM dust subsidy!)
  const builtOpen = buildSeriesAtomicOpen({
    series,
    controlAssetId: series.assetIds.controlAssetId,
    mintLaneCoin: mintLane,
    openIntent,
    intentCoin: {
      txid: "ee".repeat(32),
      vout: 0,
      value: 4_400_000n + CARRIER_SATS,
      prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS),
      expiresAt: 1_760_000_000,
    },
    mmSpends: [{ coin: mmCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode(), expiresAt: 1_760_000_000 }],
    mmShortPkScript: mmDefault.pkScript,
    mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
    nowSec: 1_750_000_000,
    checkpoint: cp,
  });
  assert.equal(builtOpen.arkTx.getOutput(1).amount, 4_400_000n);
  assert.equal(builtOpen.arkTx.getOutput(3).amount, CARRIER_SATS);

  // Runway check refuses coin expiring within 24h
  assert.throws(
    () =>
      buildSeriesAtomicOpen({
        series,
        controlAssetId: series.assetIds.controlAssetId,
        mintLaneCoin: { ...mintLane, expiresAt: 1_750_001_000 },
        openIntent,
        intentCoin: {
          txid: "ee".repeat(32),
          vout: 0,
          value: 4_400_000n + CARRIER_SATS,
          prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS),
          expiresAt: 1_760_000_000,
        },
        mmSpends: [{ coin: mmCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode(), expiresAt: 1_760_000_000 }],
        mmShortPkScript: mmDefault.pkScript,
        mmPayoutAssetInputs: [{ mmSpendIndex: 0, amount: 1_000_000_000n }],
        nowSec: 1_750_000_000,
        checkpoint: cp,
      }),
    /runway too short/,
  );

  // Kind 1 (Inverse Put Spread) quorum redemption works identically through buildSeriesVaultRedeem
  const [sample] = JSON.parse(readFileSync(new URL("../../contracts/go/dia_samples.json", import.meta.url), "utf8"));
  const putSeries = bindSeries({
    operatorKey: OP_KEY,
    kind: 1,
    strike1: 6_000_000n,
    strike2: 3_000_000n,
    expiry: BigInt(sample.expiry),
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  assert.equal(formatSeriesSymbol({ kind: 1, strike1: 5_000_000n, strike2: 3_000_000n, expiry: EXPIRY }), "PUT-20270326-K50000-F30000");

  const digest = btcUsdFixDigest({
    expiry: BigInt(sample.expiry), cents: BigInt(sample.cents), time: BigInt(sample.sampleTime),
  });
  const sigB = schnorr.sign(digest, privFromByte(0x05));
  const sigC = schnorr.sign(digest, privFromByte(0x06));

  const putVaultCoin = { txid: "f1".repeat(32), vout: 0, value: 4_000_000n, prevTx: dummyPrevTx(putSeries.vaultPkScript, 4_000_000n) };
  const tokCoin = { txid: "f2".repeat(32), vout: 0, value: CARRIER_SATS, prevTx: dummyPrevTx(mmDefault.pkScript, CARRIER_SATS) };
  const redemption: Parameters<typeof buildSeriesVaultRedeem>[0] = {
    series: putSeries,
    side: "long",
    vaultCoin: putVaultCoin,
    tokenSpends: [{ coin: tokCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode() }],
    tokenInputs: [{ tokenSpendIndex: 0, amount: 4_000_000n }],
    burnQty: 4_000_000n,
    fixing: {
      price: BigInt(sample.rawPrice),
      time: BigInt(sample.sampleTime),
      nonce: BigInt(sample.nonce),
      intentExpiry: BigInt(sample.intentExpiry),
      diaKey: 0n,
      sig: hexToBytes(sample.sigHex),
    },
    quorum: [{ idx: 2, sig: sigC }, { idx: 1, sig: sigB }],
    recipientPkScript: mmDefault.pkScript,
    checkpoint: cp,
  };
  assert.throws(() => buildSeriesVaultRedeem({
    ...redemption, fixing: { ...redemption.fixing, diaKey: 1n },
  }), /diaKey/);
  const putRedeem = buildSeriesVaultRedeem(redemption);
  // The put pays floor(qty * (strike - spot) / spot) plus the returned carrier.
  const putPayout = 4_000_000n * (6_000_000n - 5_295_025n) / 5_295_025n;
  assert.equal(putRedeem.arkTx.getOutput(0).amount, 4_000_000n - putPayout);
  assert.equal(putRedeem.arkTx.getOutput(1).amount, putPayout + CARRIER_SATS);

  // Burn, merge, open cancel, and exit fill helpers build clean balanced transactions
  const merged = buildSeriesVaultMerge({
    series,
    coinA: { txid: "11".repeat(32), vout: 0, value: 1_000_000n, prevTx: dummyPrevTx(series.vaultPkScript, 1_000_000n) },
    coinB: { txid: "22".repeat(32), vout: 0, value: 2_000_000n, prevTx: dummyPrevTx(series.vaultPkScript, 2_000_000n) },
    checkpoint: cp,
  });
  assert.equal(merged.arkTx.getOutput(0).amount, 3_000_000n);

  const burned = buildSeriesVaultBurn({
    series,
    vaultCoin: { txid: "33".repeat(32), vout: 0, value: 4_400_000n, prevTx: dummyPrevTx(series.vaultPkScript, 4_400_000n) },
    tokenSpends: [{ coin: tokCoin, tapLeafScript: mmDefault.forfeit(), tapTree: mmDefault.encode() }],
    longInputs: [{ tokenSpendIndex: 0, amount: 4_400_000n }],
    shortInputs: [{ tokenSpendIndex: 0, amount: 4_400_000n }],
    burnQty: 4_400_000n,
    recipientPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(burned.arkTx.getOutput(0).amount, 4_400_000n + CARRIER_SATS);

  const exitIntent = bindSeriesExitIntent({ operatorKey: OP_KEY, userPk: HOLDER_KEY, minBtcOut: 4_400_000n, deadline: DEADLINE });
  const exitFilled = buildSeriesExitFill({
    exitIntent,
    intentCoin: {
      txid: "44".repeat(32),
      vout: 0,
      value: CARRIER_SATS,
      prevTx: dummyPrevTx(exitIntent.intentPkScript, CARRIER_SATS),
      assets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    },
    mmSpends: [{
      coin: { txid: "55".repeat(32), vout: 0, value: 4_400_000n + CARRIER_SATS, prevTx: dummyPrevTx(mmDefault.pkScript, 4_400_000n + CARRIER_SATS) },
      tapLeafScript: mmDefault.forfeit(),
      tapTree: mmDefault.encode(),
    }],
    mmTokenPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(exitFilled.arkTx.getOutput(0).amount, 4_400_000n + CARRIER_SATS);

  const openCanceled = buildSeriesOpenCancel({
    openIntent,
    intentCoin: { txid: "66".repeat(32), vout: 0, value: 4_400_000n + CARRIER_SATS, prevTx: dummyPrevTx(openIntent.intentPkScript, 4_400_000n + CARRIER_SATS) },
    auto: true,
    checkpoint: cp,
  });
  assert.equal(openCanceled.arkTx.lockTime, Number(DEADLINE));
});

test("zero-trust genesis audit blocks C1 & Case E attacks and flags structuralOnly offline checks", () => {
  const cp = testCheckpoint();
  const genVault = bindSeriesGenesisVault({ operatorKey: OP_KEY, publisherPk: PUBLISHER_KEY });
  const pubScript = p2trFromKey(PUBLISHER_KEY);
  const { outputs: genOuts } = buildSeriesGenesisOutputs({
    genesisVaultPkScript: genVault.pkScript,
    publisherPkScript: pubScript,
    laneCount: 2,
    totalInputSats: 2_000n,
  });
  const genesisTx = new Transaction({ version: 3 });
  genesisTx.addInput({ txid: "77".repeat(32), index: 0 });
  for (const o of genOuts) genesisTx.addOutput(o);
  const genId = genesisTx.id.toLowerCase();

  const series = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: genId,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });

  // Build valid placeholder burn tx
  const burnPkt = asset.Packet.create([
    asset.AssetGroup.create(asset.AssetId.fromString(series.assetIds.longAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
    asset.AssetGroup.create(asset.AssetId.fromString(series.assetIds.shortAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
  ]);
  const placeholderBurnTx = new Transaction({ version: 3 });
  placeholderBurnTx.addInput({ txid: genId, index: 2 });
  placeholderBurnTx.addOutput({ script: pubScript, amount: 1_340n });
  placeholderBurnTx.addOutput(Extension.create([burnPkt]).txOut());

  const makeBind = (vout: number) => {
    const lane = { txid: genId, vout, value: CARRIER_SATS, prevTx: genesisTx.unsignedTx };
    const built = buildSeriesGenesisVaultBind({
      genesisVault: genVault,
      laneCoin: lane,
      controlAssetId: series.assetIds.controlAssetId,
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintProgramKey,
      publisherSig: new Uint8Array(64).fill(1),
      checkpoint: cp,
    });
    return { tx: built.arkTx, cpTx: built.checkpoints[0]! };
  };
  const b0 = makeBind(0);
  const b1 = makeBind(1);
  const cpMap = new Map<string, { txid: string; vout: number }>([
    [`${b0.cpTx.id.toLowerCase()}:0`, { txid: genId, vout: 0 }],
    [`${b1.cpTx.id.toLowerCase()}:0`, { txid: genId, vout: 1 }],
    [`${genId}:2`, { txid: genId, vout: 2 }],
  ]);
  const resolveSpentOutpoint = (txid: string, vout: number) => cpMap.get(`${txid.toLowerCase()}:${vout}`) ?? null;
  const mintHex = bytesToHex(series.mintPkScript);

  // Offline without liveControlHolders -> structuralOnly = true
  const offline = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.structuralOnly, true);

  // Full live audit passes when both lanes sit at SeriesMint
  const liveOk = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
    liveControlHolders: [
      { txid: b0.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
      { txid: b1.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
    ],
  });
  assert.equal(liveOk.ok, true);
  assert.equal(liveOk.structuralOnly, false);

  // C1 Attack 1: duplicate [b0, b0] rejected
  const dupBind = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b0.tx],
    resolveSpentOutpoint,
  });
  assert.equal(dupBind.ok, false);
  assert.ok(dupBind.errors.some((e) => e.includes("duplicate bindTx")));

  // C1 Attack 2: leaked controlAsset held at publisher key rejected
  const leaked = verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx, b1.tx],
    resolveSpentOutpoint,
    liveControlHolders: [
      { txid: b0.tx.id, vout: 0, pkScriptHex: mintHex, amount: 1n },
      { txid: b1.tx.id, vout: 0, pkScriptHex: bytesToHex(pubScript), amount: 1n },
    ],
  });
  assert.equal(leaked.ok, false);
  assert.ok(leaked.errors.some((e) => e.includes("not SeriesMint")));

  // Case E Attack: Long/Short controlled by foreign asset instead of ByGroup(0) rejected
  const foreignRef = asset.AssetRef.fromId(asset.AssetId.fromString(USD_ASSET_ID));
  const evilPkt = asset.Packet.create([
    asset.AssetGroup.create(null, null, [], [asset.AssetOutput.create(0, 1n)], []),
    asset.AssetGroup.create(null, foreignRef, [], [asset.AssetOutput.create(1, 1n)], []),
    asset.AssetGroup.create(null, foreignRef, [], [asset.AssetOutput.create(1, 1n)], []),
  ]);
  const evilGenesis = new Transaction({ version: 3 });
  evilGenesis.addInput({ txid: "88".repeat(32), index: 0 });
  evilGenesis.addOutput({ script: genVault.pkScript, amount: CARRIER_SATS });
  evilGenesis.addOutput({ script: pubScript, amount: 1_000n });
  evilGenesis.addOutput(Extension.create([evilPkt]).txOut());
  const evilRes = verifySeriesGenesis({
    genesisTx: evilGenesis,
    genesisVaultPkScript: genVault.pkScript,
    mintPkScript: series.mintPkScript,
    placeholderBurnTx,
    bindTxs: [b0.tx],
  });
  assert.equal(evilRes.ok, false);
  assert.ok(evilRes.errors.some((e) => e.includes("reference group 0")));
});

test("zero-trust verifiers reject adversarial Cases A-D, mainnet unpinned keys, and bad Satora bindings", () => {
  const nowSec = 1_750_000_000;
  const boundMainnet = bindSeries({
    operatorKey: OP_KEY,
    hrp: "ark",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const sid = seriesId({ network: "bitcoin", kind: 0, strike1: 2_400_000n, strike2: 8_000_000n, expiry: EXPIRY });
  const wireSeries = {
    series_id: sid,
    symbol: formatSeriesSymbol({ kind: 0, strike1: 2_400_000n, strike2: 8_000_000n, expiry: EXPIRY }),
    network: "bitcoin",
    kind: 0 as const,
    strike1: "2400000",
    strike2: "8000000",
    expiry: Number(EXPIRY),
    genesis_txid: GENESIS_TXID,
    control_asset_id: boundMainnet.assetIds.controlAssetId,
    long_asset_id: boundMainnet.assetIds.longAssetId,
    short_asset_id: boundMainnet.assetIds.shortAssetId,
    vault_address: boundMainnet.vaultAddress,
    mint_address: boundMainnet.mintAddress,
    vault_pk_script: bytesToHex(boundMainnet.vaultPkScript),
    mint_pk_script: bytesToHex(boundMainnet.mintPkScript),
    oracle_pk: bytesToHex(ORACLE_A_KEY),
    oracle_b_pk: bytesToHex(ORACLE_B_KEY),
    oracle_c_pk: bytesToHex(ORACLE_C_KEY),
    backup_pk_a: bytesToHex(BACKUP_A_KEY),
    backup_pk_b: bytesToHex(BACKUP_B_KEY),
    keeper_pk_a: bytesToHex(KEEPER_A_KEY),
    keeper_pk_b: bytesToHex(KEEPER_B_KEY),
    lane_count: 8,
  };

  // Mainnet refuses unpinned backup/oracle keys
  assert.throws(
    () =>
      verifySeriesDescriptor({
        wire: wireSeries,
        expectedNetwork: "bitcoin",
        operator: { operatorKey: OP_KEY },
        pins: { oraclePkHex: bytesToHex(ORACLE_A_KEY) },
      }),
    (err) => err instanceof VerificationError && err.code === "mainnet_pin_required",
  );

  // P3-1: Mainnet requires all 7 independent pins (3 oracles, 2 guardians, 2 keepers); omitting or mismatching any fails
  const all7Pins = {
    oraclePkHex: bytesToHex(ORACLE_A_KEY),
    oracleBPkHex: bytesToHex(ORACLE_B_KEY),
    oracleCPkHex: bytesToHex(ORACLE_C_KEY),
    backupPkAHex: bytesToHex(BACKUP_A_KEY),
    backupPkBHex: bytesToHex(BACKUP_B_KEY),
    keeperPkAHex: bytesToHex(KEEPER_A_KEY),
    keeperPkBHex: bytesToHex(KEEPER_B_KEY),
  };
  for (const field of Object.keys(all7Pins) as Array<keyof typeof all7Pins>) {
    const omitted = { ...all7Pins };
    delete omitted[field];
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: omitted,
        }),
      (err) => err instanceof VerificationError && err.code === "mainnet_pin_required",
      `mainnet must require pinned ${field}`,
    );
    assert.throws(
      () =>
        verifySeriesDescriptor({
          wire: wireSeries,
          expectedNetwork: "bitcoin",
          operator: { operatorKey: OP_KEY },
          pins: { ...all7Pins, [field]: bytesToHex(WRITER_KEY) },
        }),
      (err) => err instanceof VerificationError && err.code === "key_pin_mismatch",
      `mainnet must reject mismatched ${field}`,
    );
  }

  // Mainnet passes when all 7 keys are pinned and match
  const verifiedSeries = verifySeriesDescriptor({
    wire: wireSeries,
    expectedNetwork: "bitcoin",
    operator: { operatorKey: OP_KEY },
    pins: all7Pins,
  });

  const userPayoutHex = bytesToHex(p2trFromKey(PAYOUT_KEY));
  const evilPayoutHex = bytesToHex(p2trFromKey(WRITER_KEY));
  const honestRailA = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    series: verifiedSeries,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAmount: 2_000_000n, // $1,000 @ $50,000 spot
    deadline: BigInt(nowSec + 120),
  });
  const baseRailAWire = {
    quote_id: "ab".repeat(32),
    mm_id: "mm-1",
    series_id: sid,
    preview: false,
    payout_rail: "btc" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: "2000000",
    payout_asset_id: null,
    payout_pk_script: userPayoutHex,
    intent_address: honestRailA.intentAddress,
    intent_pk_script: bytesToHex(honestRailA.intentPkScript),
    deadline: nowSec + 120,
    valid_until: nowSec + 120,
    min_coin_expiry: nowSec + 86_400,
  };

  // Control: honest Rail A passes
  const verifiedOpen = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailAWire,
    series: verifiedSeries,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: userPayoutHex,
    maxCollateralSats: 4_444_000n,
    walletSpotCents: 5_000_000,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedOpen.requiredFundingSats, 4_400_000n + CARRIER_SATS);

  // Case A: desk redirects payout_pk_script -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_pk_script: evilPayoutHex },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_script_mismatch",
  );

  // Case B: $1,000 loan paid as 331 sats -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_amount: "331" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_below_loan_value",
  );

  // Case C: collateral exceeds wallet cap -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, btc_notional_sats: "100000000" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "collateral_exceeds_cap",
  );

  // Case D: Rail B junk asset or wrong units -> rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: {
          ...baseRailAWire,
          payout_rail: "usd",
          payout_asset_id: "00".repeat(34),
          payout_amount: "1",
        },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "payout_asset_mismatch",
  );

  // Satora VHTLC binding enforces funding coins >= collateral + carrier AND expiry > refund + 30m
  const vhtlcAddr = new ArkAddress(OP_KEY, PAYOUT_KEY, "ark").encode();
  const satoraOk = verifySeriesSatoraSwapBinding({
    quote: verifiedOpen,
    vhtlcAddress: vhtlcAddr,
    createdFundSats: 2_000_000n,
    swapMinSats: 10_000n,
    swapMaxSats: 10_000_000n,
    vhtlcRefundLocktimeSec: nowSec + 3_600,
    evmRefundLocktimeSec: nowSec + 1_800,
    swapCreatedAtSec: nowSec,
    fundingCoins: [{ valueSats: 4_400_000n + CARRIER_SATS, expiresAtSec: nowSec + 86_400 }],
    nowSec,
  });
  assert.equal(satoraOk.requiredCoinExpirySec, nowSec + 3_600 + 1_800);

  // Exit quote verifier validates usd_repay pinned asset and full Bitcoin return
  const boundExit = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: BigInt(nowSec + 120),
  });
  const verifiedExit = verifySeriesExitQuote({
    deskUrl: "https://desk.example",
    wire: {
      quote_id: "cd".repeat(32),
      mm_id: "mm-1",
      series_id: sid,
      preview: false,
      mode: "usd_repay",
      btc_notional_sats: "4400000",
      min_btc_out_sats: "4400000",
      repay_usd_cents: "101500",
      repay_usd_units: "1015000000",
      usd_asset_id: USD_ASSET_ID,
      intent_address: boundExit.intentAddress,
      intent_pk_script: bytesToHex(boundExit.intentPkScript),
      deadline: nowSec + 120,
      valid_until: nowSec + 120,
    },
    series: verifiedSeries,
    expectedMode: "usd_repay",
    expectedBtcNotionalSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedExit.repayUsdCents, 101_500n);
});

test("low-level primitives: OracleStream digests, StatePacket codec & bilateral sigs, and OrderIntent partial/full/cancel flows", () => {
  const cp = testCheckpoint();

  // 1. OracleStream: BTC/USD symbolHash matches Go DIA Keccak-256 constant + 2-of-3 quorum verification
  const btcSym = symbolHash("BTC/USD");
  assert.equal(
    bytesToHex(btcSym),
    "ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489",
  );
  const mkt = marketId("BTC-USD-PERP");
  assert.equal(mkt.length, 32);

  const markDigest = freshMarkDigest({ symbolHash: btcSym, cents: 5_295_025n, time: 1_750_000_100n });
  const markSigA = schnorr.sign(markDigest, privFromByte(0x04));
  const markSigC = schnorr.sign(markDigest, privFromByte(0x06));
  const oracles = [ORACLE_A_KEY, ORACLE_B_KEY, ORACLE_C_KEY] as const;
  // Reversed order [2, 0] is rejected by strict VM-parity verifyQuorum2of3 and normalized by canonicalizeQuorum2of3 (P5)
  assert.equal(
    verifyQuorum2of3({
      digest: markDigest,
      oracles,
      quorum: [{ idx: 2, sig: markSigC }, { idx: 0, sig: markSigA }],
    }),
    false,
  );
  const canonicalAC = canonicalizeQuorum2of3({
    digest: markDigest,
    oracles,
    quorum: [{ idx: 2, sig: markSigC }, { idx: 0, sig: markSigA }],
  });
  assert.ok(canonicalAC !== null && canonicalAC[0].idx === 0 && canonicalAC[1].idx === 2);
  assert.equal(verifyQuorum2of3({ digest: markDigest, oracles, quorum: canonicalAC }), true);
  // Duplicate oracle index must fail quorum check
  assert.equal(
    verifyQuorum2of3({
      digest: markDigest,
      oracles,
      quorum: [{ idx: 0, sig: markSigA }, { idx: 0, sig: markSigA }],
    }),
    false,
  );

  const fundDigest = fundingIndexDigest({
    marketId: mkt,
    epoch: 42n,
    markCents: 5_500_000n,
    cumFundingLong: 1_000_000_100_000n,
    cumFundingShort: 999_999_000_000n,
    time: 1_750_000_100n,
  });
  const fundSigB = schnorr.sign(fundDigest, privFromByte(0x05));
  const fundSigC = schnorr.sign(fundDigest, privFromByte(0x06));
  assert.equal(
    verifyQuorum2of3({
      digest: fundDigest,
      oracles,
      quorum: [{ idx: 1, sig: fundSigB }, { idx: 2, sig: fundSigC }],
    }),
    true,
  );

  // 2. StatePacket: canonical 64-byte codec, vault-bound bilateral signing (M5), canonical rejection (L4), and packet(34)
  const vaultPkA = p2trFromKey(WRITER_KEY);
  const vaultPkB = p2trFromKey(HOLDER_KEY);
  const state = {
    mode: POSITION_MODE_LINEAR_LONG,
    seq: 7n,
    size: 100_000_000n,
    entryPrice: 5_000_000n,
    entryFunding: 1_000_000_000_000n,
    collateral: 10_000_000_000n,
    maintBps: 500n,
  };
  const blob = encodePositionState(state);
  assert.equal(blob.length, STATE_PACKET_BYTES);
  const decoded = decodePositionState(blob);
  assert.deepEqual(decoded, { version: 1n, ...state });

  // L4: negative-zero (`0x80` sign byte) and flipped sign-bit collateral are rejected by decodePositionState
  const negZeroBlob = encodePositionState({ ...state, collateral: 0n });
  negZeroBlob[55] = 0x80;
  assert.throws(() => decodePositionState(negZeroBlob), /non-canonical/);
  const negCollatBlob = Uint8Array.from(blob);
  negCollatBlob[55] |= 0x80;
  assert.throws(() => decodePositionState(negCollatBlob), /non-negative|non-canonical/);

  const sigW = signPositionState(mkt, vaultPkA, blob, privFromByte(0x02));
  const sigH = signPositionState(mkt, vaultPkA, blob, privFromByte(0x03));
  assert.equal(
    verifyPositionStateSigs({ marketId: mkt, vaultPkScript: vaultPkA, blob, minSeq: 7n, pkA: WRITER_KEY, sigA: sigW, pkB: HOLDER_KEY, sigB: sigH }),
    true,
  );
  // M5: cross-vault replay (different vaultPkScript) & stale minSeq (minSeq = 8) are rejected
  assert.equal(
    verifyPositionStateSigs({ marketId: mkt, vaultPkScript: vaultPkB, blob, minSeq: 7n, pkA: WRITER_KEY, sigA: sigW, pkB: HOLDER_KEY, sigB: sigH }),
    false,
  );
  assert.equal(
    verifyPositionStateSigs({ marketId: mkt, vaultPkScript: vaultPkA, blob, minSeq: 8n, pkA: WRITER_KEY, sigA: sigW, pkB: HOLDER_KEY, sigB: sigH }),
    false,
  );
  // Same pubkey on both sides must be rejected
  assert.equal(
    verifyPositionStateSigs({ marketId: mkt, vaultPkScript: vaultPkA, blob, pkA: WRITER_KEY, sigA: sigW, pkB: WRITER_KEY, sigB: sigW }),
    false,
  );

  const extPkt = positionStateExtensionPacket(state);
  assert.equal(extPkt.type(), STATE_PACKET_TYPE);
  assert.deepEqual(extPkt.serialize(), blob);

  // 3. OrderIntent: partialFill -> final fill -> cancelCltv on BTC -> USD Asset order
  const order = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 200_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline: DEADLINE,
  });
  const takerDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const takerSpend = {
    coin: { txid: "91".repeat(32), vout: 0, value: CARRIER_SATS, prevTx: dummyPrevTx(takerDefault.pkScript, CARRIER_SATS) },
    tapLeafScript: takerDefault.forfeit(),
    tapTree: takerDefault.encode(),
  };

  // Partial fill 40,000 sats -> 80,000 USD units; 60,000 sats tunneled to self
  const partialBuilt = buildOrderPartialFill({
    order,
    orderCoin: { txid: "90".repeat(32), vout: 0, value: 100_000n, prevTx: dummyPrevTx(order.orderPkScript, 100_000n) },
    fillIn: 40_000n,
    takerSpends: [takerSpend],
    takerReceivePkScript: takerDefault.pkScript,
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 80_000n }],
    checkpoint: cp,
  });
  assert.equal(partialBuilt.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(partialBuilt.arkTx.getOutput(1).amount, 60_000n);
  assert.deepEqual(partialBuilt.arkTx.getOutput(1).script, order.orderPkScript);
  assert.equal(partialBuilt.arkTx.getOutput(2).amount, 40_000n);
  assert.ok(getArkPsbtFields(partialBuilt.arkTx, 0, OperatorKeyTweak)[0]!.length >= 2);

  // Final fill of remaining 60,000 sats -> 120,000 USD units
  const finalBuilt = buildOrderFill({
    order,
    orderCoin: { txid: "92".repeat(32), vout: 1, value: 60_000n, prevTx: dummyPrevTx(order.orderPkScript, 60_000n) },
    takerSpends: [takerSpend],
    takerReceivePkScript: takerDefault.pkScript,
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 120_000n }],
    checkpoint: cp,
  });
  assert.equal(finalBuilt.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(finalBuilt.arkTx.getOutput(1).amount, 60_000n);

  // cancelCltv on OrderIntent sets lockTime = deadline and sequence = 0xfffffffe on both arkTx and checkpoint
  const cancelBuilt = buildOrderCancel({
    order,
    orderCoin: { txid: "92".repeat(32), vout: 1, value: 60_000n, prevTx: dummyPrevTx(order.orderPkScript, 60_000n) },
    auto: true,
    checkpoint: cp,
  });
  assert.equal(cancelBuilt.arkTx.lockTime, Number(DEADLINE));
  assert.equal(cancelBuilt.checkpoints[0]!.lockTime, Number(DEADLINE));
  assert.equal(cancelBuilt.arkTx.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelBuilt.checkpoints[0]!.getInput(0).sequence, 0xfffffffe);
  assert.equal(cancelBuilt.arkTx.getOutput(0).amount, 60_000n);

  // 4. OrderIntent Asset -> Asset Fill-or-Kill at institutional size ($100,000 in 6-decimal USD = 1e11 units)
  const longAssetId = asset.AssetId.create(GENESIS_TXID, 1).toString();
  const instOrder = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "asset", assetId: longAssetId, amount: 200_000_000n }, // 2 Bitcoin Long tokens
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 100_000_000_000n }, // $100,000 USDT
    allowPartial: false,
    deadline: DEADLINE,
  });
  const instFill = buildOrderFill({
    order: instOrder,
    orderCoin: {
      txid: "93".repeat(32),
      vout: 0,
      value: CARRIER_SATS,
      prevTx: dummyPrevTx(instOrder.orderPkScript, CARRIER_SATS),
      assets: [{ assetId: longAssetId, amount: 200_000_000n }],
    },
    takerSpends: [takerSpend],
    takerReceivePkScript: takerDefault.pkScript,
    takerWantAssetInputs: [{ takerSpendIndex: 0, amount: 100_000_000_000n }],
    checkpoint: cp,
  });
  assert.equal(instFill.arkTx.getOutput(0).amount, CARRIER_SATS);
  assert.equal(instFill.arkTx.getOutput(1).amount, CARRIER_SATS);

  // 5. Audit M1, M2, M3, M6, L1 on OrderIntent SDK builders:
  //    - BTC -> BTC partial fill on overfunded order (`100_330n`)
  //    - M2 rejects remainder < minFill
  //    - M6 allows $100,000 partial Asset -> Asset order
  const btc2btc = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "btc", amount: 100_000n },
    allowPartial: true,
    minFill: 10_000n,
    deadline: DEADLINE,
  });
  const btc2btcPartial = buildOrderPartialFill({
    order: btc2btc,
    orderCoin: { txid: "94".repeat(32), vout: 0, value: 100_330n, prevTx: dummyPrevTx(btc2btc.orderPkScript, 100_330n) },
    fillIn: 40_000n,
    takerSpends: [{
      coin: { txid: "95".repeat(32), vout: 0, value: 40_000n, prevTx: dummyPrevTx(takerDefault.pkScript, 40_000n) },
      tapLeafScript: takerDefault.forfeit(),
      tapTree: takerDefault.encode(),
    }],
    takerReceivePkScript: takerDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(btc2btcPartial.arkTx.getOutput(0).amount, 40_330n);
  assert.equal(btc2btcPartial.arkTx.getOutput(1).amount, 60_000n);
  assert.throws(
    () =>
      buildOrderPartialFill({
        order: btc2btc,
        orderCoin: { txid: "94".repeat(32), vout: 0, value: 100_000n, prevTx: dummyPrevTx(btc2btc.orderPkScript, 100_000n) },
        fillIn: 95_000n, // leaves 5,000 < minFill 10,000 (M2)
        takerSpends: [{
          coin: { txid: "95".repeat(32), vout: 0, value: 95_000n, prevTx: dummyPrevTx(takerDefault.pkScript, 95_000n) },
          tapLeafScript: takerDefault.forfeit(),
          tapTree: takerDefault.encode(),
        }],
        takerReceivePkScript: takerDefault.pkScript,
        checkpoint: cp,
      }),
    /minFill/,
  );
  const instPartial = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "asset", assetId: longAssetId, amount: 200_000_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 100_000_000_000n },
    allowPartial: true,
    minFill: 20_000_000n,
    deadline: DEADLINE,
  });
  assert.equal(instPartial.allowPartial, true);
});

test("audit regressions: C1 signReboardProof, M2-M6, L2 token burn, L5 legacy 2-key emulator, and product-neutral verifyOrderQuote", async () => {
  const cp = testCheckpoint();
  const nowSec = 1_750_000_000;
  const deadline = nowSec + 120;

  // 1. C1: signReboardProof signs both register and delete v2 proofs with exact ArkadeTapSighash
  const series0 = bindSeries({
    operatorKey: OP_KEY,
    hrp: "tark",
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const signedReb = await signReboardProof({
    legs: [{
      script: series0.vaultScript,
      coin: {
        txid: "ab".repeat(32),
        vout: 0,
        value: 1_000_000n,
        prevTx: dummyPrevTx(series0.vaultPkScript, 1_000_000n),
      },
    }],
    cosignerPubkeyHex: "02" + bytesToHex(KEEPER_A_KEY),
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
  });
  assert.equal(signedReb.message.type, "register");
  assert.deepEqual(signedReb.message.onchain_output_indexes, []);
  assert.equal(signedReb.deleteMessage.type, "delete");
  const rebHash = calcArkadeProofSighash({ proofTx: signedReb.proofTx, inputIndex: 1 });
  assert.equal(rebHash.length, 32);

  // NUMS nit: bindSeries refuses unspendable NUMS oracle placeholder keys
  assert.throws(
    () =>
      bindSeries({
        operatorKey: OP_KEY,
        kind: 0,
        strike1: 2_400_000n,
        strike2: 0n,
        expiry: EXPIRY,
        genesisTxid: GENESIS_TXID,
        oraclePk: ORACLE_A_KEY,
        oracleBPk: Uint8Array.from(Buffer.from(TESTNET_UNUSED_ORACLE_B_PUBKEY, "hex")),
        oracleCPk: ORACLE_C_KEY,
        backupPkA: BACKUP_A_KEY,
        backupPkB: BACKUP_B_KEY,
        keeperPkA: KEEPER_A_KEY,
        keeperPkB: KEEPER_B_KEY,
      }),
    /NUMS placeholder/,
  );

  // M6: bindBilateralOption enforces fallbackDelay > finalExitDelay and distinct backupPk
  assert.throws(
    () =>
      bindBilateralOption({
        operatorKey: OP_KEY,
        side: 1,
        kind: 0,
        strike: 5_000_000n,
        limit: 0n,
        collateral: 5_000_000n,
        premium: 500_000n,
        expiry: EXPIRY,
        deadline: DEADLINE,
        writerPk: WRITER_KEY,
        holderPk: HOLDER_KEY,
        oraclePk: ORACLE_A_KEY,
        oracleBPk: ORACLE_B_KEY,
        oracleCPk: ORACLE_C_KEY,
        backupPk: BACKUP_A_KEY,
        fallbackDelay: 22_016n,
        finalExitDelay: 108_032n,
      }),
    /must exceed finalExitDelay/,
  );

  const makeVerifiedSeries = (kind: 0 | 1, strike1: bigint) => {
    const b = bindSeries({
      operatorKey: OP_KEY,
      hrp: "tark",
      kind,
      strike1,
      strike2: 0n,
      expiry: EXPIRY,
      genesisTxid: GENESIS_TXID,
      oraclePk: ORACLE_A_KEY,
      oracleBPk: ORACLE_B_KEY,
      oracleCPk: ORACLE_C_KEY,
      backupPkA: BACKUP_A_KEY,
      backupPkB: BACKUP_B_KEY,
      keeperPkA: KEEPER_A_KEY,
      keeperPkB: KEEPER_B_KEY,
    });
    return verifySeriesDescriptor({
      expectedNetwork: "mutinynet",
      operator: { operatorKey: OP_KEY },
      wire: {
        series_id: seriesId({ network: "mutinynet", kind, strike1, strike2: 0n, expiry: EXPIRY }),
        symbol: formatSeriesSymbol({ kind, strike1, strike2: 0n, expiry: EXPIRY }),
        network: "mutinynet",
        kind,
        strike1: strike1.toString(),
        strike2: "0",
        expiry: Number(EXPIRY),
        genesis_txid: GENESIS_TXID,
        control_asset_id: b.assetIds.controlAssetId,
        long_asset_id: b.assetIds.longAssetId,
        short_asset_id: b.assetIds.shortAssetId,
        vault_address: b.vaultAddress,
        mint_address: b.mintAddress,
        vault_pk_script: bytesToHex(b.vaultPkScript),
        mint_pk_script: bytesToHex(b.mintPkScript),
        oracle_pk: bytesToHex(ORACLE_A_KEY),
        oracle_b_pk: bytesToHex(ORACLE_B_KEY),
        oracle_c_pk: bytesToHex(ORACLE_C_KEY),
        backup_pk_a: bytesToHex(BACKUP_A_KEY),
        backup_pk_b: bytesToHex(BACKUP_B_KEY),
        keeper_pk_a: bytesToHex(KEEPER_A_KEY),
        keeper_pk_b: bytesToHex(KEEPER_B_KEY),
        lane_count: 4,
      },
    });
  };

  const verified0 = makeVerifiedSeries(0, 2_400_000n);
  const verified1 = makeVerifiedSeries(1, 4_500_000n);
  const usdUnits = 100_000n * 10_000n;
  const openIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series: verified0,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: usdUnits,
    deadline: BigInt(deadline),
  });
  const baseRailBWire = {
    quote_id: "ab".repeat(32),
    mm_id: "mm",
    series_id: verified0.seriesId,
    preview: false,
    payout_rail: "usd" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: usdUnits.toString(),
    payout_asset_id: USD_ASSET_ID,
    payout_pk_script: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    opening_ltv: 0.95,
    intent_address: openIntent.intentAddress,
    intent_pk_script: bytesToHex(openIntent.intentPkScript),
    deadline,
    valid_until: deadline,
  };

  // M2: Rail B with minOpeningLtv and NO walletSpotCents MUST reject
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: baseRailBWire,
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        minOpeningLtv: 0.9,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "missing_wallet_spot",
  );
  // M2: without minOpeningLtv or walletSpotCents, openingLtv is null (NEVER desk's 0.95)
  const noSpotVerified = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailBWire,
    series: verified0,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "usd",
    expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    maxCollateralSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(noSpotVerified.openingLtv, null);

  // M3: rogue desk exit_delay (~388 days) MUST be rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, exit_delay: 512 * 65_535 },
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "exit_delay_mismatch",
  );

  // M4: post-fill Satora VHTLC expiry verification rejects short actual expiry and accepts covered expiry
  assert.throws(
    () =>
      verifyFilledSatoraPayoutCoin({
        payoutCoin: { pkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)), valueSats: 2_000_000n, expiresAtSec: nowSec + 4_000 },
        expectedVhtlcPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        expectedPayoutSats: 2_000_000n,
        vhtlcRefundLocktimeSec: nowSec + 3_600,
      }),
    (err) => err instanceof VerificationError && err.code === "satora_filled_coin_expiry_short",
  );
  assert.equal(
    verifyFilledSatoraPayoutCoin({
      payoutCoin: { pkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)), valueSats: 2_000_000n, expiresAtSec: nowSec + 7_200 },
      expectedVhtlcPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
      expectedPayoutSats: 2_000_000n,
      vhtlcRefundLocktimeSec: nowSec + 3_600,
    }).requiredCoinExpirySec,
    nowSec + 5_400,
  );

  // M5: verifySeriesOpenQuote refuses kind=1 put series
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, series_id: verified1.seriesId },
        series: verified1,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "series_kind_not_ncl",
  );

  // Product-neutral standard API: verifyOrderQuote handles buying kind=1 Put tokens for USD cleanly
  const putOrder = bindOrderIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    give: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    want: { kind: "asset", assetId: verified1.assetIds.longAssetId, amount: 1_000_000n },
    allowPartial: false,
    deadline: BigInt(deadline),
  });
  const verifiedOrder = verifyOrderQuote({
    venueUrl: "https://venue.example",
    network: "mutinynet",
    wire: {
      quote_id: "ef".repeat(32),
      maker_id: "mm-1",
      instrument_id: verified1.symbol,
      preview: false,
      give: { kind: "asset", asset_id: USD_ASSET_ID, amount: "50000000" },
      want: { kind: "asset", asset_id: verified1.assetIds.longAssetId, amount: "1000000" },
      allow_partial: false,
      min_fill: "50000000",
      order_address: putOrder.orderAddress,
      order_pk_script: bytesToHex(putOrder.orderPkScript),
      deadline,
      valid_until: deadline,
      exit_delay: 2_048,
    },
    expectedInstrumentId: verified1.symbol,
    expectedGive: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    expectedWant: { kind: "asset", assetId: verified1.assetIds.longAssetId },
    minAcceptableWantAmount: 1_000_000n,
    expectedAllowPartial: false,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedOrder.orderAddress, putOrder.orderAddress);

  // L2: buildSeriesTokenBurn retires worthless tokens off-vault and reclaims carrier sats
  const holderDefault = new DefaultVtxo.Script({
    pubKey: HOLDER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const dustBurn = buildSeriesTokenBurn({
    tokenSpends: [{
      coin: { txid: "99".repeat(32), vout: 0, value: CARRIER_SATS, prevTx: dummyPrevTx(holderDefault.pkScript, CARRIER_SATS) },
      tapLeafScript: holderDefault.forfeit(),
      tapTree: holderDefault.encode(),
    }],
    burnAssets: [{ assetId: verified1.assetIds.longAssetId, inputs: [{ tokenSpendIndex: 0, amount: 1n }] }],
    recipientPkScript: holderDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(dustBurn.arkTx.getOutput(0).amount, CARRIER_SATS);

  // L5: legacy singleOperatorKey: false mode compiles distinct script & drives submitEmulatorOffchain
  const emuPub = Uint8Array.from([0x02, ...xOnlyFromByte(0x1f)]);
  const legacyOpt = bindBilateralOption({
    operatorKey: OP_KEY,
    singleOperatorKey: false,
    emulatorKey: emuPub,
    side: 1,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });
  const nativeOpt = bindBilateralOption({
    operatorKey: OP_KEY,
    singleOperatorKey: true,
    side: 1,
    kind: 0,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  });
  assert.notEqual(bytesToHex(legacyOpt.intentPkScript), bytesToHex(nativeOpt.intentPkScript));
  const legacyCancel = buildOptionIntentCancel({
    option: legacyOpt,
    intentCoin: { txid: "aa".repeat(32), vout: 0, value: 500_000n, prevTx: dummyPrevTx(legacyOpt.intentPkScript, 500_000n) },
    auto: false,
    checkpoint: cp,
  });
  let sawCheckpoints = 0;
  const emuRes = await submitEmulatorOffchain(
    legacyCancel,
    {
      submitTx: async (arkTxB64: string, cps: string[]) => {
        sawCheckpoints = cps.length;
        return { signedArkTx: arkTxB64, signedCheckpointTxs: cps };
      },
    },
  );
  assert.equal(emuRes.txid, legacyCancel.arkTx.id);
  assert.equal(sawCheckpoints, 1);
});

test("review regressions A01, A08, A09, A14 & A15: bilateral expiry grid, stale valid_until & post-maturity open, dust top-up helper, checkpoint vout, and exit/fill guards", async () => {
  const cp = testCheckpoint();

  // A01: bindBilateralOption rejects off-grid expiries (matching DiaCsfs.verifyFixing) and accepts aligned expiries
  const baseBilateral = {
    operatorKey: OP_KEY,
    side: 1 as const,
    kind: 0 as const,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  };
  assert.throws(() => bindBilateralOption({ ...baseBilateral, expiry: 1_796_310_901n }), /300s grid/);
  assert.throws(() => bindBilateralOption({ ...baseBilateral, expiry: 1800n }), /300s grid/);
  const alignedOpt = bindBilateralOption({ ...baseBilateral, expiry: 1_796_310_900n });
  assert.equal(alignedOpt.vaultArgs.expiry, 1_796_310_900n);

  // A15 (Part 2): buildOptionFill rejects side-1 sub-dust change (1..330 sats) even when solverChangeOutputs balances total sats
  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2048n },
  });
  assert.throws(
    () =>
      buildOptionFill({
        option: alignedOpt,
        intentCoin: {
          txid: "a1".repeat(32),
          vout: 0,
          value: 500_200n, // +200 sat sub-dust overpay over 500,000 premium
          prevTx: dummyPrevTx(alignedOpt.intentPkScript, 500_200n),
        },
        solverSpends: [
          {
            coin: { txid: "a2".repeat(32), vout: 0, value: 5_000_000n, prevTx: dummyPrevTx(mmDefault.pkScript, 5_000_000n) },
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
          },
        ],
        solverChangeOutputs: [{ script: mmDefault.pkScript, amount: 200n }], // would otherwise balance totalIn == totalOut!
        checkpoint: cp,
      }),
    /sub-dust user change/,
  );

  // A08: verifySeriesOpenQuote, verifySeriesExitQuote, and verifyOrderQuote reject stale valid_until;
  //      verifySeriesOpenQuote also rejects nowSec >= series.expiry or deadline >= series.expiry
  const series = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const verifiedSeries = verifySeriesDescriptor({
    wire: {
      series_id: seriesId({ network: "mutinynet", kind: 0, strike1: 2_400_000n, strike2: 8_000_000n, expiry: EXPIRY }),
      network: "mutinynet",
      kind: 0,
      strike1: "2400000",
      strike2: "8000000",
      expiry: Number(EXPIRY),
      genesis_txid: GENESIS_TXID,
      control_asset_id: series.assetIds.controlAssetId,
      long_asset_id: series.assetIds.longAssetId,
      short_asset_id: series.assetIds.shortAssetId,
      vault_address: series.vaultAddress,
      mint_address: series.mintAddress,
      vault_pk_script: bytesToHex(series.vaultPkScript),
      mint_pk_script: bytesToHex(series.mintPkScript),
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

  const nowSec = 1_750_000_000;
  const deadline = nowSec + 120;
  const openBound = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: BigInt(deadline),
  });
  const baseOpenWire = {
    quote_id: "aa".repeat(32),
    mm_id: "mm-1",
    series_id: verifiedSeries.seriesId,
    preview: false,
    payout_rail: "usd" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: "1000000000",
    payout_asset_id: USD_ASSET_ID,
    payout_pk_script: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    intent_address: openBound.intentAddress,
    intent_pk_script: bytesToHex(openBound.intentPkScript),
    deadline,
    valid_until: nowSec - 1, // stale quote TTL even though intent deadline is +120s!
  };
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example.com",
        wire: baseOpenWire,
        series: verifiedSeries,
        expectedPayoutRail: "usd",
        expectedLoanAmountCents: 100_000n,
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 5_000_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );
  // Post-maturity open rejected even with fresh valid_until and deadline
  const lateNow = Number(EXPIRY) + 1;
  const lateOpenBound = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1_000_000_000n,
    collateral: 4_400_000n,
    deadline: BigInt(lateNow + 120),
  });
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example.com",
        wire: {
          ...baseOpenWire,
          intent_address: lateOpenBound.intentAddress,
          intent_pk_script: bytesToHex(lateOpenBound.intentPkScript),
          deadline: lateNow + 120,
          valid_until: lateNow + 60,
        },
        series: verifiedSeries,
        expectedPayoutRail: "usd",
        expectedLoanAmountCents: 100_000n,
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 5_000_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec: lateNow,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "series_expired",
  );

  // Stale valid_until rejected on verifySeriesExitQuote & verifyOrderQuote
  const exitBound = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    minBtcOut: 2_000_000n,
    deadline: BigInt(deadline),
  });
  assert.throws(
    () =>
      verifySeriesExitQuote({
        deskUrl: "https://desk.example.com",
        wire: {
          quote_id: "bb".repeat(32),
          mm_id: "mm-1",
          series_id: verifiedSeries.seriesId,
          preview: false,
          mode: "cashless",
          btc_notional_sats: "4400000",
          min_btc_out_sats: "2000000",
          intent_address: exitBound.intentAddress,
          intent_pk_script: bytesToHex(exitBound.intentPkScript),
          deadline,
          valid_until: nowSec - 1,
        },
        series: verifiedSeries,
        expectedMode: "cashless",
        expectedBtcNotionalSats: 4_400_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );

  const ordBound = bindOrderIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    give: { kind: "btc", amount: 100_000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 50_000_000n },
    allowPartial: false,
    deadline: BigInt(deadline),
  });
  assert.throws(
    () =>
      verifyOrderQuote({
        venueUrl: "https://venue.example.com",
        network: "mutinynet",
        wire: {
          quote_id: "cc".repeat(32),
          maker_id: "mm-1",
          instrument_id: "BTC-USD",
          preview: false,
          give: { kind: "btc", amount: "100000" },
          want: { kind: "asset", asset_id: USD_ASSET_ID, amount: "50000000" },
          allow_partial: false,
          min_fill: "100000",
          order_address: ordBound.orderAddress,
          order_pk_script: bytesToHex(ordBound.orderPkScript),
          deadline,
          valid_until: nowSec - 1,
        },
        expectedInstrumentId: "BTC-USD",
        expectedGive: { kind: "btc", amount: 100_000n },
        expectedWant: { kind: "asset", assetId: USD_ASSET_ID },
        minAcceptableWantAmount: 50_000_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "quote_expired",
  );

  // A09: seriesVaultRemainderTopUpSats identifies clean vs 329-sat terminal-dust vault coins
  assert.equal(seriesVaultRemainderTopUpSats(4_533n, 4_532n), 329n);
  assert.equal(seriesVaultRemainderTopUpSats(4_532n, 4_532n), 0n);
  assert.equal(seriesVaultRemainderTopUpSats(10_000n, 5_467n), 0n);

  // A15 (Part 1): buildSeriesExitFill enforces exact expectedAssets when provided
  assert.throws(
    () =>
      buildSeriesExitFill({
        exitIntent: exitBound,
        intentCoin: {
          txid: "e1".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyPrevTx(exitBound.intentPkScript, CARRIER_SATS),
          assets: [
            { assetId: series.assetIds.longAssetId, amount: 4_400_000n },
            { assetId: USD_ASSET_ID, amount: 500n }, // unexpected piggybacked asset!
          ],
        },
        expectedAssets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
        mmSpends: [
          {
            coin: { txid: "e2".repeat(32), vout: 0, value: 2_000_000n + CARRIER_SATS, prevTx: dummyPrevTx(mmDefault.pkScript, 2_000_000n + CARRIER_SATS) },
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
          },
        ],
        mmTokenPkScript: mmDefault.pkScript,
        checkpoint: cp,
      }),
    /asset count mismatch/,
  );
  const cleanExitFill = buildSeriesExitFill({
    exitIntent: exitBound,
    intentCoin: {
      txid: "e1".repeat(32),
      vout: 0,
      value: CARRIER_SATS,
      prevTx: dummyPrevTx(exitBound.intentPkScript, CARRIER_SATS),
      assets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    },
    expectedAssets: [{ assetId: series.assetIds.longAssetId, amount: 4_400_000n }],
    mmSpends: [
      {
        coin: { txid: "e2".repeat(32), vout: 0, value: 2_000_000n + CARRIER_SATS, prevTx: dummyPrevTx(mmDefault.pkScript, 2_000_000n + CARRIER_SATS) },
        tapLeafScript: mmDefault.forfeit(),
        tapTree: mmDefault.encode(),
      },
    ],
    mmTokenPkScript: mmDefault.pkScript,
    checkpoint: cp,
  });
  assert.equal(cleanExitFill.arkTx.getOutput(0).amount, 2_000_000n + CARRIER_SATS);
});

test("phase-2 & phase-3 regressions: strict quorum ordering, exact sub-hour APR parity, minFill verification, 32 mapped trades, trailing keeper fee proofs, and Satora EVM locktime policy", async () => {
  const cp = testCheckpoint();

  // P5: verifyQuorum2of3 enforces strict ascending VM order across all 6 permutations;
  //     canonicalizeQuorum2of3 normalizes any unordered valid pair into ascending VM order
  const oracles: [Uint8Array, Uint8Array, Uint8Array] = [ORACLE_A_KEY, ORACLE_B_KEY, ORACLE_C_KEY];
  const digest = freshMarkDigest({ symbolHash: symbolHash("BTC/USD"), cents: 5_295_025n, time: 1_796_310_958n });
  const sigs = [0x04, 0x05, 0x06].map((b) => schnorr.sign(digest, privFromByte(b)));
  for (const [a, b] of [[0, 1], [0, 2], [1, 2], [1, 0], [2, 0], [2, 1]] as const) {
    const quorum = [{ idx: a, sig: sigs[a]! }, { idx: b, sig: sigs[b]! }] as const;
    assert.equal(verifyQuorum2of3({ digest, oracles, quorum }), a < b, `ordering parity failed for [${a},${b}]`);
    const canonical = canonicalizeQuorum2of3({ digest, oracles, quorum });
    assert.ok(canonical !== null && canonical[0].idx < canonical[1].idx);
    assert.equal(verifyQuorum2of3({ digest, oracles, quorum: canonical }), true);
  }

  // P6: verifySeriesOpenQuote.simpleApr matches quoteSeriesOpen & computeNclLoanTerms below 1 hour (86400s, 3600s, 1800s, 600s)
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
    assert.ok(Math.abs(verified.simpleApr - summary.simpleApr) < 1e-10, `summary APR mismatch at left=${left}s`);
  }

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
            expectedWant: mapped.want.kind === "btc" ? { kind: "btc" } : { kind: "asset", assetId: mapped.want.assetId },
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
            prevTx: dummyPrevTx(mapped.order.orderPkScript, mapped.give.kind === "btc" ? mapped.give.amount : CARRIER_SATS),
            assets: mapped.give.kind === "asset" ? [{ assetId: mapped.give.assetId, amount: mapped.give.amount }] : [],
          };
          const contribution = mapped.want.kind === "btc" ? mapped.want.amount + CARRIER_SATS : CARRIER_SATS;
          const built = buildOrderFill({
            order: mapped.order,
            orderCoin,
            takerSpends: [{
              coin: { txid: "72".repeat(32), vout: 0, value: contribution, prevTx: dummyPrevTx(mmDefault.pkScript, contribution) },
              tapLeafScript: mmDefault.forfeit(),
              tapTree: mmDefault.encode(),
            }],
            takerReceivePkScript: mmDefault.pkScript,
            takerWantAssetInputs: mapped.want.kind === "asset" ? [{ takerSpendIndex: 0, amount: mapped.want.amount }] : undefined,
            checkpoint: cp,
          });
          assert.ok(built.arkTx.outputsLength >= 2);
          tradeCount++;
        }
      }
    }
  }
  assert.equal(tradeCount, 32);

  // P8: verifyOrderQuote rejects min_fill_mismatch and min_fill_too_high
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

  // Phase-3 P3-2: signReboardProof supports an optional trailing keeper fee VTXO (with or without change)
  const feeIdentity = SingleKey.fromHex(bytesToHex(privFromByte(0x29)));
  const feePub = await feeIdentity.xOnlyPublicKey();
  const feeVtxo = new DefaultVtxo.Script({
    pubKey: feePub,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const feeAddr = feeVtxo.address("tark", OP_KEY).encode();
  const feeSeries = bindSeries({
    operatorKey: OP_KEY,
    kind: 0,
    strike1: 5_000_000n,
    strike2: 0n,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const cosignerHex = `02${bytesToHex(xOnlyFromByte(0x33))}`;
  const feeLeg = {
    script: feeSeries.vaultScript,
    coin: {
      txid: "81".repeat(32),
      vout: 0,
      value: 2_000_000n,
      prevTx: dummyPrevTx(feeSeries.vaultPkScript, 2_000_000n),
    },
  };
  const feeCoin = {
    txid: "82".repeat(32),
    vout: 0,
    value: 5_000n,
    tapLeafScript: feeVtxo.forfeit(),
    tapTree: feeVtxo.encode(),
    prevTx: dummyPrevTx(feeVtxo.pkScript, 5_000n),
  };
  const signedWithFee = await signReboardProof({
    legs: [feeLeg],
    cosignerPubkeyHex: cosignerHex,
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    feeFunding: {
      coin: feeCoin,
      feeSats: 1_000n,
      changeAddress: feeAddr,
      signer: feeIdentity,
    },
  });
  assert.equal(Proof.fee(signedWithFee.proofTx), 1_000);
  assert.equal(signedWithFee.proofTx.inputsLength, 3); // toSpend + vault leg + keeper fee coin
  assert.equal(signedWithFee.proofTx.outputsLength, 3); // vault tunnel + keeper change + Extension
  assert.equal(signedWithFee.proofTx.getOutput(0).amount, 2_000_000n);
  assert.equal(signedWithFee.proofTx.getOutput(1).amount, 4_000n);
  assert.equal(bytesToHex(signedWithFee.proofTx.getOutput(1).script!), bytesToHex(feeVtxo.pkScript));
  assert.equal(signedWithFee.emulatorEntries.length, 1); // only covenant leg at vin 1
  assert.ok((signedWithFee.proofTx.getInput(2).tapScriptSig?.length ?? 0) === 1, "register fee coin signed");
  assert.ok((signedWithFee.deleteProofTx.getInput(2).tapScriptSig?.length ?? 0) === 1, "delete fee coin signed");

  // Full consumption (no change output) and sub-dust change rejection
  const signedFullFee = await signReboardProof({
    legs: [feeLeg],
    cosignerPubkeyHex: cosignerHex,
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    feeFunding: { coin: feeCoin, feeSats: 5_000n, signer: feeIdentity },
  });
  assert.equal(Proof.fee(signedFullFee.proofTx), 5_000);
  assert.equal(signedFullFee.proofTx.outputsLength, 2); // vault tunnel + Extension only
  await assert.rejects(
    () =>
      signReboardProof({
        legs: [feeLeg],
        cosignerPubkeyHex: cosignerHex,
        auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
        feeFunding: { coin: feeCoin, feeSats: 4_800n, changeAddress: feeAddr, signer: feeIdentity },
      }),
    /below dust/,
  );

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

  // Satora optional requireEvmRefundLocktime enforcement
  const vhtlcAddrP3 = new DefaultVtxo.Script({
    pubKey: PAYOUT_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  }).address("tark", OP_KEY).encode();
  const satoraIntent = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series: feeSeries,
    payoutPkScript: ArkAddress.decode(vhtlcAddrP3).pkScript,
    collateral: 4_400_000n,
    payoutAmount: 2_000_000n,
    deadline: BigInt(baseNow + 120),
  });
  const verifiedSatoraOpen = verifySeriesOpenQuote({
    deskUrl: "https://desk.example.com",
    wire: {
      quote_id: "88".repeat(32),
      mm_id: "desk-1",
      series_id: seriesId({ network: "mutinynet", kind: 0, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY }),
      preview: false,
      payout_rail: "btc",
      loan_amount_cents: "100000",
      btc_notional_sats: "4400000",
      payout_amount: "2000000",
      payout_asset_id: null,
      payout_pk_script: bytesToHex(ArkAddress.decode(vhtlcAddrP3).pkScript),
      intent_address: satoraIntent.intentAddress,
      intent_pk_script: bytesToHex(satoraIntent.intentPkScript),
      valid_until: baseNow + 60,
      deadline: baseNow + 120,
      min_coin_expiry: baseNow + 10_000,
    },
    series: {
      ...feeSeries,
      network: "mutinynet",
      seriesId: seriesId({ network: "mutinynet", kind: 0, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY }),
      symbol: formatSeriesSymbol({ kind: 0, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY }),
      laneCount: 4,
      oracleKeys: {
        oraclePkHex: bytesToHex(ORACLE_A_KEY),
        oracleBPkHex: bytesToHex(ORACLE_B_KEY),
        oracleCPkHex: bytesToHex(ORACLE_C_KEY),
      },
      backupKeys: {
        backupPkAHex: bytesToHex(BACKUP_A_KEY),
        backupPkBHex: bytesToHex(BACKUP_B_KEY),
      },
      keeperKeys: {
        keeperPkAHex: bytesToHex(KEEPER_A_KEY),
        keeperPkBHex: bytesToHex(KEEPER_B_KEY),
      },
    },
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: bytesToHex(ArkAddress.decode(vhtlcAddrP3).pkScript),
    maxCollateralSats: 4_500_000n,
    walletSpotCents: 5_000_000,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec: baseNow,
  });
  assert.throws(
    () =>
      verifySeriesSatoraSwapBinding({
        quote: verifiedSatoraOpen,
        vhtlcAddress: vhtlcAddrP3,
        createdFundSats: 2_000_000n,
        swapMinSats: 10_000n,
        swapMaxSats: 10_000_000n,
        vhtlcRefundLocktimeSec: baseNow + 3_600,
        requireEvmRefundLocktime: true,
        swapCreatedAtSec: baseNow,
        fundingCoins: [{ valueSats: 4_400_000n + CARRIER_SATS, expiresAtSec: baseNow + 10_000 }],
        nowSec: baseNow,
      }),
    (err: unknown) => err instanceof VerificationError && err.code === "satora_evm_locktime_required",
  );
});
