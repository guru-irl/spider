import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { runInNewContext, constants as vmConstants } from "node:vm";
import { isNativeError } from "node:util/types";
import ts from "typescript";
import { accessSync, closeSync, constants as fsConstants, copyFileSync, fstatSync, lstatSync, openSync, writeSync, mkdirSync, mkdtempSync, readSync, readdirSync, writeFileSync, readFileSync, realpathSync, statSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, resolve, join, relative, isAbsolute, sep } from "node:path";

import { boxPublication, publishFile } from "./fixtures/box-reload";
import { stageSqliteDependencies } from "../../../db-core/src/__tests__/fixtures/sqlite-test-package";
import { boxNativeShim, macNativeShim } from "./fixtures/mac-native-shim";

const require = createRequire(import.meta.url);
const { extensionShim } = require("../../../../scripts/extension-shim.mjs");

const emptyMaps = "01000-02000 r--p 00000000 00:00 0 [heap]\n";

function fixture(options: { dev?: boolean; missing?: boolean; compileThrows?: boolean; compileError?: Error; importThrows?: boolean; importRejects?: boolean; factoryThrows?: boolean; warnings?: unknown[][]; nativeError?: unknown; nativeImport?: (url: string) => Promise<unknown>; bundle?: string; maps?: string | Error;
  logRoot?: string; shim?: string } = {}) {
  const forwarded: { receiver: unknown; args: unknown[] }[] = [];
  const original = function(this: unknown, ...args: unknown[]) { forwarded.push({ receiver: this, args }); };
  const warnings: string[] = [];
  const process = { emitWarning: original, platform: options.maps === undefined ? "win32" : "linux", arch: globalThis.process.arch,
    getuid: () => globalThis.process.getuid!(), env: { SPIDER_GLOBAL_ROOT: options.logRoot }, versions: globalThis.process.versions, stderr: { write: (line: string) => warnings.push(line) } };
  const notices: string[] = [];
  const startContext = { hasUI: true, ui: { notify: (text: string) => notices.push(text) } };
  const startHooks: Array<(event: { reason: string }, ctx: typeof startContext) => void> = [];
  const pi = { on(event: string, fn: typeof startHooks[number]) { if (event === "session_start") startHooks.push(fn); } };
  let wrapped = false;
  let deferredRestored = false;
  let received: unknown;
  const namespace = { default: (_pi: unknown, ports: unknown) => { received = ports; if (options.factoryThrows) throw new Error("factory failed"); return "native"; } };
  const warn = () => {
    wrapped = process.emitWarning !== original;
    for (const args of options.warnings ?? []) process.emitWarning.apply(process, args);
  };
  const generated = extensionShim(options.bundle ?? "data:text/javascript,export default () => 'fallback'", options.dev);
  const shim = options.shim ?? (options.maps !== undefined && options.bundle ? join(dirname(options.bundle), "shim.ts") : undefined);
  if (shim && !options.shim) publishFile(shim, generated);
  const source = ts.transpile(generated, { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 })
    .replace(/^import .*;$/gm, "")
    .replace('const process = createRequire(import.meta.url)("node:process");', "")
    .replaceAll("import.meta.url", "shimUrl")
    .replace("export default async function spider", "async function spider");
  const context = {
    process, pi, URL, Buffer, mkdirSync, openSync, fstatSync, closeSync, writeSync, readSync, readdirSync, createHash, isNativeError, fileURLToPath, resolve, homedir: () => options.logRoot ?? "", pathToFileURL: (path: string) => isAbsolute(path) ? pathToFileURL(path) : new URL(path),
    shimUrl: shim && pathToFileURL(shim).href,
    setEnvironmentData() {},
    piHost: { getAgentDir: () => dirname(dirname(options.shim!)), ...(options.shim && { VERSION: "1.6.0" }), AssistantMessageComponent: class AssistantMessageComponent {}, ToolExecutionComponent: class ToolExecutionComponent {}, copyToClipboard: async (_text: string) => {} },
    piTui: { Markdown: class Markdown {}, Spacer: class Spacer {} },
    statSync: options.bundle && isAbsolute(options.bundle) ? statSync : () => ({ mtimeNs: 1n, size: 2n }),
    accessSync, fsConstants, lstatSync, createRequire, realpathSync, basename, dirname, join, relative, isAbsolute, sep, TextDecoder,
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

it("does not import on Linux when no SQLite package can be resolved", async () => {
  const candidate = addonFixture();
  rmSync(join(candidate.logRoot, "node_modules"), { recursive: true });
  const f = fixture({ bundle: candidate.bundle, maps: emptyMaps, nativeImport: url => import(/* @vite-ignore */ url) });
  await f.context.load();
  f.start();
  expect(candidate.effects()).toEqual([]);
  expect(f.notices).toHaveLength(1);
});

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

it.each(["identical addon and wrapper swap", "changed path", "changed version", "changed ABI", "changed addon bytes",
  "changed wrapper JS", "missing cache", "missing inventory", "duplicate image paths", "ambiguous slots"] as const)(
  "checks Mac native compatibility before rebind: %s", async scenario => {
    const candidate = addonFixture();
    const f = macNativeShim(candidate.logRoot, candidate.bundle);
    const notices: Array<(event: { reason: string }, ctx: unknown) => void> = [];
    const pi = { on(name: string, handler: typeof notices[number]) { if (name === "session_start") notices.push(handler); } } as never;
    await f.activate(pi);
    expect(candidate.effects(), f.warnings.join("")).toEqual(["module", "factory"]);
    expect(f.preflight(candidate.bundle)).toEqual({ kind: "ok" });
    const bytes = readFileSync(f.addon);
    switch (scenario) {
      case "identical addon and wrapper swap":
        for (const path of [f.addon, f.manifest, f.wrapper]) {
          const before = statSync(path, { bigint: true }).ino;
          publishFile(path, readFileSync(path));
          expect(statSync(path, { bigint: true }).ino).not.toBe(before);
        }
        break;
      case "changed path": {
        const other = join(dirname(dirname(f.addon)), "Debug", "better_sqlite3.node");
        mkdirSync(dirname(other));
        publishFile(other, bytes);
        unlinkSync(f.addon);
        break;
      }
      case "changed version": {
        const pkg = JSON.parse(readFileSync(f.manifest, "utf8"));
        publishFile(f.manifest, JSON.stringify({ ...pkg, version: "99.0.0" }));
        break;
      }
      case "changed ABI": f.host.versions.modules = "0"; break;
      case "changed addon bytes": publishFile(f.addon, Buffer.concat([bytes, Buffer.from("changed")])); break;
      case "changed wrapper JS": publishFile(f.wrapper, readFileSync(f.wrapper, "utf8") + "\n// changed\n"); break;
      case "missing cache": delete f.cache[f.addon]; break;
      case "missing inventory": f.raw.sharedObjects = undefined; break;
      case "duplicate image paths": f.raw.sharedObjects = [f.addon, f.addon]; break;
      case "ambiguous slots": {
        const other = join(dirname(dirname(f.addon)), "Debug", "better_sqlite3.node");
        mkdirSync(dirname(other));
        publishFile(other, bytes);
        break;
      }
    }
    const admit = scenario === "identical addon and wrapper swap";
    expect(f.preflight(candidate.bundle).kind).toBe(admit ? "ok" : "restart-required");
    await f.activate(pi);
    expect(candidate.effects()).toEqual(admit ? ["module", "factory", "factory"] : ["module", "factory"]);
    expect(notices).toHaveLength(admit ? 0 : 1);
    if (scenario === "changed addon bytes") {
      publishFile(f.addon, bytes);
      await f.activate(pi);
      expect(candidate.effects()).toEqual(["module", "factory"]);
      expect(f.preflight(candidate.bundle).kind).toBe("restart-required");
    }
    expect(f.reportSettings.length).toBeGreaterThan(0);
    expect(f.reportSettings.every(setting => setting)).toBe(true);
    expect(f.host.report.excludeNetwork).toBe(false);
  },
);

it.each(["legacy mapping", "unreadable inventory"])("refuses Mac first activation with %s", async scenario => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  f.raw.reportThrows = scenario === "unreadable inventory";
  if (!f.raw.reportThrows) f.raw.sharedObjects = [f.addon];
  const refusal = noticeFixture();
  await f.activate(refusal.pi);
  refusal.start("reload");
  if (scenario === "legacy mapping") {
    expect(refusal.messages).toEqual(["Spider update not loaded: this Pi started before Spider's SQLite guard. Restart Pi to load this Spider release."]);
  }
  expect(f.reportSettings, f.warnings.join("")).toEqual([true]);
  expect(f.host.report.excludeNetwork).toBe(false);
  expect(candidate.effects()).toEqual([]);
  expect(f.warnings.join("\n")).toContain("refused activation");
});

it.each(["startup", "reload"])("explains an addon ABI mismatch on %s without exposing its path", async reason => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  f.host.versions.node = "22.24.0";
  f.host.versions.modules = "127";
  f.raw.addonLoadError = Object.assign(new Error("The module '/fixture/addon.node'\nwas compiled against a different Node.js version using\nNODE_MODULE_VERSION 147. This version of Node.js requires\nNODE_MODULE_VERSION 127. Please try re-compiling or re-installing\nthe module."), { code: "ERR_DLOPEN_FAILED" });
  const refusal = noticeFixture();
  await f.activate(refusal.pi);
  refusal.start(reason);
  expect(candidate.effects()).toEqual([]);
  expect(refusal.messages).toHaveLength(1);
  expect(refusal.messages[0]).toContain("147");
  expect(refusal.messages[0]).toContain("127");
  expect(refusal.messages[0]).toContain("22.24.0");
  expect(refusal.messages[0]).toMatch(/start Pi with the Node.*install/i);
  expect(refusal.messages[0]).not.toMatch(/restart Pi|\/fixture/i);
  await f.activate(refusal.pi);
  refusal.start(reason);
  expect(refusal.messages).toHaveLength(2);
  expect(refusal.messages[1]).toBe(refusal.messages[0]);
});

