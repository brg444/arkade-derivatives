import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import baseline from "./artifacts.json" with { type: "json" };

const dir = "packages/contracts/artifacts/";
assert.deepEqual(readdirSync(dir).sort(), Object.keys(baseline)
  .filter(path => path.startsWith(dir)).map(path => path.slice(dir.length)).sort());
for (const [path, expected] of Object.entries(baseline)) {
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
  assert.equal(hash, expected, "Frozen contract output changed in " + path);
}
