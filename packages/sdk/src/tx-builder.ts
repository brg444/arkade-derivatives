import type { DerivativeContractName } from "@arkade-os/derivatives-contracts";
import {
  arkade,
  assertSubmittedArkTxid,
  buildOffchainTx,
  combineTapscriptSigs,
  Extension,
  matchServerCheckpoints,
  P2A,
  PrevArkTxField,
  sequenceToTimelock,
  setArkPsbtField,
  Transaction,
  type ArkTxInput,
  type CSVMultisigTapscript,
  type ExtensionPacket,
  type Identity,
  type IndexerProvider,
  type Network,
  type OperatorInfo,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { bytesToHex, xOnly } from "./hex.js";
import { openDerivativeContract, type DerivativeProgramScript } from "./programs.js";

export type Coin = { txid: string; vout: number; value: number | bigint; prevTx: Uint8Array };

export type AssetCoin = Coin & {
  assets?: { assetId: string; amount: bigint }[];
  /** Optional VTXO batch expiry timestamp (Unix seconds) used by runway guards. */
  expiresAt?: number;
};

/** A caller-owned coin signed by an identity key (e.g. `DefaultVtxo` forfeit leaf). */
export type SignedSpend = {
  coin: Coin;
  tapLeafScript: ArkTxInput["tapLeafScript"];
  tapTree: Uint8Array;
  operatorKeyTweaks?: Uint8Array[];
};

export type CovenantCallArgs = {
  arkadeScript?: arkade.ArkadeNestedValue[];
  tapscript?: arkade.ArkadeNestedValue[];
};

export type CovenantSpendPlan = {
  script: DerivativeProgramScript | arkade.ArkadeContract;
  fn: string;
  callArgs?: CovenantCallArgs;
  coin: Coin;
};

export type AssetTransferPlan = {
  assetId: string;
  inputs: { vin: number; amount: bigint }[];
  outputs: { vout: number; amount: bigint }[];
};

/**
 * Pure, network-free transaction specification for any derivative covenant spend.
 * Pass directly to `composeCovenantTx(client, plan)` to obtain an upstream
 * `@arkade-os/sdk` `ArkadeTransactionBuilder`, or to `buildPlannedCovenantTx(plan, opts)`
 * when building offline with pre-fetched `prevTx` bytes.
 */
export type CovenantTxPlan = {
  spends: CovenantSpendPlan[];
  funding?: SignedSpend[];
  outputs: { script: Uint8Array; amount: bigint }[];
  assets?: AssetTransferPlan[];
  packets?: ExtensionPacket[];
};

export type BuiltOffchainTx = {
  arkTx: Transaction;
  checkpoints: Transaction[];
  /** Input indices requiring caller identity signatures. */
  signIndexes: number[];
};

/**
 * Resolution target for `buildPlannedCovenantTx`.
 *
 * - Pass `{ client }` (a live upstream `Arkade` client from `Arkade.connect(...)`) in applications.
 * - Pass `{ operatorInfo }` when holding a cached `/v1/info` response (`PartialOperatorProvider` pattern).
 * - Pass `{ checkpoint, network }` only for offline sighash computation or unit tests without a live Operator.
 */
export type BuildCovenantTxOptions =
  | { client: arkade.Arkade; operatorInfo?: never; checkpoint?: never; network?: never }
  | { operatorInfo: OperatorInfo; network?: Network; client?: never; checkpoint?: never }
  | { checkpoint: CSVMultisigTapscript.Type; network: Network; client?: never; operatorInfo?: never };

function toProgramScript(script: DerivativeProgramScript | arkade.ArkadeContract): DerivativeProgramScript {
  return "vtxoScript" in script ? script.vtxoScript : script;
}

function safeSatsNumber(value: number | bigint, label: string): number {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${label} must be a non-negative safe integer, got ${value}`);
  }
  return n;
}

function resolveContract(client: arkade.Arkade, script: DerivativeProgramScript | arkade.ArkadeContract): arkade.ArkadeContract {
  if ("vtxoScript" in script && script.client === client) {
    return script;
  }
  const programScript = toProgramScript(script);
  const name = programScript.program.name as DerivativeContractName | undefined;
  if (!name) throw new Error("contract program is missing contractName");
  const contract = openDerivativeContract(client, name, programScript.args);
  if (bytesToHex(contract.pkScript) !== bytesToHex(programScript.pkScript)) {
    throw new Error(
      `resolved ${name} script does not match planned contract script (check client operatorKey, emulatorKey, or exitDelay)`,
    );
  }
  return contract;
}

/**
 * Compose any planned derivative covenant spend onto an upstream `@arkade-os/sdk`
 * `ArkadeTransactionBuilder` (`client.transaction()`). Callers can chain `.build()` or `.send()`.
 */
export function composeCovenantTx(
  client: arkade.Arkade,
  plan: CovenantTxPlan,
): arkade.ArkadeTransactionBuilder {
  if (plan.spends.length === 0) {
    throw new Error("composeCovenantTx requires at least one covenant spend");
  }
  const tx = client.transaction();
  for (let i = 0; i < plan.spends.length; i += 1) {
    const spend = plan.spends[i]!;
    const contract = resolveContract(client, spend.script);
    const unlockFn = contract.unlock[spend.fn];
    if (!unlockFn) {
      throw new Error(`${contract.program.name ?? "contract"}.${spend.fn} not found`);
    }
    const unlocker = spend.callArgs ? unlockFn(spend.callArgs) : unlockFn();
    const coinAssets =
      "assets" in spend.coin && Array.isArray((spend.coin as AssetCoin).assets)
        ? (spend.coin as AssetCoin).assets
        : undefined;
    // Note: AssetCoin.expiresAt carries Unix seconds for deterministic runway checks rather than
    // live Date.now() filtering, so it is intentionally not forwarded as Utxo.expiresAt (Date).
    const utxo: arkade.Utxo = {
      txid: spend.coin.txid,
      vout: spend.coin.vout,
      value: safeSatsNumber(spend.coin.value, `spend[${i}].value`),
      script: bytesToHex(toProgramScript(spend.script).pkScript),
      ...(spend.coin.prevTx.length > 0 ? { sourceTx: spend.coin.prevTx } : {}),
      ...(coinAssets && coinAssets.length > 0 ? { assets: coinAssets } : {}),
    };
    tx.from(utxo, unlocker);
  }
  if (plan.funding && plan.funding.length > 0) {
    tx.fund(
      plan.funding.map((f, idx) => ({
        txid: f.coin.txid.toLowerCase(),
        vout: f.coin.vout,
        value: safeSatsNumber(f.coin.value, `funding[${idx}].value`),
        tapLeafScript: f.tapLeafScript,
        tapTree: f.tapTree,
        ...(f.operatorKeyTweaks && f.operatorKeyTweaks.length > 0
          ? { operatorKeyTweaks: f.operatorKeyTweaks }
          : {}),
      })),
    );
  }
  tx.to(plan.outputs);
  for (const spec of plan.assets ?? []) {
    tx.withAsset(spec);
  }
  for (const packet of plan.packets ?? []) {
    tx.withPacket(packet);
  }
  return tx;
}

type OfflineIndexer = Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">;

function collectPlanPrevTxs(plan: CovenantTxPlan): Map<string, Uint8Array> {
  const prevTxs = new Map<string, Uint8Array>();
  for (const spend of plan.spends) {
    if (spend.coin.prevTx.length > 0) prevTxs.set(spend.coin.txid.toLowerCase(), spend.coin.prevTx);
  }
  for (const fund of plan.funding ?? []) {
    if (fund.coin.prevTx.length > 0) prevTxs.set(fund.coin.txid.toLowerCase(), fund.coin.prevTx);
  }
  return prevTxs;
}

function inMemoryPrevTxIndexer(prevTxs: ReadonlyMap<string, Uint8Array>): OfflineIndexer {
  return {
    getVtxos: async () => ({ vtxos: [] }),
    getVirtualTxs: async (txids: string[]) => {
      const txs: string[] = [];
      for (const txid of txids) {
        const raw = prevTxs.get(txid.toLowerCase());
        if (!raw) continue;
        const parsed = Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true });
        txs.push(base64.encode(parsed.toPSBT()));
      }
      return { txs };
    },
  };
}

/**
 * Strictly internal adapter for offline sighash signing and unit tests where no live Operator exists.
 * Live apps should always pass a real `arkade.Arkade` client (or cached `operatorInfo`) instead.
 */
async function connectOfflineFallback(opts: {
  operatorKey: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
  prevTxs: ReadonlyMap<string, Uint8Array>;
  unilateralExitDelay?: bigint;
  network: Network;
}): Promise<arkade.Arkade> {
  const opKey = xOnly(opts.operatorKey);
  const checkpointKey = opts.checkpoint.params.pubkeys[0];
  const forfeitKey = checkpointKey && checkpointKey.length === 32 ? checkpointKey : opKey;
  const exitDelay = opts.unilateralExitDelay ?? 2_048n;
  const network = opts.network;
  const networkName =
    network.bech32 === "bc" ? "bitcoin" : network.bech32 === "bcrt" ? "regtest" : "mutinynet";
  const offlineInfo: OperatorInfo = {
    version: "offline",
    signerPubkey: `02${bytesToHex(opKey)}`,
    forfeitPubkey: `02${bytesToHex(forfeitKey)}`,
    forfeitAddress: "",
    checkpointTapscript: bytesToHex(opts.checkpoint.script),
    network: networkName,
    deprecatedSigners: [],
    digest: "",
    serviceStatus: {},
    sessionDuration: 30n,
    unilateralExitDelay: exitDelay,
    boardingExitDelay: exitDelay,
    utxoMinAmount: 330n,
    utxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    vtxoMaxAmount: -1n,
    dust: 330n,
    fees: {
      intentFee: { offchainInput: "0", offchainOutput: "0", onchainInput: "0", onchainOutput: "0" },
      txFeeRate: "0",
    },
  };
  return arkade.Arkade.connect({
    network,
    arkade: { getInfo: async () => offlineInfo },
    indexer: inMemoryPrevTxIndexer(opts.prevTxs),
  });
}

/**
 * Assemble any `CovenantTxPlan` through upstream `ArkadeTransactionBuilder.build()`.
 * Uses `opts.client` (live `Arkade.connect` client) or `opts.operatorInfo` (cached `/v1/info`)
 * when supplied, falling back to offline assembly from `opts.checkpoint` only when no live client exists.
 */
export async function buildPlannedCovenantTx(
  plan: CovenantTxPlan,
  opts: BuildCovenantTxOptions,
): Promise<BuiltOffchainTx> {
  if (plan.spends.length === 0) {
    throw new Error("buildPlannedCovenantTx requires at least one covenant spend");
  }
  let client = opts.client;
  if (!client && opts.operatorInfo) {
    const info = opts.operatorInfo;
    client = await arkade.Arkade.connect({
      ...(opts.network ? { network: opts.network } : {}),
      arkade: { getInfo: async () => info },
      indexer: inMemoryPrevTxIndexer(collectPlanPrevTxs(plan)),
    });
  }
  if (!client) {
    if (!opts.checkpoint) {
      throw new Error(
        "buildPlannedCovenantTx requires an Arkade client, operatorInfo, or an offline checkpoint tapscript",
      );
    }
    if (!opts.network) {
      throw new Error(
        "buildPlannedCovenantTx offline checkpoint mode requires an explicit network (e.g. networks.bitcoin, networks.mutinynet, or networks.regtest)",
      );
    }
    const firstScript = toProgramScript(plan.spends[0]!.script);
    const opKey = firstScript.args.operatorKey;
    if (!(opKey instanceof Uint8Array)) {
      throw new Error("covenant script is missing operatorKey binding");
    }
    let exitTimelock: { type: "blocks" | "seconds"; value: bigint } | undefined;
    for (const spend of plan.spends) {
      const rawExit = toProgramScript(spend.script).args.OPERATOR_EXIT_DELAY;
      if (typeof rawExit === "bigint" || typeof rawExit === "number") {
        const decoded = sequenceToTimelock(Number(rawExit));
        if (
          exitTimelock !== undefined &&
          (exitTimelock.type !== decoded.type || exitTimelock.value !== decoded.value)
        ) {
          throw new Error(
            `mixed OPERATOR_EXIT_DELAY across covenant inputs (${exitTimelock.value} ${exitTimelock.type} != ${decoded.value} ${decoded.type})`,
          );
        }
        exitTimelock = decoded;
      }
    }
    client = await connectOfflineFallback({
      operatorKey: opKey,
      checkpoint: opts.checkpoint,
      prevTxs: collectPlanPrevTxs(plan),
      unilateralExitDelay: exitTimelock?.value,
      network: opts.network,
    });
  }
  const { arkTx, checkpoints } = await composeCovenantTx(client, plan).build();
  const fundingCount = plan.funding?.length ?? 0;
  const signIndexes = Array.from({ length: fundingCount }, (_, idx) => plan.spends.length + idx);
  return { arkTx, checkpoints, signIndexes };
}

/**
 * Build a plain (zero-covenant) offchain Arkade transaction with optional extension packets.
 * Used strictly where `@arkade-os/sdk@0.5.22`'s `ArkadeTransactionBuilder` cannot run because
 * there are zero contract inputs (for example plain asset burns or plain wallet transfers).
 */
export function buildPlainAssetTx(
  spends: SignedSpend[],
  outputs: { script: Uint8Array; amount: bigint }[],
  packets: ExtensionPacket[],
  checkpoint: CSVMultisigTapscript.Type,
): BuiltOffchainTx {
  if (spends.length === 0) throw new Error("buildPlainAssetTx requires at least one spend");
  if (packets.length > 0 && outputs.some((o) => Extension.isExtension(o.script))) {
    throw new Error("buildPlainAssetTx cannot append extension packets when outputs already contain an Extension");
  }
  const inputs: ArkTxInput[] = spends.map((spend, vin) => ({
    txid: spend.coin.txid,
    vout: spend.coin.vout,
    value: safeSatsNumber(spend.coin.value, `spend[${vin}].value`),
    tapLeafScript: spend.tapLeafScript,
    tapTree: spend.tapTree,
    ...(spend.operatorKeyTweaks && spend.operatorKeyTweaks.length > 0
      ? { operatorKeyTweaks: spend.operatorKeyTweaks }
      : {}),
  }));
  const { arkTx, checkpoints } = buildOffchainTx(inputs, outputs, checkpoint);
  spends.forEach((spend, vin) => {
    setArkPsbtField(arkTx, vin, PrevArkTxField, spend.coin.prevTx);
  });
  if (packets.length > 0) {
    const out = Extension.create(packets).txOut();
    let anchor = -1;
    for (let i = arkTx.outputsLength - 1; i >= 0; i -= 1) {
      const script = arkTx.getOutput(i)?.script;
      if (script && bytesToHex(script) === bytesToHex(P2A.script)) {
        anchor = i;
        break;
      }
    }
    if (anchor < 0) throw new Error("P2A anchor output missing");
    const last = arkTx.getOutput(anchor)!;
    arkTx.updateOutput(anchor, { script: out.script, amount: out.amount });
    arkTx.addOutput({ script: last.script!, amount: last.amount ?? 0n });
  }
  return {
    arkTx,
    checkpoints,
    signIndexes: spends.map((_, idx) => idx),
  };
}

export type NativeOffchainSubmitProvider = {
  submitTx(signedArkTx: string, checkpointTxs: string[]): Promise<{
    arkTxid: string;
    finalArkTx?: string;
    signedCheckpointTxs: string[];
  }>;
  finalizeTx(arkTxid: string, finalCheckpointTxs: string[]): Promise<void>;
};

/**
 * Submit a `BuiltOffchainTx` directly to native `arkd >= 0.9.27`.
 * Signs caller inputs (`signIndexes`) on `arkTx`, calls `provider.submitTx(...)`, validates the returned
 * `arkTxid` and checkpoint txids, counter-signs caller checkpoints, and calls `provider.finalizeTx(...)`.
 */
export async function submitNativeOffchain(
  built: BuiltOffchainTx,
  provider: NativeOffchainSubmitProvider,
  identity?: Pick<Identity, "sign">,
): Promise<{ txid: string; signedArkTx: string }> {
  let arkTx = built.arkTx;
  if (built.signIndexes.length > 0) {
    if (!identity) throw new Error("an identity is required to sign caller inputs");
    arkTx = await identity.sign(arkTx, built.signIndexes);
  }
  const submitted = await provider.submitTx(
    base64.encode(arkTx.toPSBT()),
    built.checkpoints.map((cp) => base64.encode(cp.toPSBT())),
  );
  assertSubmittedArkTxid(submitted, arkTx, "submitNativeOffchain");

  const matched = matchServerCheckpoints(submitted.signedCheckpointTxs, built.checkpoints, "submitNativeOffchain");
  const signIdxByTxid = new Map<string, number>();
  built.checkpoints.forEach((cp, idx) => {
    if (built.signIndexes.includes(idx)) signIdxByTxid.set(cp.id.toLowerCase(), idx);
  });

  const finalCheckpoints = await Promise.all(
    matched.map(async ({ server, local }) => {
      if (!signIdxByTxid.has(local.id.toLowerCase())) {
        return base64.encode(server.toPSBT());
      }
      const signedLocal = await identity!.sign(local, [0]);
      combineTapscriptSigs(signedLocal, server);
      return base64.encode(server.toPSBT());
    }),
  );

  await provider.finalizeTx(submitted.arkTxid, finalCheckpoints);
  return {
    txid: submitted.arkTxid,
    signedArkTx: submitted.finalArkTx ?? base64.encode(arkTx.toPSBT()),
  };
}
