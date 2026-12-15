import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { asset, CSVMultisigTapscript, DefaultVtxo, Extension, networks, Transaction } from "@arkade-os/sdk";
import {
  bindSeries, bindSeriesGenesisVault, buildSeriesGenesisOutputs, bytesToHex,
  signSeriesGenesisBind, verifySeriesGenesis,
} from "@arkade-os/derivatives-sdk";

// Fixed demo keys and a synthetic funding input. Never fund these addresses.
const secret = n => new Uint8Array(32).fill(n);
const key = n => schnorr.getPublicKey(secret(n));
const operatorKey = key(1);
const publisherPk = key(2);
/** @type {{ type: "seconds", value: bigint }} */
const timelock = { type: "seconds", value: 2048n };
const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
const publisher = new DefaultVtxo.Script({ pubKey: publisherPk, serverPubKey: operatorKey, csvTimelock: timelock });
const genesisVault = bindSeriesGenesisVault({ operatorKey, publisherPk });

// Output 0 carries the mint authority. Output 1 carries one placeholder of each token.
const { outputs } = buildSeriesGenesisOutputs({
  genesisVaultPkScript: genesisVault.pkScript, publisherPkScript: publisher.pkScript,
  laneCount: 1, totalInputSats: 2_000n,
});
const genesisTx = new Transaction({ version: 3 });
genesisTx.addInput({ txid: "77".repeat(32), index: 0 });
for (const output of outputs) genesisTx.addOutput(output);

// Kind 0 is a call. The strike and cap are USD cents per BTC, expiry is Unix seconds.
// Redemption requires a DIA print and two signatures from the three fixing keys.
// The guardian and keeper key pairs serve separate recovery and renewal roles.
const series = bindSeries({
  operatorKey, genesisTxid: genesisTx.id, kind: 0, strike1: 2_400_000n, strike2: 8_000_000n,
  expiry: 1_806_048_000n, oraclePk: key(3), oracleBPk: key(4), oracleCPk: key(5),
  backupPkA: key(6), backupPkB: key(7), keeperPkA: key(8), keeperPkB: key(9),
});
const { controlAssetId, longAssetId, shortAssetId } = series.assetIds;

// The burn consumes both placeholders and returns the carrier to the publisher.
const groups = [longAssetId, shortAssetId].map(id => asset.AssetGroup.create(
  asset.AssetId.fromString(id), null, [asset.AssetInput.create(0, 1n)], [], [],
));
const placeholderBurnTx = new Transaction({ version: 3 });
placeholderBurnTx.addInput({ txid: genesisTx.id, index: 1 });
placeholderBurnTx.addOutput({ script: publisher.pkScript, amount: genesisTx.getOutput(1).amount });
placeholderBurnTx.addOutput(Extension.create([asset.Packet.create(groups)]).txOut());

// Bind the control unit to SeriesMint and check the publisher's signature.
const { built, signature, sighash } = await signSeriesGenesisBind({
  genesisVault, controlAssetId, checkpoint, network: networks.mutinynet, publisherSigner: secret(2),
  laneCoin: { txid: genesisTx.id, vout: 0, value: genesisTx.getOutput(0).amount, prevTx: genesisTx.unsignedTx },
  mintPkScript: series.mintPkScript, mintProgramKey: series.mintProgramKey,
});
assert.ok(schnorr.verify(signature, sighash, publisherPk));
const cp = built.checkpoints[0];
const parent = cp.getInput(0);
assert.equal(bytesToHex(parent.txid), genesisTx.id);
assert.equal(parent.index, 0);
const evidence = {
  genesisTx, genesisVaultPkScript: genesisVault.pkScript, mintPkScript: series.mintPkScript,
  bindTxs: [built.arkTx], placeholderBurnTx,
  resolveSpentOutpoint(txid, vout) {
    if (txid === cp.id && vout === 0) return { txid: bytesToHex(parent.txid), vout: parent.index };
    return { txid, vout };
  },
};

const audit = verifySeriesGenesis(evidence);
assert.ok(audit.ok, audit.errors.join(", "));
assert.equal(audit.structuralOnly, true);
assert.equal(verifySeriesGenesis({ ...evidence, placeholderBurnTx: undefined }).ok, false);
console.log("Offline publisher signature check against the SDK digest. Burn and mint binding are structuralOnly=true");
console.log("No VM execution or Operator submission. Before funding, use verifySeriesLive with a complete indexer and check collateral separately.");