const abiError = (built: string, running: string, code = "ERR_DLOPEN_FAILED") => Object.assign(new Error(
  `was compiled against a different Node.js version using\nNODE_MODULE_VERSION ${built}. This version of Node.js requires\nNODE_MODULE_VERSION ${running}.`,
), { code });
it.each([
  Object.assign(new Error("unrelated load failure"), { code: "ERR_DLOPEN_FAILED" }),
  abiError("147", "128"),
  abiError("127", "127"),
  abiError("147", "127", "OTHER"),
])("keeps generic advice for unrelated or inconsistent native errors", async error => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  f.host.versions.modules = "127";
  f.raw.addonLoadError = error;
  const refusal = noticeFixture();
  await f.activate(refusal.pi);
  refusal.start("startup");
  expect(candidate.effects()).toEqual([]);
  expect(refusal.messages).toEqual(["Spider could not verify its database library; see the log. Restart Pi to load this Spider release."]);
});

it("prints ABI mismatch advice without a UI", async () => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  f.host.versions.node = "22.24.0";
  f.host.versions.modules = "127";
  f.raw.addonLoadError = abiError("147", "127");
  let start: ((event: { reason: string }, ctx: { hasUI: boolean }) => void) | undefined;
  await f.activate({ on(name: string, handler: typeof start) { if (name === "session_start") start = handler; } } as never);
  expect(start).toBeDefined();
  start!({ reason: "startup" }, { hasUI: false });
  const output = f.warnings.join("");
  expect(output).toContain("147");
  expect(output).toContain("127");
  expect(output).toContain("22.24.0");
  expect(output).toMatch(/start Pi with the Node.*install/i);
  expect(output).not.toMatch(/restart Pi/i);
});

