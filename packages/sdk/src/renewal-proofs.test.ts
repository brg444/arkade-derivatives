import assert from "node:assert/strict";
import { test } from "vitest";

import { DefaultVtxo, Proof, SingleKey } from "@arkade-os/sdk";

import { bindSeries, bytesToHex, calcArkadeProofSighash, signReboardProof } from "./index.js";
import {
  testSeries,
  privFromByte,
  xOnlyFromByte,
  OP_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  EXPIRY,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("keeper signs register and delete proofs", async () => {
  const cp = testCheckpoint();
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
    legs: [
      {
        script: series0.vaultScript,
        coin: {
          txid: "ab".repeat(32),
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyPrevTx(series0.vaultPkScript, 1_000_000n),
        },
      },
    ],
    cosignerPubkeyHex: "02" + bytesToHex(KEEPER_A_KEY),
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
  });
  assert.equal(signedReb.message.type, "register");
  assert.deepEqual(signedReb.message.onchain_output_indexes, []);
  assert.equal(signedReb.deleteMessage.type, "delete");
  const rebHash = calcArkadeProofSighash({ proofTx: signedReb.proofTx, inputIndex: 1 });
  assert.equal(rebHash.length, 32);
});

test("keeper fee input supports change and full consumption", async () => {
  // signReboardProof supports an optional trailing keeper fee VTXO (with or without change)
  const feeIdentity = SingleKey.fromHex(bytesToHex(privFromByte(0x29)));
  const feePub = await feeIdentity.xOnlyPublicKey();
  const feeVtxo = new DefaultVtxo.Script({
    pubKey: feePub,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2_048n },
  });
  const feeAddr = feeVtxo.address("tark", OP_KEY).encode();
  const feeSeries = testSeries();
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
  assert.ok(
    (signedWithFee.deleteProofTx.getInput(2).tapScriptSig?.length ?? 0) === 1,
    "delete fee coin signed",
  );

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
  await assert.rejects(
    () =>
      signReboardProof({
        legs: [feeLeg],
        cosignerPubkeyHex: cosignerHex,
        auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
        feeFunding: {
          coin: { ...feeCoin, assets: [{ assetId: `${"ab".repeat(32)}0000`, amount: 1n }] },
          feeSats: 1_000n,
          changeAddress: feeAddr,
          signer: feeIdentity,
        },
      }),
    /must not carry Arkade assets/,
  );
});
