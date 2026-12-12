import {
  ALL_CONTRACT_ARTIFACTS,
  type DerivativeContractName,
} from "@arkade-os/derivatives-contracts";
import { DUST_SATS } from "@arkade-os/derivatives-pricing";
import {
  arkade,
  ArkAddress,
  assertSubmittedArkTxid,
  asset,
  buildOffchainTx,
  combineTapscriptSigs,
  ConditionWitness,
  EmulatorPacket,
  Extension,
  matchServerCheckpoints,
  P2A,
  PrevArkTxField,
  Proof,
  setArkPsbtField,
  Transaction,
  type ArkTxInput,
  type CSVMultisigTapscript,
  type EmulatorProvider,
  type ExtensionPacket,
  type Identity,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { bytesToHex, xOnly } from "./hex.js";
import { calcArkadeProofSighash } from "./sighash.js";

export type DerivativeProgramScript = InstanceType<typeof arkade.ArkadeProgramScript>;

export type OperatorBindingOpts = {
  /** Operator x-only (32B) or compressed (33B) signer pubkey from `arkd /v1/info`. */
  operatorKey: Uint8Array;
  /**
   * Native `arkd >= 0.9.27` single-operator-key mode (`OP⊕f`, zero external emulator sidecar).
   * Defaults to `true`. Set `false` + pass 33-byte `emulatorKey` only for legacy 2-key emulator deployments.
   */
  singleOperatorKey?: boolean;
  /** Required only when `singleOperatorKey === false` (33-byte compressed emulator signer pubkey). */
  emulatorKey?: Uint8Array;
  /** Bech32m Arkade address HRP ("ark" on Bitcoin mainnet, "tark" on Mutinynet/regtest). */
  hrp?: string;
};

const programCache = new Map<string, arkade.Program>();

/** Load and memoize a normalized `@arkade-os/sdk` `Program` for any bundled contract artifact. */
export function loadDerivativeProgram(
  name: DerivativeContractName,
  singleOperatorKey = true,
): arkade.Program {
  const key = `${name}:${singleOperatorKey ? "native" : "emulator"}`;
  let prog = programCache.get(key);
  if (!prog) {
    const artifact = ALL_CONTRACT_ARTIFACTS[name] as unknown as arkade.CompilerArtifact;
    prog = arkade.programFromArtifact(artifact, { singleOperatorKey });
    programCache.set(key, prog);
  }
  return prog;
}

/** Compile a bundled derivative contract artifact into an `ArkadeProgramScript`. */
export function compileDerivativeScript(
  name: DerivativeContractName,
  args: Record<string, bigint | Uint8Array>,
  opts: OperatorBindingOpts,
): DerivativeProgramScript {
  const singleOperatorKey = opts.singleOperatorKey ?? true;
  const operatorKey = xOnly(opts.operatorKey);
  if (!singleOperatorKey) {
    if (!opts.emulatorKey || opts.emulatorKey.length !== 33) {
      throw new Error("singleOperatorKey=false requires a 33-byte compressed emulatorKey");
    }
  }
  const program = loadDerivativeProgram(name, singleOperatorKey);
  const mergedArgs: Record<string, bigint | Uint8Array> = {
    ...args,
    operatorKey,
  };
  return new arkade.ArkadeProgramScript(program, mergedArgs, {
    operatorKey,
    ...(singleOperatorKey ? {} : { emulatorKey: opts.emulatorKey }),
  });
}

export type Coin = { txid: string; vout: number; value: number | bigint; prevTx: Uint8Array };

export type AssetCoin = Coin & {
  assets?: { assetId: string; amount: bigint }[];
  /** Optional VTXO batch expiry timestamp (Unix seconds) used by runway guards. */
  expiresAt?: number;
};

export type CovenantSpend = {
  script: DerivativeProgramScript;
  fn: string;
  callArgs?: Record<string, bigint | Uint8Array>;
  coin: Coin;
};

/** A coin signed by an identity key (e.g. `DefaultVtxo` or custom multisig forfeit leaf). */
export type SignedSpend = {
  coin: Coin;
  tapLeafScript: ArkTxInput["tapLeafScript"];
  tapTree: Uint8Array;
  operatorKeyTweaks?: Uint8Array[];
};

export type Spend = CovenantSpend | SignedSpend;

export type BuiltOffchainTx = {
  arkTx: Transaction;
  checkpoints: Transaction[];
  /** Input indices requiring caller identity signatures. */
  signIndexes: number[];
};

function isCovenant(spend: Spend): spend is CovenantSpend {
  return "script" in spend;
}

/** Encode a witness stack for `EmulatorPacket`, compact-size framed identically to `ConditionWitness`. */
export function encodeWitness(items: Uint8Array[]): Uint8Array {
  return ConditionWitness.encode(items)[1];
}

function readCompactSize(bytes: Uint8Array, at: number): [number, number] | null {
  if (at >= bytes.length) return null;
  const first = bytes[at]!;
  if (first < 0xfd) return [first, at + 1];
  if (first === 0xfd) {
    if (at + 3 > bytes.length) return null;
    return [bytes[at + 1]! | (bytes[at + 2]! << 8), at + 3];
  }
  if (first === 0xfe) {
    if (at + 5 > bytes.length) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4);
    return [view.getUint32(0, true), at + 5];
  }
  return null;
}

