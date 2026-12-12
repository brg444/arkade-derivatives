import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compile } from "@arkade-os/compiler";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const arkDir = path.join(pkgRoot, "ark");
const goDir = path.join(pkgRoot, "go");
const artifactsDir = path.join(pkgRoot, "artifacts");
const generatedModule = path.join(pkgRoot, "src", "artifacts.generated.ts");

const ENTRY_CONTRACTS = [
  { entry: "option_intent.ark", outName: "option_intent.artifact.json", constName: "OPTION_INTENT_ARTIFACT" },
  { entry: "option_vault.ark", outName: "option_vault.artifact.json", constName: "OPTION_VAULT_ARTIFACT" },
  { entry: "series_genesis_vault.ark", outName: "series_genesis_vault.artifact.json", constName: "SERIES_GENESIS_VAULT_ARTIFACT" },
  { entry: "series_mint.ark", outName: "series_mint.artifact.json", constName: "SERIES_MINT_ARTIFACT" },
  { entry: "series_vault.ark", outName: "series_vault.artifact.json", constName: "SERIES_VAULT_ARTIFACT" },
  { entry: "series_open_intent.ark", outName: "series_open_intent.artifact.json", constName: "SERIES_OPEN_INTENT_ARTIFACT" },
  { entry: "series_exit_intent.ark", outName: "series_exit_intent.artifact.json", constName: "SERIES_EXIT_INTENT_ARTIFACT" },
  { entry: "primitives/order_intent.ark", outName: "order_intent.artifact.json", constName: "ORDER_INTENT_ARTIFACT" },
];

const checkOnly = process.argv.includes("--check");

function loadAllArkSources(baseDir = arkDir, prefix = "") {
  const files = {};
  for (const name of readdirSync(baseDir).sort()) {
    const full = path.join(baseDir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) {
      Object.assign(files, loadAllArkSources(full, rel));
    } else if (name.endsWith(".ark")) {
      files[rel] = readFileSync(full, "utf8");
    }
  }
  return files;
}

function stripWallClock(artifact) {
  const copy = { ...artifact };
  delete copy.updatedAt;
  return copy;
}

async function compileStrict(entry, files) {
  const res = await compile({ entry, files }, { optimize: true, debug: false });
  const errors = (res.diagnostics ?? []).filter((d) => d.severity === "error");
  const warnings = (res.diagnostics ?? []).filter((d) => d.severity === "warning");
  for (const w of warnings) {
    console.error(`WARN (denied) [${entry}:${w.start?.line ?? "?"}] ${w.code ?? ""}: ${w.message}`);
  }
  if (!res.artifact || errors.length > 0 || warnings.length > 0) {
    for (const e of errors) {
      console.error(`ERROR [${entry}:${e.start?.line ?? "?"}] ${e.code ?? ""}: ${e.message}`);
    }
    process.exit(1);
  }
  return stripWallClock(res.artifact);
}

async function compileAll() {
  const files = loadAllArkSources();
  mkdirSync(artifactsDir, { recursive: true });
  let dirty = false;
  const slimEntries = [];

  for (const { entry, outName, constName } of ENTRY_CONTRACTS) {
    const clean = await compileStrict(entry, files);
    const outPath = path.join(artifactsDir, outName);
    const serialized = `${JSON.stringify(clean, null, 2)}\n`;

    if (checkOnly) {
      const existing = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
      if (existing !== serialized) {
        console.error(`DRIFT: artifacts/${outName} differs from compiled ${entry}`);
        dirty = true;
      } else {
        console.log(`ok ${entry} -> artifacts/${outName} (${clean.codeHash.slice(0, 19)}...)`);
      }
    } else {
      writeFileSync(outPath, serialized);
      console.log(`compiled ${entry} -> artifacts/${outName} (${clean.codeHash.slice(0, 19)}...)`);
    }

    const { formatVersion, contractName, constructorInputs, structs, functions, contracts, codeHash, fingerprint } = clean;
    slimEntries.push({
      constName,
      slim: {
        formatVersion,
        contractName,
        constructorInputs,
        ...(structs ? { structs } : {}),
        functions,
        ...(contracts ? { contracts } : {}),
        codeHash,
        fingerprint,
      },
    });
  }

  // Also compile the Go VM test-only primitives harness to guarantee zero-warning compilation of all 5 libraries.
  const harnessSrcPath = path.join(goDir, "primitives_harness.ark");
  if (!existsSync(harnessSrcPath)) throw new Error("Missing VM primitives harness");
  {
    const harnessFiles = { ...files, "primitives_harness.ark": readFileSync(harnessSrcPath, "utf8") };
    const cleanHarness = await compileStrict("primitives_harness.ark", harnessFiles);
    const harnessOutPath = path.join(goDir, "primitives_harness.artifact.json");
    const serialized = `${JSON.stringify(cleanHarness, null, 2)}\n`;
    if (checkOnly) {
      const existing = existsSync(harnessOutPath) ? readFileSync(harnessOutPath, "utf8") : "";
      if (existing !== serialized) {
        console.error("DRIFT: go/primitives_harness.artifact.json differs from compiled primitives_harness.ark");
        dirty = true;
      } else {
        console.log(`ok primitives_harness.ark -> go/primitives_harness.artifact.json (${cleanHarness.codeHash.slice(0, 19)}...)`);
      }
    } else {
      writeFileSync(harnessOutPath, serialized);
      console.log(`compiled primitives_harness.ark -> go/primitives_harness.artifact.json (${cleanHarness.codeHash.slice(0, 19)}...)`);
    }
  }

  const tsLines = [
    "// Generated by packages/contracts/scripts/compile.mjs via @arkade-os/compiler@0.2.0.",
    "// Do not edit manually; run `pnpm compile:contracts` to regenerate.",
    "",
  ];
  for (const { constName, slim } of slimEntries) {
    tsLines.push(`export const ${constName} = ${JSON.stringify(slim, null, 2)};`);
    tsLines.push("");
  }
  const tsContent = `${tsLines.join("\n")}`;

  if (checkOnly) {
    const existingTs = existsSync(generatedModule) ? readFileSync(generatedModule, "utf8") : "";
    if (existingTs !== tsContent) {
      console.error("DRIFT: src/artifacts.generated.ts differs from compiled contracts");
      dirty = true;
    }
    if (dirty) process.exit(1);
  } else {
    writeFileSync(generatedModule, tsContent);
    console.log("wrote src/artifacts.generated.ts");
  }
}

await compileAll();
