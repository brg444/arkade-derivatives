import assert from "node:assert/strict";
import test from "node:test";

import {
  ALL_CONTRACT_ARTIFACTS,
  CONTRACT_MANIFEST,
  OPTION_INTENT_ARTIFACT,
  OPTION_VAULT_ARTIFACT,
  ORDER_INTENT_ARTIFACT,
  SERIES_EXIT_INTENT_ARTIFACT,
  SERIES_GENESIS_VAULT_ARTIFACT,
  SERIES_MINT_ARTIFACT,
  SERIES_OPEN_INTENT_ARTIFACT,
  SERIES_VAULT_ARTIFACT,
} from "./index.js";

test("all 8 native arkd v0.2 contract artifacts expose valid hashes and single-operator leaves", () => {
  const entries = Object.entries(ALL_CONTRACT_ARTIFACTS);
  assert.equal(entries.length, 8);

  for (const [name, artifact] of entries) {
    assert.equal(artifact.formatVersion, 1, `${name} formatVersion`);
    assert.equal(artifact.contractName, name, `${name} contractName`);
    assert.match(artifact.codeHash, /^sha256:[0-9a-f]{64}$/, `${name} codeHash`);
    assert.match(artifact.fingerprint, /^sha256:[0-9a-f]{64}$/, `${name} fingerprint`);
    assert.ok(artifact.functions.length >= 2, `${name} functions`);

    // Every Arkade Script spend group must bind <OPERATOR_KEY:fn> for native arkd singleOperatorKey signing.
    for (const fn of artifact.functions) {
      if ("arkade" in fn && fn.arkade) {
        assert.ok(
          fn.leaves.some((l) => l.asm.includes(`<OPERATOR_KEY:${fn.name}>`)),
          `${name}.${fn.name} must bind <OPERATOR_KEY:${fn.name}>`,
        );
      }
    }
  }

  // Intent and genesis unilateral paths use native <OPERATOR_EXIT_DELAY>.
  for (const a of [
    OPTION_INTENT_ARTIFACT,
    SERIES_GENESIS_VAULT_ARTIFACT,
    SERIES_OPEN_INTENT_ARTIFACT,
    SERIES_EXIT_INTENT_ARTIFACT,
    ORDER_INTENT_ARTIFACT,
  ]) {
    const uni = a.functions.find((f) => f.name === "unilateral");
    assert.ok(uni, `${a.contractName} unilateral`);
    assert.ok(uni.leaves[0]?.asm.includes("<OPERATOR_EXIT_DELAY>"), `${a.contractName} uses <OPERATOR_EXIT_DELAY>`);
  }

  // Vault and mint emergency/backup paths carry explicit CSV timelocks.
  assert.ok(SERIES_MINT_ARTIFACT.functions.some((f) => f.name === "emergencySweep"));
  assert.ok(SERIES_VAULT_ARTIFACT.functions.some((f) => f.name === "emergencySweep"));
  assert.ok(OPTION_VAULT_ARTIFACT.functions.some((f) => f.name === "unilateral"));
});

test("published contract-manifest.json matches all 8 artifacts and 4 shared Arkade libraries", () => {
  assert.match(CONTRACT_MANIFEST.compiler, /^@arkade-os\/compiler@/);
  assert.equal(CONTRACT_MANIFEST.contracts.length, 8);
  assert.equal(CONTRACT_MANIFEST.libraries.length, 4);

  for (const entry of CONTRACT_MANIFEST.contracts) {
    const artifact = ALL_CONTRACT_ARTIFACTS[entry.name as keyof typeof ALL_CONTRACT_ARTIFACTS];
    assert.ok(artifact, `manifest entry ${entry.name} missing from ALL_CONTRACT_ARTIFACTS`);
    assert.match(entry.sourceSha256, /^[0-9a-f]{64}$/);
    assert.match(entry.artifactSha256, /^[0-9a-f]{64}$/);
    assert.equal(entry.codeHash, artifact.codeHash);
    assert.equal(entry.fingerprint, artifact.fingerprint);
    assert.equal(entry.constructorInputs, artifact.constructorInputs.length);
    assert.deepEqual(
      entry.entrypoints,
      artifact.functions.map((fn) => fn.name),
    );
  }
  for (const lib of CONTRACT_MANIFEST.libraries) {
    assert.match(lib.source, /^ark\/.*\.ark$/);
    assert.match(lib.sha256, /^[0-9a-f]{64}$/);
  }
});
