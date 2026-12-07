import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runInNewContext, constants as vmConstants } from "node:vm";
import { isNativeError } from "node:util/types";
import ts from "typescript";
import { accessSync, closeSync, constants as fsConstants, copyFileSync, fstatSync, lstatSync, openSync, writeSync, mkdirSync, mkdtempSync, readSync, readdirSync, writeFileSync, readFileSync, realpathSync, statSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, resolve, join, relative, isAbsolute, sep } from "node:path";

import { boxPublication, publishFile } from "./fixtures/box-reload";
import { stageSqliteDependencies } from "../../../db-core/src/__tests__/fixtures/sqlite-test-package";

const require = createRequire(import.meta.url);
const { extensionShim } = require("../../../../scripts/extension-shim.mjs");

const emptyMaps = "01000-02000 r--p 00000000 00:00 0 [heap]\n";

function fixture(options: { dev?: boolean; missing?: boolean; compileThrows?: boolean; compileError?: Error; importThrows?: boolean; importRejects?: boolean; factoryThrows?: boolean; warnings?: unknown[][]; nativeError?: unknown; nativeImport?: (url: string) => Promise<unknown>; bundle?: string; maps?: string | Error; macReport?: () => { sharedObjects: unknown };
  logRoot?: string; shim?: string; cache?: NodeJS.Require["cache"]; activated?: () => void } = {}) {
  const forwarded: { receiver: unknown; args: unknown[] }[] = [];
  const original = function(this: unknown, ...args: unknown[]) { forwarded.push({ receiver: this, args }); };
  const warnings: string[] = [];
  const process = { emitWarning: original, platform: options.macReport ? "darwin" : "linux", arch: globalThis.process.arch,
    getuid: () => globalThis.process.getuid!(), env: { SPIDER_GLOBAL_ROOT: options.logRoot }, versions: globalThis.process.versions, stderr: { write: (line: string) => warnings.push(line) },
    report: { excludeNetwork: false, getReport: options.macReport } };
  const notices: string[] = [];
  const startContext = { hasUI: true, ui: { notify: (text: string) => notices.push(text) } };
  const startHooks: Array<(event: { reason: string }, ctx: typeof startContext) => void> = [];
  const pi = { on(event: string, fn: typeof startHooks[number]) { if (event === "session_start") startHooks.push(fn); } };
  let wrapped = false;
  let deferredRestored = false;
  let received: unknown;
  const namespace = { default: (_pi: unknown, ports: unknown) => { received = ports; options.activated?.(); if (options.factoryThrows) throw new Error("factory failed"); return "native"; } };
  const warn = () => {
    wrapped = process.emitWarning !== original;
    for (const args of options.warnings ?? []) process.emitWarning.apply(process, args);
  };
  const source = ts.transpile(extensionShim(options.bundle ?? "data:text/javascript,export default () => 'fallback'", options.dev), { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 })
    .replace(/^import .*;$/gm, "")
    .replace('const process = createRequire(import.meta.url)("node:process");', "")
    .replaceAll("import.meta.url", "shimUrl")
    .replace("export default async function spider", "async function spider");
  const context = {
    process, pi, URL, Buffer, mkdirSync, openSync, fstatSync, closeSync, writeSync, readSync, readdirSync, createHash, isNativeError, fileURLToPath, resolve, pathToFileURL: (path: string) => isAbsolute(path) ? pathToFileURL(path) : new URL(path),
    shimUrl: options.shim && pathToFileURL(options.shim).href,
    setEnvironmentData() {},
    piHost: { getAgentDir: () => dirname(dirname(options.shim!)), ...(options.shim && { VERSION: "1.6.0" }), AssistantMessageComponent: class AssistantMessageComponent {}, ToolExecutionComponent: class ToolExecutionComponent {}, copyToClipboard: async (_text: string) => {} },
    piTui: { Markdown: class Markdown {}, Spacer: class Spacer {} },
    statSync: options.bundle && isAbsolute(options.bundle) ? statSync : () => ({ mtimeNs: 1n, size: 2n }),
    accessSync, fsConstants, lstatSync, createRequire: (filename: string) => {
      const localRequire = createRequire(filename);
      if (options.cache) localRequire.cache = options.cache;
      return localRequire;
    }, realpathSync, basename, dirname, join, relative, isAbsolute, sep, TextDecoder,
    readFileSync: (path: string | number, encoding?: BufferEncoding) => {
      if (path !== "/proc/self/maps") return encoding ? readFileSync(path, encoding) : readFileSync(path);
      if (options.maps instanceof Error) throw options.maps;
      return Buffer.from(options.maps ?? emptyMaps);
    },
    constants: options.missing ? undefined : { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol("loader") },
    runInThisContext: () => {
      warn();
      if (options.compileThrows) throw options.compileError ?? new Error("compile failed");
      return (url: string) => {
        warn();
        if (options.importThrows) throw options.nativeError ?? Object.assign(new Error("import failed"), { code: "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING" });
        if (options.nativeImport) return options.nativeImport(url);
        return Promise.resolve().then(() => {
          deferredRestored = process.emitWarning === original;
          if (options.importRejects) throw options.nativeError ?? Object.assign(new Error("import rejected"), { code: "ERR_MODULE_NOT_FOUND" });
          return namespace;
        });
      };
    },
  };
  runInNewContext(source + "\nglobalThis.load = () => spider(pi);", context, { importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  return { context: context as typeof context & { load: () => Promise<string> }, original, forwarded, warnings, notices, start: () => { for (const hook of startHooks) hook({ reason: "startup" }, startContext); }, isWrapped: () => wrapped, isDeferredRestored: () => deferredRestored, received: () => received };
}

it("drops only matching ExperimentalWarnings and forwards all other arguments and receivers", async () => {
  const error = Object.assign(new Error("vm dynamic import loader is experimental"), { name: "ExperimentalWarning" });
  const forwarded = [
    ["other experimental feature", "ExperimentalWarning", "OTHER"],
    ["USE_MAIN_CONTEXT_DEFAULT_LOADER", "Warning", "CODE", () => {}],
    ["ordinary warning", { type: "CustomWarning", code: "KEEP" }],
    [new Error("USE_MAIN_CONTEXT_DEFAULT_LOADER")],
    ["ordinary warning"],
    ["USE_MAIN_CONTEXT_DEFAULT_LOADER", { code: "KEEP" }],
  ];
  const f = fixture({ warnings: [
    ["vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is experimental", "ExperimentalWarning"],
    ["vm dynamic import loader is experimental", { type: "ExperimentalWarning" }],
    [error],
    ...forwarded,
  ] });
  expect(await f.context.load()).toBe("native");
  expect(f.forwarded.map(entry => entry.args)).toEqual([...forwarded, ...forwarded]);
  expect(f.forwarded.every(entry => entry.receiver === f.context.process)).toBe(true);
  expect(f.isWrapped()).toBe(true);
  expect(f.context.process.emitWarning).toBe(f.original);
  expect(f.isDeferredRestored()).toBe(true);
});

it("passes pi's renderer and spacing classes and clipboard into the native bundle", async () => {
  const f = fixture();
  await f.context.load();
  expect(f.received()).toEqual({ copyButtons: { host: {
    AssistantMessageComponent: f.context.piHost.AssistantMessageComponent,
    ToolExecutionComponent: f.context.piHost.ToolExecutionComponent,
    Markdown: f.context.piTui.Markdown,
    Spacer: f.context.piTui.Spacer,
  }, copy: f.context.piHost.copyToClipboard } });
});

it("forwards the active host exports for the transcript even without copy buttons", async () => {
  const f = fixture();
  const host = { CustomEditor: class CustomEditor {}, InteractiveMode: class InteractiveMode {}, UserMessageComponent: class UserMessageComponent {},
    AssistantMessageComponent: f.context.piHost.AssistantMessageComponent,
    CustomMessageComponent: class CustomMessageComponent {}, ToolExecutionComponent: f.context.piHost.ToolExecutionComponent,
    CompactionSummaryMessageComponent: class CompactionSummaryMessageComponent {},
    BranchSummaryMessageComponent: class BranchSummaryMessageComponent {},
    SkillInvocationMessageComponent: class SkillInvocationMessageComponent {} };
  const tui = { Box: class Box {}, Text: class Text {}, Markdown: f.context.piTui.Markdown,
    Spacer: f.context.piTui.Spacer, TruncatedText: class TruncatedText {} };
  Object.assign(f.context.piHost, host, { copyToClipboard: undefined });
  Object.assign(f.context.piTui, tui);
  expect(await f.context.load()).toBe("native");
  expect(f.received()).toEqual({ inputBand: { ...host, ...tui } });
});

it.each(["1.2.0", "1.2.1"])("passes running pi version %s into the native bundle", async version => {
  const f = fixture();
  (f.context.piHost as { VERSION?: unknown }).VERSION = version;
  await f.context.load();
  expect(f.received()).toMatchObject({ piVersion: version });
});

it("passes the host version even when copy buttons are unavailable", async () => {
  const f = fixture();
  (f.context.piHost as { VERSION?: unknown }).VERSION = "1.2.0";
  (f.context.piHost as { copyToClipboard?: unknown }).copyToClipboard = undefined;
  await f.context.load();
  expect(f.received()).toEqual({ piVersion: "1.2.0" });
});

it.each([undefined, null, 12])("omits an unavailable or non-string host version", async version => {
  const f = fixture();
  (f.context.piHost as { VERSION?: unknown }).VERSION = version;
  await f.context.load();
  expect(f.received()).not.toHaveProperty("piVersion");
});

it.each(["assistant renderer", "Markdown renderer", "tool renderer", "spacer", "clipboard"] as const)("still loads spider if pi does not expose the %s", async missing => {
  const f = fixture();
  if (missing === "assistant renderer") (f.context.piHost as { AssistantMessageComponent?: unknown }).AssistantMessageComponent = undefined;
  if (missing === "Markdown renderer") (f.context.piTui as { Markdown?: unknown }).Markdown = undefined;
  if (missing === "tool renderer") (f.context.piHost as { ToolExecutionComponent?: unknown }).ToolExecutionComponent = undefined;
  if (missing === "spacer") (f.context.piTui as { Spacer?: unknown }).Spacer = undefined;
  if (missing === "clipboard") (f.context.piHost as { copyToClipboard?: unknown }).copyToClipboard = undefined;
  expect(await f.context.load()).toBe("native");
  expect(f.received()).toEqual({});
});

it.each([
  ["missing constant", { missing: true }],
  ["compile throws", { compileThrows: true }],
  ["native call throws", { importThrows: true }],
  ["native promise rejects", { importRejects: true }],
] as const)("loads the plain import fallback when %s", async (_name, options) => {
  const f = fixture(options);
  expect(await f.context.load()).toBe("fallback");
  expect(f.context.process.emitWarning).toBe(f.original);
});

it("does not retry an extension factory failure via the fallback", async () => {
  const f = fixture({ factoryThrows: true });
  await expect(f.context.load()).rejects.toThrow("factory failed");
  expect(f.context.process.emitWarning).toBe(f.original);
});

it.each([false, true])("escapes a quoted path with U+2028 in the generated shim (dev=%s)", async dev => {
  const path = 'file:///fixture/a"b\u2028c.mjs';
  let observed = "";
  // The real generated code is parsed and executed, rather than testing a source substring.
  const f = fixture({ dev, bundle: path, nativeImport: async url => { observed = new URL(url).pathname; return { default: () => "ok" }; } });
  expect(ts.transpileModule(extensionShim(path, dev), { reportDiagnostics: true }).diagnostics).toEqual([]);
  expect(await f.context.load()).toBe("ok");
  expect(decodeURIComponent(observed)).toBe('/fixture/a"b\u2028c.mjs');
});

const loaderCodes = [
  "ERR_MODULE_NOT_FOUND", "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
  "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG", "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_UNKNOWN_FILE_EXTENSION", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_UNSUPPORTED_DIR_IMPORT",
];
it.each(loaderCodes)("falls back only for the loader/resolution code %s", async code => {
  const f = fixture({ importRejects: true, nativeError: Object.assign(new Error("loader failed"), { code }) });
  expect(await f.context.load()).toBe("fallback");
});
it.each(["synchronous", "rejected"])("rethrows the original %s non-loader error without fallback", async mode => {
  const original = Object.assign(new Error("bundle initialization failed"), { code: "EACCES" });
  const f = fixture({ importThrows: mode === "synchronous", importRejects: mode === "rejected", nativeError: original });
  await expect(f.context.load()).rejects.toBe(original);
  expect(f.context.process.emitWarning).toBe(f.original);
});
it("does not retry errors without a code or primitive throws", async () => {
  for (const original of [new SyntaxError("bad bundle"), "bundle threw a string"]) {
    const f = fixture({ importRejects: true, nativeError: original });
    await expect(f.context.load()).rejects.toBe(original);
  }
});
it("names both the native loader and fallback failures in the visible message and retains both errors", async () => {
  const original = Object.assign(new Error("native resolution failed"), { code: "ERR_MODULE_NOT_FOUND" });
  const f = fixture({ importRejects: true, nativeError: original,
    bundle: "data:text/javascript,throw new Error('fallback failed');" });
  const error = await f.context.load().catch(error => error);
  expect(error.message).toBe("native resolution failed (fallback import also failed: fallback failed)");
  expect(error.errors[0]).toBe(original);
  expect(error.errors[1]).toMatchObject({ message: "fallback failed" });
});

it("names both compilation and fallback failures when native loading is unsupported", async () => {
  const original = new Error("compile unsupported");
  const f = fixture({ compileThrows: true, compileError: original,
    bundle: "data:text/javascript,throw new Error('compile fallback failed');" });
  const error = await f.context.load().catch(error => error);
  expect(error.message).toBe("compile unsupported (fallback import also failed: compile fallback failed)");
  expect(error.errors[0]).toBe(original);
  expect(error.errors[1]).toMatchObject({ message: "compile fallback failed" });
});

const globals = globalThis as typeof globalThis & { __shimThrowCount?: number; __shimOriginalError?: Error };
afterEach(() => { delete globals.__shimThrowCount; delete globals.__shimOriginalError; });
it("runs a throwing bundle's real top-level code exactly once and keeps its original error", async () => {
  const base = resolve(".spider/scratch/build-id");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "throwing-bundle-"));
  const file = join(dir, "bundle.mjs");
  writeFileSync(file, `
    globalThis.__shimThrowCount = (globalThis.__shimThrowCount || 0) + 1;
    throw (globalThis.__shimOriginalError = new Error('top-level failure'));
    export default () => 'must not run';
  `);
  try {
    const f = fixture({ bundle: pathToFileURL(file).href, nativeImport: url => import(/* @vite-ignore */ url) });
    let thrown: unknown;
    try { await f.context.load(); } catch (error) { thrown = error; }
    expect(globals.__shimThrowCount).toBe(1);
    expect(thrown).toBe(globals.__shimOriginalError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function addonFixture() {
  const base = resolve(".spider/scratch/build-id");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "sqlite addon-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, "node_modules", "better-sqlite3");
  const bindings = join(dir, "node_modules", "bindings");
  const bundle = join(dir, "bundle.mjs");
  const effects = join(dir, "effects");
  // Exercise module evaluation separately from extension activation.
  writeFileSync(bundle, `import { appendFileSync } from "node:fs";
const mark = value => appendFileSync(${JSON.stringify(effects)}, value + "\\n");
mark("module");
export default () => mark("factory");
`);
  mkdirSync(join(pkg, "lib"), { recursive: true });
  mkdirSync(bindings, { recursive: true });
  const manifest = (version = "12.11.1") => writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "better-sqlite3", version, main: "lib/index.js" }));
  manifest();
  writeFileSync(join(bindings, "package.json"), JSON.stringify({ name: "bindings", version: "1.5.0", main: "bindings.js" }));
  for (const file of [join(pkg, "lib/index.js"), join(pkg, "lib/database.js"), join(bindings, "bindings.js")]) {
    writeFileSync(file, `throw new Error("Resolution must not execute a dependency");`);
  }
  return {
    bundle, manifest, logRoot: dir,
    replaceAddon(path: string) {
      writeFileSync(path + ".new", "Replacement addon that also cannot load.");
      renameSync(path + ".new", path);
    },
    effects: () => {
      try { return readFileSync(effects, "utf8").trim().split("\n"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return []; }
    },
    addon(slot = "build/Release") {
      const path = join(pkg, slot, "better_sqlite3.node");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "This file can be resolved, not loaded.");
      return realpathSync(path);
    },
  };
}

function mapsRow(path: string, details: { range?: string; device?: string; inode?: bigint } = {}) {
  const { dev, ino } = statSync(path, { bigint: true });
  // Encode host stat values in Linux maps format, including the high minor bits.
  const major = (dev / 0x100n) % 0x1000n + (dev / 0x100000000000n) * 0x1000n;
  const minor = dev % 0x100n + ((dev / 0x100000n) % 0x1000000n) * 0x100n;
  const pair = [major, minor].map(n => n.toString(16)).join(":");
  return `${details.range ?? "01000-02000"} r-xp 00000000 ${details.device ?? pair} ${details.inode ?? ino} ${path}\n`;
}

it("keeps exactly one stable bundle line for the release watcher", () => {
  const bundle = "/release/extension.js";
  expect(extensionShim(bundle).split("\n").filter((line: string) => line.startsWith("  const bundle = ")))
    .toEqual(['  const bundle = "/release/extension.js";']);
});

it("loads on Linux with a verified empty inventory even without package metadata", async () => {
  const f = fixture({ maps: emptyMaps });
  expect(await f.context.load()).toBe("native");
});

it.each(["build/Release", `lib/binding/node-v${process.versions.modules}-linux-${process.arch}`])(
  "reuses a matching Linux image with repeated segments in %s", async slot => {
    const candidate = addonFixture();
    const path = candidate.addon(slot);
    const f = fixture({ bundle: candidate.bundle, maps: mapsRow(path) + mapsRow(path, { range: "02000-03000" }), missing: true });
    await f.context.load();
    expect(candidate.effects()).toEqual(["module", "factory"]);
  },
);

it.each(["deleted inode", "wrong device", "multiple images", "malformed row", "empty read", "failed read", "missing addon", "ambiguous slots"].flatMap(scenario =>
  ["native", "fallback"].map(mode => [scenario, mode] as const)))(
  "refuses Linux candidate evaluation on %s with the %s loader", async (scenario, mode) => {
    const candidate = addonFixture();
    const path = candidate.addon();
    let maps: string | Error = mapsRow(path);
    switch (scenario) {
      case "deleted inode": maps = mapsRow(path, { inode: statSync(path, { bigint: true }).ino + 1n }).trimEnd() + " (deleted)\n"; break;
      case "wrong device": maps = mapsRow(path, { device: "fff:ffffff" }); break;
      case "multiple images": maps += mapsRow(candidate.addon("build/Debug"), { range: "02000-03000" }); break;
      case "malformed row": maps = "01000-02000 r-xp 00000000 not-a-device 1 " + path + "\n"; break;
      case "empty read": maps = ""; break;
      case "failed read": maps = new Error("maps unavailable"); break;
      case "missing addon": rmSync(path); break;
      case "ambiguous slots": candidate.addon("build/Debug"); break;
    }
    const f = fixture({ bundle: candidate.bundle, maps, missing: mode === "fallback", nativeImport: url => import(/* @vite-ignore */ url) });
    await f.context.load();
    expect(candidate.effects()).toEqual([]);
  },
);

function cachedAddon(path: string): NodeJS.Module {
  return { id: path, filename: path, path: dirname(path), loaded: true, exports: {}, children: [], paths: [],
    parent: null, require: createRequire(path), isPreloading: false };
}

it.each(["same path and version", "changed path", "changed version", "missing cache proof", "changed before baseline"])(
  "reports macOS SQLite identity without refusing: %s", async scenario => {
    const candidate = addonFixture();
    const path = candidate.addon();
    let mapped: string[] = [];
    const cache: NodeJS.Require["cache"] = {};
    const f = fixture({ bundle: candidate.bundle, logRoot: candidate.logRoot, macReport: () => ({ sharedObjects: mapped }), cache,
      nativeImport: url => import(/* @vite-ignore */ url) });
    await f.context.load();
    expect(candidate.effects()).toEqual(["module", "factory"]);
    expect(f.warnings).toEqual([]);
    if (scenario === "changed before baseline") candidate.replaceAddon(path);
    mapped = [path];
    cache[path] = cachedAddon(path);
    f.start();

    switch (scenario) {
      case "same path and version": {
        const before = statSync(path, { bigint: true }).ino;
        candidate.replaceAddon(path);
        expect(statSync(path, { bigint: true }).ino).not.toBe(before);
        break;
      }
      case "changed path":
        rmSync(path);
        candidate.addon("build/Debug");
        break;
      case "changed version": candidate.manifest("12.12.0"); break;
      case "missing cache proof": delete cache[path]; break;
    }
    await f.context.load();
    expect(candidate.effects()).toEqual(["module", "factory", "factory"]);
    expect(f.warnings).toEqual([]);
    const log = join(candidate.logRoot, "logs", "sqlite-guard.log");
    if (scenario === "same path and version") expect(() => readFileSync(log)).toThrow(/ENOENT/);
    else expect(readFileSync(log, "utf8")).toContain("macOS SQLite guard would refuse");
  },
);

it.each(["legacy mapping", "unreadable inventory"])("reports macOS %s without refusing", async scenario => {
  const candidate = addonFixture();
  const path = candidate.addon();
  const f = fixture({ bundle: candidate.bundle, logRoot: candidate.logRoot,
    macReport: () => {
      if (scenario === "unreadable inventory") throw new Error("report unavailable");
      return { sharedObjects: [path] };
    },
    cache: { [path]: cachedAddon(path) }, nativeImport: url => import(/* @vite-ignore */ url) });
  await f.context.load();
  f.start();
  expect(f.warnings).toEqual([]);
  expect(f.notices).toEqual([]);
  expect(readFileSync(join(candidate.logRoot, "logs", "sqlite-guard.log"), "utf8")).toContain("macOS SQLite guard would refuse");
  expect(candidate.effects()).toEqual(["module", "factory"]);
});

it("records a macOS image mapped by the factory before session start", async () => {
  const candidate = addonFixture();
  const path = candidate.addon();
  const mapped: string[] = [];
  const cache: NodeJS.Require["cache"] = {};
  const f = fixture({ bundle: candidate.bundle, logRoot: candidate.logRoot, macReport: () => ({ sharedObjects: mapped }), cache,
    activated: () => { mapped[0] = path; cache[path] = cachedAddon(path); } });
  await f.context.load();
  await f.context.load();
  expect(f.warnings).toEqual([]);
  expect(f.received()).toHaveProperty("copyButtons");
  delete cache[path];
  await f.context.load();
  expect(f.warnings).toEqual([]);
  expect(readFileSync(join(candidate.logRoot, "logs", "sqlite-guard.log"), "utf8")).toContain("macOS SQLite guard would refuse");
});

it.each(["success", "throw"])("excludes network details during the macOS report and restores the setting after %s", async outcome => {
  const candidate = addonFixture();
  const observed: boolean[] = [];
  const f = fixture({ logRoot: candidate.logRoot, macReport: () => {
    observed.push(f.context.process.report.excludeNetwork);
    if (outcome === "throw") throw new Error("report unavailable");
    return { sharedObjects: [] };
  } });
  expect(await f.context.load()).toBe("native");
  expect(observed).toEqual([true]);
  expect(f.context.process.report.excludeNetwork).toBe(false);
});

it.each(["full log", "unwritable log"])("continues macOS activation silently with a %s", async scenario => {
  const candidate = addonFixture();
  const log = join(candidate.logRoot, "logs", "sqlite-guard.log");
  const full = Buffer.alloc(64 * 1024, 0x61);
  if (scenario === "full log") {
    mkdirSync(dirname(log));
    writeFileSync(log, full);
  } else mkdirSync(log, { recursive: true });
  const f = fixture({ logRoot: candidate.logRoot, macReport: () => { throw new Error("report unavailable"); } });
  expect(await f.context.load()).toBe("native");
  expect(f.warnings).toEqual([]);
  if (scenario === "full log") expect(readFileSync(log)).toEqual(full);
});

it("keeps the maps fixture input out of every production shim", () => {
  const path = "/release/extension.js";
  for (const source of [extensionShim(undefined), extensionShim(path), extensionShim(path, true),
    readFileSync(resolve("scripts/package-extension.ts"), "utf8")]) {
    expect(source).not.toMatch(/SPIDER_TEST_SQLITE_MAPS|\btestMaps\b/);
  }
  expect(extensionShim(path, false, { testSqliteMaps: true })).toContain("SPIDER_TEST_SQLITE_MAPS");
});

const initial = "SPIDER_BUILD_ID=aaaaaaa@2026-01-01T00:00:00.000Z v0.1.0\n";
const next = "SPIDER_BUILD_ID=bbbbbbb@2026-01-02T00:00:00.000Z v0.1.0\n";

it.each(["legacy mapped inode", "stale ready stamp", "split pointer"].flatMap(scenario =>
  ["native", "fallback"].map(route => [scenario, route] as const)))(
  "refuses first box admission on %s before the %s route", async (scenario, route) => {
    const candidate = addonFixture();
    const box = boxPublication(candidate.logRoot);
    box.install("a", `// ${initial}`, readFileSync(candidate.bundle, "utf8"));
    const addon = stageSqliteDependencies(dirname(dirname(box.release("a"))));
    box.activate("a");
    if (scenario === "stale ready stamp") publishFile(box.ready("a"), next);
    if (scenario === "split pointer") box.writePointer("b");
    const f = fixture({ bundle: box.bundle("a"), shim: box.shim, logRoot: box.globalRoot,
      maps: scenario === "legacy mapped inode" ? mapsRow(addon) : emptyMaps, missing: route === "fallback",
      nativeImport: url => import(/* @vite-ignore */ url) });
    expect(await f.context.load()).toBeUndefined();
    f.start();
    expect(f.notices).toHaveLength(1);
    expect(candidate.effects()).toEqual([]);
  },
);

const runChild = promisify(execFile);
describe.skipIf(process.platform !== "linux")("generated box shim on the child's real Linux maps", () => {
  it.each(["first and same release", "unpinned same inode", "unpinned copied inode", "missing A", "changed A", "changed Pi version"] as const)(
    "checks %s before importing the bundle", async scenario => {
      const scratch = resolve(".spider/scratch");
      mkdirSync(scratch, { recursive: true });
      const root = realpathSync(mkdtempSync(join(scratch, "box-shim-")));
      const controller = new AbortController();
      let closed: Promise<void> | undefined;
      onTestFinished(async () => {
        controller.abort();
        try { await closed; } finally { rmSync(root, { recursive: true, force: true }); }
      });
      const box = boxPublication(root);
      const effects = join(root, "effects");
      const bundle = (id: string) => `import {appendFileSync} from "node:fs";
const mark = phase => appendFileSync(${JSON.stringify(effects)}, phase + " ${id}\\n");
mark("module");
export default () => { mark("factory"); return "${id}"; };`;
      box.install("a", `// ${initial}`, bundle("A"));
      box.install("b", `// ${next}`, bundle("B"));
      const [addonA, addonB] = (["a", "b"] as const).map(id => {
        publishFile(join(box.release(id), "package.json"), '{"type":"module"}');
        return stageSqliteDependencies(dirname(dirname(box.release(id))));
      });
      expect(statSync(addonA, { bigint: true }).ino).not.toBe(statSync(addonB, { bigint: true }).ino);
      const compile = (file: string, fallback: boolean, version: string) => ts.transpile(extensionShim(file), {
        module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
      }).replace(/^import \* as piHost from .*;$/m, `const piHost = { getAgentDir: () => ${JSON.stringify(box.agentDir)}, VERSION: ${JSON.stringify(version)} };`)
        .replace(/^import \* as piTui from .*;$/m, "const piTui = {};")
        .replace("if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined)", fallback ? "if (false)" : "if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined)");
      publishFile(box.shim, compile(box.bundle("a"), false, "1.6.0"));
      const nextShim = join(root, "next.ts");
      publishFile(nextShim, compile(box.bundle("b"), scenario === "changed A", scenario === "changed Pi version" ? "1.7.0" : "1.6.0"));
      box.writePointer("a");
      const probe = join(root, "probe.mjs");
      publishFile(probe, `import { createRequire } from "node:module";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getEnvironmentData } from "node:worker_threads";
import assert from "node:assert/strict";
const { scenario, addonA, addonB, effects, shim, nextShim, pointer, releaseB, fileA } = JSON.parse(process.argv[2]);
const key = Symbol.for("spider.sqlite-native-pin.v1"), load = async query => (await import(pathToFileURL(shim).href + query)).default({ on() {} });
assert.equal(readFileSync("/proc/self/maps", "utf8").includes("/better_sqlite3.node"), false);
if (scenario.startsWith("unpinned")) {
  const file = scenario === "unpinned same inode" ? addonA : addonB;
  assert.equal(typeof createRequire(import.meta.url)(file).Database, "function");
  assert.equal(await load("?first"), undefined);
  assert.equal(process[key].box, undefined);
  assert.equal(getEnvironmentData(Symbol.keyFor(key)).kind, "refused");
  assert.throws(() => readFileSync(effects), { code: "ENOENT" });
} else {
  assert.equal(await load("?first"), "A");
  const pin = process[key].box;
  assert.equal(pin.bundle.path, fileA);
  assert.ok(getEnvironmentData(Symbol.keyFor(key)).addon.path === addonA);
  if (scenario === "first and same release") {
    assert.equal(await load("?rebind"), "A");
    assert.equal(process[key].box, pin);
    assert.equal(readFileSync(effects, "utf8"), "module A\\nfactory A\\nfactory A\\n");
  } else {
    writeFileSync(pointer + ".next", JSON.stringify(releaseB), { mode: 0o600 });
    renameSync(nextShim, shim);
    renameSync(pointer + ".next", pointer);
    if (scenario === "missing A") unlinkSync(fileA);
    if (scenario === "changed A") {
      writeFileSync(fileA + ".next", '// changed'), renameSync(fileA + ".next", fileA);
    }
    assert.equal(await load("?rebind"), undefined);
    assert.equal(getEnvironmentData(Symbol.keyFor(key)).kind, "refused");
    assert.equal(process[key].box, pin);
    assert.equal(readFileSync(effects, "utf8"), "module A\\nfactory A\\n");
  }
}
`);
      const promise = runChild(process.execPath, [probe, JSON.stringify({ scenario, addonA, addonB, effects, shim: box.shim,
        nextShim, pointer: box.pointer, releaseB: box.release("b"), fileA: box.bundle("a") })], {
        cwd: root, env: { HOME: root, SPIDER_GLOBAL_ROOT: box.globalRoot }, signal: controller.signal,
      });
      closed = new Promise<void>(resolve => promise.child.once("close", () => resolve()));
      await promise;
    },
  );
});
