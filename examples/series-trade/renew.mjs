import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { arkade, Batch, networks, TreeSignerSession } from "@arkade-os/sdk";
import { bytesToHex, signReboardProof } from "@arkade-os/derivatives-sdk";

// Renew a single SeriesVault or SeriesMint VTXO directly through @arkade-os/sdk's
// native batch handler, then verify the replacement coin on the indexer.
export async function renewLeg({ series, operator, indexer, keeper, kind, coin, network }) {
  assert.ok(kind === "vault" || kind === "mint_lane");
  const script = kind === "vault" ? series.vaultScript : series.mintScript;
  const fn = script.functionByName("reboard");
  assert.ok(fn?.arkadeScript, "missing reboard covenant leaf");

  const session = TreeSignerSession.random();
  const cosignerPubkeyHex = bytesToHex(session.getPublicKey());
  const { proofTx, message, deleteProofTx, deleteMessage, emulatorEntries } = await signReboardProof({
    legs: [{ script, coin }],
    cosignerPubkeyHex,
    auth: { kind: "keeper", keeperIdx: 0, signer: keeper },
  });

  const signedProof = Buffer.from(proofTx.toPSBT()).toString("base64");
  const deleteProof = Buffer.from(deleteProofTx.toPSBT()).toString("base64");
  const net = networks[network];
  const intentId = await operator.registerIntent({ proof: signedProof, message });

  try {
    const handler = arkade.createArkadeBatchHandler(
      intentId,
      [
        {
          txid: coin.txid,
          vout: coin.vout,
          value: Number(coin.value),
          script: bytesToHex(script.pkScript),
          tapTree: script.encode(),
          forfeitTapLeafScript: fn.tapLeafScript,
          proofTapLeafScript: fn.tapLeafScript,
          arkadeScriptBytes: emulatorEntries[0].script,
          ...(coin.isSwept !== undefined ? { isSwept: coin.isSwept } : {}),
          ...(coin.isUnrolled !== undefined ? { isUnrolled: coin.isUnrolled } : {}),
          ...(coin.assets?.length ? { assets: coin.assets } : {}),
          ...(coin.prevTx ? { prevTx: coin.prevTx } : {}),
        },
      ],
      undefined,
      signedProof,
      message,
      session,
      operator,
      undefined,
      net,
      [
        {
          address: script.address(net.hrp, script.keys.operatorKey).encode(),
          amount: Number(coin.value),
          ...(coin.assets?.length ? { assets: coin.assets } : {}),
        },
      ],
    );
    const commitmentTxid = await Batch.joinNext(operator, handler, { signal: AbortSignal.timeout(120_000) });

    for (let i = 0; i < 30; i += 1) {
      const [{ vtxos: oldCoins }, { vtxos: liveCoins }] = await Promise.all([
        indexer.getVtxos({ outpoints: [{ txid: coin.txid, vout: coin.vout }] }),
        indexer.getVtxos({ scripts: [bytesToHex(script.pkScript)], spendableOnly: true }),
      ]);
      const replacement = liveCoins.find(
        (v) =>
          v.commitmentTxIds?.includes(commitmentTxid)
          && BigInt(v.value) === coin.value
          && (v.txid !== coin.txid || v.vout !== coin.vout),
      );
      if (oldCoins[0]?.settledBy === commitmentTxid && replacement) {
        const outpoint = `${replacement.txid}:${replacement.vout}`;
        console.log("Renewed and verified", kind, commitmentTxid, outpoint);
        return outpoint;
      }
      await wait(1_000);
    }
    throw Error("replacement VTXO not observed on indexer");
  } catch (err) {
    await operator.deleteIntent({ proof: deleteProof, message: deleteMessage }).catch(() => {});
    throw err;
  }
}
