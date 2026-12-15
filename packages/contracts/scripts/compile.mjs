import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compile } from "@arkade-os/sdk/compiler";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const libDir = path.join(pkgRoot, "lib");
const contractsDir = path.join(pkgRoot, "contracts");
const artifactsDir = path.join(pkgRoot, "artifacts");
const manifestPath = path.join(pkgRoot, "contract-manifest.json");
const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const pkgName = pkgJson.name;
const compilerVersion = pkgJson.devDependencies?.["@arkade-os/compiler"] ?? "unknown";

const checkOnly = process.argv.includes("--check");

function readArkDir(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ark"))
    .sort()
    .map((name) => ({ name, source: readFileSync(path.join(dir, name), "utf8") }));
}

function stripWallClock(artifact) {
  const copy = { ...artifact };
  delete copy.updatedAt;
  return copy;
}

async function compileStrict(entry, files) {
  const res = await compile({ entry, files }, { singleOperatorKey: true, debug: false });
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
  const libEntries = readArkDir(libDir);
  const contractEntries = readArkDir(contractsDir);
  const libFiles = Object.fromEntries(
    libEntries.map(({ name, source }) => [`${pkgName}/lib/${name}`, source]),
  );

  mkdirSync(artifactsDir, { recursive: true });

  const contracts = [];
  for (const { name: fileName, source } of contractEntries) {
    const baseName = path.basename(fileName, ".ark");
    const entry = `contracts/${fileName}`;
    const clean = await compileStrict(entry, { ...libFiles, [entry]: source });
    const artifactJson = emitArtifact(artifactsDir, baseName, clean);
    contracts.push({
      name: clean.contractName,
      source: entry,
      sourceSha256: sha256(source),
      artifact: `artifacts/${baseName}.artifact.json`,
      artifactSha256: sha256(artifactJson),
      codeHash: clean.codeHash,
      fingerprint: clean.fingerprint,
      constructorInputs: clean.constructorInputs.length,
      entrypoints: clean.functions.map((fn) => fn.name),
    });
  }

  const libraries = libEntries.map(({ name, source }) => ({
    source: `lib/${name}`,
    sha256: sha256(source),
  }));

  const manifest = {
    compiler: `@arkade-os/compiler@${compilerVersion}`,
    contracts,
    libraries,
  };
  emit(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}

await compileAll();
