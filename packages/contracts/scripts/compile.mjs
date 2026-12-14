import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compile } from "@arkade-os/compiler";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const arkDir = path.join(pkgRoot, "ark");
const goDir = path.join(pkgRoot, "go");
const artifactsDir = path.join(pkgRoot, "artifacts");

const ENTRY_CONTRACTS = [
  "option_intent.ark",
  "option_vault.ark",
  "series_genesis_vault.ark",
  "series_mint.ark",
  "series_vault.ark",
  "series_open_intent.ark",
  "series_exit_intent.ark",
  "primitives/order_intent.ark",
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
    console.error(`WARN (denied) [${w.file ?? entry}:${w.start?.line ?? "?"}] ${w.code ?? ""}: ${w.message}`);
  }
  if (!res.artifact || errors.length > 0 || warnings.length > 0) {
    for (const e of errors) {
      console.error(`ERROR [${e.file ?? entry}:${e.start?.line ?? "?"}] ${e.code ?? ""}: ${e.message}`);
    }
    process.exit(1);
  }
  return stripWallClock(res.artifact);
}

function emit(file, content) {
  if (!checkOnly) {
    writeFileSync(file, content);
  } else if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
    throw new Error("DRIFT: " + path.relative(pkgRoot, file) + " differs from compiler output");
  }
  console.log(checkOnly ? "ok" : "wrote", path.relative(pkgRoot, file));
}

function emitArtifact(dir, name, artifact) {
  emit(path.join(dir, name + ".artifact.json"), JSON.stringify(artifact, null, 2) + "\n");
}

async function compileAll() {
  const files = loadAllArkSources();
  mkdirSync(artifactsDir, { recursive: true });

  for (const entry of ENTRY_CONTRACTS) {
    const name = path.basename(entry, ".ark");
    const clean = await compileStrict(entry, files);
    emitArtifact(artifactsDir, name, clean);
  }

  // Keep the test harness out of the public TypeScript module.
  const harness = "primitives_harness.ark";
  const harnessFiles = { ...files, [harness]: readFileSync(path.join(goDir, harness), "utf8") };
  emitArtifact(goDir, "primitives_harness", await compileStrict(harness, harnessFiles));
}

await compileAll();
