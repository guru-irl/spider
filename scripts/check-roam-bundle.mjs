import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { builtinModules } from "node:module";
import ts from "typescript";
import { readEmbeddedBoxPiPin } from "./build-id.mjs";
import roamEntries from "./roam-entries.json" with { type: "json" };

const current = Object.keys(roamEntries).map(mode => `${mode}.mjs`).sort();
const previous = ["cli-main.mjs", "cli.mjs", "intercom-helper.mjs", "supervisor.mjs"];
const legacy = ["cli.mjs", "supervisor.mjs"];
const sameEntries = (found, expected) => found.length === expected.length && found.every((name, i) => name === expected[i]);

function checkImports(code, path) {
  // The visitor does not use node.parent and supplies the source file to getText.
  const tree = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (tree.parseDiagnostics.length) throw new Error(`invalid roaming JavaScript: ${path}`);
  const cliMain = basename(path) === "cli-main.mjs";
  // Resolve the TypeScript exports once, not for every node in the bundle.
  const { isStringLiteralLike, isCallExpression, isIdentifier, forEachChild, SyntaxKind } = ts;
  const visit = node => {
    if (isStringLiteralLike(node)) {
      if (cliMain && forbiddenRoamDependency(node.text)) {
        throw new Error(`heavyweight dependency ${node.text} in roaming entry: ${path}`);
      }
      if (node.text.trim() === "A runtime request file is required") {
        throw new Error(`unexpected remote runtime main in roaming entry: ${path}`);
      }
      if (node.text.startsWith("@earendil-works/pi-")) {
        throw new Error(`pi import in roaming entry: ${path}`);
      }
    } else if (isCallExpression(node)) {
      const { expression, arguments: args } = node;
      if (isIdentifier(expression) && /^runPaneEndpointCli(?:\$\d+)?$/.test(expression.text) &&
          args[0] && /\bprocess\s*\.\s*argv\b/.test(args[0].getText(tree))) {
        throw new Error(`unexpected pane endpoint main in roaming entry: ${path}`);
      }
      if ((expression.kind === SyntaxKind.ImportKeyword || isIdentifier(expression) && expression.text === "require") &&
          (args.length !== 1 || !isStringLiteralLike(args[0]))) {
        throw new Error(`pi import cannot be excluded from a nonliteral import in roaming entry: ${path}`);
      }
    }
    forEachChild(node, visit);
  };
  visit(tree);
  if (code.includes("node_modules/@earendil-works/pi-")) throw new Error(`pi import in roaming entry: ${path}`);
  if (cliMain) {
    // Unminified builds retain source paths in their module banners.
    for (const [, module] of code.matchAll(/^\/\/\s*(?:#region\s+)?(\S+)\s*$/gm)) {
      if (/(?:^|\/)packages\/context\/src\/index\.ts$/.test(module) ||
          /(?:^|\/)packages\/memory\/src\/(?!(?:scanner|tags)\.ts$)/.test(module) ||
          /(?:^|\/)node_modules\/fastembed(?:\/|$)/.test(module)) {
        throw new Error(`heavyweight bundled module ${module} in roaming entry: ${path}`);
      }
    }
  }
}

export function forbiddenRoamDependency(id) {
  return /^(?:fastembed|@spider\/(?:context|memory))(?:\/|$)/.test(id) &&
    id !== "@spider/context/conversations/catch-up" && id !== "@spider/memory/tags" && id !== "@spider/memory/scanner";
}

function checkHelper(code, path) {
  if (/better-sqlite3|sqlite-vec|node:sqlite|@earendil-works\/pi-|transcript|terminal/i.test(code)) throw new Error(`forbidden heavyweight path in helper: ${path}`);
  const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
  const tree = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
        (!ts.isStringLiteral(node.moduleSpecifier) || !builtins.has(node.moduleSpecifier.text))) throw new Error(`non-builtin helper import: ${path}`);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      throw new Error(`dynamic helper import: ${path}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}

export function assertRoamBundle(root, options = {}) {
  const directory = join(root, "dist/roam");
  const found = lstatSync(directory).isDirectory() ? readdirSync(directory).sort() : [];
  const entries = sameEntries(found, current) ? current : sameEntries(found, previous) ? previous : !options.requireHelper && sameEntries(found, legacy) ? legacy : null;
  if (!entries) throw new Error("roaming entries missing or unexpected runtime chunk");
  for (const entry of entries) {
    const path = join(directory, entry);
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || !info.size) throw new Error(`invalid roaming entry: ${path}`);
    const code = readFileSync(path, "utf8");
    if (!code.startsWith("#!/usr/bin/env node\n")) throw new Error(`invalid roaming entry: ${path}`);
    checkImports(code, path);
    if (entry === "cli-main.mjs" && options.requireHelper) {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const pin = readEmbeddedBoxPiPin(code);
      if (pin === null || pin !== manifest.devDependencies?.["@earendil-works/pi-coding-agent"]) {
        throw new Error(`Roam bundle pi pin must match the exact manifest pin: ${path}`);
      }
    }
    if (entry === "intercom-helper.mjs") checkHelper(code, path);
    if (entry === "cli.mjs" && entries !== legacy && (!code.includes('import("./intercom-helper.mjs")') || !code.includes('import("./cli-main.mjs")') ||
        (entries === current) !== code.includes('import("./agent-main.mjs")') || /better-sqlite3|sqlite-vec/i.test(code))) {
      throw new Error(`invalid roaming helper dispatcher: ${path}`);
    }
  }
}
