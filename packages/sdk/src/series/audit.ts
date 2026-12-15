import { asset, Extension, type Transaction } from "@arkade-os/sdk";

import {
  GENESIS_CONTROL_GIDX,
  GENESIS_LONG_GIDX,
  GENESIS_SHORT_GIDX,
} from "../constants.js";
import { bytesToHex } from "../hex.js";
import { deriveSeriesAssetIds, type SeriesAssetIds } from "./id.js";

export type LiveControlHolder = {
  txid: string;
  vout: number;
  pkScriptHex: string;
  amount: bigint;
};

export type SeriesGenesisAuditResult = {
  ok: boolean;
  /**
   * True when `liveControlHolders` was NOT supplied (offline structural check only).
   * Wallets and market makers MUST require `ok && !structuralOnly` obtained via `verifySeriesLive`
   * against a trusted live indexer before accepting a series. Passing a holder array directly to
   * `verifySeriesGenesis` clears this flag without certifying snapshot provenance, freshness, or
   * completeness, and neither helper reconciles `SeriesVault` Bitcoin balances against token supply.
   */
  structuralOnly: boolean;
  errors: string[];
  laneCount: number;
  assetIds?: SeriesAssetIds;
};

function outpointOfInput(tx: Transaction, vin: number): { txid: string; vout: number } | null {
  const inp = tx.getInput(vin);
  if (!inp?.txid || inp.txid.length !== 32 || inp.index === undefined) return null;
  return { txid: bytesToHex(inp.txid).toLowerCase(), vout: inp.index };
}

/**
 * Canonical zero-trust series genesis & sealing verifier (shared by wallets, market makers, and auditors):
 *   1. `genesisTx` MUST contain exact 3 asset groups:
 *      - Group 0 (`controlAsset`): fresh issuance, `controlAsset == null`, `1..64` outputs of 1 unit each
 *        paying `SeriesGenesisVault` on distinct vouts.
 *      - Group 1 (`longAsset`) & Group 2 (`shortAsset`): fresh issuances referencing Group 0 (`ByGroup(0)`),
 *        supply 1 each on placeholder output(s) disjoint from control lanes.
 *   2. `placeholderBurnTx` (REQUIRED): MUST spend exact genesis placeholder outpoint(s) and burn `1 -> 0`
 *      of both `longAsset` and `shortAsset`.
 *   3. `bindTxs` (REQUIRED): MUST contain `laneCount` unique 1-input transactions spending every distinct
 *      genesis lane `0..laneCount-1`, each routing exact 1 `controlAsset` unit to `outputs[0]` at `mintPkScript`.
 *   4. `liveControlHolders` (REQUIRED for zero-trust acceptance via `verifySeriesLive`):
 *      asserts 100% of currently unspent `controlAsset` VTXOs sit exclusively at `mintPkScript` (1 unit each).
 */
