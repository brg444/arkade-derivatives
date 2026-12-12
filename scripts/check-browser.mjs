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

for (const name of ["contracts", "pricing", "sdk"]) {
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
await import("../packages/pricing/dist/index.js");
await import("../packages/sdk/dist/index.js");