export function decodeWitness(bytes: Uint8Array): Uint8Array[] | null {
  const head = readCompactSize(bytes, 0);
  if (!head) return null;
  const [count, start] = head;
  const items: Uint8Array[] = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    const next = readCompactSize(bytes, at);
    if (!next) return null;
    const [len, dataAt] = next;
    if (dataAt + len > bytes.length) return null;
    items.push(bytes.subarray(dataAt, dataAt + len));
    at = dataAt + len;
  }
  return at === bytes.length ? items : null;
}

function anchorIndex(tx: Transaction): number {
  for (let i = tx.outputsLength - 1; i >= 0; i--) {
    const script = tx.getOutput(i)?.script;
    if (script && bytesToHex(script) === bytesToHex(P2A.script)) return i;
  }
  throw new Error("P2A anchor output missing");
}

function attachExtension(tx: Transaction, packets: ExtensionPacket[]) {
  const out = Extension.create(packets).txOut();
  const anchor = anchorIndex(tx);
  const last = tx.getOutput(anchor);
  tx.updateOutput(anchor, { script: out.script, amount: out.amount });
  tx.addOutput({ script: last!.script!, amount: last!.amount ?? 0n });
}

/**
 * Build an Arkade v3 offchain transaction + checkpoints for any composition of covenant and key-signed inputs.
 * Automatically attaches:
 * - `OperatorKeyTweak` (`arkadetweak`) PSBT input fields required by native `arkd >= 0.9.27`
 * - `PrevArkTxField` (`prevarktx`) for prevout introspection
 * - `ConditionWitness` when a tapscript leaf carries a condition
 * - `Extension` `OP_RETURN` combining caller `packets` (e.g. `AssetPacket`, `UnknownPacket(33)`) + `EmulatorPacket`
 */