it("does not repeat an untrusted prior refusal as an ABI mismatch", async () => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  Object.assign(f.host, { [Symbol.for("spider.sqlite-native-pin.v1")]: { kind: "refused", reason: "SQLite addon was built for Node ABI /fixture/private" } });
  const refusal = noticeFixture();
  await f.activate(refusal.pi);
  refusal.start("startup");
  expect(refusal.messages).toEqual(["Spider could not verify its database library; see the log. Restart Pi to load this Spider release."]);
  expect(f.warnings.join("")).not.toContain("/fixture/private");
});

it("admits a native-only addon in the lib/binding slot", async () => {
  const candidate = addonFixture();
  const slot = join("lib/binding", `node-v${process.versions.modules}-darwin-${process.arch}`);
  const f = macNativeShim(candidate.logRoot, candidate.bundle, slot);
  await f.activate({ on() {} } as never);
  expect(candidate.effects(), f.warnings.join("")).toEqual(["module", "factory"]);
  expect(f.preflight(candidate.bundle)).toEqual({ kind: "ok" });
});

it.each(["wrapper", "addon"] as const)("refuses an oversized SQLite %s before import", async part => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  // A sparse file exercises the size boundary without writing a large fixture.
  truncateSync(f[part], 64 * 1024 * 1024 + 1);
  await f.activate({ on() {} } as never);
  expect(candidate.effects()).toEqual([]);
  expect(f.cache[f[part]]).toBeUndefined();
});

