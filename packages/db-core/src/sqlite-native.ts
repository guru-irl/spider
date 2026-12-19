import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import type BetterSqlite3 from "better-sqlite3";

export type FileProof = Readonly<{ path: string; dev: bigint; ino: bigint; sha256: string }>;

/** Shared by the generated shim and the DB worker isolates. Structured clone preserves bigint. */
export type NativeProofV1 = Readonly<{
  version: 1;
  nodeVersion: string;
  abi: string;
  platform: string;
  arch: string;
  wrapperEntry: string;
  wrapperVersion: string;
  wrapperManifest: FileProof;
  wrapperFiles: readonly FileProof[];
  addon: FileProof;
  /** Omitted for box proofs, which keep strict file identity. */
  filePolicy?: "native-only";
}>;

export type BoxLaunchPinV1 = Readonly<{
  release: string;
  digest: string;
  bundle: FileProof;
  ready: string;
  url: string;
  piVersion: string;
}>;

type SqliteOptions = NonNullable<ConstructorParameters<typeof BetterSqlite3>[1]>;
type RawOptions = Omit<SqliteOptions, "nativeBinding">;
type NativeBinding = Readonly<{ Database: Function; setErrorConstructor: Function }>;
// The runtime accepts native exports as well as a filename. @types only lists the filename.
type SqliteWrapper = new (file: string | Buffer, options?: RawOptions & { nativeBinding?: NativeBinding }) => BetterSqlite3.Database;
type Selection = Readonly<{ wrapper: SqliteWrapper; binding: NativeBinding }>;
type Refused = Readonly<{ kind: "refused"; reason: string; box?: BoxLaunchPinV1 }>;
export type NativeReloadCheck = { kind: "ok" } | {
  kind: "restart-required";
  reason: string;
  /** The watcher may skip a repeat refusal while these file observations are unchanged. */
  unchanged?: () => boolean;
};
export type ManagedNativeSelection = (Selection & Readonly<{
  kind: "selected";
  proof: NativeProofV1;
  box?: BoxLaunchPinV1;
  preflightNativeReload?: (expectedBundle?: string) => NativeReloadCheck;
}>) | Refused;

export const SQLITE_NATIVE_HANDOFF = "spider.sqlite-native-pin.v1";
const pin = Symbol.for(SQLITE_NATIVE_HANDOFF);
const unmanagedKey = Symbol.for("spider.sqlite-native-unmanaged.v1");
const addonName = "better_sqlite3.node";
const MAX_PROOF_FILE_BYTES = 64 * 1024 * 1024;
const requireFromHere = createRequire(import.meta.url);
// Use Node's process object without initializing stdio through its named ESM exports.
const process: NodeJS.Process = requireFromHere("node:process");
const host: typeof process & { [pin]?: unknown; [unmanagedKey]?: Selection & { abi: string } } = process;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isFileProof(value: unknown): value is FileProof {
  return isRecord(value) && typeof value.path === "string" && isAbsolute(value.path) &&
    typeof value.dev === "bigint" && typeof value.ino === "bigint" && value.ino > 0n &&
    typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256);
}

function isNativeProof(value: unknown): value is NativeProofV1 {
  return isRecord(value) && value.version === 1 && typeof value.nodeVersion === "string" &&
    (value.filePolicy === undefined || value.filePolicy === "native-only") && typeof value.abi === "string" && typeof value.platform === "string" && typeof value.arch === "string" &&
    typeof value.wrapperEntry === "string" && isAbsolute(value.wrapperEntry) &&
    typeof value.wrapperVersion === "string" && value.wrapperVersion.length > 0 &&
    isFileProof(value.wrapperManifest) && basename(value.wrapperManifest.path) === "package.json" &&
    Array.isArray(value.wrapperFiles) && value.wrapperFiles.every(isFileProof) &&
    isFileProof(value.addon) && basename(value.addon.path) === addonName;
}

function isBinding(value: unknown): value is NativeBinding {
  return isRecord(value) && typeof value.Database === "function" && typeof value.setErrorConstructor === "function";
}

function assertRuntime(proof: NativeProofV1): void {
  if (proof.nodeVersion !== process.versions.node || proof.abi !== process.versions.modules ||
    proof.platform !== process.platform || proof.arch !== process.arch) {
    throw new Error("SQLite native proof does not match this Node runtime");
  }
}