export function buildCovenantTx(
  spends: Spend[],
  outputs: { script: Uint8Array; amount: bigint }[],
  packets: ExtensionPacket[],
  checkpoint: CSVMultisigTapscript.Type,
): BuiltOffchainTx {
  const inputs: ArkTxInput[] = [];
  const entries: { vin: number; script: Uint8Array; witness: Uint8Array }[] = [];
  const conditions = new Map<number, Uint8Array[]>();
  const signIndexes: number[] = [];

  spends.forEach((spend, vin) => {
    if (!isCovenant(spend)) {
      inputs.push({
        txid: spend.coin.txid,
        vout: spend.coin.vout,
        value: Number(spend.coin.value),
        tapLeafScript: spend.tapLeafScript,
        tapTree: spend.tapTree,
        ...(spend.operatorKeyTweaks && spend.operatorKeyTweaks.length > 0
          ? { operatorKeyTweaks: spend.operatorKeyTweaks }
          : {}),
      });
      signIndexes.push(vin);
      return;
    }

    const fn = spend.script.functionByName(spend.fn);
    if (!fn) throw new Error(`${spend.script.program.name ?? "contract"}.${spend.fn} not found`);
    if (!fn.arkadeScript) throw new Error(`${spend.fn} is not an Arkade Script covenant path`);

    const callArgs = spend.callArgs ?? {};
    const stack = (fn.def.arkadeScript?.witness ?? []).map((ref) =>
      arkade.witnessRefToBytes(ref, callArgs, spend.script.args),
    );
    const condition = (fn.def.tapscript.witness ?? []).map((ref) =>
      arkade.witnessRefToBytes(ref, callArgs, spend.script.args),
    );
    const tweaks = spend.script.operatorKeyTweaks(fn);

    inputs.push({
      txid: spend.coin.txid,
      vout: spend.coin.vout,
      value: Number(spend.coin.value),
      tapLeafScript: fn.tapLeafScript,
      tapTree: spend.script.encode(),
      ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
    });
    entries.push({ vin, script: fn.arkadeScript, witness: encodeWitness(stack) });
    if (condition.length > 0) conditions.set(vin, condition);
  });

  const { arkTx, checkpoints } = buildOffchainTx(inputs, outputs, checkpoint);
  spends.forEach((spend, vin) => {
    setArkPsbtField(arkTx, vin, PrevArkTxField, spend.coin.prevTx);
    const condition = conditions.get(vin);
    if (condition) {
      setArkPsbtField(arkTx, vin, ConditionWitness, condition);
      setArkPsbtField(checkpoints[vin]!, 0, ConditionWitness, condition);
    }
  });
  const allPackets: ExtensionPacket[] = entries.length > 0
    ? [...packets, EmulatorPacket.create(entries)]
    : [...packets];
  if (allPackets.length > 0) {
    attachExtension(arkTx, allPackets);
  }
  return { arkTx, checkpoints, signIndexes };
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
 * Submit a `BuiltOffchainTx` directly to native `arkd >= 0.9.27` (zero external emulator sidecar).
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

/** Legacy 2-key emulator submission helper when `singleOperatorKey: false`. */
export async function submitEmulatorOffchain(
  built: BuiltOffchainTx,
  emulator: Pick<EmulatorProvider, "submitTx">,
  identity?: Pick<Identity, "sign">,
): Promise<{ txid: string; signedArkTx: string }> {
  let arkTx = built.arkTx;
  let checkpoints = built.checkpoints;
  if (built.signIndexes.length > 0) {
    if (!identity) throw new Error("an identity is required to sign caller inputs");
    arkTx = await identity.sign(arkTx, built.signIndexes);
    checkpoints = await Promise.all(
      checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? identity.sign(cp, [0]) : Promise.resolve(cp))),
    );
  }
  const res = await emulator.submitTx(
    base64.encode(arkTx.toPSBT()),
    checkpoints.map((cp) => base64.encode(cp.toPSBT())),
  );
  return {
    txid: Transaction.fromPSBT(base64.decode(res.signedArkTx)).id,
    signedArkTx: res.signedArkTx,
  };
}

export type ReboardLeg = {
  script: DerivativeProgramScript;
  coin: {
    txid: string;
    vout: number;
    value: bigint;
    prevTx?: Uint8Array;
    /** Optional assets carried on this VTXO (REQUIRED for `SeriesMint` lanes holding `controlAsset`). */
    assets?: { assetId: string; amount: bigint }[];
  };
  /** Pre-computed call arguments for `reboard(...)` (e.g. `{ keeperIdx: 0n, keeperSig }`). */
  callArgs?: Record<string, bigint | Uint8Array>;
};

export type ReboardSigner = Uint8Array | ((sighash: Uint8Array, legIndex: number) => Uint8Array | Promise<Uint8Array>);

export type ReboardAuthSpec =
  | { kind: "keeper"; keeperIdx: 0 | 1; signer: ReboardSigner }
  | { kind: "party"; partyIdx: 0 | 1 | 2; signer: ReboardSigner }
  | { kind: "user"; signer: ReboardSigner }
  | { kind: "single"; signer: ReboardSigner };

