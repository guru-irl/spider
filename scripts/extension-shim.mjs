export const SQLITE_SHIM_GUARD_MARKER = "// spider sqlite-addon-guard:v1";

const sqliteGuard = String.raw`
const sqliteAddonName = "better_sqlite3.node";
type LinuxImage = { major: bigint; minor: bigint; ino: bigint };

function inspectLinuxSqlite(mapsPath: string): LinuxImage | "none" | "unknown" {
  try {
    const maps = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(mapsPath));
    if (!maps.endsWith("\n")) return "unknown";
    let image: LinuxImage | undefined;
    for (const line of maps.slice(0, -1).split("\n")) {
      const row = /^[0-9a-f]+-[0-9a-f]+ [r-][w-][x-][ps] [0-9a-f]+ ([0-9a-f]+):([0-9a-f]+) +([0-9]+) *(.*)$/i.exec(line);
      if (!row) return "unknown";
      if (basename(row[4].replace(/ \(deleted\)$/, "")) !== sqliteAddonName) continue;
      const next = { major: BigInt("0x" + row[1]), minor: BigInt("0x" + row[2]), ino: BigInt(row[3]) };
      if (next.ino === 0n || (image && (image.major !== next.major || image.minor !== next.minor || image.ino !== next.ino))) {
        return "unknown";
      }
      image = next;
    }
    return image ?? "none";
  } catch {
    return "unknown";
  }
}

function resolveSqliteAddon(bundle: string, platform: string): { path: string; version: string } | undefined {
  try {
    const requireFromBundle = createRequire(realpathSync(bundle));
    const manifest = realpathSync(requireFromBundle.resolve("better-sqlite3/package.json"));
    const root = dirname(manifest);
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const wrapper = requireFromBundle.resolve("better-sqlite3");
    if (pkg.name !== "better-sqlite3" || typeof pkg.version !== "string" || !pkg.version
      || wrapper !== join(root, "lib/index.js")) return;

    // bindings 1.5.0 finds the first package.json or node_modules above database.js.
    const database = join(root, "lib/database.js");
    if (realpathSync(database) !== database) return;
    for (const boundary of ["lib/package.json", "lib/node_modules"]) {
      try {
        lstatSync(join(root, boundary));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }
    const requireFromDatabase = createRequire(database);
    const bindingsManifest = realpathSync(requireFromDatabase.resolve("bindings/package.json"));
    const bindings = JSON.parse(readFileSync(bindingsManifest, "utf8"));
    if (bindings.name !== "bindings" || bindings.version !== "1.5.0"
      || requireFromDatabase.resolve("bindings") !== join(dirname(bindingsManifest), "bindings.js")) return;

    // Mirror the audited bindings search without executing either dependency. Reject
    // multiple slots: a load error can send bindings on to a different file.
    const slots = ["build", "build/Debug", "build/Release", "out/Debug", "Debug", "out/Release", "Release", "build/default",
      join(process.env.NODE_BINDINGS_COMPILED_DIR || "compiled", process.versions.node, platform, process.arch),
      "addon-build/release/install-root", "addon-build/debug/install-root", "addon-build/default/install-root",
      join("lib/binding", "node-v" + process.versions.modules + "-" + platform + "-" + process.arch)];
    let addon: string | undefined;
    for (const slot of slots) {
      const filename = join(root, slot, sqliteAddonName);
      let found: string;
      try {
        found = requireFromDatabase.resolve(filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") return;
        try {
          statSync(filename);
          return; // The file exists but Node did not resolve it.
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
        }
        continue;
      }
      const path = realpathSync(found);
      const within = relative(root, path);
      if (addon || path !== found || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)
        || basename(path) !== sqliteAddonName || !statSync(path).isFile()) return;
      accessSync(path, fsConstants.R_OK);
      addon = path;
    }
    if (addon) return { path: addon, version: pkg.version };
  } catch {
    // Unreadable, ambiguous, or unexpected package layout is not proof of reuse.
  }
}

function linuxSqliteRefusal(bundle: string, mapsPath: string): string | undefined {
  const image = inspectLinuxSqlite(mapsPath);
  if (image === "none") return;
  if (image === "unknown") return "could not verify mapped SQLite images";
  const addon = resolveSqliteAddon(bundle, "linux");
  if (!addon) return "could not resolve a unique SQLite addon";
  try {
    const { dev, ino } = statSync(addon.path, { bigint: true });
    // Linux dev_t in struct stat uses split major and minor fields.
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    if (image.major === major && image.minor === minor && image.ino === ino) return;
    return "candidate would use a different SQLite image";
  } catch {
    return "could not stat the candidate SQLite addon";
  }
}

const macBaselineKey = Symbol.for("spider.sqlite-addon.mac-baseline.v1");
type MacBaseline = Readonly<{ path: string; version: string; digest: string }>;
const macState = globalThis as typeof globalThis & { [macBaselineKey]?: MacBaseline };

function inspectMacSqlite(): string[] | undefined {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const excludeNetwork = report.excludeNetwork;
  try {
    report.excludeNetwork = true;
    const { sharedObjects } = report.getReport() as { sharedObjects?: unknown };
    if (!Array.isArray(sharedObjects) || sharedObjects.some(path => typeof path !== "string")) return;
    return [...new Set<string>(sharedObjects.filter(path => basename(path) === sqliteAddonName))];
  } catch {
    // A failed diagnostic report is not evidence of an empty inventory.
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

function logMacSqliteObservation(): void {
  try {
    // Match paths.logs("global") without importing the bundle or opening a store.
    const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
    if (!isAbsolute(root)) return;
    const dir = join(root, "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
    const fd = openSync(join(dir, "sqlite-guard.log"), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      const record = Buffer.from(new Date().toISOString() + " Spider: macOS SQLite guard would refuse; mapped addon path or version could not be verified.\n");
      if (stat.isFile() && stat.nlink === 1 && stat.size + record.length <= 64 * 1024) writeSync(fd, record);
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unavailable log must not affect activation or spill into Pi's UI.
  }
}

function cachedMacAddon(path: string): boolean {
  const cached = createRequire(path).cache[path];
  return cached?.loaded === true && cached.filename === path;
}

function macFileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function macSnapshot(path: string): { identity: string; digest: string } | undefined {
  try {
    const identity = macFileIdentity(path);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (identity === macFileIdentity(path)) return { identity, digest };
  } catch {
    // Do not record an addon whose bytes and identity cannot be verified.
  }
}

function observeMacSqlite(bundle: string, pi: ExtensionAPI): (() => void) | undefined {
  const images = inspectMacSqlite();
  const addon = resolveSqliteAddon(bundle, "darwin");
  const baseline = macState[macBaselineKey];
  if (images?.length === 0) {
    if (!addon || baseline) return;
    const snapshot = macSnapshot(addon.path);
    if (!snapshot) return;
    const record = (): boolean => {
      const images = inspectMacSqlite();
      if (images?.length === 0) return false;
      if (images?.length === 1 && images[0] === addon.path && cachedMacAddon(addon.path) && !macState[macBaselineKey]) {
        const current = macSnapshot(addon.path);
        if (current?.identity === snapshot.identity && current?.digest === snapshot.digest) {
          macState[macBaselineKey] = Object.freeze({ ...addon, digest: snapshot.digest });
        }
      }
      return true;
    };
    return () => {
      if (record()) return;
      let observed = false;
      pi.on("session_start", () => {
        if (observed) return;
        observed = true;
        record();
      });
    };
  }
  if (images?.length !== 1 || !addon || !baseline || images[0] !== baseline.path
    || addon.path !== baseline.path || addon.version !== baseline.version || !cachedMacAddon(baseline.path)) {
    // Mac deployments before the guard cannot supply a baseline. Until enforcement
    // is rolled out separately, keep loading and report what the guard would do.
    logMacSqliteObservation();
  }
}

`;

