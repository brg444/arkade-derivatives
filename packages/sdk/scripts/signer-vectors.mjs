// Fixed synthetic inputs shared with the Go signer parity test.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import {
  SingleKey,
  asset,
  CSVMultisigTapscript,
  DefaultVtxo,
  Extension,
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
  bytesToHex,
  calcArkadeProofSighash,
  calcArkadeTapSighash,
  signOptionClose,
  signReboardProof,
} from "../dist/index.js";

function treeBaseline({ name, legacy, pk, leaves }) {
  return {
    name,
    legacy,
    pk,
    leafCommitment: createHash("sha256").update(JSON.stringify(leaves)).digest("hex"),
  };
}

function privFromByte(b) {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return raw;
}
function xOnlyFromByte(b) {
  return schnorr.getPublicKey(privFromByte(b));
}
function p2trFromKey(xOnlyKey) {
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
const EXPIRY = 1806048000n;
const DEADLINE = 1750000600n;
function testCheckpoint() {
  return CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: 2048n },
    pubkeys: [OP_KEY],
  });
}
const trees = [],
  vectors = [];
for (const legacy of [false, true]) {
  const operator = {
    operatorKey: OP_KEY,
    singleOperatorKey: !legacy,
    ...(legacy ? { emulatorKey: Uint8Array.from([2, ...xOnlyFromByte(31)]) } : {}),
  };
  const option = bindBilateralOption({
    ...operator,
    side: 1,
    kind: 7,
    strike: 2400000n,
    limit: 8000000n,
    collateral: 5000000n,
    premium: 3000000n,
    fundingMode: 1,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    payoutAmount: 2000000n,
    expiry: EXPIRY,
    deadline: DEADLINE,
    exitDelay: 2048n,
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
    ...operator,
    publisherPk: PUBLISHER_KEY,
    exitDelay: 2048n,
  });
  const series = bindSeries({
    ...operator,
    kind: 0,
    strike1: 2400000n,
    strike2: 8000000n,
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
    ...operator,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    series,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4400000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: 1000000000n,
    deadline: DEADLINE,
    exitDelay: 2048n,
  });
  const exitIntent = bindSeriesExitIntent({
    ...operator,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    minBtcOut: 4400000n,
    deadline: DEADLINE,
    exitDelay: 2048n,
  });
  const orderIntent = bindOrderIntent({
    ...operator,
    userPk: HOLDER_KEY,
    userPayoutKey: HOLDER_KEY,
    give: { kind: "btc", amount: 100000n },
    want: { kind: "asset", assetId: USD_ASSET_ID, amount: 200000n },
    allowPartial: true,
    minFill: 10000n,
    deadline: DEADLINE,
    exitDelay: 2048n,
  });

  for (const t of [
    option.vaultScript,
    option.intentScript,
    genVault.script,
    series.vaultScript,
    series.mintScript,
    openIntent.script,
    exitIntent.script,
    orderIntent.script,
  ]) {
    const leaves = Object.keys(t.program.functions).map((name, i) => {
      const fn = t.functionByName(name);
      const [cb, raw] = fn.tapLeafScript;
      assert.equal(bytesToHex(t.scripts[i]), bytesToHex(raw.slice(0, -1)));
      return {
        name,
        script: bytesToHex(raw.slice(0, -1)),
        control: Buffer.concat([Buffer.from([cb.version]), cb.internalKey, ...cb.merklePath]).toString(
          "hex",
        ),
      };
    });
    trees.push({
      legacy,
      name: t.program.name,
      pk: bytesToHex(t.pkScript),
      leaves,
      args: Object.fromEntries(
        Object.entries(t.args)
          .filter(([k, v]) => typeof v === "bigint" || v instanceof Uint8Array)
          .map(([k, v]) => [k, typeof v === "bigint" ? "#" + v : bytesToHex(v)]),
      ),
    });
  }
  let serial = 101;
  function coin(t, value, assets = []) {
    const prev = new Transaction({ version: 3 });
    prev.addInput({ txid: (serial++).toString(16).padStart(64, "0"), index: 0 });
    prev.addOutput({ script: t.pkScript, amount: value });
    if (assets.length)
      prev.addOutput(
        Extension.create([
          asset.Packet.create(
            assets.map((a) =>
              asset.AssetGroup.create(
                asset.AssetId.fromString(a.assetId),
                null,
                [asset.AssetInput.create(0, a.amount)],
                [asset.AssetOutput.create(0, a.amount)],
                [],
              ),
            ),
          ),
        ]).txOut(),
      );
    return { txid: prev.id, vout: 0, value, prevTx: prev.unsignedTx, assets };
  }
  function b64(t) {
    return Buffer.from(t.toPSBT()).toString("base64");
  }
  for (const [name, t, key, kind, idx, num = 1] of [
    ["vault-A", series.vaultScript, 11, "keeper", 0],
    ["vault-B", series.vaultScript, 12, "keeper", 1],
    ["mint", series.mintScript, 11, "keeper", 0],
    ["order", orderIntent.script, 3, "user", 0],
    ...[2, 3, 7].map((k, i) => ["party" + i, option.vaultScript, k, "party", i]),
    ["mint-batch", series.mintScript, 11, "keeper", 0, 16],
    ["batch", series.vaultScript, 11, "keeper", 0, 16],
  ]) {
    const legs = Array.from({ length: num }, () => ({
      script: t,
      coin: name.startsWith("mint")
        ? coin(t, 330n, [{ assetId: series.assetIds.controlAssetId, amount: 1n }])
        : coin(t, name === "order" ? 100000n : 5000000n),
    }));
    const modes =
      !legacy && ["vault-A", "mint", "mint-batch", "batch"].includes(name) ? [0n, 1000n, 5000n] : [0n];
    for (const funding of modes) {
      const feeIdentity = SingleKey.fromHex(bytesToHex(privFromByte(41)));
      const feeVtxo = new DefaultVtxo.Script({
        pubKey: await feeIdentity.xOnlyPublicKey(),
        serverPubKey: OP_KEY,
        csvTimelock: { type: "seconds", value: 2048n },
      });
      const feeFunding = funding
        ? {
            coin: {
              ...coin(feeVtxo, funding),
              tapLeafScript: feeVtxo.forfeit(),
              tapTree: feeVtxo.encode(),
            },
            feeSats: 1000n,
            signer: feeIdentity,
            changeAddress: feeVtxo.address("tark", OP_KEY).encode(),
          }
        : undefined;
      const out = await signReboardProof({
        legs,
        feeFunding,
        auth: { kind, [kind + "Idx"]: idx, signer: privFromByte(key) },
        cosignerPubkeyHex: "02" + bytesToHex(xOnlyFromByte(22)),
      });
      for (const [proofTx, message] of [
        [out.proofTx, out.message],
        [out.deleteProofTx, out.deleteMessage],
      ]) {
        if (funding) {
          assert.equal(proofTx.inputsLength, legs.length + 2);
          assert.equal(proofTx.outputsLength, legs.length + (funding === 5000n ? 2 : 1));
          assert.equal(proofTx.getInput(legs.length + 1).tapScriptSig.length, 1);
          if (funding === 5000n) {
            assert.equal(proofTx.getOutput(legs.length).amount, 4000n);
            assert.deepEqual(proofTx.getOutput(legs.length).script, feeVtxo.pkScript);
          }
        }
        vectors.push({
          name: (funding ? "fee-" + funding + "-" : "") + name + "-" + message.type,
          legacy,
          tx: b64(proofTx),
          message: JSON.stringify(message),
          hashes: legs.map((_, i) => bytesToHex(calcArkadeProofSighash({ proofTx, inputIndex: i + 1 }))),
        });
      }
    }
  }
  const cp = testCheckpoint(),
    vaultCoin = coin(option.vaultScript, 5000000n);
  const closeOuts = [
    { script: option.holderPkScript, amount: 2000000n },
    { script: option.writerPkScript, amount: 3000000n },
  ];
  const wSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: 2000000000n,
    signer: privFromByte(0x02),
    checkpoint: cp,
  });
  const hSign = await signOptionClose({
    vault: { script: option.vaultScript, coin: vaultCoin },
    outputs: closeOuts,
    closeDeadline: 2000000000n,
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
    closeDeadline: 2000000000n,
    checkpoint: cp,
  });
  vectors.push({
    name: "close",
    legacy,
    tx: b64(closed.arkTx),
    cp: b64(closed.checkpoints[0]),
    scripts: option.vaultScript.scripts.map((x) => bytesToHex(x)),
    hashes: [
      bytesToHex(calcArkadeTapSighash({ arkTx: closed.arkTx, checkpointTx: closed.checkpoints[0] })),
    ],
  });
}
// A coordinated change in both implementations must still match the original trees.
const baseline = JSON.parse(
  readFileSync(new URL("../../../scripts/arkd/trees.json", import.meta.url), "utf8"),
);
assert.deepEqual(trees.map(treeBaseline), baseline);
writeFileSync(
  process.argv[2],
  JSON.stringify({ trees, vectors, checkpoint: bytesToHex(testCheckpoint().script) }),
);
console.log(trees.length, "trees", vectors.length, "signed PSBTs");
