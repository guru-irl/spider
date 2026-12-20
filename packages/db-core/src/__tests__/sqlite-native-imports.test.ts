import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it, onTestFinished } from "vitest";
import { collectOffline } from "../../../roam/src/ledger-upgrade-inventory";
import { openDb } from "../db";
import { migrate } from "../migrate";

const wrapper = "better-sqlite3";
const selector = "packages/db-core/src/sqlite-native.ts";
const isolatedProbes = new Map([
  // Executes in the remote bootstrap process to check that installation, not Pi's pin.
  ["packages/roam/src/bootstrap-script.ts", "BOOTSTRAP_SCRIPT"],
  // Runs in a fresh Node child to prove that the provisioned native modules work together.
  ["packages/roam/src/provision-remote-script.ts", "nativeScript"],
  // Runs in a fresh child to check the staged installation, not the current process's pin.
  ["packages/roam/src/preflight-launch.ts", "nativeProbe"],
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

it("refuses inventory snapshots when the native selection is refused", () => {
  const parent = join(process.cwd(), ".spider", "scratch");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "sqlite-inventory-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const globalRoot = join(root, "global"), scratchRoot = join(root, "evidence");
  mkdirSync(globalRoot); mkdirSync(scratchRoot);
  const machine = "11111111-1111-4111-8111-111111111111";
  const db = openDb(join(globalRoot, "spider.db"));
  try { migrate(db, "global", { machineId: machine, globalRoot }); }
  finally { db.close(); }
  const source = { version: 1 as const, machine, globalRoot, projects: [], repos: [], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot };
  expect(collectOffline(source, options).catalog?.tables.projects?.rows).toEqual([]);

  const key = Symbol.for("spider.sqlite-native-pin.v1");
  const host: typeof process & { [key]?: unknown } = process;
  const previous = Object.getOwnPropertyDescriptor(host, key);
  onTestFinished(() => { if (previous) Object.defineProperty(host, key, previous); else delete host[key]; });
  host[key] = { kind: "refused", reason: "SQLite verification refused" };
  const refused = collectOffline(source, options);
  expect(refused.catalog).toBeNull();
  expect(refused.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "catalog-unavailable", detail: "SQLite verification refused" }),
  ]));
});

it("exempts only the isolated staged-native probe, not other loads", () => {
  const code = "const nativeProbe = String.raw`require('better-sqlite3')`;\nrequire('better-sqlite3');";
  expect(valueLoads("packages/roam/src/preflight-launch.ts", code)).toEqual([2]);
  expect(valueLoads("packages/roam/src/other.ts", code)).toEqual([1, 2]);
  expect(valueLoads("packages/roam/src/preflight-launch.ts", code.replace("nativeProbe", "anotherProbe"))).toEqual([1, 2]);
});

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
