export const SQLITE_SHIM_GUARD_MARKER = "// spider sqlite-addon-guard:v2";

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

function resolveSqliteAddon(bundle: string, platform: string, install?: string) {
  try {
    const requireFromBundle = createRequire(realpathSync(bundle));
    const manifest = realpathSync(requireFromBundle.resolve("better-sqlite3/package.json"));
    if (install && !containsPath(install, manifest)) return;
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
    if (install && !containsPath(install, bindingsManifest)) return;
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
    if (addon) return { path: addon, version: pkg.version as string, manifest, wrapper };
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

// The shim and db-core share this wire key and the cloneable proof shape.
const nativePinKey = "spider.sqlite-native-pin.v1";
const nativePin = Symbol.for(nativePinKey);
type FileProof = Readonly<{ path: string; dev: bigint; ino: bigint; sha256: string }>;
type NativeProofV1 = Readonly<{
  version: 1; nodeVersion: string; abi: string; platform: string; arch: string;
  wrapperEntry: string; wrapperVersion: string; wrapperManifest: FileProof; wrapperFiles: readonly FileProof[]; addon: FileProof;
}>;
type BoxLaunchPinV1 = Readonly<{ release: string; digest: string; bundle: FileProof; ready: string; url: string; piVersion: string }>;
type NativeExports = { Database: Function; setErrorConstructor: Function };
type Selected = Readonly<{ kind: "selected"; proof: NativeProofV1; wrapper: Function; binding: NativeExports; box?: BoxLaunchPinV1 }>;
type Refused = Readonly<{ kind: "refused"; reason: string; box?: BoxLaunchPinV1 }>;
const pinHost = process as typeof process & { [nativePin]?: Selected | Refused };

type BoxLayout = { release: string; install: string; digest: string };
type ShimKind = "STABLE" | "DEV" | "PACKAGE";
const shimSuffix = " shim, generated from scripts/extension-shim.mjs.";
const bundleDeclaration = "  const bundle = ";
const relativeBundle = 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))';

function containsPath(root: string, file: string): boolean {
  const part = relative(root, file);
  return !!part && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}

function boxLayout(file: string): BoxLayout | undefined {
  const release = dirname(dirname(file));
  const match = /^(\/.+\/spider-releases\/([a-f0-9]{64}))\/node_modules\/@guru-irl\/spider$/.exec(release);
  if (match && file === join(release, "dist", "extension.js")) return { release, install: match[1], digest: match[2] };
}

function verifyBoxDirectory(path: string): void {
  const uid = process.getuid?.();
  if (uid === undefined || realpathSync(path) !== path) throw new Error("unsafe box release directory");
  const chain = [path];
  for (let parent = dirname(path); parent !== chain.at(-1); parent = dirname(parent)) chain.push(parent);
  let privateAncestor = false;
  for (const component of chain.reverse()) {
    const stat = lstatSync(component);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (!privateAncestor && (stat.mode & 0o022))) {
      throw new Error("unsafe box release directory");
    }
    if (stat.uid === uid && (stat.mode & 0o077) === 0) privateAncestor = true;
  }
}

function snapshotFile(path: string, boxMode?: "owned" | "private", limit?: number) {
  if (realpathSync(path) !== path) throw new Error("file path is not canonical");
  if (boxMode) verifyBoxDirectory(dirname(path));
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || (limit !== undefined && before.size > BigInt(limit)) ||
      (boxMode && (before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n ||
        (boxMode === "private" ? (before.mode & 0o7777n) !== 0o600n : (before.mode & 0o7022n) !== 0n)))) {
      throw new Error("unsafe SQLite or release file");
    }
    let bytes: Buffer;
    if (limit === undefined) bytes = readFileSync(fd);
    else {
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < buffer.length) {
        const count = readSync(fd, buffer, used, buffer.length - used, used);
        if (!count) break;
        used += count;
      }
      bytes = buffer.subarray(0, used);
    }
    const after = lstatSync(path, { bigint: true });
    if (BigInt(bytes.length) !== before.size || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("file changed while verifying it");
    }
    return { proof: Object.freeze({ path, dev: before.dev, ino: before.ino, sha256: createHash("sha256").update(bytes).digest("hex") }),
      bytes, key: before.mtimeNs.toString() + "-" + before.size.toString() };
  } finally { closeSync(fd); }
}

function sameFile(first: FileProof, next: FileProof): boolean {
  return first.path === next.path && first.sha256 === next.sha256 && first.dev === next.dev && first.ino === next.ino;
}

