import type { OptionFixingInput } from "./bilateral/tx.js";
import { diaKeyIndex } from "./dia.js";

/** The witness index is a claim about the signature, never an override. */
export function resolveDiaKey(fixing: Omit<OptionFixingInput, "oracleSig">): bigint {
  const index = diaKeyIndex({
    price: fixing.price,
    time: Number(fixing.time),
    nonce: fixing.nonce,
    intentExpiry: Number(fixing.intentExpiry),
    sig: fixing.sig,
  });
  if (index < 0) throw new Error("invalid or unpinned DIA signature");
  if (fixing.diaKey !== undefined && fixing.diaKey !== BigInt(index)) {
    throw new Error("diaKey does not match DIA signature");
  }
  return BigInt(index);
}
