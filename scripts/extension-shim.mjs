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
`;

// jiti rewrites ordinary dynamic import() and can discard its query string.
// Execute the import in Node's main context with its native ESM loader instead.
// A plain Function constructor inside jiti's VM has no dynamic-import callback.
export function extensionShim(bundle, dev = false) {
  return `// spider ${bundle === undefined ? "PACKAGE" : dev ? "DEV" : "STABLE"} shim, generated from scripts/extension-shim.mjs.
${SQLITE_SHIM_GUARD_MARKER}
// Rebuilt files load fresh on /reload; unchanged files reuse their module instance.
import * as piHost from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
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
export default async function spider(pi: unknown): Promise<unknown> {
  const bundle = ${bundle === undefined ? 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))' : JSON.stringify(bundle)};
  const testMaps = process.env.VITEST ? process.env.SPIDER_TEST_SQLITE_MAPS : undefined;
  if (testMaps || process.platform === "linux") {
    const refusal = linuxSqliteRefusal(bundle, testMaps || "/proc/self/maps");
    if (refusal) return;
  }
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
  return mod.default(pi, { ...(copyButtons ? { copyButtons } : {}), ...(inputBand ? { inputBand } : {}),
    ...(runView ? { runView } : {}), ...(piVersion === undefined ? {} : { piVersion }) });
}
`;
}