function readShimTarget(entry: string, boxMode?: "owned" | "private") {
  const { bytes, proof } = snapshotFile(entry, boxMode, 64 * 1024);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
  const kind = (["STABLE", "DEV", "PACKAGE"] as const).find(kind => lines[0] === "// spider " + kind + shimSuffix);
  const declarations = lines.filter(line => line.startsWith(bundleDeclaration));
  if (!kind || !/^\/\/ spider sqlite-addon-guard:v(?:[2-9]|[1-9][0-9]+)$/.test(lines[1]) ||
      declarations.length !== 1 || !declarations[0].endsWith(";")) throw new Error("could not verify the installed Spider shim");
  const declaration = declarations[0].slice(bundleDeclaration.length, -1);
  if (kind === "PACKAGE") {
    if (declaration !== relativeBundle) throw new Error("unexpected packaged Spider bundle declaration");
    return { kind, file: join(dirname(dirname(entry)), "dist", "extension.js"), proof };
  }
  const file: unknown = JSON.parse(declaration);
  if (typeof file !== "string" || !isAbsolute(file) || resolve(file) !== file || JSON.stringify(file) !== declaration) {
    throw new Error("unexpected linked Spider bundle declaration");
  }
  return { kind, file, proof };
}

function buildMarker(bytes: Buffer): string {
  const end = bytes.subarray(0, 4096).indexOf(10);
  if (end < 0) throw new Error("incomplete Spider build marker");
  const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
  const match = /^(?:\/\/ )?(SPIDER_BUILD_ID=(?:unknown|[a-f0-9]{7,40})(?:-dirty)?@(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(line);
  if (!match || new Date(match[2]).toISOString() !== match[2]) throw new Error("invalid Spider build marker");
  return match[1];
}

function readBoxBundle(file: string) {
  const loaded = snapshotFile(file, "owned");
  const ready = buildMarker(snapshotFile(file + ".ready", "owned", 4096).bytes);
  if (ready !== buildMarker(loaded.bytes)) throw new Error("Spider bundle and ready stamp disagree");
  return { bundle: loaded.proof, ready, url: buildUrl(file, loaded.key) };
}

function buildUrl(file: string, key: string): string {
  const url = pathToFileURL(file);
  url.searchParams.set("build", key);
  return url.href;
}

function readBoxPublication(file: string, entry: string, kind: ShimKind, layout: BoxLayout, piVersion: string | undefined) {
  if (!piVersion) throw new Error("could not verify the running Pi version");
  const expectedEntry = kind === "PACKAGE" ? join(layout.release, "scripts", "package-extension.ts") :
    join(piHost.getAgentDir(), "extensions", "spider.ts");
  if (kind === "DEV" || entry !== expectedEntry) throw new Error("unexpected box entry path");
  const shim = readShimTarget(entry, kind === "PACKAGE" ? "owned" : "private");
  if (shim.kind !== kind || shim.file !== file) throw new Error("box shim changed during activation");
  // The staged PACKAGE entry is exercised before the installation is active.
  const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
  const pointer = kind === "PACKAGE" ? undefined : snapshotFile(join(root, "roam", "active-release.json"), "private", 4096);
  if (pointer && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pointer.bytes)) !== layout.release) {
    throw new Error("box shim and active release disagree");
  }
  return { shim: shim.proof, pointer: pointer?.proof, pin: Object.freeze({ release: layout.release, digest: layout.digest,
    ...readBoxBundle(file), piVersion }) };
}

function sqliteProof(file: string, layout?: BoxLayout): NativeProofV1 {
  const candidate = resolveSqliteAddon(file, process.platform, layout?.install);
  if (!candidate) throw new Error("could not resolve a unique SQLite addon and wrapper");
  const mode = layout ? "owned" : undefined;
  const manifest = snapshotFile(candidate.manifest, mode);
  const pkg = JSON.parse(manifest.bytes.toString("utf8"));
  if (pkg.name !== "better-sqlite3" || pkg.version !== candidate.version) throw new Error("SQLite wrapper changed during resolution");
  const lib = join(dirname(candidate.manifest), "lib");
  const entries = readdirSync(lib, { recursive: true, withFileTypes: true });
  if (entries.some(entry => entry.isSymbolicLink())) throw new Error("unexpected link in the SQLite wrapper");
  const paths = entries.filter(entry => entry.isFile() && entry.name.endsWith(".js")).map(entry => join(entry.parentPath, entry.name)).sort();
  if (!paths.includes(candidate.wrapper) || !paths.includes(join(lib, "database.js"))) throw new Error("incomplete SQLite wrapper");
  return Object.freeze({ version: 1, nodeVersion: process.versions.node, abi: process.versions.modules,
    platform: process.platform, arch: process.arch, wrapperEntry: candidate.wrapper, wrapperVersion: candidate.version,
    wrapperManifest: manifest.proof, wrapperFiles: Object.freeze(paths.map(path => snapshotFile(path, mode).proof)),
    addon: snapshotFile(candidate.path, mode).proof });
}

