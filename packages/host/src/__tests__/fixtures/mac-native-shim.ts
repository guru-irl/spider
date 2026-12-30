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
import { boxPublication, extensionShim, publishFile } from "./box-reload";

import type { NativeReloadCheck } from "@spider/db-core";
const key: unique symbol = Symbol.for("spider.sqlite-native-pin.v1");
type FixtureHost = { [key]?: { kind?: string; preflightNativeReload?: (expected?: string) => NativeReloadCheck } } & {
  platform: string; arch: string; versions: Record<string, string>; report: { excludeNetwork: boolean };
};
type FixtureCache = Record<string, { filename: string; loaded: boolean; exports: unknown }>;
type FixtureReport = { sharedObjects?: string[]; reportThrows?: boolean; denyOpen?: (file: fs.PathLike) => boolean; addonLoadError?: unknown };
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
  preflight(expected?: string): NativeReloadCheck;
  activate(pi: Pick<ExtensionAPI, "on">, nativeImport?: (specifier: string) => Promise<unknown>): Promise<unknown>;
}

export function macNativeShim(root: string, file: string, slot?: string): MacNativeFixture {
  return nativeShimFixture(root, file, path.join(root, "node_modules"), path.join(root, "spider.ts"), { slot });
}

export function boxNativeShim(box: ReturnType<typeof boxPublication>, agentDir: string = box.agentDir): MacNativeFixture {
  const modules = path.dirname(path.dirname(box.release("a")));
  return nativeShimFixture(box.globalRoot, box.bundle("a"), modules, box.shim, { agentDir });
}

function nativeShimFixture(root: string, file: string, modules: string, shim: string, { slot, agentDir }: { slot?: string; agentDir?: string }): MacNativeFixture {
  const installedAddon = stageSqliteDependencies(modules);
  const pkg = path.join(modules, "better-sqlite3");
  const addon = slot ? path.join(pkg, slot, "better_sqlite3.node") : installedAddon;
  if (slot) {
    fs.mkdirSync(path.dirname(addon), { recursive: true });
    fs.renameSync(installedAddon, addon);
  }
  const manifest = path.join(pkg, "package.json");
  const wrapper = path.join(pkg, "lib", "index.js");
  const binding = { Database: class {}, setErrorConstructor() {} };
  const constructor = class {};
  const cache: FixtureCache = {};
  const warnings: string[] = [];
  const reportSettings: boolean[] = [];
  const raw: FixtureReport = { sharedObjects: [] };
  const piHost = { VERSION: "1.6.0", getAgentDir: () => agentDir };
  let maps = "01000-02000 r--p 00000000 00:00 0 [heap]\n";
  const host = {
    platform: agentDir ? "linux" : "darwin", arch: process.arch, versions: { ...process.versions }, getuid: process.getuid,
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
        if (raw.addonLoadError) throw raw.addonLoadError;
        raw.sharedObjects?.push(addon);
        if (agentDir) {
          const { dev, ino } = fs.statSync(addon, { bigint: true });
          const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
          const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
          maps += `02000-03000 r-xp 00000000 ${major.toString(16)}:${minor.toString(16)} ${ino} ${addon}\n`;
        }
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
    preflight(expected?: string): NativeReloadCheck {
      return host[key]?.preflightNativeReload?.(expected) ?? { kind: "restart-required", reason: "missing native proof" };
    },
    async activate(pi: Pick<ExtensionAPI, "on">, nativeImport?: (specifier: string) => Promise<unknown>) {
      // Compile on each activation so tests exercise the current shim, not a cached factory.
      const source = ts.transpile(fs.readFileSync(shim, "utf8"), { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 })
        .replace(/^import .*;$/gm, "").replaceAll("import.meta.url", "shimUrl")
        .replace("export default async function spider", "async function spider");
      const run = runInNewContext(source + "\nspider;", {
        ...fs, ...path, fileURLToPath: url.fileURLToPath, pathToFileURL: url.pathToFileURL, fsConstants: fs.constants, constants, createRequire: requireFrom, createHash, homedir, isNativeError,
        openSync(file: fs.PathLike, flags: number, mode?: number) {
          if (raw.denyOpen?.(file)) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
          return fs.openSync(file, flags, mode);
        },
        readFileSync: ((file: fs.PathOrFileDescriptor, options?: unknown) => file === "/proc/self/maps" ? Buffer.from(maps) :
          Reflect.apply(fs.readFileSync, fs, [file, options])) as typeof fs.readFileSync,
        shimUrl: url.pathToFileURL(shim).href, process: host, TextDecoder, Buffer, URL, piHost, piTui: {}, setEnvironmentData() {},
        runInThisContext: nativeImport ? () => nativeImport : runInThisContext,
      }, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
      return run(pi);
    },
  };
}
