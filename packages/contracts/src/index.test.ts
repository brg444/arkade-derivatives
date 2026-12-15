import { readdirSync, readFileSync } from "node:fs";

import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";

import {
  ALL_CONTRACT_ARTIFACTS,
  CONTRACT_MANIFEST,
  files,
  OPTION_INTENT_ARTIFACT,
  OPTION_VAULT_ARTIFACT,
  ORDER_INTENT_ARTIFACT,
  SERIES_EXIT_INTENT_ARTIFACT,
  SERIES_GENESIS_VAULT_ARTIFACT,
  SERIES_MINT_ARTIFACT,
  SERIES_OPEN_INTENT_ARTIFACT,
  SERIES_VAULT_ARTIFACT,
} from "./index.js";

const libDir = new URL("../lib/", import.meta.url);
const contractsDir = new URL("../contracts/", import.meta.url);
const artifactsDir = new URL("../artifacts/", import.meta.url);

const arkIn = (dir: URL) => readdirSync(dir).filter((file) => file.endsWith(".ark")).sort();

describe("@arkade-os/derivatives-contracts", () => {
  it("exports every lib/*.ark file under its package import path", () => {
    expect(Object.keys(files).sort()).toEqual(
      arkIn(libDir).map((file) => `@arkade-os/derivatives-contracts/lib/${file}`),
    );
  });

  it("compiles a consumer contract importing a library via package path", async () => {
    const entry = "consumer/refund_guard.ark";
    const source = `pragma arkade ^0.2.0;
import "@arkade-os/derivatives-contracts/lib/covenant_guards.ark";

contract RefundGuard(pubkey userPk, ScriptPubKey userScript, int deadline) {
  @allow(unsigned-spend-path, "permissionless refund after deadline")
  @allow(output-value-unchecked, "CovenantGuards.requireRefundTunnel enforces OP_TUNNEL({ value: true, assets: true })")
  function cancel() {
    CovenantGuards.requireRefundTunnel(userScript, deadline);
  }
  function unilateral(signature userSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(userSig, userPk));
  }
}
`;
    const { artifact, diagnostics } = await compile(
      { entry, files: { [entry]: source, ...files } },
      { singleOperatorKey: true, debug: false },
    );
    expect(diagnostics).toEqual([]);
    expect(artifact.contractName).toBe("RefundGuard");
  });

  it.each(arkIn(contractsDir))("%s matches its committed artifact codeHash and functions", async (file) => {
    const entry = `contracts/${file}`;
    const source = readFileSync(new URL(file, contractsDir), "utf8");
    const { artifact, diagnostics } = await compile(
      { entry, files: { [entry]: source, ...files } },
      { singleOperatorKey: true, debug: false },
    );
    expect(diagnostics).toEqual([]);

    const committed = JSON.parse(
      readFileSync(new URL(file.replace(/\.ark$/, ".artifact.json"), artifactsDir), "utf8"),
    );
    expect(artifact.codeHash).toBe(committed.codeHash);
    expect(artifact.functions).toEqual(committed.functions);
    expect(artifact.constructorInputs).toEqual(committed.constructorInputs);
  });

  it("exposes valid hashes and native single-operator leaves for all 8 artifacts", () => {
    const entries = Object.entries(ALL_CONTRACT_ARTIFACTS);
    expect(entries).toHaveLength(8);

    for (const [name, artifact] of entries) {
      expect(artifact.formatVersion).toBe(1);
      expect(artifact.contractName).toBe(name);
      expect(artifact.codeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(artifact.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(artifact.functions.length).toBeGreaterThanOrEqual(2);

      for (const fn of artifact.functions) {
        if ("arkade" in fn && fn.arkade) {
          expect(fn.leaves.some((leaf) => leaf.asm.includes(`<OPERATOR_KEY:${fn.name}>`))).toBe(true);
        }
      }
    }

    for (const artifact of [
      OPTION_INTENT_ARTIFACT,
      SERIES_GENESIS_VAULT_ARTIFACT,
      SERIES_OPEN_INTENT_ARTIFACT,
      SERIES_EXIT_INTENT_ARTIFACT,
      ORDER_INTENT_ARTIFACT,
    ]) {
      const uni = artifact.functions.find((fn) => fn.name === "unilateral");
      expect(uni?.leaves[0]?.asm).toContain("<OPERATOR_EXIT_DELAY>");
    }

    expect(SERIES_MINT_ARTIFACT.functions.some((fn) => fn.name === "emergencySweep")).toBe(true);
    expect(SERIES_VAULT_ARTIFACT.functions.some((fn) => fn.name === "emergencySweep")).toBe(true);
    expect(OPTION_VAULT_ARTIFACT.functions.some((fn) => fn.name === "unilateral")).toBe(true);
  });

  it("keeps contract-manifest.json synchronized with all 8 artifacts and 4 libraries", () => {
    expect(CONTRACT_MANIFEST.compiler).toMatch(/^@arkade-os\/compiler@/);
    expect(CONTRACT_MANIFEST.contracts).toHaveLength(8);
    expect(CONTRACT_MANIFEST.libraries).toHaveLength(4);

    for (const entry of CONTRACT_MANIFEST.contracts) {
      const artifact = ALL_CONTRACT_ARTIFACTS[entry.name as keyof typeof ALL_CONTRACT_ARTIFACTS];
      expect(artifact).toBeDefined();
      expect(entry.source).toMatch(/^contracts\/.*\.ark$/);
      expect(entry.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.codeHash).toBe(artifact.codeHash);
      expect(entry.fingerprint).toBe(artifact.fingerprint);
      expect(entry.constructorInputs).toBe(artifact.constructorInputs.length);
      expect(entry.entrypoints).toEqual(artifact.functions.map((fn) => fn.name));
    }
    for (const lib of CONTRACT_MANIFEST.libraries) {
      expect(lib.source).toMatch(/^lib\/.*\.ark$/);
      expect(lib.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