function sameNative(first: NativeProofV1, next: NativeProofV1): boolean {
  return first.nodeVersion === next.nodeVersion && first.abi === next.abi && first.platform === next.platform && first.arch === next.arch &&
    first.wrapperEntry === next.wrapperEntry && first.wrapperVersion === next.wrapperVersion &&
    sameFile(first.wrapperManifest, next.wrapperManifest) && sameFile(first.addon, next.addon) &&
    first.wrapperFiles.length === next.wrapperFiles.length && first.wrapperFiles.every((file, i) => sameFile(file, next.wrapperFiles[i]));
}

function matchesLinuxImage(image: ReturnType<typeof inspectLinuxSqlite>, { dev, ino }: FileProof): boolean {
  if (typeof image === "string") return false;
  // Linux dev_t in struct stat uses split major and minor fields.
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return image.major === major && image.minor === minor && image.ino === ino;
}

function verifyExports(selected: Selected): void {
  const cache = createRequire(selected.proof.wrapperEntry).cache;
  const addon = cache[selected.proof.addon.path], wrapper = cache[selected.proof.wrapperEntry];
  if (addon?.loaded !== true || addon.filename !== selected.proof.addon.path || addon.exports !== selected.binding ||
    wrapper?.loaded !== true || wrapper.filename !== selected.proof.wrapperEntry || wrapper.exports !== selected.wrapper) {
    throw new Error("could not verify cached SQLite exports");
  }
}

function loadNativeSelection(proof: NativeProofV1, box?: BoxLaunchPinV1): Selected {
  const load = createRequire(proof.wrapperEntry);
  if ([proof.addon, ...proof.wrapperFiles].some(file => load.cache[file.path])) {
    throw new Error("SQLite dependencies were loaded without a native pin");
  }
  const binding = load(proof.addon.path) as NativeExports;
  const wrapper = load(proof.wrapperEntry) as unknown;
  if (typeof binding?.Database !== "function" || typeof binding.setErrorConstructor !== "function" || typeof wrapper !== "function") {
    throw new Error("unexpected SQLite exports");
  }
  return Object.freeze({ kind: "selected", proof, wrapper, binding, ...(box && { box }) });
}

function verifyBoxPin(selected: Selected, mapsPath: string, piVersion: string | undefined): BoxLaunchPinV1 {
  const box = selected.box!;
  const file = box.bundle.path;
  const layout = boxLayout(file);
  if (!layout || layout.release !== box.release || layout.digest !== box.digest || piVersion !== box.piVersion ||
      !sameNative(selected.proof, sqliteProof(file, layout)) || !matchesLinuxImage(inspectLinuxSqlite(mapsPath), selected.proof.addon)) {
    throw new Error("could not verify the pinned Spider release or its SQLite image");
  }
  const current = readBoxBundle(file);
  if (!sameFile(box.bundle, current.bundle) || box.ready !== current.ready || box.url !== current.url) {
    throw new Error("pinned Spider bundle changed");
  }
  verifyExports(selected);
  return box;
}

function selectFirstBox(file: string, entry: string, kind: ShimKind, layout: BoxLayout, mapsPath: string, piVersion: string | undefined): Selected {
  const image = inspectLinuxSqlite(mapsPath);
  if (image !== "none") throw new Error(image === "unknown" ? "could not verify mapped SQLite images" : "an unpinned SQLite image is already mapped");
  const first = readBoxPublication(file, entry, kind, layout, piVersion);
  const selected = loadNativeSelection(sqliteProof(file, layout), first.pin);
  verifyBoxPin(selected, mapsPath, piVersion);
  const current = readBoxPublication(file, entry, kind, layout, piVersion);
  if (!sameFile(first.shim, current.shim) || (first.pointer && (!current.pointer || !sameFile(first.pointer, current.pointer))) ||
      !sameFile(first.pin.bundle, current.pin.bundle) || first.pin.ready !== current.pin.ready || first.pin.url !== current.pin.url) {
    throw new Error("box release publication changed during activation");
  }
  return selected;
}

function publishSelection(record: Selected | Refused): void {
  pinHost[nativePin] = record;
  setEnvironmentData(nativePinKey, record.kind === "selected" ? record.proof : { kind: record.kind, reason: record.reason });
}