it("rechecks Mac native identity after an asynchronous native import failure", async () => {
  const candidate = addonFixture();
  const f = macNativeShim(candidate.logRoot, candidate.bundle);
  await f.activate({ on() {} } as never, async () => {
    publishFile(f.wrapper, readFileSync(f.wrapper, "utf8") + "\n// changed\n");
    throw Object.assign(new Error("fixture loader failure"), { code: "ERR_MODULE_NOT_FOUND" });
  });
  expect(candidate.effects()).toEqual([]);
  expect(f.preflight(candidate.bundle).kind).toBe("restart-required");
  expect(f.warnings.join("")).toContain("refused activation");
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
    if (scenario === "split pointer" || scenario === "stale ready stamp") {
      expect(f.notices).toEqual(["The Spider release changed while Pi was starting. Restart Pi to load this Spider release."]);
    }
    expect(candidate.effects()).toEqual([]);
  },
);

function noticeFixture() {
  const messages: string[] = [];
  const hooks: Array<(event: { reason: string }, ctx: { hasUI: boolean; ui: { notify: (text: string) => void } }) => void> = [];
  return {
    messages,
    pi: { on(name: string, hook: typeof hooks[number]) { if (name === "session_start") hooks.push(hook); } } as never,
    start(reason: string) {
      for (const hook of hooks) hook({ reason }, { hasUI: true, ui: { notify: text => messages.push(text) } });
    },
  };
}

it("admits a box when Pi canonicalizes a symlinked agent directory", async () => {
  const candidate = addonFixture();
  const box = boxPublication(candidate.logRoot);
  box.install("a", `// ${initial}`, readFileSync(candidate.bundle, "utf8"));
  box.activate("a");
  const alias = join(candidate.logRoot, "agent-link");
  symlinkSync(box.agentDir, alias);
  const f = boxNativeShim(box, alias);
  await f.activate({ on() {} } as never);
  expect(candidate.effects(), f.warnings.join("")).toEqual(["module", "factory"]);
  const denyPointer = (file: unknown) => file === box.pointer;
  f.raw.denyOpen = denyPointer;
  await f.activate({ on() {} } as never);
  // A pinned rebind verifies A independently of the now unreadable pointer.
  expect(candidate.effects()).toEqual(["module", "factory", "factory"]);
});

it("logs an unreadable pointer at the final pin check without showing private paths", async () => {
  const candidate = addonFixture();
  const box = boxPublication(candidate.logRoot);
  box.install("a", `// ${initial}`, readFileSync(candidate.bundle, "utf8"));
  box.activate("a");
  const f = boxNativeShim(box);
  f.raw.denyOpen = file => file === box.pointer && !!f.cache[f.addon];
  const refusal = noticeFixture();
  await f.activate(refusal.pi);
  refusal.start("reload");
  refusal.start("reload");
  expect(candidate.effects()).toEqual([]);
  expect(refusal.messages).toEqual(["Spider update not loaded: could not verify SQLite identity. Restart Pi to load this Spider release."]);
  expect(f.warnings.join("")).not.toContain(candidate.logRoot);
  const log = readFileSync(join(box.globalRoot, "logs", "sqlite-guard.log"), "utf8");
  expect(log).toContain("EACCES");
  expect(log).toContain(box.pointer);
  expect(log.trimEnd().split("\n")).toHaveLength(1);
});

