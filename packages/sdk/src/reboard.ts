import { DUST_SATS } from "@arkade-os/derivatives-pricing";
import {
  arkade,
  ArkAddress,
  asset,
  EmulatorPacket,
  Extension,
  Proof,
  type ArkTxInput,
  type ExtensionPacket,
  type Identity,
  type ProofInput,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { RawWitness } from "@scure/btc-signer";

import { bytesToHex } from "./hex.js";
import type { DerivativeProgramScript } from "./programs.js";
import { calcArkadeProofSighash } from "./sighash.js";

export type ReboardLeg = {
  script: DerivativeProgramScript | arkade.ArkadeContract;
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
  | { kind: "user"; signer: ReboardSigner };

/**
 * Optional keeper-owned pure-Bitcoin VTXO appended at `vin = legs.length + 1` of a v2 renewal
 * proof to fund non-zero Operator intent fees without modifying any tunneled covenant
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
    /** Rejected if non-empty: keeper fee coins must carry zero Arkade assets so assets are never burned. */
    assets?: { assetId: string; amount: bigint }[];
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

function resolveFeeFunding(feeFunding: ReboardFeeFunding): {
  feeSats: bigint;
  changeSats: bigint;
  changePkScript?: Uint8Array;
} {
  if (feeFunding.coin.assets && feeFunding.coin.assets.length > 0) {
    throw new Error("reboard feeFunding coin must not carry Arkade assets");
  }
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

  const proofInputs: ProofInput[] = input.legs.map((leg) => {
    const script = toProgramScript(leg.script);
    const fn = script.functionByName("reboard");
    if (!fn?.arkadeScript) throw new Error(`${script.program.name ?? "contract"}.reboard not found`);
    const tweaks = script.operatorKeyTweaks(fn);
    return {
      txid: leg.coin.txid,
      vout: leg.coin.vout,
      value: safeSatsNumber(leg.coin.value, "reboard leg value"),
      status: { confirmed: false },
      forfeitTapLeafScript: fn.tapLeafScript,
      proofTapLeafScript: fn.tapLeafScript,
      tapTree: script.encode(),
      ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
      ...(leg.coin.prevTx ? { prevTx: leg.coin.prevTx } : {}),
    };
  });
  if (input.feeFunding) {
    proofInputs.push({
      txid: input.feeFunding.coin.txid,
      vout: input.feeFunding.coin.vout,
      value: safeSatsNumber(input.feeFunding.coin.value, "reboard fee coin value"),
      status: { confirmed: false },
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
    const script = toProgramScript(leg.script);
    const fn = script.functionByName("reboard")!;
    const callArgs = leg.callArgs ?? {};
    const witnessRefs = fn.def.arkadeScript?.witness ?? [];
    const stack = witnessRefs.length > 0 && Object.keys(callArgs).length > 0
      ? witnessRefs.map((ref) => arkade.witnessRefToBytes(ref, callArgs, script.args))
      : [];
    return { vin: k + 1, script: fn.arkadeScript!, witness: RawWitness.encode(stack) };
  });

  const groups = new Map<string, { ins: [number, bigint][]; outs: [number, bigint][] }>();
  input.legs.forEach((leg, k) => {
    for (const a of leg.coin.assets ?? []) {
      const id = a.assetId.toLowerCase();
      const g = groups.get(id) ?? { ins: [], outs: [] };
      g.ins.push([k + 1, a.amount]);
      g.outs.push([k, a.amount]);
      groups.set(id, g);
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
    ...input.legs.map((leg) => ({ script: toProgramScript(leg.script).pkScript, amount: leg.coin.value })),
    ...(resolvedFee && resolvedFee.changeSats > 0n
      ? [{ script: resolvedFee.changePkScript!, amount: resolvedFee.changeSats }]
      : []),
    Extension.create(packets).txOut(),
  ];

  const proofTx = Proof.create(input.message, proofInputs, outputs);
  return { proofTx, message: input.message, emulatorEntries };
}

/**
 * Build a native BIP-322 v2 `register` intent proof renewing one or more `OptionVault`,
 * `SeriesVault`, `SeriesMint`, or `OrderIntent` VTXOs in a single-cosigner Arkade batch.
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
 * proof for authorized `reboard` covenants.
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
            : { userSig: sig };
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
