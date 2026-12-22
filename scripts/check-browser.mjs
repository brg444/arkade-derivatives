import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin, registerHooks } from "node:module";
import ts from "typescript";

function checkSource(path) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      specifier = node.arguments[0];
    }
    if (specifier && (!ts.isStringLiteralLike(specifier) ||
        specifier.text.startsWith("node:") || isBuiltin(specifier.text))) {
      const { line } = source.getLineAndCharacterOfPosition(specifier.getStart(source));
      throw Error(path + ":" + (line + 1) + " unsafe browser import " + specifier.getText(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const name of ["contracts", "pricing", "sdk", "options-pool"]) {
  const root = "packages/" + name + "/src/";
  for (const file of readdirSync(root, {recursive: true})) {
    if (/\.[cm]?tsx?$/.test(file) && !file.endsWith(".test.ts")) checkSource(root + file);
  }
}

// Smoke-test the compiled entry points and their eager dependency graph.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isBuiltin(specifier)) throw Error(context.parentURL + " imports " + specifier);
    return nextResolve(specifier, context);
  },
});
globalThis.Buffer = undefined;
globalThis.process = undefined;
const contracts = await import("../packages/contracts/dist/index.js");
const pricing = await import("../packages/pricing/dist/index.js");
const sdk = await import("../packages/sdk/dist/index.js");
const optionsPool = await import("../packages/options-pool/dist/index.js");
if (Object.keys(contracts.files).length !== 4) throw Error("missing browser .ark library files");
if (Object.keys(contracts.ALL_CONTRACT_ARTIFACTS).length !== 8) throw Error("missing browser artifacts");
const terms = { kind: 0, strike1: 100n, strike2: 0n };
const split = pricing.seriesMaturitySplit({ ...terms, price: 200n, qty: 1000n });
if (split.longSats !== 500n || split.shortSats !== 500n) throw Error("invalid browser payoff");
const id = sdk.seriesId({ ...terms, network: "regtest", expiry: 1_806_048_000n });
if (!id) throw Error("missing browser series ID");
if (
  optionsPool.longPayoff({ kind: optionsPool.SeriesKind.Call, strikeCents: 100n, limitCents: 0n }, 200n, 1000n) !== 500n
) {
  throw Error("invalid browser options-pool payoff");
}