/**
 * Optional keeper-owned pure-Bitcoin VTXO appended at `vin = legs.length + 1` of a v2 renewal
 * proof to fund non-zero Operator intent fees (`P3-2`) without modifying any tunneled covenant
 * output (`vout 0..legs.length - 1`) or requiring any contract change.
 */
export type ReboardFeeFunding = {
  coin: {
    txid: string;
    vout: number;
    value: bigint;
    tapLeafScript: ArkTxInput["tapLeafScript"];
    tapTree: Uint8Array;
    prevTx?: Uint8Array;
    operatorKeyTweaks?: Uint8Array[];
    /** Optional VTXO metadata forwarded to `Estimator` CEL fee expressions. */
    expiresAt?: number;
    createdAt?: number;
    isSwept?: boolean;
  };
  /** Exact fee in satoshis left as `sum(inputs) - sum(outputs)` on the renewal intent proof (`> 0n`). */
  feeSats: bigint;
  /** Optional Arkade address for keeper fee change (decoded to `changePkScript` automatically and used by batch validation). */
  changeAddress?: string;
  /** Optional raw change scriptPubKey when `coin.value > feeSats` (derived from `changeAddress` when omitted). */
  changePkScript?: Uint8Array;
  /** Optional identity signer used to sign the trailing fee VTXO input on proofs and forfeits. */
  signer?: Pick<Identity, "sign" | "xOnlyPublicKey">;
};

function resolveFeeFunding(feeFunding: ReboardFeeFunding): {
  feeSats: bigint;
  changeSats: bigint;
  changePkScript?: Uint8Array;
} {
  if (feeFunding.feeSats <= 0n) {
    throw new Error(`reboard feeFunding.feeSats must be positive, got ${feeFunding.feeSats}`);
  }
  if (feeFunding.coin.value < feeFunding.feeSats) {
    throw new Error(
      `reboard feeFunding coin value (${feeFunding.coin.value} sats) is below feeSats (${feeFunding.feeSats} sats)`,
    );
  }
  const changeSats = feeFunding.coin.value - feeFunding.feeSats;
  if (changeSats === 0n) {
    return { feeSats: feeFunding.feeSats, changeSats: 0n };
  }
  if (changeSats < DUST_SATS) {
    throw new Error(
      `reboard feeFunding change (${changeSats} sats) is below dust (${DUST_SATS} sats); set feeSats=${feeFunding.coin.value} or select a larger fee coin`,
    );
  }
  const decodedFromAddr = feeFunding.changeAddress
    ? ArkAddress.decode(feeFunding.changeAddress).pkScript
    : undefined;
  if (
    decodedFromAddr
    && feeFunding.changePkScript
    && bytesToHex(decodedFromAddr) !== bytesToHex(feeFunding.changePkScript)
  ) {
    throw new Error("reboard feeFunding changeAddress does not match changePkScript");
  }
  const changePkScript = feeFunding.changePkScript ?? decodedFromAddr;
  if (!changePkScript || changePkScript.length === 0) {
    throw new Error("reboard feeFunding with positive change requires changeAddress or changePkScript");
  }
  return { feeSats: feeFunding.feeSats, changeSats, changePkScript };
}

async function runReboardSigner(signer: ReboardSigner, sighash: Uint8Array, legIndex: number): Promise<Uint8Array> {
  if (signer instanceof Uint8Array) {
    if (signer.length !== 32) throw new Error("reboard secret key must be 32 bytes");
    return schnorr.sign(sighash, signer);
  }
  return await signer(sighash, legIndex);
}

