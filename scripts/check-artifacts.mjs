import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import baseline from "./artifacts.json" with { type: "json" };

const dir = "packages/contracts/artifacts/";
assert.deepEqual(
  readdirSync(dir).sort(),
  Object.keys(baseline.files)
    .filter((filePath) => filePath.startsWith(dir))
    .map((filePath) => filePath.slice(dir.length))
    .sort(),
);

for (const [filePath, expectedCodeHash] of Object.entries(baseline.codeHashes)) {
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(parsed.codeHash, expectedCodeHash, "Frozen contract codeHash changed in " + filePath);
}

for (const [filePath, expectedSha] of Object.entries(baseline.files)) {
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  assert.equal(hash, expectedSha, "Frozen contract output changed in " + filePath);
}
