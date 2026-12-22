import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    {
      // Matches `arkade init --kind lib`: `import source from "../lib/x.ark"` yields the file text.
      name: "ark-text",
      enforce: "pre",
      load(id) {
        if (id.endsWith(".ark")) {
          return `export default ${JSON.stringify(readFileSync(id, "utf8"))}`;
        }
      },
    },
  ],
  test: {
    testTimeout: 15_000,
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/options-pool/test/**/*.test.ts",
      "test/vm/**/*.test.ts",
      "examples/**/*.test.mjs",
    ],
    exclude: [
      "**/node_modules/**",
      "packages/options-pool/test/e2e/**",
    ],
  },
});
