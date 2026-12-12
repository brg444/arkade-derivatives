import {
  bytesToHex,
  signReboardProof,
  type ReboardAuthSpec,
  type ReboardFeeFunding,
  type ReboardLeg,
} from "@arkade-os/derivatives-sdk";
import {
  arkade,
  ArkAddress,
  Batch,
  Estimator,
  networks,
  Proof,
  TreeSignerSession,
  VtxoScript,
  collectBatchRegistrations,
  type BatchRegistrationRepository,
  type ArkProvider,
  type EmulatorProvider,
  type FeeOutput,
  type IndexerProvider,
  type IntentFeeConfig,
  type OffchainInput,
  type SignerSession,
  type Transaction,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { indexedRenewal, reserveRenewal, UnresolvedRenewal } from "./registration.js";
import type { AlertWebhook } from "../alerts.js";

export const DEFAULT_RENEWAL_WINDOW_S = 3 * 86_400; // 3 days
export const DEFAULT_REBOARD_BATCH_SIZE = 4;
/** Hard batch-size ceiling (audit P6): keeps renewal intents safely under arkd-signer's 64-op OP_INSPECTINTENTMESSAGE budget (< 22 legs). */
export const MAX_REBOARD_BATCH_SIZE = 16;
export const DEFAULT_URGENT_EXPIRY_ALERT_S = 6 * 3_600; // 6 hours
export const DEFAULT_RENEWAL_SUCCESS_COOLDOWN_S = 300;
export const DEFAULT_RENEWAL_FAILURE_BASE_COOLDOWN_S = 60;
export const DEFAULT_RENEWAL_FAILURE_MAX_COOLDOWN_S = 900;

export type RenewalCandidate = {
  seriesId: string;
  symbol: string;
  kind: "vault" | "mint_lane";
  outpointKey: string;
  expiresAt: number;
  /** Optional VTXO creation timestamp (Unix seconds) forwarded to Operator CEL fee schedules. */
  createdAt?: number;
  /** Optional swept/recoverable flag forwarded to Operator CEL fee schedules. */
  isSwept?: boolean;
  leg: ReboardLeg;
};

/** Optional provider returning a keeper-owned pure-Bitcoin VTXO to fund non-zero Operator renewal fees (`P3-2`). */
export type RenewalFeeProvider = (input: {
  candidates: readonly RenewalCandidate[];
}) => Promise<ReboardFeeFunding | undefined> | ReboardFeeFunding | undefined;

/**
 * Evaluate the Operator's CEL intent-fee schedule (`arkProvider.getInfo().fees.intentFee`)
 * over a batch of covenant renewal legs plus any optional trailing keeper fee coin (`P3-2`).
 */
export function estimateReboardIntentFee(input: {
  intentFee?: IntentFeeConfig | null;
  candidates: readonly RenewalCandidate[];
  feeFunding?: Pick<ReboardFeeFunding, "coin" | "feeSats" | "changeAddress" | "changePkScript">;
}): bigint {
  const estimator = new Estimator(input.intentFee ?? {});
  const offchainInputs: OffchainInput[] = input.candidates.map((c) => ({
    amount: c.leg.coin.value,
    type: c.isSwept ? "recoverable" : "vtxo",
    weight: 0,
    ...(c.createdAt !== undefined && c.createdAt > 0 ? { birth: new Date(c.createdAt * 1000) } : {}),
    ...(c.expiresAt > 0 ? { expiry: new Date(c.expiresAt * 1000) } : {}),
  }));
  const offchainOutputs: FeeOutput[] = input.candidates.map((c) => ({
    amount: c.leg.coin.value,
    script: bytesToHex(c.leg.script.pkScript),
  }));
  if (input.feeFunding) {
    const fc = input.feeFunding.coin;
    offchainInputs.push({
      amount: fc.value,
      type: fc.isSwept ? "recoverable" : "vtxo",
      weight: 0,
      ...(fc.createdAt !== undefined && fc.createdAt > 0 ? { birth: new Date(fc.createdAt * 1000) } : {}),
      ...(fc.expiresAt !== undefined && fc.expiresAt > 0 ? { expiry: new Date(fc.expiresAt * 1000) } : {}),
    });
    const changeSats = fc.value > input.feeFunding.feeSats ? fc.value - input.feeFunding.feeSats : 0n;
    if (changeSats > 0n) {
      const changeScript = input.feeFunding.changePkScript
        ?? (input.feeFunding.changeAddress ? ArkAddress.decode(input.feeFunding.changeAddress).pkScript : undefined);
      if (changeScript) {
        offchainOutputs.push({ amount: changeSats, script: bytesToHex(changeScript) });
      }
    }
  }
  const fee = estimator.evaluate(offchainInputs, [], offchainOutputs, []);
  return BigInt(Math.max(0, Math.ceil(fee.satoshis)));
}

export type RenewalLegStatus = {
  outpointKey: string;
  kind: "vault" | "mint_lane";
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  lastCommitmentTxid: string | null;
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number;
  /** A finalized batch can still lack indexed replacements. */
  verificationPending?: boolean;
};

/**
 * Finalization proof returned by a `RenewalSubmitter` (audit H1 fix).
 * `SeriesRenewalKeeper` ONLY records renewal success when `finalized === true` and a non-empty
 * `commitmentTxid` is returned — never on intent registration alone.
 */
export type RenewalRoundReceipt = {
  finalized: true;
  commitmentTxid: string;
  intentId?: string;
  verifiedNewOutpoints?: string[];
  /**
   * True when `Batch.join` finalized with a confirmed `commitmentTxid` but optional post-finalization
   * indexer verification has not yet observed all replacement VTXOs (e.g. indexer lag). Callers MUST
   * NOT re-register already-spent inputs in this state (A07 fix).
   */
  verificationPending?: boolean;
  verificationWarning?: string;
};

export type RenewalSubmitter = (input: {
  proofBase64: string;
  proofTx: Proof;
  message: Proof.RegisterMessage;
  deleteProofBase64: string;
  deleteProofTx: Proof;
  deleteMessage: Proof.DeleteMessage;
  /** Per-batch ephemeral `SignerSession` holding the active MuSig2 cosigner private key for this round. */
  signerSession: SignerSession;
  cosignerPubkeyHex: string;
  candidates: readonly RenewalCandidate[];
  emulatorEntries: readonly { vin: number; script: Uint8Array; witness: Uint8Array }[];
  /** Optional trailing keeper fee-funding VTXO attached to this batch proof (`P3-2`). */
  feeFunding?: ReboardFeeFunding;
}) => Promise<RenewalRoundReceipt>;

export type RenewalBatchResult = {
  /** Finalized legs, including those awaiting indexer evidence. */
  renewed: number;
  verificationPending?: number;
  failed: number;
  urgentAlerts: number;
  convictionAlerts: number;
  vaultBatchesAttempted: number;
  laneBatchesAttempted: number;
};

function isConvictionOrBanError(msg: string): boolean {
  return /\b(ban|banned|convict|conviction|script_banned|forfeit|musig|nonce)\b/i.test(msg);
}

type IndexerVtxoLike = {
  txid: string;
  vout: number;
  script?: string;
  isPreconfirmed?: boolean;
  value: number | bigint;
  assets?: readonly { assetId: string; amount: number | bigint | string }[];
  commitmentTxIds?: readonly string[];
  commitmentTxids?: readonly string[];
  expiresAt?: Date | number;
  virtualStatus?: {
    batchExpiry?: number;
    commitmentTxIds?: readonly string[];
    commitmentTxids?: readonly string[];
  };
};

function extractCommitmentIds(v: IndexerVtxoLike): string[] {
  const raw = v.commitmentTxIds
    ?? v.commitmentTxids
    ?? v.virtualStatus?.commitmentTxIds
    ?? v.virtualStatus?.commitmentTxids
    ?? [];
  return raw.map((id) => id.toLowerCase());
}

function extractBatchExpirySec(v: IndexerVtxoLike): number | undefined {
  if (v.expiresAt instanceof Date) {
    const ms = v.expiresAt.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  const raw = typeof v.expiresAt === "number" ? v.expiresAt : v.virtualStatus?.batchExpiry;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function assetsExactlyMatch(
  actual: readonly { assetId: string; amount: number | bigint | string }[] | undefined,
  expected: readonly { assetId: string; amount: bigint }[] | undefined,
): boolean {
  const actMap = new Map<string, bigint>();
  for (const a of actual ?? []) {
    const id = a.assetId.toLowerCase();
    actMap.set(id, (actMap.get(id) ?? 0n) + BigInt(a.amount));
  }
  const expMap = new Map<string, bigint>();
  for (const e of expected ?? []) {
    const id = e.assetId.toLowerCase();
    expMap.set(id, (expMap.get(id) ?? 0n) + e.amount);
  }
  if (actMap.size !== expMap.size) return false;
  for (const [id, wantAmt] of expMap) {
    if (actMap.get(id) !== wantAmt) return false;
  }
  return true;
}

// A finalized batch cannot be registered again. Report indexer lag to the
// caller without routing a spent input back into the submission retry loop.
type Replacement = {
  outpointKey: string;
  expiresAt: number;
  leg: { script: { pkScript: Uint8Array }; coin: { value: bigint; assets?: readonly { assetId: string; amount: bigint }[] } };
};

async function reconcileRenewal(
  indexer: IndexerProvider,
  candidates: readonly Replacement[],
  commitmentTxid: string,
) {
  let verifiedNewOutpoints: string[] | undefined;
  let verificationPending = false;
  let verificationWarning: string | undefined;
  try {
    const scripts = [...new Set(candidates.map((c) => bytesToHex(c.leg.script.pkScript)))];
    const page = await indexer.getVtxos({ scripts, spendableOnly: true });
    const spendable = (page.vtxos ?? []) as unknown as IndexerVtxoLike[];
    const wantCommit = commitmentTxid.toLowerCase();
    const usedOutpoints = new Set<string>();
    const matched: string[] = [];
    const missing: string[] = [];
    // Equal-valued legs may be interchangeable. Reject a surplus of
    // plausible successors instead of silently taking the first subset.
    const plausible = new Set<string>();
    for (const c of candidates) {
      const wantScript = bytesToHex(c.leg.script.pkScript).toLowerCase();
      const matches = spendable.filter((v) => {
        const opKey = `${v.txid}:${v.vout}`;
        if (v.isPreconfirmed || opKey === c.outpointKey) return false;
        if ((v.script?.toLowerCase() ?? "") !== wantScript) return false;
        if (BigInt(v.value) !== c.leg.coin.value) return false;
        if (!assetsExactlyMatch(v.assets, c.leg.coin.assets)) return false;
        const commits = extractCommitmentIds(v);
        if (commits.length === 0 || !commits.includes(wantCommit)) return false;
        const expirySec = extractBatchExpirySec(v);
        if (c.expiresAt > 0 && (expirySec === undefined || expirySec <= c.expiresAt)) return false;
        plausible.add(opKey);
        return true;
      });
      const match = matches.find(v => !usedOutpoints.has(v.txid + ":" + v.vout));
      if (!match) {
        missing.push(c.outpointKey);
        continue;
      }
      const opKey = `${match.txid}:${match.vout}`;
      usedOutpoints.add(opKey);
      matched.push(opKey);
    }
    if (plausible.size > candidates.length) {
      verificationPending = true;
      verificationWarning = "ambiguous replacement outputs for " + commitmentTxid;
    } else if (missing.length > 0) {
      verificationPending = true;
      verificationWarning = `post-finalization indexer reconciliation pending for ${missing.join(", ")} (commitment ${commitmentTxid})`;
      if (matched.length > 0) verifiedNewOutpoints = matched;
    } else {
      verifiedNewOutpoints = matched;
    }
  } catch (idxErr) {
    verificationPending = true;
    verificationWarning = `post-finalization indexer query failed (commitment ${commitmentTxid}): ${
      idxErr instanceof Error ? idxErr.message : String(idxErr)
    }`;
  }

  return {
    ...(verifiedNewOutpoints ? { verifiedNewOutpoints } : {}),
    ...(verificationPending ? { verificationPending: true, verificationWarning } : {}),
  };
}

/** Resume observation of an SDK registration without signing or submitting another proof. */
export async function recoverSeriesRenewal(input: {
  registrations: BatchRegistrationRepository;
  proofTxId: string;
  indexer: IndexerProvider;
}): Promise<RenewalRoundReceipt | undefined> {
  const [record] = await collectBatchRegistrations(input.registrations, { proofTxIds: [input.proofTxId] });
  if (!record || record.state === "cancelled" || record.state === "batch_failed") {
    throw new Error("no recoverable renewal registration");
  }
  const indexed = await indexedRenewal(record, input.indexer);
  if (!indexed) return record.commitmentTransactionId && record.state === "batch_succeeded"
    ? { finalized: true, commitmentTxid: record.commitmentTransactionId, verificationPending: true }
    : undefined;
  const { commitmentTxid, expected } = indexed;
  const verification = await reconcileRenewal(input.indexer, expected, commitmentTxid);
  if (record.state !== "batch_succeeded") {
    // Without a finalization receipt, require both spent inputs and all successors.
    if (verification.verificationPending) return undefined;
    await input.registrations.saveBatchRegistration({
      ...record, state: "batch_succeeded", commitmentTransactionId: commitmentTxid,
    });
  }
  return { finalized: true, commitmentTxid, intentId: record.registrationId, ...verification };
}

/**
 * Create a full native `arkd >= 0.9.27` batch-round renewal submitter (audit H1 + C1 + A06 + A07 fixes).
 *
 * Drives the complete Arkade round using the per-batch ephemeral `SignerSession` (which retains
 * its cosigner secret key through tree signing):
 *   1. Primes `arkProvider.getEventStream`
 *   2. Registers the keeper-signed `proofTx` via `arkProvider.registerIntent`
 *   3. Runs `Batch.join` with `arkade.createArkadeBatchHandler` (confirmRegistration ->
 *      submitTreeNonces -> submitTreeSignatures -> submitSignedForfeitTxs -> BatchFinalized;
 *      upstream `validateBatchRecipients` verifies 1-to-1 script, value, and asset outputs prior to signing)
 *   4. On abort/failure prior to `BatchFinalization`, cleans up the registered intent using the
 *      authenticated `deleteProofBase64` (`arkProvider.deleteIntent`) to avoid conviction bans
 *   5. Optionally queries `indexer` to reconcile distinct replacement VTXOs matching exact script,
 *      value, assets, `commitmentTxid`, and newer `batchExpiry`; if the indexer lags after
 *      `BatchFinalized`, returns `{ finalized: true, commitmentTxid, verificationPending: true }`
 *      instead of throwing into re-registration retries against already-spent outpoints.
 */
export function createArkadeRenewalSubmitter(opts: {
  arkProvider: ArkProvider;
  indexer?: IndexerProvider;
  emulator?: EmulatorProvider;
  network?: "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";
  roundTimeoutMs?: number;
  /** Supply one dedicated SDK repository per network and Operator for restart recovery. */
  registrations?: BatchRegistrationRepository;
}): RenewalSubmitter {
  const net = networks[opts.network ?? "mutinynet"] ?? networks.mutinynet;
  const roundTimeoutMs = Math.max(5_000, Math.floor(opts.roundTimeoutMs ?? 120_000));

  return async ({
    proofBase64,
    proofTx,
    message,
    deleteProofBase64,
    deleteMessage,
    signerSession,
    cosignerPubkeyHex,
    candidates,
    emulatorEntries,
    feeFunding,
  }): Promise<RenewalRoundReceipt> => {
    // P3-2: fail closed before calling `registerIntent` if the Operator charges a renewal intent fee
    // exceeding what the proof funds (avoids doomed 0-fee registrations and potential script bans).
    if (typeof opts.arkProvider.getInfo === "function") {
      const info = await opts.arkProvider.getInfo();
      const requiredFeeSats = estimateReboardIntentFee({
        intentFee: info?.fees?.intentFee,
        candidates,
        ...(feeFunding ? { feeFunding } : {}),
      });
      const availableFeeSats = BigInt(Proof.fee(proofTx));
      if (availableFeeSats < requiredFeeSats) {
        throw new Error(
          `renewal proof fee (${availableFeeSats} sats) is below operator required intent fee (${requiredFeeSats} sats); configure feeProvider or verify zero-fee operator renewal policy`,
        );
      }
    }

    const outpoints = [
      ...candidates.map((c) => `${c.leg.coin.txid}:${c.leg.coin.vout}`),
      ...(feeFunding ? [`${feeFunding.coin.txid}:${feeFunding.coin.vout}`] : []),
    ];
    const signedProof = opts.emulator
      ? await opts.emulator.submitIntent({ proof: proofBase64, message })
      : proofBase64;
    const signedDeleteProof = opts.emulator
      ? await opts.emulator.submitIntent({ proof: deleteProofBase64, message: deleteMessage })
      : deleteProofBase64;

    const coins: Record<string, unknown>[] = candidates.map((c, k) => {
      const fn = c.leg.script.functionByName("reboard");
      if (!fn?.arkadeScript) throw new Error(`missing reboard function on ${c.outpointKey}`);
      return {
        txid: c.leg.coin.txid,
        vout: c.leg.coin.vout,
        value: Number(c.leg.coin.value),
        script: bytesToHex(c.leg.script.pkScript),
        tapTree: c.leg.script.encode(),
        forfeitTapLeafScript: fn.tapLeafScript,
        proofTapLeafScript: fn.tapLeafScript,
        arkadeScriptBytes: emulatorEntries[k]?.script ?? fn.arkadeScript,
        ...(c.leg.coin.assets?.length ? { assets: c.leg.coin.assets } : {}),
        ...(c.leg.coin.prevTx ? { prevTx: c.leg.coin.prevTx } : {}),
      };
    });

    const recipients: { address: string; amount: number; assets?: { assetId: string; amount: number }[] }[] =
      candidates.map((c) => ({
        address: c.leg.script.address(net.hrp, c.leg.script.tweakedPublicKey).encode(),
        amount: Number(c.leg.coin.value),
        ...(c.leg.coin.assets?.length
          ? { assets: c.leg.coin.assets.map((a) => ({ assetId: a.assetId, amount: Number(a.amount) })) }
          : {}),
      }));

    let selectiveFeeSigner:
      | {
          xOnlyPublicKey: () => Promise<Uint8Array>;
          sign: (tx: Transaction, inputIndexes?: number[]) => Promise<Transaction>;
        }
      | undefined;
    if (feeFunding) {
      if (!feeFunding.signer) {
        throw new Error("createArkadeRenewalSubmitter: feeFunding requires a signer to sign fee coin forfeits");
      }
      const feeVtxoScript = VtxoScript.decode(feeFunding.coin.tapTree);
      coins.push({
        txid: feeFunding.coin.txid,
        vout: feeFunding.coin.vout,
        value: Number(feeFunding.coin.value),
        script: bytesToHex(feeVtxoScript.pkScript),
        tapTree: feeFunding.coin.tapTree,
        forfeitTapLeafScript: feeFunding.coin.tapLeafScript,
        proofTapLeafScript: feeFunding.coin.tapLeafScript,
        arkadeScriptBytes: new Uint8Array(0),
        ...(feeFunding.coin.prevTx ? { prevTx: feeFunding.coin.prevTx } : {}),
      });
      const changeSats = feeFunding.coin.value - feeFunding.feeSats;
      if (changeSats > 0n) {
        if (!feeFunding.changeAddress) {
          throw new Error(
            "createArkadeRenewalSubmitter: feeFunding with positive change requires changeAddress for batch validation",
          );
        }
        recipients.push({
          address: feeFunding.changeAddress,
          amount: Number(changeSats),
        });
      }
      const feeTxid = feeFunding.coin.txid.toLowerCase();
      const feeVout = feeFunding.coin.vout;
      const baseSigner = feeFunding.signer;
      selectiveFeeSigner = {
        xOnlyPublicKey: () => baseSigner.xOnlyPublicKey(),
        sign: async (tx: Transaction, inputIndexes?: number[]) => {
          // Only sign forfeits spending the keeper's fee coin; leave Arkade Script covenant forfeits untouched.
          const matching: number[] = [];
          for (let i = 0; i < tx.inputsLength; i += 1) {
            if (inputIndexes && !inputIndexes.includes(i)) continue;
            const inp = tx.getInput(i);
            if (inp?.txid && bytesToHex(inp.txid).toLowerCase() === feeTxid && inp.index === feeVout) {
              matching.push(i);
            }
          }
          if (matching.length === 0) return tx;
          return baseSigner.sign(tx, matching);
        },
      };
    }

    const repo = opts.registrations;
    const record = repo && await reserveRenewal(repo, {
      proofTx, message, deleteMessage, candidates, feeFunding,
    }, signedProof, signedDeleteProof);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), roundTimeoutMs);
    let submitting = false;
    let registered = false;
    let forfeiting = false;
    try {
      const events = Batch.prime(
        opts.arkProvider.getEventStream(abort.signal, [cosignerPubkeyHex, ...outpoints]),
      );
      submitting = true;
      const intentId = await opts.arkProvider.registerIntent({ proof: signedProof, message });
      registered = true;
      if (record) {
        record.registrationId = intentId;
        record.state = "waiting_for_batch";
        await repo!.saveBatchRegistration(record);
      }

      const handler = arkade.createArkadeBatchHandler(
        intentId,
        coins as never,
        selectiveFeeSigner as never,
        signedProof,
        message,
        signerSession,
        opts.arkProvider,
        opts.emulator,
        net,
        recipients as never,
      );

      const commitmentTxid = await Batch.join(
        events,
        {
          ...handler,
          onBatchFinalization: async (...args) => {
            forfeiting = true;
            if (record) {
              record.state = "batch_in_progress";
              await repo!.saveBatchRegistration(record);
            }
            return handler.onBatchFinalization(...args);
          },
        },
        { abortController: abort },
      );
      if (!commitmentTxid) {
        throw new Error("batch finalized without commitmentTxid");
      }

      forfeiting = true;
      if (record) {
        record.state = "batch_succeeded";
        record.commitmentTransactionId = commitmentTxid;
        await repo!.saveBatchRegistration(record);
      }
      const verification = opts.indexer
        ? await reconcileRenewal(opts.indexer, candidates, commitmentTxid)
        : { verificationPending: true };
      return { finalized: true, commitmentTxid, intentId, ...verification };
    } catch (err) {
      if (record && !submitting) {
        record.state = "batch_failed";
        await repo!.saveBatchRegistration(record);
      }
      if (registered && !forfeiting) {
        const deleted = await opts.arkProvider.deleteIntent({ proof: signedDeleteProof, message: deleteMessage })
          .then(() => true, () => false);
        if (record && deleted) {
          record.state = "cancelled";
          await repo!.saveBatchRegistration(record);
        }
      }
      if (record && submitting && record.state !== "cancelled") {
        throw new UnresolvedRenewal("check SDK registration " + record.proofTxId + " before retrying", { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  };
}

/**
 * Hardened authorized batch-renewal keeper for `SeriesVault`, `SeriesMint`, and `OptionVault`
 * (audit C1 + H1 fixes).
 *
 * Security & liveness invariants:
 *  - Signs every `reboard` register & delete proof with an authorized zero-custody renewer key
 *    (`auth`), blocking zero-capital strangers from triggering `arkd` script bans (C1).
 *  - Creates a fresh per-batch `TreeSignerSession` (retaining its private cosigner key for the
 *    entire round) and passes it directly into the round runner so MuSig2 tree nonces & signatures
 *    always complete (H1).
 *  - Records renewal success ONLY when the round runner returns `{ finalized: true, commitmentTxid }`.
 *  - Separates `vault` legs from `mint_lane` legs in small batches (`batchSize`, default 4) with
 *    per-leg fallback, bounded exponential backoff, urgent expiry alerts (`<= 6h`), and immediate
 *    critical alerts on any `arkd` conviction or script-ban error.
 */
export class SeriesRenewalKeeper {
  private readonly auth: ReboardAuthSpec;
  private readonly createSignerSession: () => SignerSession;
  private readonly feeProvider?: RenewalFeeProvider;
  private readonly renewalWindowS: number;
  private readonly batchSize: number;
  private readonly urgentWindowS: number;
  private readonly successCooldownS: number;
  private readonly failureBaseCooldownS: number;
  private readonly failureMaxCooldownS: number;
  private readonly network: string;
  private readonly source: string;
  private readonly alertWebhook?: AlertWebhook;
  private readonly statusByOutpoint = new Map<string, RenewalLegStatus>();

  constructor(opts: {
    /** Authorized zero-custody renewer key/signer for `reboard` (audit C1 fix). */
    auth: ReboardAuthSpec;
    /** Optional factory for per-batch ephemeral MuSig2 cosigner sessions (defaults to `TreeSignerSession.random`). */
    createSignerSession?: () => SignerSession;
    /** Optional keeper fee-coin provider for Operators enforcing positive renewal intent fees (`P3-2`). */
    feeProvider?: RenewalFeeProvider;
    renewalWindowS?: number;
    batchSize?: number;
    urgentWindowS?: number;
    successCooldownS?: number;
    failureBaseCooldownS?: number;
    failureMaxCooldownS?: number;
    network?: string;
    source?: string;
    alertWebhook?: AlertWebhook;
  }) {
    if (!opts.auth) throw new Error("SeriesRenewalKeeper requires authorized reboard `auth` signer");
    this.auth = opts.auth;
    this.createSignerSession = opts.createSignerSession ?? (() => TreeSignerSession.random());
    this.feeProvider = opts.feeProvider;
    this.renewalWindowS = Math.max(60, Math.floor(opts.renewalWindowS ?? DEFAULT_RENEWAL_WINDOW_S));
    this.batchSize = Math.min(
      MAX_REBOARD_BATCH_SIZE,
      Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_REBOARD_BATCH_SIZE)),
    );
    this.urgentWindowS = Math.max(0, Math.floor(opts.urgentWindowS ?? DEFAULT_URGENT_EXPIRY_ALERT_S));
    this.successCooldownS = Math.max(0, Math.floor(opts.successCooldownS ?? DEFAULT_RENEWAL_SUCCESS_COOLDOWN_S));
    this.failureBaseCooldownS = Math.max(1, Math.floor(opts.failureBaseCooldownS ?? DEFAULT_RENEWAL_FAILURE_BASE_COOLDOWN_S));
    this.failureMaxCooldownS = Math.max(
      this.failureBaseCooldownS,
      Math.floor(opts.failureMaxCooldownS ?? DEFAULT_RENEWAL_FAILURE_MAX_COOLDOWN_S),
    );
    this.network = opts.network ?? "mutinynet";
    this.source = opts.source ?? "renewal-keeper";
    this.alertWebhook = opts.alertWebhook;
  }

  getStatus(outpointKey: string): RenewalLegStatus | undefined {
    return this.statusByOutpoint.get(outpointKey);
  }

  allStatuses(): RenewalLegStatus[] {
    return [...this.statusByOutpoint.values()];
  }

  private recordSuccess(item: RenewalCandidate, nowSec: number, receipt: RenewalRoundReceipt) {
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: nowSec,
      lastCommitmentTxid: receipt.commitmentTxid,
      verificationPending: receipt.verificationPending ?? !receipt.verifiedNewOutpoints,
      failureCount: 0,
      lastError: null,
      nextRetryAt: nowSec + this.successCooldownS,
    });
  }

  private recordFailure(item: RenewalCandidate, nowSec: number, err: unknown): boolean {
    const prev = this.statusByOutpoint.get(item.outpointKey);
    const failureCount = (prev?.failureCount ?? 0) + 1;
    const backoff = Math.min(this.failureMaxCooldownS, this.failureBaseCooldownS * 2 ** (failureCount - 1));
    const msg = err instanceof Error ? err.message : String(err);
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      lastCommitmentTxid: prev?.lastCommitmentTxid ?? null,
      failureCount,
      lastError: msg,
      nextRetryAt: nowSec + backoff,
    });
    if (isConvictionOrBanError(msg)) {
      void this.alertWebhook?.send({
        id: `renewal_conviction:${item.outpointKey}:${failureCount}`,
        severity: "critical",
        kind: "renewal_conviction",
        source: this.source,
        network: this.network,
        message: `Renewal conviction or ban detected on ${item.symbol} (${item.outpointKey}): ${msg}`,
        occurredAt: nowSec,
        details: {
          seriesId: item.seriesId,
          symbol: item.symbol,
          outpointKey: item.outpointKey,
          kind: item.kind,
          failureCount,
          error: msg,
        },
      });
      return true;
    }
    return false;
  }

  private async runSignedBatch(
    batch: readonly RenewalCandidate[],
    submit: RenewalSubmitter,
  ): Promise<RenewalRoundReceipt> {
    const signerSession = this.createSignerSession();
    const cosignerPubkeyHex = bytesToHex(await signerSession.getPublicKey());
    const feeFunding = this.feeProvider ? await this.feeProvider({ candidates: batch }) : undefined;
    const signed = await signReboardProof({
      legs: batch.map((b) => b.leg),
      cosignerPubkeyHex,
      auth: this.auth,
      ...(feeFunding ? { feeFunding } : {}),
    });
    const receipt = await submit({
      proofBase64: base64.encode(signed.proofTx.toPSBT()),
      proofTx: signed.proofTx,
      message: signed.message,
      deleteProofBase64: base64.encode(signed.deleteProofTx.toPSBT()),
      deleteProofTx: signed.deleteProofTx,
      deleteMessage: signed.deleteMessage,
      signerSession,
      cosignerPubkeyHex,
      candidates: batch,
      emulatorEntries: signed.emulatorEntries,
      ...(feeFunding ? { feeFunding } : {}),
    });
    if (!receipt || receipt.finalized !== true || !receipt.commitmentTxid?.trim()) {
      throw new Error("renewal submitter returned without confirmed batch finalization receipt");
    }
    return receipt;
  }

  private async submitGroup(
    items: readonly RenewalCandidate[],
    submit: RenewalSubmitter,
    nowSec: number,
  ): Promise<{ renewed: number; failed: number; convictionAlerts: number; batchesAttempted: number }> {
    let renewed = 0;
    let failed = 0;
    let convictionAlerts = 0;
    let batchesAttempted = 0;

    for (let i = 0; i < items.length; i += this.batchSize) {
      const batch = items.slice(i, i + this.batchSize);
      batchesAttempted += 1;
      try {
        const receipt = await this.runSignedBatch(batch, submit);
        for (const item of batch) this.recordSuccess(item, nowSec, receipt);
        renewed += batch.length;
      } catch (err) {
        if (batch.length === 1 || err instanceof UnresolvedRenewal) {
          for (const item of batch) {
            if (this.recordFailure(item, nowSec, err)) convictionAlerts += 1;
          }
          failed += batch.length;
          continue;
        }
        // Per-leg fallback isolates any poisoned/spent VTXO in the batch.
        for (const item of batch) {
          try {
            const receipt = await this.runSignedBatch([item], submit);
            this.recordSuccess(item, nowSec, receipt);
            renewed += 1;
          } catch (singleErr) {
            if (this.recordFailure(item, nowSec, singleErr)) convictionAlerts += 1;
            failed += 1;
          }
        }
      }
    }
    return { renewed, failed, convictionAlerts, batchesAttempted };
  }

  async runCycle(input: {
    candidates: readonly RenewalCandidate[];
    submit: RenewalSubmitter;
    nowSec?: number;
  }): Promise<RenewalBatchResult> {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const dueVaults: RenewalCandidate[] = [];
    const dueLanes: RenewalCandidate[] = [];
    let urgentAlerts = 0;

    for (const c of input.candidates) {
      if (this.statusByOutpoint.get(c.outpointKey)?.lastCommitmentTxid) continue;
      const remaining = c.expiresAt - nowSec;
      if (remaining <= this.urgentWindowS) {
        urgentAlerts += 1;
        void this.alertWebhook?.send({
          id: `urgent_expiry:${c.kind}:${c.outpointKey}`,
          severity: "critical",
          kind: "urgent_expiry",
          source: this.source,
          network: this.network,
          message: `Urgent ${c.kind} expiry on ${c.symbol} (${c.outpointKey}): ${remaining}s remaining`,
          occurredAt: nowSec,
          details: {
            seriesId: c.seriesId,
            symbol: c.symbol,
            kind: c.kind,
            outpointKey: c.outpointKey,
            expiresAt: c.expiresAt,
            secondsRemaining: remaining,
          },
        });
      }

      const prev = this.statusByOutpoint.get(c.outpointKey);
      if (remaining <= this.renewalWindowS && (prev?.nextRetryAt ?? 0) <= nowSec) {
        if (c.kind === "vault") dueVaults.push(c);
        else dueLanes.push(c);
      }
    }

    const vaultRes = await this.submitGroup(dueVaults, input.submit, nowSec);
    const laneRes = await this.submitGroup(dueLanes, input.submit, nowSec);

    return {
      renewed: vaultRes.renewed + laneRes.renewed,
      verificationPending: [...dueVaults, ...dueLanes].filter(c =>
        this.getStatus(c.outpointKey)?.verificationPending).length,
      failed: vaultRes.failed + laneRes.failed,
      urgentAlerts,
      convictionAlerts: vaultRes.convictionAlerts + laneRes.convictionAlerts,
      vaultBatchesAttempted: vaultRes.batchesAttempted,
      laneBatchesAttempted: laneRes.batchesAttempted,
    };
  }
}