function loadWrapper(value: unknown): SqliteWrapper {
  const wrapper = isRecord(value) ? value.default ?? value : value;
  if (typeof wrapper !== "function") throw new Error("Invalid SQLite wrapper constructor");
  return wrapper as SqliteWrapper;
}

function loadBinding(file: string): NativeBinding {
  const binding: unknown = requireFromHere(file);
  if (!isBinding(binding)) throw new Error("Invalid SQLite native exports");
  return binding;
}

function readProvedFile(proof: FileProof, strict: boolean): Buffer {
  if (realpathSync(proof.path) !== proof.path) throw new Error("Non-canonical SQLite file");
  const fd = openSync(proof.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || (strict && (before.dev !== proof.dev || before.ino !== proof.ino))) throw new Error("SQLite file identity changed");
    if (before.size > BigInt(MAX_PROOF_FILE_BYTES)) throw new Error("SQLite proof file exceeds the size limit");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (!count) break;
      used += count;
    }
    const bytes = buffer.subarray(0, used);
    const after = lstatSync(proof.path, { bigint: true });
    if (BigInt(used) !== before.size || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
      createHash("sha256").update(bytes).digest("hex") !== proof.sha256) {
      throw new Error("SQLite file contents changed");
    }
    return bytes;
  } finally { closeSync(fd); }
}

function assertProofFiles(proof: NativeProofV1): void {
  try {
    const strict = proof.filePolicy !== "native-only";
    const pkg = JSON.parse(readProvedFile(proof.wrapperManifest, strict).toString("utf8"));
    if (pkg.name !== "better-sqlite3" || pkg.version !== proof.wrapperVersion) throw new Error("SQLite wrapper version changed");
    const lib = join(dirname(proof.wrapperManifest.path), "lib");
    const entries = readdirSync(lib, { recursive: true, withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink())) throw new Error("Unexpected link in the SQLite wrapper");
    const inventory = entries.filter(entry => entry.isFile() && entry.name.endsWith(".js"))
      .map(entry => join(entry.parentPath, entry.name)).sort();
    const files = [...proof.wrapperFiles].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (proof.wrapperEntry !== join(lib, "index.js") || !inventory.includes(proof.wrapperEntry) ||
      inventory.length !== files.length || files.some((file, i) => file.path !== inventory[i])) {
      throw new Error("SQLite wrapper inventory changed");
    }
    for (const file of files) readProvedFile(file, strict);
    readProvedFile(proof.addon, strict);
  } catch (cause) { throw new Error("SQLite native proof files changed or could not be verified", { cause }); }
}

function expectedLinuxImage(addon: FileProof): boolean {
  const maps = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync("/proc/self/maps"));
  if (!maps.endsWith("\n")) return false;
  // Linux dev_t splits the high and low bits of both device numbers.
  const major = ((addon.dev >> 8n) & 0xfffn) | ((addon.dev >> 32n) & 0xfffff000n);
  const minor = (addon.dev & 0xffn) | ((addon.dev >> 12n) & 0xffffff00n);
  let seen = false;
  for (const line of maps.slice(0, -1).split("\n")) {
    const row = /^[0-9a-f]+-[0-9a-f]+ [r-][w-][x-][ps] [0-9a-f]+ ([0-9a-f]+):([0-9a-f]+) +([0-9]+) *(.*)$/i.exec(line);
    if (!row) return false;
    if (basename(row[4].replace(/ \(deleted\)$/, "")) !== addonName) continue;
    if (BigInt(`0x${row[1]}`) !== major || BigInt(`0x${row[2]}`) !== minor || BigInt(row[3]) !== addon.ino) return false;
    seen = true;
  }
  return seen;
}

function expectedMacImage(addon: FileProof): boolean {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const previous = report.excludeNetwork;
  try {
    report.excludeNetwork = true;
    const { sharedObjects } = report.getReport() as { sharedObjects?: unknown };
    if (!Array.isArray(sharedObjects) || sharedObjects.some(path => typeof path !== "string")) return false;
    const images = sharedObjects.filter(path => basename(path) === addonName);
    return images.length === 1 && images[0] === addon.path;
  } finally { report.excludeNetwork = previous; }
}