// jiti rewrites ordinary dynamic import() and can discard its query string.
// Execute the import in Node's main context with its native ESM loader instead.
// A plain Function constructor inside jiti's VM has no dynamic-import callback.
export function extensionShim(bundle, dev = false, { testSqliteMaps = false } = {}) {
  return `// spider ${bundle === undefined ? "PACKAGE" : dev ? "DEV" : "STABLE"} shim, generated from scripts/extension-shim.mjs.
${SQLITE_SHIM_GUARD_MARKER}
// Rebuilt files load fresh on /reload; unchanged files reuse their module instance.
import * as piHost from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, runInThisContext } from "node:vm";
import { isNativeError } from "node:util/types";${sqliteGuard}
function withLoaderWarningSuppressed<T>(fn: () => T): T {
  const original = process.emitWarning;
  process.emitWarning = function(this: unknown, ...args: unknown[]) {
    const [warning, options] = args;
    const type = isNativeError(warning) ? warning.name
      : typeof options === "string" ? options
      : options && typeof options === "object" ? (options as { type?: string }).type : undefined;
    const message = isNativeError(warning) ? warning.message : warning;
    if (type === "ExperimentalWarning" && typeof message === "string"
      && /USE_MAIN_CONTEXT_DEFAULT_LOADER|vm.*dynamic.*import.*loader/i.test(message)) return;
    return Reflect.apply(original, this, args);
  } as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = original;
  }
}
let nativeImport: ((u: string) => Promise<{ default: (pi: unknown, ports?: unknown) => unknown }>) | undefined;
let nativeSetupError: unknown;
const loaderErrorCodes = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
  "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG", "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_UNKNOWN_FILE_EXTENSION", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_UNSUPPORTED_DIR_IMPORT",
]);
async function fallbackImport(bundle: string, original?: unknown) {
  try {
    return await import(bundle);
  } catch (fallbackError) {
    if (original !== undefined) {
      const message = (error: unknown) => error !== null && typeof error === "object" && "message" in error
        ? String(error.message) : String(error);
      throw new AggregateError([original, fallbackError],
        message(original) + " (fallback import also failed: " + message(fallbackError) + ")");
    }
    throw fallbackError;
  }
}
if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined) {
  try {
    nativeImport = withLoaderWarningSuppressed(() => runInThisContext("(u) => import(u)", {
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }));
  } catch (error) {
    // Unsupported VM loader: plain import still loads spider, but needs restart after rebuilds.
    nativeSetupError = error;
  }
}
export default async function spider(pi: ExtensionAPI): Promise<unknown> {
  const bundle = ${bundle === undefined ? 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))' : JSON.stringify(bundle)};
${testSqliteMaps ? '  const testMaps = process.env.VITEST ? process.env.SPIDER_TEST_SQLITE_MAPS : undefined;\n' : ''}  if (${testSqliteMaps ? 'testMaps || ' : ''}process.platform === "linux") {
    const refusal = linuxSqliteRefusal(bundle, ${testSqliteMaps ? 'testMaps || ' : ''}"/proc/self/maps");
    if (refusal) {
      process.stderr.write("Spider: SQLite guard refused activation; " + refusal + ".\\n");
      let notified = false;
      pi.on("session_start", (event, ctx) => {
        if (notified) return;
        notified = true;
        const prefix = event.reason === "reload" || event.reason === "resume" ? "Spider update not loaded" : "Spider did not start";
        const message = prefix + ": " + refusal + ". Restart Pi to load this Spider release.";
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(message + "\\n");
      });
      return;
    }
  }
  const finishMacObservation = ${testSqliteMaps ? '!testMaps && ' : ''}process.platform === "darwin" ? observeMacSqlite(bundle, pi) : undefined;
  let mod;
  if (nativeImport) {
    const stat = statSync(bundle, { bigint: true });
    const url = pathToFileURL(bundle);
    url.searchParams.set("build", stat.mtimeNs.toString() + "-" + stat.size.toString());
    try {
      // Node emits the experimental warning synchronously on the first import call.
      // Restore before awaiting so unrelated asynchronous work is never filtered.
      mod = await withLoaderWarningSuppressed(() => nativeImport!(url.href));
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || !loaderErrorCodes.has(code)) throw error;
      mod = await fallbackImport(bundle, error);
    }
  } else {
    mod = await fallbackImport(bundle, nativeSetupError);
  }
  const AssistantMessageComponent = piHost.AssistantMessageComponent;
  const ToolExecutionComponent = piHost.ToolExecutionComponent;
  const Markdown = piTui.Markdown;
  const Spacer = piTui.Spacer;
  const copy = piHost.copyToClipboard;
  const copyButtons = typeof AssistantMessageComponent === "function" && typeof ToolExecutionComponent === "function"
    && typeof Markdown === "function" && typeof Spacer === "function" && typeof copy === "function"
    ? { host: { AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer }, copy } : undefined;
  const inputBand = typeof piHost.CustomEditor === "function" ? {
    CustomEditor: piHost.CustomEditor, InteractiveMode: piHost.InteractiveMode, UserMessageComponent: piHost.UserMessageComponent,
    AssistantMessageComponent, CustomMessageComponent: piHost.CustomMessageComponent, ToolExecutionComponent,
    CompactionSummaryMessageComponent: piHost.CompactionSummaryMessageComponent,
    BranchSummaryMessageComponent: piHost.BranchSummaryMessageComponent,
    SkillInvocationMessageComponent: piHost.SkillInvocationMessageComponent,
    Markdown, Box: piTui.Box, Text: piTui.Text, Spacer, TruncatedText: piTui.TruncatedText,
  } : undefined;
  const piVersion = typeof piHost.VERSION === "string" ? piHost.VERSION : undefined;
  const built = inputBand && {
    AssistantMessageComponent, ToolExecutionComponent, CustomEditor: piHost.CustomEditor,
    BashExecutionComponent: piHost.BashExecutionComponent, CustomMessageComponent: piHost.CustomMessageComponent,
    BranchSummaryMessageComponent: piHost.BranchSummaryMessageComponent, CompactionSummaryMessageComponent: piHost.CompactionSummaryMessageComponent,
    SkillInvocationMessageComponent: piHost.SkillInvocationMessageComponent, UserMessageComponent: piHost.UserMessageComponent,
    Box: piTui.Box, Container: piTui.Container, Editor: piTui.Editor, Spacer, Text: piTui.Text, TruncatedText: piTui.TruncatedText,
  };
  const runView = built && Object.values(built).every(component => typeof component === "function") ? {
    components: built,
    readSettings(cwd: string) {
      const settings = piHost.SettingsManager.create(cwd);
      return { hideThinking: settings.getHideThinkingBlock(), outputPad: settings.getOutputPad() };
    },
  } : undefined;
  const activated = mod.default(pi, { ...(copyButtons ? { copyButtons } : {}), ...(inputBand ? { inputBand } : {}),
    ...(runView ? { runView } : {}), ...(piVersion === undefined ? {} : { piVersion }) });
  if (!finishMacObservation) return activated;
  const result = await activated;
  finishMacObservation();
  return result;
}
`;
}
