import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { constants, runInNewContext, runInThisContext } from "node:vm";
import { isNativeError } from "node:util/types";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ts from "typescript";
import { stageSqliteDependencies } from "../../../../db-core/src/__tests__/fixtures/sqlite-test-package";
import { extensionShim, publishFile } from "./box-reload";

type FixtureCheck = { kind: "ok" } | { kind: "restart-required"; reason: string };
const key: unique symbol = Symbol.for("spider.sqlite-native-pin.v1");
type FixtureHost = { [key]?: { kind?: string; preflightNativeReload?: (expected?: string) => FixtureCheck } } & {
  platform: string; arch: string; versions: Record<string, string>; report: { excludeNetwork: boolean };
};
type FixtureCache = Record<string, { filename: string; loaded: boolean; exports: unknown }>;
type FixtureReport = { sharedObjects?: string[]; reportThrows?: boolean };
interface MacNativeFixture {
  shim: string;
  addon: string;
  wrapper: string;
  manifest: string;
  cache: FixtureCache;
  host: FixtureHost;
  raw: FixtureReport;
  warnings: string[];
  reportSettings: boolean[];
  declare(target?: string): void;
  preflight(expected?: string): FixtureCheck;
  activate(pi: Pick<ExtensionAPI, "on">, nativeImport?: (specifier: string) => Promise<unknown>): Promise<unknown>;
}

export function macNativeShim(root: string, file: string): MacNativeFixture {
  const shim = path.join(root, "spider.ts");
  const addon = stageSqliteDependencies(path.join(root, "node_modules"));
  const manifest = path.join(root, "node_modules", "better-sqlite3", "package.json");
  const wrapper = path.join(root, "node_modules", "better-sqlite3", "lib", "index.js");
  const binding = { Database: class {}, setErrorConstructor() {} };
  const constructor = class {};
  const cache: FixtureCache = {};
  const warnings: string[] = [];
  const reportSettings: boolean[] = [];
  const raw: FixtureReport = { sharedObjects: [] };
  const piHost = { VERSION: "1.6.0" };
  const host = {
    platform: "darwin", arch: process.arch, versions: { ...process.versions },
    env: { SPIDER_GLOBAL_ROOT: root }, emitWarning() {}, stderr: { write: (line: string) => warnings.push(line) },
    report: { excludeNetwork: false, getReport() {
      reportSettings.push(host.report.excludeNetwork);
      if (raw.reportThrows) throw new Error("report unavailable");
      return { sharedObjects: raw.sharedObjects };
    } },
  } as FixtureHost;
  const requireFrom = (from: string) => {
    const actual = createRequire(from);
    return Object.assign((specifier: string) => {
      if (specifier === "node:process") return host;
      // Simulate the report and cache changes that follow the two exact loads.
      // The real kernel suites use real native loading instead of this model.
      if (specifier === addon) {
        raw.sharedObjects?.push(addon);
        cache[addon] = { filename: addon, loaded: true, exports: binding };
        return binding;
      }
      if (specifier === wrapper) {
        cache[wrapper] = { filename: wrapper, loaded: true, exports: constructor };
        return constructor;
      }
      throw new Error("Unexpected require in the Mac shim fixture: " + specifier);
    }, actual, { cache });
  };
  function declare(target = file) { publishFile(shim, extensionShim(target)); }
  declare();
  return {
    shim, addon, wrapper, manifest, cache, host, raw, declare, warnings, reportSettings,
    preflight(expected?: string): FixtureCheck {
      return host[key]?.preflightNativeReload?.(expected) ?? { kind: "restart-required", reason: "missing native proof" };
    },
    async activate(pi: Pick<ExtensionAPI, "on">, nativeImport?: (specifier: string) => Promise<unknown>) {
      // Compile on each activation so tests exercise the current shim, not a cached factory.
      const source = ts.transpile(fs.readFileSync(shim, "utf8"), { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 })
        .replace(/^import .*;$/gm, "").replaceAll("import.meta.url", "shimUrl")
        .replace("export default async function spider", "async function spider");
      const run = runInNewContext(source + "\nspider;", {
        ...fs, ...path, fileURLToPath: url.fileURLToPath, pathToFileURL: url.pathToFileURL, fsConstants: fs.constants, constants, createRequire: requireFrom, createHash, homedir, isNativeError,
        shimUrl: url.pathToFileURL(shim).href, process: host, TextDecoder, Buffer, URL, piHost, piTui: {}, setEnvironmentData() {},
        runInThisContext: nativeImport ? () => nativeImport : runInThisContext,
      }, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
      return run(pi);
    },
  };
}
