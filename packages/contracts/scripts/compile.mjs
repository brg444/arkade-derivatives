import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compile } from "@arkade-os/compiler";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const arkDir = path.join(pkgRoot, "ark");
const artifactsDir = path.join(pkgRoot, "artifacts");
const manifestPath = path.join(pkgRoot, "contract-manifest.json");
const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const compilerVersion = pkgJson.devDependencies?.["@arkade-os/compiler"] ?? "unknown";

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

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function emitArtifact(dir, name, artifact) {
  const serialized = JSON.stringify(artifact, null, 2) + "\n";
  emit(path.join(dir, name + ".artifact.json"), serialized);
  return serialized;
}

async function compileAll() {
  const files = loadAllArkSources();
  mkdirSync(artifactsDir, { recursive: true });

  const entrySet = new Set(ENTRY_CONTRACTS);
  const contracts = [];
  for (const entry of ENTRY_CONTRACTS) {
    const name = path.basename(entry, ".ark");
    const clean = await compileStrict(entry, files);
    const artifactJson = emitArtifact(artifactsDir, name, clean);
    contracts.push({
      name: clean.contractName,
      source: `ark/${entry}`,
      sourceSha256: sha256(files[entry]),
      artifact: `artifacts/${name}.artifact.json`,
      artifactSha256: sha256(artifactJson),
      codeHash: clean.codeHash,
      fingerprint: clean.fingerprint,
      constructorInputs: clean.constructorInputs.length,
      entrypoints: clean.functions.map((fn) => fn.name),
    });
  }

  const libraries = Object.keys(files)
    .filter((rel) => !entrySet.has(rel))
    .sort()
    .map((rel) => ({
      source: `ark/${rel}`,
      sha256: sha256(files[rel]),
    }));

  const manifest = {
    compiler: `@arkade-os/compiler@${compilerVersion}`,
    note: "SHA-256 hashes establish file identity only; they do not constitute a security audit or production readiness.",
    contracts,
    libraries,
  };
  emit(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}

await compileAll();