function buildReboardProofWithMessage<M extends Proof.RegisterMessage | Proof.DeleteMessage>(input: {
  legs: readonly ReboardLeg[];
  message: M;
  feeFunding?: ReboardFeeFunding;
}): {
  proofTx: Proof;
  message: M;
  emulatorEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[];
} {
  if (input.legs.length === 0) throw new Error("buildReboardProof requires at least 1 leg");
  const resolvedFee = input.feeFunding ? resolveFeeFunding(input.feeFunding) : undefined;

  const proofInputs: Record<string, unknown>[] = input.legs.map((leg) => {
    const fn = leg.script.functionByName("reboard");
    if (!fn?.arkadeScript) throw new Error(`${leg.script.program.name ?? "contract"}.reboard not found`);
    const tweaks = leg.script.operatorKeyTweaks(fn);
    return {
      txid: leg.coin.txid,
      vout: leg.coin.vout,
      value: Number(leg.coin.value),
      forfeitTapLeafScript: fn.tapLeafScript,
      proofTapLeafScript: fn.tapLeafScript,
      tapTree: leg.script.encode(),
      ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
      ...(leg.coin.prevTx ? { prevTx: leg.coin.prevTx } : {}),
    };
  });
  if (input.feeFunding) {
    proofInputs.push({
      txid: input.feeFunding.coin.txid,
      vout: input.feeFunding.coin.vout,
      value: Number(input.feeFunding.coin.value),
      forfeitTapLeafScript: input.feeFunding.coin.tapLeafScript,
      proofTapLeafScript: input.feeFunding.coin.tapLeafScript,
      tapTree: input.feeFunding.coin.tapTree,
      ...(input.feeFunding.coin.operatorKeyTweaks && input.feeFunding.coin.operatorKeyTweaks.length > 0
        ? { operatorKeyTweaks: input.feeFunding.coin.operatorKeyTweaks }
        : {}),
      ...(input.feeFunding.coin.prevTx ? { prevTx: input.feeFunding.coin.prevTx } : {}),
    });
  }

  const emulatorEntries = input.legs.map((leg, k) => {
    const fn = leg.script.functionByName("reboard")!;
    const callArgs = leg.callArgs ?? {};
    const witnessRefs = fn.def.arkadeScript?.witness ?? [];
    const stack = witnessRefs.length > 0 && Object.keys(callArgs).length > 0
      ? witnessRefs.map((ref) => arkade.witnessRefToBytes(ref, callArgs, leg.script.args))
      : [];
    return { vin: k + 1, script: fn.arkadeScript!, witness: encodeWitness(stack) };
  });

  const groups = new Map<string, { ins: [number, bigint][]; outs: [number, bigint][] }>();
  input.legs.forEach((leg, k) => {
    for (const a of leg.coin.assets ?? []) {
      const g = groups.get(a.assetId) ?? { ins: [], outs: [] };
      g.ins.push([k + 1, a.amount]);
      g.outs.push([k, a.amount]);
      groups.set(a.assetId, g);
    }
  });

  const packets: ExtensionPacket[] = [];
  if (groups.size > 0) {
    packets.push(
      asset.Packet.create(
        [...groups.entries()].map(([id, g]) =>
          asset.AssetGroup.create(
            asset.AssetId.fromString(id),
            null,
            g.ins.map(([vin, amt]) => asset.AssetInput.create(vin, amt)),
            g.outs.map(([vout, amt]) => asset.AssetOutput.create(vout, amt)),
            [],
          ),
        ),
      ),
    );
  }
  packets.push(EmulatorPacket.create(emulatorEntries));

  const outputs = [
    ...input.legs.map((leg) => ({ script: leg.script.pkScript, amount: leg.coin.value })),
    ...(resolvedFee && resolvedFee.changeSats > 0n
      ? [{ script: resolvedFee.changePkScript!, amount: resolvedFee.changeSats }]
      : []),
    Extension.create(packets).txOut(),
  ];

  const proofTx = Proof.create(input.message, proofInputs as never, outputs);
  return { proofTx, message: input.message, emulatorEntries };
}

/**
 * Build a native BIP-322 v2 `register` intent proof renewing one or more `OptionVault`,
 * `SeriesVault`, and/or `SeriesMint` VTXOs in a single-cosigner Arkade batch.
 * Automatically attaches `operatorKeyTweaks` (`arkadetweak`), `PrevArkTxField`, `AssetPacket`,
 * and `EmulatorPacket` for every leg, plus an optional trailing pure-Bitcoin fee coin (`P3-2`).
 */
