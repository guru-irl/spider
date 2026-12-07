import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const wrapper = "better-sqlite3";
const selector = "packages/db-core/src/sqlite-native.ts";
const isolatedProbes = new Map([
  // Executes in the remote bootstrap process to check that installation, not Pi's pin.
  ["packages/roam/src/bootstrap-script.ts", "BOOTSTRAP_SCRIPT"],
  // Runs in a fresh Node child to prove that the provisioned native modules work together.
  ["packages/roam/src/provision-remote-script.ts", "nativeScript"],
]);

function* sourceFiles(dir: string): Iterable<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "__tests__") yield* sourceFiles(file);
    else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(file)) yield file;
  }
}

function valueLoads(file: string, text: string): number[] {
  if (!text.includes(wrapper)) return [];
  const violations: number[] = [];
  const isWrapper = (node: ts.Node | undefined) => node && ts.isStringLiteralLike(node) && node.text === wrapper;
  function scan(code: string, startLine: number): void {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      const line = () => startLine + source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      if ((ts.isImportDeclaration(node) && isWrapper(node.moduleSpecifier) && !node.importClause?.isTypeOnly) ||
          (ts.isExportDeclaration(node) && isWrapper(node.moduleSpecifier) && !node.isTypeOnly) ||
          (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
            isWrapper(node.moduleReference.expression) && !node.isTypeOnly) ||
          (ts.isCallExpression(node) && isWrapper(node.arguments[0]) &&
            // Include createRequire aliases. A resolution alone does not load the wrapper.
            !(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "resolve"))) {
        violations.push(line());
      }
      // Generated process scripts can have require aliases too. Exempt the probe
      // text, not other imports in the file that contains it.
      if (ts.isStringLiteralLike(node) && /["'`]better-sqlite3["'`]/.test(node.text)) {
        const parent = ts.isTaggedTemplateExpression(node.parent) ? node.parent.parent : node.parent;
        if (!ts.isVariableDeclaration(parent) || parent.name.getText(source) !== isolatedProbes.get(file)) scan(node.text, line());
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  scan(text, 1);
  return violations;
}

it("routes runtime better-sqlite3 loads through the native selector", () => {
  const forbidden: string[] = [];
  for (const name of readdirSync("packages")) {
    const root = join("packages", name, "src");
    if (!existsSync(root)) continue;
    for (const file of sourceFiles(root)) {
      if (file === selector) continue;
      for (const line of valueLoads(file, readFileSync(file, "utf8"))) forbidden.push(`${file}:${line}`);
    }
  }
  expect(forbidden).toEqual([]);
});