it("refuses an oversized pinned bundle before importing it", async () => {
  const candidate = addonFixture();
  const box = boxPublication(candidate.logRoot);
  box.install("a", `// ${initial}`, readFileSync(candidate.bundle, "utf8"));
  box.activate("a");
  const f = boxNativeShim(box);
  truncateSync(box.bundle("a"), 64 * 1024 * 1024 + 1);
  let imported = false;
  await f.activate({ on() {} } as never, async () => { imported = true; return { default() {} }; });
  expect(imported).toBe(false);
});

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
      // Box shims are outside node_modules, so Node can load their types as-is.
      const shimFor = (file: string, fallback: boolean, version: string) => extensionShim(file).replace(/^import \* as piHost from .*;$/m, `const piHost = { getAgentDir: () => ${JSON.stringify(box.agentDir)}, VERSION: ${JSON.stringify(version)} };`)
        .replace(/^import \* as piTui from .*;$/m, "const piTui = {};")
        .replace("if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined)", fallback ? "if (false)" : "if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined)");
      publishFile(box.shim, shimFor(box.bundle("a"), false, "1.6.0"));
      const nextShim = join(root, "next.ts");
      publishFile(nextShim, shimFor(box.bundle("b"), scenario === "changed A", scenario === "changed Pi version" ? "1.7.0" : "1.6.0"));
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

describe.skipIf(process.platform !== "linux")("Linux non-box entries on the child's real maps", () => {
  it.each(["DEV", "linked STABLE", "installed STABLE", "PACKAGE in a codespace"] as const)(
    "admits an identical inode swap and refuses new bytes for %s", async kind => {
      const scratch = resolve(".spider/scratch");
      mkdirSync(scratch, { recursive: true });
      const root = realpathSync(mkdtempSync(join(scratch, "native-shim-")));
      const controller = new AbortController();
      let closed: Promise<void> | undefined;
      onTestFinished(async () => {
        controller.abort();
        try { await closed; } finally { rmSync(root, { recursive: true, force: true }); }
      });
      const packed = kind === "PACKAGE in a codespace";
      const install = join(root, packed ? "workspaces/project" : kind === "installed STABLE" ? "opt" : "checkout");
      const pkg = packed ? join(install, "node_modules", "@guru-irl", "spider") : install;
      // Import the transpiled shim as JavaScript. Pi's actual .ts bridge under
      // node_modules is covered separately through Pi's Jiti loader.
      const file = join(pkg, "dist", "extension.js"), shim = packed ? join(pkg, "scripts", "package-extension.mjs") : join(root, "linked.mjs");
      mkdirSync(dirname(file), { recursive: true }); mkdirSync(dirname(shim), { recursive: true });
      publishFile(join(pkg, "package.json"), '{"type":"module"}');
      publishFile(file, 'export default () => "first";');
      const addon = stageSqliteDependencies(join(install, "node_modules"));
      // Strip types without reformatting the declaration this shim reads back.
      publishFile(shim, stripTypeScriptTypes(extensionShim(packed ? undefined : file, kind === "DEV"))
        .replace(/^import \* as (piHost|piTui) from .*;$/gm, "const $1 = {};"));
      const probe = join(root, "probe.mjs");
      publishFile(probe, `import assert from "node:assert/strict";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getEnvironmentData } from "node:worker_threads";
const [addon, file, shim] = process.argv.slice(2);
const key = Symbol.for("spider.sqlite-native-pin.v1");
const load = async query => (await import(pathToFileURL(shim).href + query)).default({ on() {} });
const publish = (file, value) => { writeFileSync(file + ".next", value); renameSync(file + ".next", file); };
assert.equal(await load("?first"), "first");
const pin = process[key];
assert.deepEqual(pin.preflightNativeReload(file), { kind: "ok" });
assert.equal(await load("?rebind"), "first");
const before = statSync(addon, { bigint: true });
const bytes = readFileSync(addon);
publish(addon, bytes);
assert.notEqual(statSync(addon, { bigint: true }).ino, before.ino);
assert.ok(readFileSync("/proc/self/maps", "utf8").includes("/better_sqlite3.node (deleted)"));
assert.deepEqual(process[key].preflightNativeReload(file), { kind: "ok" });
publish(file, 'export default () => "updated JS";');
assert.equal(await load("?sameBytes"), "updated JS");
assert.equal(process[key].binding, pin.binding);
publish(addon, Buffer.concat([bytes, Buffer.from("changed")]));
assert.equal(process[key].preflightNativeReload(file).kind, "restart-required");
publish(file, 'throw new Error("the incompatible bundle ran");');
assert.equal(await load("?newBytes"), undefined);
assert.equal(getEnvironmentData(Symbol.keyFor(key)).kind, "refused");
`);
      const promise = runChild(process.execPath, [probe, addon, file, shim], { cwd: root, env: { HOME: root }, signal: controller.signal });
      closed = new Promise<void>(resolve => promise.child.once("close", () => resolve()));
      await promise;
    },
  );
});