export function buildReboardProof(input: {
  legs: readonly ReboardLeg[];
  cosignerPubkeyHex: string;
  feeFunding?: ReboardFeeFunding;
  validAt?: number;
  expireAt?: number;
}): {
  proofTx: Proof;
  message: Proof.RegisterMessage;
  emulatorEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[];
} {
  const message: Proof.RegisterMessage = {
    type: "register",
    onchain_output_indexes: [],
    valid_at: input.validAt ?? 0,
    expire_at: input.expireAt ?? 0,
    cosigners_public_keys: [input.cosignerPubkeyHex],
  };
  return buildReboardProofWithMessage({
    legs: input.legs,
    message,
    ...(input.feeFunding ? { feeFunding: input.feeFunding } : {}),
  });
}

/**
 * Build AND sign both the BIP-322 v2 `register` intent proof and its companion `delete` cleanup
 * proof for authorized `reboard` covenants (audit C1 + P3-2 fixes). Computes exact witness-masked
 * `ArkadeTapSighash` over every leg, embeds signed witnesses into `EmulatorPacket`, and signs
 * any trailing `feeFunding` VTXO input (`vin = legs.length + 1`) when `feeFunding.signer` is given.
 */
export async function signReboardProof(input: {
  legs: readonly ReboardLeg[];
  cosignerPubkeyHex: string;
  auth: ReboardAuthSpec;
  feeFunding?: ReboardFeeFunding;
  validAt?: number;
  expireAt?: number;
}): Promise<{
  proofTx: Proof;
  message: Proof.RegisterMessage;
  deleteProofTx: Proof;
  deleteMessage: Proof.DeleteMessage;
  emulatorEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[];
}> {
  const registerMessage: Proof.RegisterMessage = {
    type: "register",
    onchain_output_indexes: [],
    valid_at: input.validAt ?? 0,
    expire_at: input.expireAt ?? 0,
    cosigners_public_keys: [input.cosignerPubkeyHex],
  };
  const deleteMessage: Proof.DeleteMessage = {
    type: "delete",
    expire_at: input.expireAt ?? 0,
  };

  async function signForMessage<M extends Proof.RegisterMessage | Proof.DeleteMessage>(message: M) {
    const unsigned = buildReboardProofWithMessage({
      legs: input.legs.map((l) => ({ script: l.script, coin: l.coin })),
      message,
      ...(input.feeFunding ? { feeFunding: input.feeFunding } : {}),
    });
    const signedLegs: ReboardLeg[] = [];
    for (let k = 0; k < input.legs.length; k += 1) {
      const leg = input.legs[k]!;
      const sighash = calcArkadeProofSighash({ proofTx: unsigned.proofTx, inputIndex: k + 1 });
      const sig = await runReboardSigner(input.auth.signer, sighash, k);
      const callArgs: Record<string, bigint | Uint8Array> =
        input.auth.kind === "keeper"
          ? { keeperIdx: BigInt(input.auth.keeperIdx), keeperSig: sig }
          : input.auth.kind === "party"
            ? { partyIdx: BigInt(input.auth.partyIdx), partySig: sig }
            : input.auth.kind === "user"
              ? { userSig: sig }
              : { renewerSig: sig };
      signedLegs.push({ ...leg, callArgs });
    }
    const built = buildReboardProofWithMessage({
      legs: signedLegs,
      message,
      ...(input.feeFunding ? { feeFunding: input.feeFunding } : {}),
    });
    if (input.feeFunding?.signer) {
      const signedFeeProof = await input.feeFunding.signer.sign(built.proofTx, [input.legs.length + 1]);
      return { ...built, proofTx: signedFeeProof as Proof };
    }
    return built;
  }

  const [reg, del] = await Promise.all([
    signForMessage(registerMessage),
    signForMessage(deleteMessage),
  ]);
  return {
    proofTx: reg.proofTx,
    message: reg.message,
    deleteProofTx: del.proofTx,
    deleteMessage: del.message,
    emulatorEntries: reg.emulatorEntries,
  };
}
