// Extracts TypeScript code blocks from README.md and typechecks them against built SDK types.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const match = readme.match(/```ts\n([\s\S]*?)\n```/);
if (!match) {
  throw new Error("README.md is missing a ```ts example block");
}

const lines = match[1].split("\n");
const imports = lines.filter((line) => line.startsWith("import "));
const body = lines.filter((line) => !line.startsWith("import "));

const harness = `
import type { arkade } from "@arkade-os/sdk";
import type {
  AssetCoin,
  OrderRailSpec,
  SignedSpend,
  WireOrderQuote,
} from "@arkade-os/derivatives-sdk";
${imports.join("\n")}

export async function verifyReadmeSnippet(
  client: arkade.Arkade,
  operatorKey: Uint8Array,
  userPk: Uint8Array,
  userPkHex: string,
  give: OrderRailSpec,
  want: OrderRailSpec,
  deadline: bigint,
  venueUrl: string,
  network: string,
  wire: WireOrderQuote,
  expectedInstrumentId: string,
  orderCoin: AssetCoin,
  takerSpends: SignedSpend[],
  takerReceivePkScript: Uint8Array,
  takerWantAssetInputs: { takerSpendIndex: number; amount: bigint }[],
) {
${body.map((line) => `  ${line}`).join("\n")}
  return { order, plan, arkTx, checkpoints };
}
`;

const dir = mkdtempSync(join(tmpdir(), "arkade-deriv-readme-"));
try {
  const snippetPath = join(dir, "readme-snippet.ts");
  const tsconfigPath = join(dir, "tsconfig.json");
  writeFileSync(snippetPath, harness);
  writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        baseUrl: root,
        paths: {
          "@arkade-os/sdk": [join(root, "node_modules/@arkade-os/sdk")],
          "@arkade-os/derivatives-sdk": [join(root, "packages/sdk/dist/index.d.ts")],
          "@arkade-os/derivatives-sdk/*": [join(root, "packages/sdk/dist/*.d.ts")],
        },
      },
      files: [snippetPath],
    }),
  );
  execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", tsconfigPath], {
    cwd: root,
    stdio: "inherit",
  });
  console.log("ok README.md TypeScript snippet");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
