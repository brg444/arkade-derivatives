import assert from "node:assert/strict";
import test from "node:test";

import { bindBilateralOption, TESTNET_UNUSED_ORACLE_B_PUBKEY } from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  assertDeskStartupConfig,
  createAlertWebhook,
  networkProfile,
  type OperationalAlert,
} from "./index.js";
import { privFromByte, xOnlyHex } from "./test-fixtures.js";

test("assertDeskStartupConfig enforces pairwise-distinct mainnet keys and HTTPS backup URLs", () => {
  const validMainnet = {
    isMainnet: true,
    fundingRate: 0.04,
    deskPubkey: xOnlyHex(0x11),
    oraclePubkey: xOnlyHex(0x12),
    oracleBPubkey: xOnlyHex(0x13),
    oracleCPubkey: xOnlyHex(0x14),
    backupAPubkey: xOnlyHex(0x15),
    backupBPubkey: xOnlyHex(0x16),
    backupOracleUrls: ["https://oracle-b.example.com", "https://oracle-c.example.com"],
    voidAfterSeconds: 7 * 86_400,
    collateralMin: 1_000_000n,
    collateralMax: 50_000_000n,
  };
  assert.doesNotThrow(() => assertDeskStartupConfig(validMainnet));

  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, backupBPubkey: validMainnet.backupAPubkey }),
    /BACKUP_B_PUBKEY must not match BACKUP_A_PUBKEY/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY }),
    /NUMS placeholder/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet, oracleCPubkey: validMainnet.deskPubkey }),
    /pairwise-distinct/,
  );
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        backupOracleUrls: ["http://oracle-b.example.com", "https://oracle-c.example.com"],
      }),
    /https:\/\//,
  );
  assert.throws(() => assertDeskStartupConfig({ ...validMainnet, fundingRate: 0 }), /fundingRate/);
  // Testnet with seriesEnabled=true MUST still reject unspendable NUMS oracle placeholders
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        isMainnet: false,
        seriesEnabled: true,
        oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY,
      }),
    /NUMS placeholder/,
  );
  // Hot keeper keys must be distinct and never alias cold backup keys or other mainnet role keys (P3-1)
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        keeperAPubkey: validMainnet.backupAPubkey,
        keeperBPubkey: xOnlyHex(0x17),
      }),
    /cold L1 backup keys/,
  );
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        seriesEnabled: true,
      }),
    /KEEPER_A_PUBKEY and KEEPER_B_PUBKEY are required on Bitcoin mainnet/,
  );
  assert.throws(
    () =>
      assertDeskStartupConfig({
        ...validMainnet,
        seriesEnabled: true,
        keeperAPubkey: validMainnet.deskPubkey,
        keeperBPubkey: xOnlyHex(0x18),
      }),
    /pairwise-distinct/,
  );
  assert.doesNotThrow(() =>
    assertDeskStartupConfig({
      ...validMainnet,
      seriesEnabled: true,
      keeperAPubkey: xOnlyHex(0x17),
      keeperBPubkey: xOnlyHex(0x18),
    }),
  );
});

test("createAlertWebhook enforces HTTPS on remote hosts and deduplicates within cooldown", async () => {
  assert.throws(() => createAlertWebhook({ url: "http://alerts.example.com/hook" }), /https:\/\//);

  let clock = 1_750_000_000;
  const sent: OperationalAlert[] = [];
  const webhook = createAlertWebhook({
    url: "https://alerts.example.com/hook",
    cooldownS: 300,
    now: () => clock,
    fetchFn: (async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as { alert: OperationalAlert };
      sent.push(payload.alert);
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });

  const sampleAlert: OperationalAlert = {
    id: "urgent_expiry:vault:aa:0",
    severity: "critical",
    kind: "urgent_expiry",
    source: "keeper",
    network: "bitcoin",
    message: "Expiring soon",
    occurredAt: clock,
  };
  assert.equal(await webhook.send(sampleAlert), true);
  assert.equal(await webhook.send(sampleAlert), false); // deduplicated within 300s
  clock += 301;
  assert.equal(await webhook.send({ ...sampleAlert, occurredAt: clock }), true);
  assert.equal(sent.length, 2);
});

test("every network profile binds fallback and exit delays", () => {
  // every NetworkProfile (including bitcoin mainnet) binds OptionVault with fallbackDelay > finalExitDelay >= exitDelay
  const keys = {
    writerPk: schnorr.getPublicKey(privFromByte(1)),
    holderPk: schnorr.getPublicKey(privFromByte(2)),
    oraclePk: schnorr.getPublicKey(privFromByte(3)),
    oracleBPk: schnorr.getPublicKey(privFromByte(4)),
    oracleCPk: schnorr.getPublicKey(privFromByte(5)),
    operatorKey: schnorr.getPublicKey(privFromByte(6)),
    backupPk: schnorr.getPublicKey(privFromByte(7)),
  };
  for (const id of ["bitcoin", "mutinynet", "regtest", "signet", "testnet"] as const) {
    const prof = networkProfile(id);
    assert.ok(prof.fallbackDelay > prof.finalExitDelay, `${id} fallbackDelay must exceed finalExitDelay`);
    assert.ok(prof.finalExitDelay >= prof.exitDelay, `${id} finalExitDelay must be >= exitDelay`);
    const opt = bindBilateralOption({
      ...keys,
      hrp: prof.hrp,
      exitDelay: prof.exitDelay,
      fallbackDelay: prof.fallbackDelay,
      finalExitDelay: prof.finalExitDelay,
      voidAfter: prof.voidAfter,
      kind: 0,
      side: 0,
      strike: 6_500_000n,
      limit: 0n,
      collateral: 10_000_000n,
      premium: 100_000n,
      expiry: 1_806_048_000n,
      deadline: 1_750_000_600n,
    });
    assert.ok(opt.vaultAddress.startsWith(prof.hrp));
  }
});