function assertExpectedImage(proof: NativeProofV1): void {
  try {
    if (process.platform === "linux" ? expectedLinuxImage(proof.addon) :
      process.platform === "darwin" && expectedMacImage(proof.addon)) return;
  } catch (cause) { throw new Error("Could not verify the mapped SQLite image", { cause }); }
  throw new Error("Could not verify the mapped SQLite image");
}

function readManaged(value: unknown): Selection {
  if (isRecord(value) && value.kind === "refused" && typeof value.reason === "string") throw new Error(value.reason);
  if (!isRecord(value) || value.kind !== "selected" || !isNativeProof(value.proof) ||
    typeof value.wrapper !== "function" || !isBinding(value.binding)) throw new Error("Unknown managed SQLite selection");
  assertRuntime(value.proof);
  return { wrapper: value.wrapper as SqliteWrapper, binding: value.binding };
}

function inheritSelection(value: unknown): Selection {
  try {
    // The shim publishes a proof only after mapping the addon. Empty or unknown
    // mappings do not authorize a worker to load a new image.
    if (isRecord(value) && value.kind === "refused" && typeof value.reason === "string") throw new Error(value.reason);
    if (!isNativeProof(value)) throw new Error("Unknown inherited SQLite native proof");
    assertRuntime(value);
    assertProofFiles(value);
    assertExpectedImage(value);
    const binding = loadBinding(value.addon.path);
    const wrapper = loadWrapper(requireFromHere(value.wrapperEntry));
    assertProofFiles(value);
    assertExpectedImage(value);
    const selected = Object.freeze({ kind: "selected", proof: value, wrapper, binding } satisfies ManagedNativeSelection);
    host[pin] = selected;
    return selected;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not inherit the SQLite native proof";
    host[pin] = Object.freeze({ kind: "refused", reason } satisfies Refused);
    throw error;
  }
}

function defaultSelection(): Selection {
  const prior = host[unmanagedKey];
  if (prior) {
    if (prior.abi !== process.versions.modules) throw new Error("SQLite native selection uses a different Node ABI");
    return prior;
  }
  const entry = realpathSync(requireFromHere.resolve("better-sqlite3"));
  const manifest = realpathSync(requireFromHere.resolve("better-sqlite3/package.json"));
  const bindings: (options: { bindings: string; module_root: string; path: true }) => string = createRequire(entry)("bindings");
  const addon = realpathSync(bindings({ bindings: addonName, module_root: dirname(manifest), path: true }));
  if (!statSync(addon, { bigint: true }).isFile()) throw new Error("SQLite addon is not a file");
  const binding = loadBinding(addon);
  const wrapper = loadWrapper(requireFromHere(entry));
  return host[unmanagedKey] = Object.freeze({ wrapper, binding, abi: process.versions.modules });
}

/** The installed shim owns the check. A direct import or legacy shim cannot authorize reload. */
export function preflightNativeReload(expectedBundle?: string): NativeReloadCheck {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { kind: "restart-required", reason: "Hot reload isn't supported on this platform. Restart Pi." };
  }
  const selected = host[pin];
  if (isRecord(selected) && selected.kind === "selected" && typeof selected.preflightNativeReload === "function") {
    return selected.preflightNativeReload(expectedBundle);
  }
  return { kind: "restart-required", reason: "Could not verify the running SQLite selection" };
}

/** Open lazily so imports and artifact handshakes do not select or open SQLite. */
export function openSqliteRaw(file: string | Buffer, options?: RawOptions): BetterSqlite3.Database {
  // Other hosts retain the wrapper's default loader behavior, unless governed by a pin.
  if (!(pin in host) && (!process.versions.node || process.versions.bun || process.versions.deno)) {
    const wrapper = loadWrapper(requireFromHere("better-sqlite3"));
    return new wrapper(file, options);
  }
  const handoff: unknown = getEnvironmentData(SQLITE_NATIVE_HANDOFF);
  const { wrapper, binding } = pin in host ? readManaged(host[pin]) :
    handoff === undefined ? defaultSelection() : inheritSelection(handoff);
  return new wrapper(file, { ...options, nativeBinding: binding });
}
