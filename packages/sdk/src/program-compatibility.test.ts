import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindSeries,
  bindSeriesOpenIntent,
  bytesToHex,
  closeRequestAuthDigest,
  formatSeriesSymbol,
  LEGACY_V1_PROGRAM_VERSION,
  NATIVE_SERIES_PROGRAM_VERSION,
  seriesId,
  VerificationError,
  verifySeriesDescriptor,
  verifySeriesOpenQuote,
  type WireSeriesDescriptor,
  type WireSeriesOpenQuote,
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifactsDir = path.resolve(__dirname, "../../contracts/artifacts");

const sha256Hex = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");
const keyOf = (n: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(n));

function encodeControlBlock(cb: unknown): Uint8Array {
  if (cb instanceof Uint8Array) return cb;
  const obj = cb as { version: number; internalKey: Uint8Array; merklePath?: Uint8Array[] };
  const parts = [Uint8Array.of(obj.version), obj.internalKey, ...(obj.merklePath ?? [])];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function leafSnapshots(script: ReturnType<typeof bindSeries>["vaultScript"] | ReturnType<typeof bindSeriesOpenIntent>["script"]) {
  const fns = script.program.functions;
  const names = fns instanceof Map ? [...fns.keys()] : Object.keys(fns);
  return names.map((name) => {
    const fn = script.functionByName(name)!;
    const [cb, leafScript] = fn.tapLeafScript;
    return {
      name,
      leafSha256: sha256Hex(leafScript),
      controlBlockSha256: sha256Hex(encodeControlBlock(cb)),
    };
  });
}

// Synthetic shared economic terms matching lending/protocol/ncl-compat.test.ts (no lending import).
const SHARED_TERMS = {
  network: "regtest" as const,
  kind: 0 as const,
  strike1: 4_000_001n,
  strike2: 8_000_000n,
  expiry: 1_796_310_900n,
  genesisTxid: "11".repeat(32),
  hrp: "tark" as const,
};

// Frozen lending V1 (two-key emulator, pragma ^0.1.0, permissionless reboard) baseline captured from lending 3c946cb.
const FROZEN_V1 = {
  programVersion: LEGACY_V1_PROGRAM_VERSION,
  artifacts: {
    vault: "beb6c4bf9b8718147ee46244c86fe244860605616934be7b000e7416d0576f41",
    mint: "b30468c05385f2fa379d0a4f3c088a616527b7bdaab278db57d02d5fd0244d61",
    genesis: "cfb54f18a1c1cc8a68554d38fc227f5c216a34c0a9698b3e1c8dc5b0408e05bf",
    openIntent: "aaa63928c8dabe26ba6adc17ba81db82759ba35efb697609297b1d4319bce9f9",
    exitIntent: "40df5587b03a73ce62bb6c1b176ecabc83d0bee205286628db3e7259e6f94c25",
  },
  seriesId: "9fe6954e926524be",
  symbol: "NCL-20261203-K40000.01-C80000",
  assetIds: {
    controlAssetId: "11111111111111111111111111111111111111111111111111111111111111110000",
    longAssetId: "11111111111111111111111111111111111111111111111111111111111111110100",
    shortAssetId: "11111111111111111111111111111111111111111111111111111111111111110200",
  },
  vaultAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldarh440am40wk0n7e3ea4ncguf86djc8ff23q6dm5cvnsucdnac684s7n",
  mintAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclxn5yt4tmx63gw9jqzrhlxa6g9zzhvck70d3xqtytmxff63kjmutt2qehu",
  vaultPkScript: "5120b7a3bd6afeeeaf759f3f6639ed67847127d36583a52a8834ddd30c9c3986cfb8",
  mintPkScript: "51209a7422eabd9b51438b200877f9bba41442bb316f3db1301645ecc94ea3696f8b",
  openIntentAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclvdvpw70nhgkqad3kypqp6nspzydrgp07qtqgflgznqwkczdhf3q5pfz5z",
  openIntentPkScript: "5120b1ac0bbcf9dd16075b1b10200ea700888d1a02ff0160427e814c0eb604dba620",
  closeDigest: "fd874efbcb8b9faa689565d974181de674082baa5a2766e99f768827c7fad3ec",
  vaultTreeSha256: "abe381d05a0bc89c3126d56e202c097d9fb9c7820f40ecffc9434283711dc19b",
  mintTreeSha256: "5b758113faa9c8aec2bc821efcf28b1d65387383245eea555a6b0261bdfcd56e",
  openTreeSha256: "48dbe1ca141c3d827043598075043db472ac5c77ff460125d00f85721fda2ae6",
} as const;

// Frozen native kind 0 (single-operator-key arkd >= 0.9.27, pragma ^0.2.0, keeper-authorized reboard) baseline.
const FROZEN_NATIVE = {
  programVersion: NATIVE_SERIES_PROGRAM_VERSION,
  artifacts: {
    vault: "cce3f7b6153eb37f20e1b5c5fa00a360d366b0b7749b144786d9362913c2b4d6",
    mint: "d5d7d82678ff2b4fc3f8cf3905c9f50023a2c1ec21a948a2b79b789467e23224",
    genesis: "cfb2238d308cefdffad03385fdb4a9b5af197b786db79c958ee0e4f2779e7f2a",
    openIntent: "6316da8f1c418e7316063b18f67c19081fc3fa7688e4847f4a681af8bd40fa2b",
    exitIntent: "219b2e5209fb30d2d7ce9fc1fa19cc6addf29e73803bc95501e601366158072a",
  },
  vaultAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rc7w3k2tkkcktkxzhk5r2863hqnqttfuuxm7ynmjg8lxryap2znxmqfjwsdc",
  mintAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rc7a8ya0nqp9sduwxm3ap2slvvjmlfg2wqaru39npcv4agg25k3vhq3fuuma",
  vaultPkScript: "51203a3652ed6c597630af6a0d47d46e09816b4f386df893dc907f9864e854299b60",
  mintPkScript: "512074e4ebe600960de38db8f42a87d8c96fe9429c0e8f912cc38657a842a968b2e0",
  openIntentAddress: "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldyhfzcu3vp9890k4v4xne3sat92xpndx48t0hh7s8dmm24ckqnlmktcwz",
  openIntentPkScript: "5120b49748b1c8b025395f6ab2a69e630eacaa3066d354eb7defe81dbbdaab8b027f",
  closeDigest: "a3d990226318357441b1f5a325837231ffe2587deadab0b73c625fdcdffa2fe5",
  vaultTreeSha256: "a7c3f8d771733ff646181f59354cbe4a5fb53332b230d0c15ed547432ae7beb4",
  mintTreeSha256: "645e424722c7902e33ef7c8518a1f4ec92e0197b674a4280e86487d57fa628f4",
  openTreeSha256: "a90ddb83c2795fa819459afb480bd011615f5bcb91511d372be628759a64f986",
  vaultLeaves: [
    { name: "burn", leafSha256: "8ce7324221dd2b7f3438f17abbfa1c84dd4d053581e22dd71751cc1ce3e6c862", controlBlockSha256: "4902b0d442c4974764c500fd12d4d684c7d05c390712eaa1ac36eac8d78ac20b" },
    { name: "redeemLong", leafSha256: "cd44807059db5fc2aa4e1c643fa8358a8e78818e9bce7083fab6548da39c9e92", controlBlockSha256: "cac16a0a3e725d7dd9040185311c96c92d325a80c4bf7118bf1b649db8c24b62" },
    { name: "redeemShort", leafSha256: "09126217f127e911aa5842468701d784dee1393b2c04a549daaf92605c5ddf7d", controlBlockSha256: "3f83869df5b151959581616cda5baa28a2f20104b73d8001722c4302060f8378" },
    { name: "merge", leafSha256: "72eebf05c01c470f5c443da66be755e31fd74e455745bcab5b29bf3427c69034", controlBlockSha256: "a04beeb1102731f1eb257d4d7d85ad1be400270fdecff00c69034a1b266ba5a2" },
    { name: "reboard", leafSha256: "6e55e3ee78c71d648400a3216eff3285b09fa93b4cb8ad508afde15bb7e4f88d", controlBlockSha256: "0546c0e7cbf16957c1b2252c30d3731dea56042f9c998527ac008e498d9d9eab" },
    { name: "emergencySweep", leafSha256: "950b518eb22a2fc88eaf59c74576a2205045534fdb736a5b963714b4eb687827", controlBlockSha256: "3800701252a6a570736977c2f1962497dad150f91d72b57172042795a574bb61" },
  ],
  mintLeaves: [
    { name: "mint", leafSha256: "9aaca0300ed087583687d0c0351cae6129dcc6daaf228675bd17dfe0cc4d4204", controlBlockSha256: "d68a2d3b9452836689583edc93b78f0afdd6ba9b91ca6a81d8d4f6746208383b" },
    { name: "reboard", leafSha256: "a5cc72e933b48e2759b4ca860a1f451daa392c20f8558b752a380b23c5edbaa8", controlBlockSha256: "46d6fc31aa1e8e602b55b91c9d14db5a7b37ca895a9e1c17ac22f3f827079c75" },
    { name: "emergencySweep", leafSha256: "950b518eb22a2fc88eaf59c74576a2205045534fdb736a5b963714b4eb687827", controlBlockSha256: "f7d0eb478d17c53808e948f0223f987280860c9407a3a52b1cdce67f4d6fbe39" },
  ],
  openLeaves: [
    { name: "finalize", leafSha256: "95dc7259890a99a691c7ca6d8037cd324c23cb2c1794fefc02a05698c2c50a85", controlBlockSha256: "405cb48719bd37641947d9471e6a1ee50fb03582c80788b72cf40f42bfa60133" },
    { name: "cancel", leafSha256: "36ea228e875ba0fb420007c7b96a63bc23863919fe9cfc8b78668fb841bdc2ae", controlBlockSha256: "d5c50b81b1a09503fda12b3290b763d1ca41279edcc2fb30fc233cc00f11e60d" },
    { name: "cancelCltv", leafSha256: "799ce213abea05cb719482f45ac225ee08761c57b8eb4fe8e1cb542ca2f0e3c5", controlBlockSha256: "7c4f6acef7f187eac5750805793f004cb115698b85cb887af25cf3346a1aec0f" },
    { name: "unilateral", leafSha256: "21dd24d9a261c5233266cbe9532ca664e0b5b462c0b2afc127cc5e3b4ef693a6", controlBlockSha256: "4710bb1b926b033e8d039cdfa4574458d0c30540e0896594b5d7194fe415a90e" },
  ],
} as const;

function buildNativeFixture() {
  const operatorKey = keyOf(1);
  const operator = { operatorKey, singleOperatorKey: true, hrp: SHARED_TERMS.hrp };
  const oraclePk = keyOf(2);
  const oracleBPk = keyOf(3);
  const oracleCPk = keyOf(4);
  const backupPkA = keyOf(5);
  const backupPkB = keyOf(6);
  const keeperPkA = keyOf(8);
  const keeperPkB = keyOf(9);
  const userPk = keyOf(10);
  const nowSec = 1_796_000_000;
  const deadline = nowSec + 300;
  const spotCents = 5_000_000;
  const loanAmountCents = 500n;
  const collateral = 100_000n;
  const payoutAmount = 10_000n;

  const bound = bindSeries({
    ...SHARED_TERMS,
    ...operator,
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPkA,
    backupPkB,
    keeperPkA,
    keeperPkB,
  });
  const open = bindSeriesOpenIntent({
    ...operator,
    userPk,
    series: bound,
    collateral,
    payoutAmount,
    deadline: BigInt(deadline),
  });

  const pins = {
    oraclePkHex: bytesToHex(oraclePk),
    oracleBPkHex: bytesToHex(oracleBPk),
    oracleCPkHex: bytesToHex(oracleCPk),
    backupPkAHex: bytesToHex(backupPkA),
    backupPkBHex: bytesToHex(backupPkB),
    keeperPkAHex: bytesToHex(keeperPkA),
    keeperPkBHex: bytesToHex(keeperPkB),
  };

  const wireDescriptor: WireSeriesDescriptor = {
    program_version: NATIVE_SERIES_PROGRAM_VERSION,
    series_id: seriesId(SHARED_TERMS),
    symbol: formatSeriesSymbol(SHARED_TERMS),
    network: SHARED_TERMS.network,
    kind: SHARED_TERMS.kind,
    strike1: SHARED_TERMS.strike1.toString(),
    strike2: SHARED_TERMS.strike2.toString(),
    expiry: Number(SHARED_TERMS.expiry),
    genesis_txid: SHARED_TERMS.genesisTxid,
    control_asset_id: bound.assetIds.controlAssetId,
    long_asset_id: bound.assetIds.longAssetId,
    short_asset_id: bound.assetIds.shortAssetId,
    vault_address: bound.vaultAddress,
    mint_address: bound.mintAddress,
    vault_pk_script: bytesToHex(bound.vaultPkScript),
    mint_pk_script: bytesToHex(bound.mintPkScript),
    oracle_pk: pins.oraclePkHex,
    oracle_b_pk: pins.oracleBPkHex,
    oracle_c_pk: pins.oracleCPkHex,
    backup_pk_a: pins.backupPkAHex,
    backup_pk_b: pins.backupPkBHex,
    keeper_pk_a: pins.keeperPkAHex,
    keeper_pk_b: pins.keeperPkBHex,
    lane_count: 1,
  };

  const wireQuote: WireSeriesOpenQuote = {
    program_version: NATIVE_SERIES_PROGRAM_VERSION,
    genesis_txid: SHARED_TERMS.genesisTxid,
    long_asset_id: bound.assetIds.longAssetId,
    short_asset_id: bound.assetIds.shortAssetId,
    vault_address: bound.vaultAddress,
    mint_address: bound.mintAddress,
    quote_id: "aa".repeat(32),
    mm_id: "desk:native",
    series_id: wireDescriptor.series_id,
    preview: false,
    payout_rail: "btc",
    loan_amount_cents: loanAmountCents.toString(),
    btc_notional_sats: collateral.toString(),
    payout_amount: payoutAmount.toString(),
    payout_asset_id: null,
    payout_pk_script: bytesToHex(open.payoutPkScript),
    intent_address: open.intentAddress,
    intent_pk_script: bytesToHex(open.intentPkScript),
    deadline,
    valid_until: deadline,
  };

  return { operator, pins, bound, open, userPk, nowSec, spotCents, loanAmountCents, collateral, payoutAmount, wireDescriptor, wireQuote };
}

test("same economic terms and synthetic genesis produce frozen distinct V1 and native scripts, leaves, control blocks, and close digests", () => {
  const fx = buildNativeFixture();

  // Freeze native compiled artifact bytes directly against packages/contracts/artifacts.
  assert.equal(sha256Hex(readFileSync(path.join(artifactsDir, "series_vault.artifact.json"))), FROZEN_NATIVE.artifacts.vault);
  assert.equal(sha256Hex(readFileSync(path.join(artifactsDir, "series_mint.artifact.json"))), FROZEN_NATIVE.artifacts.mint);
  assert.equal(sha256Hex(readFileSync(path.join(artifactsDir, "series_genesis_vault.artifact.json"))), FROZEN_NATIVE.artifacts.genesis);
  assert.equal(sha256Hex(readFileSync(path.join(artifactsDir, "series_open_intent.artifact.json"))), FROZEN_NATIVE.artifacts.openIntent);
  assert.equal(sha256Hex(readFileSync(path.join(artifactsDir, "series_exit_intent.artifact.json"))), FROZEN_NATIVE.artifacts.exitIntent);

  // Economic identifiers and synthetic shared asset IDs match identically across V1 and native.
  assert.equal(fx.wireDescriptor.series_id, FROZEN_V1.seriesId);
  assert.equal(fx.wireDescriptor.symbol, FROZEN_V1.symbol);
  assert.deepEqual(fx.bound.assetIds, FROZEN_V1.assetIds);

  // Freeze native addresses, pkScripts, Taproot trees, leaf hashes, control blocks, and bilateral close domain.
  assert.equal(fx.bound.vaultAddress, FROZEN_NATIVE.vaultAddress);
  assert.equal(fx.bound.mintAddress, FROZEN_NATIVE.mintAddress);
  assert.equal(bytesToHex(fx.bound.vaultPkScript), FROZEN_NATIVE.vaultPkScript);
  assert.equal(bytesToHex(fx.bound.mintPkScript), FROZEN_NATIVE.mintPkScript);
  assert.equal(fx.open.intentAddress, FROZEN_NATIVE.openIntentAddress);
  assert.equal(bytesToHex(fx.open.intentPkScript), FROZEN_NATIVE.openIntentPkScript);
  assert.equal(sha256Hex(fx.bound.vaultScript.encode()), FROZEN_NATIVE.vaultTreeSha256);
  assert.equal(sha256Hex(fx.bound.mintScript.encode()), FROZEN_NATIVE.mintTreeSha256);
  assert.equal(sha256Hex(fx.open.script.encode()), FROZEN_NATIVE.openTreeSha256);
  assert.deepEqual(leafSnapshots(fx.bound.vaultScript), FROZEN_NATIVE.vaultLeaves);
  assert.deepEqual(leafSnapshots(fx.bound.mintScript), FROZEN_NATIVE.mintLeaves);
  assert.deepEqual(leafSnapshots(fx.open.script), FROZEN_NATIVE.openLeaves);

  const nativeCloseDigest = bytesToHex(
    closeRequestAuthDigest({ closeId: "ab".repeat(32), rfqId: "cd".repeat(32), timestamp: 1_797_000_000 }),
  );
  assert.equal(nativeCloseDigest, FROZEN_NATIVE.closeDigest);

  // Every execution commitment diverges between V1 and native despite identical display terms.
  assert.notEqual(FROZEN_NATIVE.artifacts.vault, FROZEN_V1.artifacts.vault);
  assert.notEqual(FROZEN_NATIVE.artifacts.mint, FROZEN_V1.artifacts.mint);
  assert.notEqual(FROZEN_NATIVE.vaultAddress, FROZEN_V1.vaultAddress);
  assert.notEqual(FROZEN_NATIVE.mintAddress, FROZEN_V1.mintAddress);
  assert.notEqual(FROZEN_NATIVE.vaultPkScript, FROZEN_V1.vaultPkScript);
  assert.notEqual(FROZEN_NATIVE.mintPkScript, FROZEN_V1.mintPkScript);
  assert.notEqual(FROZEN_NATIVE.openIntentAddress, FROZEN_V1.openIntentAddress);
  assert.notEqual(FROZEN_NATIVE.openIntentPkScript, FROZEN_V1.openIntentPkScript);
  assert.notEqual(FROZEN_NATIVE.vaultTreeSha256, FROZEN_V1.vaultTreeSha256);
  assert.notEqual(FROZEN_NATIVE.mintTreeSha256, FROZEN_V1.mintTreeSha256);
  assert.notEqual(FROZEN_NATIVE.openTreeSha256, FROZEN_V1.openTreeSha256);
  assert.notEqual(nativeCloseDigest, FROZEN_V1.closeDigest);
});

test("wallet approval blocks V1 scripts, wrong issuance, altered keeper keys, and unknown program versions before any signing callback", () => {
  const fx = buildNativeFixture();

  function attemptApproveAndSign(
    descriptor: WireSeriesDescriptor,
    quote: WireSeriesOpenQuote,
    opts?: { expectedGenesisTxid?: string; onSign?: () => void },
  ) {
    const series = verifySeriesDescriptor({
      wire: descriptor,
      expectedNetwork: SHARED_TERMS.network,
      operator: fx.operator,
      pins: fx.pins,
      expectedGenesisTxid: opts?.expectedGenesisTxid ?? SHARED_TERMS.genesisTxid,
      requireExplicitProgramVersion: true,
    });
    const verifiedQuote = verifySeriesOpenQuote({
      deskUrl: "https://desk.example",
      wire: quote,
      series,
      expectedLoanAmountCents: fx.loanAmountCents,
      expectedPayoutRail: "btc",
      expectedPayoutPkScriptHex: bytesToHex(fx.open.payoutPkScript),
      maxCollateralSats: fx.collateral,
      walletSpotCents: fx.spotCents,
      userPkHex: bytesToHex(fx.userPk),
      operator: fx.operator,
      nowSec: fx.nowSec,
      requireExplicitProgramVersion: true,
    });
    opts?.onSign?.();
    return { series, verifiedQuote };
  }

  // Positive control: explicit native descriptor + quote approves and reaches signing callback once.
  let signCalls = 0;
  const approved = attemptApproveAndSign(fx.wireDescriptor, fx.wireQuote, { onSign: () => { signCalls += 1; } });
  assert.equal(signCalls, 1);
  assert.equal(approved.series.programVersion, NATIVE_SERIES_PROGRAM_VERSION);
  assert.equal(approved.verifiedQuote.programVersion, NATIVE_SERIES_PROGRAM_VERSION);

  const negativeCases: Array<{
    name: string;
    descriptor: WireSeriesDescriptor;
    quote: WireSeriesOpenQuote;
    expectedCode: string;
  }> = [
    {
      name: "explicit V1 program version rejected",
      descriptor: {
        ...fx.wireDescriptor,
        program_version: FROZEN_V1.programVersion,
        vault_address: FROZEN_V1.vaultAddress,
        mint_address: FROZEN_V1.mintAddress,
        vault_pk_script: FROZEN_V1.vaultPkScript,
        mint_pk_script: FROZEN_V1.mintPkScript,
      },
      quote: fx.wireQuote,
      expectedCode: "program_version_mismatch",
    },
    {
      name: "missing explicit program version rejected",
      descriptor: { ...fx.wireDescriptor, program_version: undefined },
      quote: fx.wireQuote,
      expectedCode: "program_version_missing",
    },
    {
      name: "unknown program version rejected",
      descriptor: { ...fx.wireDescriptor, program_version: "series_native_v99" },
      quote: fx.wireQuote,
      expectedCode: "program_version_mismatch",
    },
    {
      name: "V1 vault script masquerading as native rejected",
      descriptor: {
        ...fx.wireDescriptor,
        vault_address: FROZEN_V1.vaultAddress,
        vault_pk_script: FROZEN_V1.vaultPkScript,
      },
      quote: fx.wireQuote,
      expectedCode: "vault_script_mismatch",
    },
    {
      name: "V1 mint script masquerading as native rejected",
      descriptor: {
        ...fx.wireDescriptor,
        mint_address: FROZEN_V1.mintAddress,
        mint_pk_script: FROZEN_V1.mintPkScript,
      },
      quote: fx.wireQuote,
      expectedCode: "mint_script_mismatch",
    },
    {
      name: "wrong issuance (different genesis with identical symbol and series_id) rejected",
      descriptor: { ...fx.wireDescriptor, genesis_txid: "22".repeat(32) },
      quote: fx.wireQuote,
      expectedCode: "genesis_mismatch",
    },
    {
      name: "altered keeper_pk_a rejected against wallet pin",
      descriptor: { ...fx.wireDescriptor, keeper_pk_a: bytesToHex(keyOf(99)) },
      quote: fx.wireQuote,
      expectedCode: "key_pin_mismatch",
    },
    {
      name: "altered keeper_pk_b rejected against wallet pin",
      descriptor: { ...fx.wireDescriptor, keeper_pk_b: bytesToHex(keyOf(98)) },
      quote: fx.wireQuote,
      expectedCode: "key_pin_mismatch",
    },
    {
      name: "quote carrying V1 program_version rejected against native series",
      descriptor: fx.wireDescriptor,
      quote: { ...fx.wireQuote, program_version: LEGACY_V1_PROGRAM_VERSION },
      expectedCode: "program_version_mismatch",
    },
    {
      name: "quote carrying V1 open intent address rejected",
      descriptor: fx.wireDescriptor,
      quote: {
        ...fx.wireQuote,
        intent_address: FROZEN_V1.openIntentAddress,
        intent_pk_script: FROZEN_V1.openIntentPkScript,
      },
      expectedCode: "intent_address_mismatch",
    },
    {
      name: "quote referencing wrong genesis issuance rejected",
      descriptor: fx.wireDescriptor,
      quote: { ...fx.wireQuote, genesis_txid: "22".repeat(32) },
      expectedCode: "genesis_mismatch",
    },
  ];

  for (const tc of negativeCases) {
    let blockedSignCalls = 0;
    assert.throws(
      () => attemptApproveAndSign(tc.descriptor, tc.quote, { onSign: () => { blockedSignCalls += 1; } }),
      (err: unknown) => err instanceof VerificationError && err.code === tc.expectedCode,
      tc.name,
    );
    assert.equal(blockedSignCalls, 0, `signing callback must not fire for: ${tc.name}`);
  }
});