function refuseActivation(pi: ExtensionAPI, error: unknown, prior: Selected | Refused | undefined): void {
  const reason = prior?.kind === "refused" ? prior.reason : isNativeError(error) ? error.message : "could not verify SQLite identity";
  publishSelection(Object.freeze({ kind: "refused", reason, ...(prior?.box && { box: prior.box }) }));
  process.stderr.write("Spider: SQLite guard refused activation; " + reason + ".\n");
  let notified = false;
  pi.on("session_start", (event, ctx) => {
    if (notified) return;
    notified = true;
    const message = event.reason === "startup" && !prior?.box ? "Spider could not verify its database library; see the log." :
      "Spider update not loaded: " + reason + ".";
    const notice = message + " Restart Pi to load this Spider release.";
    if (ctx.hasUI) ctx.ui.notify(notice, "warning");
    else process.stderr.write(notice + "\n");
  });
}

`;

// jiti rewrites ordinary dynamic import() and can discard its query string.
// Execute the import in Node's main context with its native ESM loader instead.
// A plain Function constructor inside jiti's VM has no dynamic-import callback.
export function extensionShim(bundle, dev = false, { testSqliteMaps = false } = {}) {
  const kind = bundle === undefined ? "PACKAGE" : dev ? "DEV" : "STABLE";
  return `// spider ${kind} shim, generated from scripts/extension-shim.mjs.
${SQLITE_SHIM_GUARD_MARKER}
// Rebuilt files load fresh on /reload; unchanged files reuse their module instance.
import * as piHost from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, runInThisContext } from "node:vm";
import { isNativeError } from "node:util/types";
import { setEnvironmentData } from "node:worker_threads";
const process: NodeJS.Process = createRequire(import.meta.url)("node:process");${sqliteGuard}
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
function declaredBundle(): string {
  const bundle = ${bundle === undefined ? 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))' : JSON.stringify(bundle)};
  return bundle;
}

export default async function spider(pi: ExtensionAPI): Promise<unknown> {
  const piVersion = typeof piHost.VERSION === "string" ? piHost.VERSION : undefined;
${testSqliteMaps ? '  const testMaps = process.env.VITEST ? process.env.SPIDER_TEST_SQLITE_MAPS : undefined;\n' : ''}  const mapsPath = ${testSqliteMaps ? 'testMaps || ' : ''}"/proc/self/maps";
  const prior = pinHost[nativePin];
  let bundle: string;
  let pinnedUrl: string | undefined;
  let finishMacObservation: (() => void) | undefined;
  try {
    if (nativePin in pinHost && prior?.kind !== "selected") throw new Error("unverified SQLite selection");
    if (prior?.box) {
      const box = verifyBoxPin(prior, mapsPath, piVersion);
      bundle = box.bundle.path;
      pinnedUrl = box.url;
    } else {
      bundle = declaredBundle();
      if (${testSqliteMaps ? 'testMaps || ' : ''}process.platform === "linux") {
        // Do not let a symlink into an archive bypass the box policy.
        const layout = boxLayout(resolve(bundle)) ?? (isAbsolute(bundle) ? boxLayout(realpathSync(bundle)) : undefined);
        if (layout) {
          const selected = selectFirstBox(bundle, fileURLToPath(import.meta.url), "${kind}", layout, mapsPath, piVersion);
          publishSelection(selected);
          pinnedUrl = selected.box!.url;
        } else {
          const refusal = linuxSqliteRefusal(bundle, mapsPath);
          if (refusal) throw new Error(refusal);
        }
      } else if (process.platform === "darwin") finishMacObservation = observeMacSqlite(bundle, pi);
    }
  } catch (error) {
    refuseActivation(pi, error, prior);
    return;
  }
  let mod;
  if (nativeImport) {
    const url = pinnedUrl ?? (() => {
      const stat = statSync(bundle, { bigint: true });
      return buildUrl(bundle, stat.mtimeNs.toString() + "-" + stat.size.toString());
    })();
    try {
      // Node emits the experimental warning synchronously on the first import call.
      // Restore before awaiting so unrelated asynchronous work is never filtered.
      mod = await withLoaderWarningSuppressed(() => nativeImport!(url));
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
  // The guard:v2 family keeps these activation ports compatible with a pinned bundle.
  const activated = mod.default(pi, { ...(copyButtons ? { copyButtons } : {}), ...(inputBand ? { inputBand } : {}),
    ...(runView ? { runView } : {}), ...(piVersion === undefined ? {} : { piVersion }) });
  if (!finishMacObservation) return activated;
  const result = await activated;
  finishMacObservation();
  return result;
}
`;
}
