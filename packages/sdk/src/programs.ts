import {
  ALL_CONTRACT_ARTIFACTS,
  type DerivativeContractName,
} from "@arkade-os/derivatives-contracts";
import { arkade } from "@arkade-os/sdk";
import { RawWitness } from "@scure/btc-signer";

import { xOnly } from "./hex.js";

export type DerivativeProgramScript = InstanceType<typeof arkade.ArkadeProgramScript>;

export type OperatorBindingOpts = {
  /** Operator x-only (32B) or compressed (33B) signer pubkey from `arkd /v1/info`. */
  operatorKey: Uint8Array;
  /** Bech32m Arkade address HRP ("ark" on Bitcoin mainnet, "tark" on Mutinynet/regtest). */
  hrp?: string;
};

const programCache = new Map<DerivativeContractName, arkade.Program>();

/** Load and memoize a native single-operator-key `@arkade-os/sdk` `Program` for any bundled contract artifact. */
export function loadDerivativeProgram(name: DerivativeContractName): arkade.Program {
  let prog = programCache.get(name);
  if (!prog) {
    const raw = ALL_CONTRACT_ARTIFACTS[name];
    if (!arkade.isCompilerArtifact(raw)) {
      throw new Error(`invalid compiler artifact for ${name}`);
    }
    prog = arkade.programFromArtifact(raw, { singleOperatorKey: true });
    programCache.set(name, prog);
  }
  return prog;
}

/**
 * Instantiate any bundled derivative contract directly on an upstream `@arkade-os/sdk` `Arkade` client,
 * returning a first-class `ArkadeContract` usable with `ArkadeTransactionBuilder` (`contract.functions.*`,
 * `contract.unlock.*`, `contract.register()`, and `contract.on()`).
 */
export function openDerivativeContract(
  client: arkade.Arkade,
  name: DerivativeContractName,
  args: Record<string, arkade.ArkadeNestedValue>,
): arkade.ArkadeContract {
  return client.contract(loadDerivativeProgram(name), args);
}

/** Compile a bundled derivative contract artifact into a native single-operator `ArkadeProgramScript`. */
export function compileDerivativeScript(
  name: DerivativeContractName,
  args: Record<string, bigint | Uint8Array>,
  opts: OperatorBindingOpts,
): DerivativeProgramScript {
  const operatorKey = xOnly(opts.operatorKey);
  const program = loadDerivativeProgram(name);
  const mergedArgs: Record<string, bigint | Uint8Array> = {
    ...args,
    operatorKey,
  };
  return new arkade.ArkadeProgramScript(program, mergedArgs, { operatorKey });
}

/** Decode a compact-size framed witness stack from an `EmulatorPacket` entry. */
export function decodeWitness(bytes: Uint8Array): Uint8Array[] | null {
  try {
    return RawWitness.decode(bytes);
  } catch {
    return null;
  }
}
