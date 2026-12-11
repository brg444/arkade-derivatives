import { randomBytes } from "node:crypto";

import {
  buildReboardProof,
  bytesToHex,
  type ReboardLeg,
} from "@arkade-os/derivatives-sdk";
import type { Proof } from "@arkade-os/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import type { AlertWebhook } from "../alerts.js";

export const DEFAULT_RENEWAL_WINDOW_S = 3 * 86_400; // 3 days
export const DEFAULT_REBOARD_BATCH_SIZE = 4;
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
  leg: ReboardLeg;
};

export type RenewalLegStatus = {
  outpointKey: string;
  kind: "vault" | "mint_lane";
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number;
};

export type RenewalSubmitter = (input: {
  proofBase64: string;
  proofTx: Proof;
  message: Proof.RegisterMessage;
}) => Promise<void>;

export type RenewalBatchResult = {
  renewed: number;
  failed: number;
  urgentAlerts: number;
  vaultBatchesAttempted: number;
  laneBatchesAttempted: number;
};

/**
 * Reusable keyless permissionless renewal keeper for `SeriesVault`, `SeriesMint`, and `OptionVault`.
 *
 * Key hardening invariants:
 *  - Uses a throwaway ephemeral cosigner key (zero custody power).
 *  - Separates `vault` legs from `mint_lane` legs so a bad lane never blocks collateral renewal.
 *  - Splits each group into small batches (`batchSize`, default 4) and automatically falls back
 *    to per-leg submission if a batch fails, preventing single-leg poison pills.
 *  - Applies bounded exponential backoff per outpoint and emits urgent expiry alerts (`<= 6h`).
 */
export class SeriesRenewalKeeper {
  readonly cosignerPubkeyHex: string;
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
    cosignerPubkeyHex?: string;
    renewalWindowS?: number;
    batchSize?: number;
    urgentWindowS?: number;
    successCooldownS?: number;
    failureBaseCooldownS?: number;
    failureMaxCooldownS?: number;
    network?: string;
    source?: string;
    alertWebhook?: AlertWebhook;
  } = {}) {
    this.cosignerPubkeyHex = opts.cosignerPubkeyHex
      ?? bytesToHex(secp256k1.getPublicKey(randomBytes(32), true));
    this.renewalWindowS = Math.max(60, Math.floor(opts.renewalWindowS ?? DEFAULT_RENEWAL_WINDOW_S));
    this.batchSize = Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_REBOARD_BATCH_SIZE));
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

  private recordSuccess(item: RenewalCandidate, nowSec: number) {
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: nowSec,
      failureCount: 0,
      lastError: null,
      nextRetryAt: nowSec + this.successCooldownS,
    });
  }

  private recordFailure(item: RenewalCandidate, nowSec: number, err: unknown) {
    const prev = this.statusByOutpoint.get(item.outpointKey);
    const failureCount = (prev?.failureCount ?? 0) + 1;
    const backoff = Math.min(this.failureMaxCooldownS, this.failureBaseCooldownS * 2 ** (failureCount - 1));
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      failureCount,
      lastError: err instanceof Error ? err.message : String(err),
      nextRetryAt: nowSec + backoff,
    });
  }

  private async submitGroup(
    items: readonly RenewalCandidate[],
    submit: RenewalSubmitter,
    nowSec: number,
  ): Promise<{ renewed: number; failed: number; batchesAttempted: number }> {
    let renewed = 0;
    let failed = 0;
    let batchesAttempted = 0;

    for (let i = 0; i < items.length; i += this.batchSize) {
      const batch = items.slice(i, i + this.batchSize);
      batchesAttempted += 1;
      try {
        const built = buildReboardProof({
          legs: batch.map((b) => b.leg),
          cosignerPubkeyHex: this.cosignerPubkeyHex,
        });
        await submit({
          proofBase64: base64.encode(built.proofTx.toPSBT()),
          proofTx: built.proofTx,
          message: built.message,
        });
        for (const item of batch) this.recordSuccess(item, nowSec);
        renewed += batch.length;
      } catch (err) {
        if (batch.length === 1) {
          this.recordFailure(batch[0]!, nowSec, err);
          failed += 1;
          continue;
        }
        // Per-leg fallback isolates any poisoned/spent VTXO in the batch.
        for (const item of batch) {
          try {
            const single = buildReboardProof({
              legs: [item.leg],
              cosignerPubkeyHex: this.cosignerPubkeyHex,
            });
            await submit({
              proofBase64: base64.encode(single.proofTx.toPSBT()),
              proofTx: single.proofTx,
              message: single.message,
            });
            this.recordSuccess(item, nowSec);
            renewed += 1;
          } catch (singleErr) {
            this.recordFailure(item, nowSec, singleErr);
            failed += 1;
          }
        }
      }
    }
    return { renewed, failed, batchesAttempted };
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
      const rem = c.expiresAt - nowSec;
      if (rem <= this.urgentWindowS) {
        urgentAlerts += 1;
        await this.alertWebhook?.send({
          id: `urgent_expiry:${c.kind}:${c.outpointKey}`,
          severity: "critical",
          kind: "urgent_expiry",
          source: this.source,
          network: this.network,
          message: `Urgent ${c.kind} expiry on ${c.symbol} (${c.outpointKey}): ${rem}s remaining`,
          occurredAt: nowSec,
          details: {
            seriesId: c.seriesId,
            symbol: c.symbol,
            kind: c.kind,
            outpointKey: c.outpointKey,
            expiresAt: c.expiresAt,
            secondsRemaining: rem,
          },
        });
      }
      if (rem > this.renewalWindowS) continue;
      const st = this.statusByOutpoint.get(c.outpointKey);
      if (st && st.nextRetryAt > nowSec) continue;
      if (c.kind === "vault") dueVaults.push(c);
      else dueLanes.push(c);
    }

    const vaultRes = await this.submitGroup(dueVaults, input.submit, nowSec);
    const laneRes = await this.submitGroup(dueLanes, input.submit, nowSec);
    return {
      renewed: vaultRes.renewed + laneRes.renewed,
      failed: vaultRes.failed + laneRes.failed,
      urgentAlerts,
      vaultBatchesAttempted: vaultRes.batchesAttempted,
      laneBatchesAttempted: laneRes.batchesAttempted,
    };
  }
}