export function verifySeriesGenesis(input: {
  genesisTx: Transaction;
  genesisVaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
  placeholderBurnTx: Transaction;
  bindTxs: readonly Transaction[];
  resolveSpentOutpoint?: (txid: string, vout: number) => { txid: string; vout: number } | null;
  liveControlHolders?: readonly LiveControlHolder[];
}): SeriesGenesisAuditResult {
  const errors: string[] = [];
  const genesisTxid = input.genesisTx.id.toLowerCase();
  const assetIds = deriveSeriesAssetIds(genesisTxid);
  const resolveOutpoint = input.resolveSpentOutpoint ?? ((txid, vout) => ({ txid, vout }));
  const structuralOnly = input.liveControlHolders === undefined;

  let pkt: asset.Packet | null = null;
  try {
    pkt = Extension.fromTx(input.genesisTx).getAssetPacket();
  } catch (err) {
    return {
      ok: false,
      structuralOnly,
      errors: [`genesis tx extension invalid: ${err instanceof Error ? err.message : String(err)}`],
      laneCount: 0,
    };
  }
  if (!pkt || pkt.groups.length !== 3) {
    return {
      ok: false,
      structuralOnly,
      errors: [`genesis tx must contain exact 3 asset groups (control, long, short), got ${pkt?.groups.length ?? 0}`],
      laneCount: 0,
    };
  }

  const ctrlGroup = pkt.groups[GENESIS_CONTROL_GIDX]!;
  const longGroup = pkt.groups[GENESIS_LONG_GIDX]!;
  const shortGroup = pkt.groups[GENESIS_SHORT_GIDX]!;

  if (ctrlGroup.assetId !== null) errors.push("controlAsset group 0 must be a fresh issuance");
  if (ctrlGroup.controlAsset !== null) errors.push("controlAsset must have no controlAsset (permanently capped)");
  if (ctrlGroup.outputs.length === 0) errors.push("controlAsset must issue at least 1 mint lane");

  const genVaultHex = bytesToHex(input.genesisVaultPkScript).toLowerCase();
  const mintHex = bytesToHex(input.mintPkScript).toLowerCase();

  const expectedLaneVouts = new Set<number>();
  for (const out of ctrlGroup.outputs) {
    if (out.amount !== 1n) {
      errors.push(`controlAsset output vout=${out.vout} must hold exact 1 unit per lane, got ${out.amount}`);
    }
    if (expectedLaneVouts.has(out.vout)) {
      errors.push(`duplicate controlAsset genesis lane vout=${out.vout}`);
    }
    expectedLaneVouts.add(out.vout);
    const txOut = input.genesisTx.getOutput(out.vout);
    if (!txOut?.script || bytesToHex(txOut.script).toLowerCase() !== genVaultHex) {
      errors.push(`controlAsset output vout=${out.vout} does not pay SeriesGenesisVault`);
    }
  }
  const laneCount = expectedLaneVouts.size;
  if (laneCount < 1 || laneCount > 64) {
    errors.push(`laneCount out of range 1..64: ${laneCount}`);
  }

  const placeholderVouts = new Set<number>();
  for (const [label, grp] of [
    ["longAsset", longGroup],
    ["shortAsset", shortGroup],
  ] as const) {
    if (grp.assetId !== null) errors.push(`${label} must be a fresh issuance`);
    if (
      !grp.controlAsset
      || grp.controlAsset.ref.type !== asset.AssetRefType.ByGroup
      || grp.controlAsset.ref.groupIndex !== GENESIS_CONTROL_GIDX
    ) {
      errors.push(`${label} must reference group 0 (controlAsset) as its ControlAsset`);
    }
    if (grp.outputs.length !== 1 || grp.outputs[0]!.amount !== 1n) {
      errors.push(`${label} genesis placeholder must be a single output of 1 unit`);
    } else {
      placeholderVouts.add(grp.outputs[0]!.vout);
      if (expectedLaneVouts.has(grp.outputs[0]!.vout)) {
        errors.push(`${label} placeholder output must not share a genesis controlAsset lane vout`);
      }
    }
  }

  if (!input.placeholderBurnTx) {
    errors.push("placeholderBurnTx is required");
  } else {
    let burnPkt: asset.Packet | null = null;
    try {
      burnPkt = Extension.fromTx(input.placeholderBurnTx).getAssetPacket();
    } catch {
      burnPkt = null;
    }
    if (!burnPkt) {
      errors.push("placeholderBurnTx missing asset packet");
    } else {
      const spentGenesisVouts = new Set<number>();
      for (let i = 0; i < input.placeholderBurnTx.inputsLength; i++) {
        const raw = outpointOfInput(input.placeholderBurnTx, i);
        const resolved = raw ? resolveOutpoint(raw.txid, raw.vout) : null;
        if (resolved && resolved.txid.toLowerCase() === genesisTxid) {
          spentGenesisVouts.add(resolved.vout);
        }
      }
      for (const pv of placeholderVouts) {
        if (!spentGenesisVouts.has(pv)) {
          errors.push(`placeholderBurnTx does not spend genesis placeholder outpoint ${genesisTxid}:${pv}`);
        }
      }
      for (const [label, wantId] of [
        ["longAsset", assetIds.longAssetId],
        ["shortAsset", assetIds.shortAssetId],
      ] as const) {
        const g = burnPkt.groups.find((x) => x.assetId?.toString().toLowerCase() === wantId.toLowerCase());
        if (!g) {
          errors.push(`placeholderBurnTx missing ${label} burn group`);
          continue;
        }
        const inSum = g.inputs.reduce((s, x) => s + x.amount, 0n);
        const outSum = g.outputs.reduce((s, x) => s + x.amount, 0n);
        if (inSum !== 1n || outSum !== 0n) {
          errors.push(`placeholderBurnTx must burn 1->0 of ${label}, got ${inSum}->${outSum}`);
        }
      }
    }
  }

  if (!input.bindTxs || input.bindTxs.length !== laneCount) {
    errors.push(`expected ${laneCount} bind tx(s) for ${laneCount} genesis lanes, got ${input.bindTxs?.length ?? 0}`);
  } else {
    const seenBindTxids = new Set<string>();
    const boundLaneVouts = new Set<number>();
    for (const [idx, btx] of input.bindTxs.entries()) {
      const btxid = btx.id.toLowerCase();
      if (seenBindTxids.has(btxid)) {
        errors.push(`duplicate bindTx[${idx}] txid ${btxid}`);
        continue;
      }
      seenBindTxids.add(btxid);

      if (btx.inputsLength !== 1) {
        errors.push(`bindTx[${idx}] must have exact 1 input, got ${btx.inputsLength}`);
      } else {
        const rawIn = outpointOfInput(btx, 0);
        const resolved = rawIn ? resolveOutpoint(rawIn.txid, rawIn.vout) : null;
        if (!resolved || resolved.txid.toLowerCase() !== genesisTxid || !expectedLaneVouts.has(resolved.vout)) {
          errors.push(
            `bindTx[${idx}] does not spend a genesis lane outpoint (spent ${resolved ? `${resolved.txid}:${resolved.vout}` : "unknown"})`,
          );
        } else if (boundLaneVouts.has(resolved.vout)) {
          errors.push(`bindTx[${idx}] spends genesis lane vout=${resolved.vout} more than once`);
        } else {
          boundLaneVouts.add(resolved.vout);
        }
      }

      let bpkt: asset.Packet | null = null;
      try {
        bpkt = Extension.fromTx(btx).getAssetPacket();
      } catch {
        bpkt = null;
      }
      if (!bpkt || bpkt.groups.length !== 1) {
        errors.push(`bindTx[${idx}] must contain exact 1 asset group (controlAsset only)`);
        continue;
      }
      const g = bpkt.groups[0]!;
      if (g.assetId?.toString().toLowerCase() !== assetIds.controlAssetId.toLowerCase()) {
        errors.push(`bindTx[${idx}] group 0 must be controlAsset`);
      }
      const out0 = btx.getOutput(0);
      if (!out0?.script || bytesToHex(out0.script).toLowerCase() !== mintHex) {
        errors.push(`bindTx[${idx}] output 0 does not pay SeriesMint`);
      }
      if (
        g.inputs.length !== 1
        || g.inputs[0]!.vin !== 0
        || g.inputs[0]!.amount !== 1n
        || g.outputs.length !== 1
        || g.outputs[0]!.vout !== 0
        || g.outputs[0]!.amount !== 1n
      ) {
        errors.push(`bindTx[${idx}] must route 1 controlAsset unit from vin 0 to vout 0`);
      }
    }
    if (boundLaneVouts.size !== laneCount) {
      errors.push(`only ${boundLaneVouts.size} of ${laneCount} genesis lanes were bound to SeriesMint`);
    }
  }

  if (input.liveControlHolders !== undefined) {
    if (input.liveControlHolders.length !== laneCount) {
      errors.push(`expected ${laneCount} live controlAsset VTXO(s), got ${input.liveControlHolders.length}`);
    }
    const seenOutpoints = new Set<string>();
    let totalLiveUnits = 0n;
    for (const h of input.liveControlHolders) {
      const key = `${h.txid.toLowerCase()}:${h.vout}`;
      if (seenOutpoints.has(key)) errors.push(`duplicate live controlAsset outpoint ${key}`);
      seenOutpoints.add(key);
      if (h.pkScriptHex.toLowerCase() !== mintHex) {
        errors.push(`live controlAsset outpoint ${key} sits at ${h.pkScriptHex}, not SeriesMint (${mintHex})`);
      }
      if (h.amount !== 1n) {
        errors.push(`live controlAsset outpoint ${key} holds ${h.amount} units (expected 1 per lane)`);
      }
      totalLiveUnits += h.amount;
    }
    if (totalLiveUnits !== BigInt(laneCount)) {
      errors.push(`live controlAsset total supply ${totalLiveUnits} != expected ${laneCount}`);
    }
  }

  return { ok: errors.length === 0, structuralOnly, errors, laneCount, assetIds };
}

