// Synthetic offline provider, funding transaction helpers, and PSBT parity assertions
// for the OrderIntent walkthrough. Zero network access; all keys and coins are synthetic.
import assert from "node:assert/strict";
import { arkade, asset, CSVMultisigTapscript, DefaultVtxo, Extension, networks, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, CARRIER_SATS } from "@arkade-os/derivatives-sdk";

const key = (n) => schnorr.getPublicKey(new Uint8Array(32).fill(n));

export async function createOrderIntentFixture() {
  const operatorKey = key(1);
  const userPk = key(2);
  /** @type {{ type: "seconds", value: bigint }} */
  const timelock = { type: "seconds", value: 2048n };
  const checkpoint = CSVMultisigTapscript.encode({ timelock, pubkeys: [operatorKey] });
  const solver = new DefaultVtxo.Script({ pubKey: key(3), serverPubKey: operatorKey, csvTimelock: timelock });
  const assetId = asset.AssetId.create("ab".repeat(32), 0).toString();
  const nowSec = 1_800_000_000;

  /** @type {Map<string, string>} */
  const virtualTxs = new Map();
  /** @param {Transaction} tx */
  function recordTx(tx) {
    virtualTxs.set(tx.id, Buffer.from(tx.toPSBT()).toString("base64"));
    return tx;
  }

  /**
   * @param {string} tag
   * @param {Uint8Array} script
   * @param {bigint} amount
   * @param {bigint} units
   */
  function fundingTx(tag, script, amount, units) {
    const tx = new Transaction({ version: 3 });
    tx.addInput({ txid: tag.repeat(32), index: 0 });
    tx.addOutput({ script, amount });
    if (units) {
      const group = asset.AssetGroup.create(
        asset.AssetId.fromString(assetId),
        null,
        [asset.AssetInput.create(0, units)],
        [asset.AssetOutput.create(0, units)],
        [],
      );
      tx.addOutput(Extension.create([asset.Packet.create([group])]).txOut());
    }
    return recordTx(tx);
  }

  const client = await arkade.Arkade.connect({
    network: networks.mutinynet,
    arkade: /** @type {any} */ ({
      getInfo: async () => ({
        version: "0.9.27",
        signerPubkey: `02${bytesToHex(operatorKey)}`,
        forfeitPubkey: `02${bytesToHex(operatorKey)}`,
        forfeitAddress: "",
        checkpointTapscript: bytesToHex(checkpoint.script),
        network: "mutinynet",
        sessionDuration: 30n,
        unilateralExitDelay: 2048n,
        boardingExitDelay: 2048n,
        utxoMinAmount: 330n,
        utxoMaxAmount: -1n,
        vtxoMinAmount: 330n,
        vtxoMaxAmount: -1n,
        dust: 330n,
        fees: {
          intentFee: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" },
          txFeeRate: "0",
        },
        scheduledSession: {
          nextStartTime: 0n,
          nextEndTime: 0n,
          period: 0n,
          duration: 0n,
          fees: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" },
        },
      }),
    }),
    indexer: /** @type {any} */ ({
      getVirtualTxs: async (/** @type {string[]} */ txids) => ({ txs: txids.map((id) => virtualTxs.get(id)) }),
    }),
  });

  return { operatorKey, userPk, checkpoint, solver, assetId, nowSec, client, recordTx, fundingTx };
}

/** @param {Transaction} tx @param {number} vout */
export function coinOf(tx, vout) {
  return { txid: tx.id, vout, value: tx.getOutput(vout).amount, prevTx: tx.unsignedTx };
}

/**
 * @param {Transaction} tx
 * @param {Uint8Array} userPkScript
 * @param {string} assetId
 * @param {bigint} units
 */
export function assertAssetPayment(tx, userPkScript, assetId, units) {
  assert.deepEqual(tx.getOutput(0).script, userPkScript);
  assert.equal(tx.getOutput(0).amount, CARRIER_SATS);
  const packet = Extension.fromTx(tx).getAssetPacket();
  assert.equal(packet.groups.length, 1);
  const [group] = packet.groups;
  assert.equal(group.assetId.toString(), assetId);
  assert.deepEqual(group.inputs.map((i) => [i.vin, i.amount]), [[1, units]]);
  assert.deepEqual(group.outputs.map((o) => [o.vout, o.amount]), [[0, units]]);
}

/**
 * @param {{ arkTx: Transaction; checkpoints: Transaction[] }} upstream
 * @param {{ arkTx: Transaction; checkpoints: Transaction[] }} offline
 */
export function assertPsbtParity(upstream, offline) {
  assert.deepEqual(upstream.arkTx.toPSBT(), offline.arkTx.toPSBT());
  assert.equal(upstream.checkpoints.length, offline.checkpoints.length);
  for (let i = 0; i < upstream.checkpoints.length; i += 1) {
    assert.deepEqual(upstream.checkpoints[i].toPSBT(), offline.checkpoints[i].toPSBT());
  }
}

/**
 * @param {{
 *   remainder: { vout: number; value: bigint };
 *   partial: { arkTx: Transaction; checkpoints: Transaction[] };
 *   fill: { arkTx: Transaction; checkpoints: Transaction[] };
 *   refund: { arkTx: Transaction; checkpoints: Transaction[] };
 * }} data
 */
export function formatFixtureOutput({ remainder, partial, fill, refund }) {
  /** @param {Transaction} tx */
  const encode = (tx) => Buffer.from(tx.toPSBT()).toString("base64");
  /** @param {{ arkTx: Transaction; checkpoints: Transaction[] }} built */
  const snapshot = (built) => ({
    txid: built.arkTx.id,
    psbt: encode(built.arkTx),
    checkpoints: built.checkpoints.map(encode),
  });
  return JSON.stringify({
    expected: {
      vout: remainder.vout,
      sats: Number(remainder.value),
      paymentUnits: 80_000,
      refundLockTime: refund.arkTx.lockTime,
    },
    partial: snapshot(partial),
    complete: snapshot(fill),
    refund: snapshot(refund),
  });
}