export type SeriesIndexer = {
  getVirtualTx: (txid: string) => Promise<Transaction | null>;
  getLiveControlHolders: (controlAssetId: string) => Promise<LiveControlHolder[]>;
};

/**
 * End-to-end zero-trust verifier against `arkd`'s indexer: fetches genesis, placeholder burn,
 * bind txs, checkpoint parent links, and currently unspent `controlAsset` holders directly.
 *
 * Scope boundary: confirms genesis sealing, placeholder burn, bind lineage, and point-in-time
 * `controlAsset` placement at `SeriesMint` (trusting indexer completeness). It does not independently
 * check `SeriesVault` Bitcoin balances against circulating supply (which still depend on active vault
 * renewal before batch expiry and intact 2-of-2 guardian custody).
 */
export async function verifySeriesLive(input: {
  indexer: SeriesIndexer;
  genesisTxid: string;
  placeholderBurnTxid: string;
  bindTxids: readonly string[];
  genesisVaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
}): Promise<SeriesGenesisAuditResult> {
  const expectedGenesisId = input.genesisTxid.trim().toLowerCase();
  const genesisTx = await input.indexer.getVirtualTx(input.genesisTxid);
  if (!genesisTx) {
    return { ok: false, structuralOnly: false, errors: [`genesis tx ${input.genesisTxid} not found on indexer`], laneCount: 0 };
  }
  if (genesisTx.id.toLowerCase() !== expectedGenesisId) {
    return {
      ok: false,
      structuralOnly: false,
      errors: [`indexer returned mismatched genesis txid ${genesisTx.id} for requested ${input.genesisTxid}`],
      laneCount: 0,
    };
  }
  const expectedBurnId = input.placeholderBurnTxid.trim().toLowerCase();
  const placeholderBurnTx = await input.indexer.getVirtualTx(input.placeholderBurnTxid);
  if (!placeholderBurnTx) {
    return { ok: false, structuralOnly: false, errors: [`placeholderBurnTx ${input.placeholderBurnTxid} not found on indexer`], laneCount: 0 };
  }
  if (placeholderBurnTx.id.toLowerCase() !== expectedBurnId) {
    return {
      ok: false,
      structuralOnly: false,
      errors: [`indexer returned mismatched placeholderBurnTx ${placeholderBurnTx.id} for requested ${input.placeholderBurnTxid}`],
      laneCount: 0,
    };
  }
  const bindTxs: Transaction[] = [];
  for (const txid of input.bindTxids) {
    const tx = await input.indexer.getVirtualTx(txid);
    if (!tx) {
      return { ok: false, structuralOnly: false, errors: [`bindTx ${txid} not found on indexer`], laneCount: 0 };
    }
    if (tx.id.toLowerCase() !== txid.trim().toLowerCase()) {
      return {
        ok: false,
        structuralOnly: false,
        errors: [`indexer returned mismatched bindTx ${tx.id} for requested ${txid}`],
        laneCount: 0,
      };
    }
    bindTxs.push(tx);
  }

  const parentMap = new Map<string, { txid: string; vout: number }>();
  const inspectInputs = async (tx: Transaction) => {
    for (let i = 0; i < tx.inputsLength; i++) {
      const op = outpointOfInput(tx, i);
      if (!op) continue;
      if (op.txid === genesisTx.id.toLowerCase()) {
        parentMap.set(`${op.txid}:${op.vout}`, op);
        continue;
      }
      if (op.vout !== 0) continue;
      const cpTx = await input.indexer.getVirtualTx(op.txid);
      if (cpTx && cpTx.id.toLowerCase() === op.txid && cpTx.inputsLength === 1) {
        const parentOp = outpointOfInput(cpTx, 0);
        if (parentOp) parentMap.set(`${op.txid}:${op.vout}`, parentOp);
      }
    }
  };
  await inspectInputs(placeholderBurnTx);
  for (const btx of bindTxs) await inspectInputs(btx);

  const assetIds = deriveSeriesAssetIds(genesisTx.id);
  const liveControlHolders = await input.indexer.getLiveControlHolders(assetIds.controlAssetId);

  return verifySeriesGenesis({
    genesisTx,
    genesisVaultPkScript: input.genesisVaultPkScript,
    mintPkScript: input.mintPkScript,
    placeholderBurnTx,
    bindTxs,
    resolveSpentOutpoint: (txid, vout) => parentMap.get(`${txid.toLowerCase()}:${vout}`) ?? null,
    liveControlHolders,
  });
}
