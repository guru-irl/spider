import { openSqliteRaw } from "../../db-core/src/sqlite-native.ts";
import { execFileSync } from "node:child_process";
import { trustedDirectory } from "./trusted-directory.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { productionHolders, type HolderScan } from "./store-holders.ts";
export { assertVisibleProcMounts, productionHolders } from "./store-holders.ts";

const MAIN_CHANGED = "main-changed: concurrent writer or unexpected write; run stopped";

export type HoldReason = "wal-nonempty" | "hot-journal" | `held:${number}` | "not-regular" | "owner" | "symlink" | "multi-link" | "case-variant" | "sidecar-alias" | "holder-unknown" | "changed";
export type SettleEntry = { path: string; kind: "clean" } | { path: string; kind: "settle" } | { path: string; kind: "hold"; reason: HoldReason };
export type SettleDeps = { holders(paths: readonly string[]): HolderScan; open?: (path: string) => { prepare(sql: string): { get(): unknown }; close(): void } };
export type AfterHoldReason = HoldReason | "already-clean" | "sidecars-remain" | "open-failed";
export type SettleResult = { path: string; kind: "settled"; mainSha256: string } | { path: string; kind: "held-after"; reason: AfterHoldReason };
type StopCode = "main-changed" | "holder-scan-failed" | "holder-scan-invalid" | "sidecar-changed" | "invalid-input" | "open-failed" | "digest-mismatch";
export type SettleArtifact = { version: 1; digest: string; settled: { path: string; mainSha256: string }[]; held: { path: string; reason: AfterHoldReason }[]; clean: string[]; stopped?: { path: string; code: StopCode } };

function reasonCode(error: unknown): StopCode {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("main-changed")) return "main-changed";
  if (message === "holder-scan-invalid" || message === "holder-scan-unmapped") return "holder-scan-invalid";
  if (message.startsWith("holder-scan-")) return "holder-scan-failed";
  if (message === "sidecar-changed") return "sidecar-changed";
  if (message === "digest-mismatch") return "digest-mismatch";
  return "invalid-input";
}

export class SettleStopped extends Error {
  readonly artifact: SettleArtifact;
  constructor(artifact: SettleArtifact, cause: unknown) {
    super(artifact.stopped?.code === "main-changed" ? MAIN_CHANGED : artifact.stopped?.code, { cause });
    this.artifact = artifact;
  }
}

export function settleStores(entries: readonly SettleEntry[], deps: SettleDeps, otherHuman = false): SettleArtifact {
  const artifact: SettleArtifact = { version: 1, digest: settleDigest(entries, otherHuman), settled: [], held: [], clean: [] };
  const ordered = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  checkPathSet(ordered.map(entry => entry.path));
  for (const entry of ordered) {
    if (entry.kind === "hold") artifact.held.push({ path: entry.path, reason: entry.reason });
    if (entry.kind === "clean") {
      try {
        const current = inspect(entry.path).entry;
        if (current.kind === "clean") artifact.clean.push(entry.path);
        else artifact.held.push({ path: entry.path, reason: current.kind === "hold" ? current.reason : "changed" });
      } catch (error) {
        if (error instanceof Error && error.message === "sidecar-changed") artifact.held.push({ path: entry.path, reason: "changed" });
        else {
          artifact.stopped = { path: entry.path, code: reasonCode(error) };
          throw new SettleStopped(artifact, error);
        }
      }
    }
  }
  const pending = ordered.filter(entry => entry.kind === "settle");
  for (let i = 0; i < pending.length; i += 50) {
    const chunk = pending.slice(i, i + 50);
    let scanned: PlanEvidence;
    try {
      scanned = planWithEvidence(chunk.map(entry => entry.path), deps);
      if (scanned.otherHuman !== otherHuman) throw Error('holder-scan-changed');
    }
    catch (error) {
      artifact.stopped = { path: chunk[0].path, code: reasonCode(error) };
      throw new SettleStopped(artifact, error);
    }
    for (const entry of scanned.entries) {
      try {
        const result = settleScanned(entry.path, deps, { entry, files: scanned.files.get(entry.path) ?? [], requiresPrivate: scanned.requiresPrivate });
        if (result.kind === "settled") artifact.settled.push({ path: entry.path, mainSha256: result.mainSha256 });
        else if (result.reason === "already-clean") artifact.clean.push(entry.path);
        else artifact.held.push({ path: entry.path, reason: result.reason });
      } catch (error) {
        artifact.stopped = { path: entry.path, code: reasonCode(error) };
        throw new SettleStopped(artifact, error);
      }
    }
  }
  return artifact;
}


type Candidate = { entry: SettleEntry; files: string[] };

function hasSidecarAlias(path: string, names: readonly string[]): boolean {
  const name = basename(path);
  return ["-wal", "-shm", "-journal"].some(suffix =>
    !names.includes(`${name}${suffix}`) && lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined);
}

function inspect(path: string): Candidate {
  if (!isAbsolute(path) || normalize(path) !== path || /[\0-\x1f\x7f]/.test(path)) throw new Error("invalid-path");
  const hold = (reason: HoldReason): Candidate => ({ entry: { path, kind: "hold", reason }, files: [] });
  let names: string[];
  try {
    if (!trustedDirectory(dirname(path))) return hold("owner");
    if (realpathSync(dirname(path)) !== dirname(path)) throw new Error("invalid-path");
    names = readdirSync(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return hold("not-regular");
    throw error;
  }
  const name = basename(path);
  const sidecarName = (n: string) => n === `${name}-wal` || n === `${name}-shm` || n === `${name}-journal` || n.startsWith(`${name}-mj`);
  const sidecarFolded = (n: string) => {
    const lower = n.toLowerCase(), base = name.toLowerCase();
    return lower === `${base}-wal` || lower === `${base}-shm` || lower === `${base}-journal` || lower.startsWith(`${base}-mj`);
  };
  if (names.some(n => sidecarFolded(n) && !sidecarName(n))) return hold("case-variant");
  if (!names.includes(name)) return hold("not-regular");
  if (hasSidecarAlias(path, names)) return hold("sidecar-alias");
  const sidecars = names.filter(sidecarName).sort().map(n => join(dirname(path), n));
  const main = lstatSync(path, { throwIfNoEntry: false });
  if (!main) return hold("not-regular");
  if (main.isSymbolicLink()) return hold("symlink");
  if (!main.isFile()) return hold("not-regular");
  if (process.getuid && main.uid !== process.getuid()) return hold("owner");
  if (main.nlink !== 1) return hold("multi-link");
  if (sidecars.some(p => p === `${path}-journal` || p.startsWith(`${path}-mj`))) return hold("hot-journal");
  for (const p of sidecars) {
    const stat = lstatSync(p, { throwIfNoEntry: false });
    if (!stat) throw new Error("sidecar-changed");
    if (stat.isSymbolicLink()) return hold("symlink");
    if (!stat.isFile()) return hold("not-regular");
    if (process.getuid && stat.uid !== process.getuid()) return hold("owner");
    if (stat.nlink !== 1) return hold("multi-link");
    if (p === `${path}-wal` && stat.size !== 0) return hold("wal-nonempty");
  }
  if (!sidecars.length) return { entry: { path, kind: "clean" }, files: [path] };
  return { entry: { path, kind: "settle" }, files: [path, ...sidecars] };
}

type MainEvidence = { sha256: string; size: number; mtimeMs: number; ctimeMs: number; dev: number; ino: number };

function mainEvidence(path: string): MainEvidence {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    const leaf = lstatSync(path);
    if (!before.isFile() || !leaf.isFile() || before.dev !== leaf.dev || before.ino !== leaf.ino ||
        before.nlink !== 1 || !Number.isSafeInteger(before.size) || before.size < 0 || (process.getuid && before.uid !== process.getuid())) throw new Error(MAIN_CHANGED);
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
    let remaining = before.size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error(MAIN_CHANGED);
      hash.update(buffer.subarray(0, count)); remaining -= count;
    }
    if (readSync(fd, buffer, 0, 1, null) !== 0) throw new Error(MAIN_CHANGED);
    const after = fstatSync(fd), current = lstatSync(path);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || current.dev !== before.dev || current.ino !== before.ino ||
        current.nlink !== 1 || !current.isFile()) throw new Error(MAIN_CHANGED);
    return { sha256: hash.digest("hex"), size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, dev: before.dev, ino: before.ino };
  } finally { closeSync(fd); }
}

function assertMainIdentity(path: string, before: MainEvidence): void {
  try {
    const current = lstatSync(path);
    if (!current.isFile() || current.nlink !== 1 || (process.getuid && current.uid !== process.getuid()) ||
        current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) throw new Error(MAIN_CHANGED);
  } catch { throw new Error(MAIN_CHANGED); }
}

export function settleOne(path: string, deps: SettleDeps): SettleResult {
  return settleScanned(path, deps);
}

function settleScanned(path: string, deps: SettleDeps, scanned?: { entry: SettleEntry; files: readonly string[]; requiresPrivate: boolean }): SettleResult {
  const initial = scanned ? undefined : planWithEvidence([path], deps);
  let entry = scanned?.entry ?? initial!.entries[0];
  let files = scanned?.files ?? initial!.files.get(path) ?? [];
  let requiresPrivate = scanned?.requiresPrivate ?? initial?.requiresPrivate ?? false;
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  const before = mainEvidence(path);
  try {
    if (!scanned) {
      const next = planWithEvidence([path], deps);
      entry = next.entries[0]; files = next.files.get(path) ?? []; requiresPrivate ||= next.requiresPrivate;
    }
  } catch (error) { assertMainIdentity(path, before); throw error; }
  assertMainIdentity(path, before);
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  let current: Candidate;
  try { current = inspect(path); entry = current.entry; }
  catch (error) {
    assertMainIdentity(path, before);
    if (error instanceof Error && error.message === "sidecar-changed") return { path, kind: "held-after", reason: "changed" };
    throw error;
  }
  assertMainIdentity(path, before);
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  if (JSON.stringify(files) !== JSON.stringify(current.files)) return { path, kind: "held-after", reason: "changed" };
  if (requiresPrivate && !privateFromOtherUsers(current.files)) return { path, kind: "held-after", reason: "holder-unknown" };
  let failed = false;
  try {
    const db = deps.open ? deps.open(path) : openSqliteRaw(path, { fileMustExist: true });
    try { db.prepare("SELECT count(*) FROM sqlite_schema").get(); } finally { db.close(); }
  } catch { failed = true; }
  let after: MainEvidence;
  try { after = mainEvidence(path); } catch { throw new Error(MAIN_CHANGED); }
  if (before.sha256 !== after.sha256 || before.size !== after.size || before.dev !== after.dev || before.ino !== after.ino) throw new Error(MAIN_CHANGED);
  if (failed) return { path, kind: "held-after", reason: "open-failed" };
  const names = readdirSync(dirname(path)), name = basename(path);
  if (hasSidecarAlias(path, names) || names.some(n => {
    const lower = n.toLowerCase(), base = name.toLowerCase();
    return lower === `${base}-wal` || lower === `${base}-shm` || lower === `${base}-journal` || lower.startsWith(`${base}-mj`);
  })) {
    return { path, kind: "held-after", reason: "sidecars-remain" };
  }
  return { path, kind: "settled", mainSha256: after.sha256 };
}

function privateFromOtherUsers(files: readonly string[]): boolean {
  try {
    const uid=process.getuid?.();
    return uid!==undefined && files.every(file => {
      const st=lstatSync(file), directory=dirname(file), parent=lstatSync(directory);
      return st.isFile() && !st.isSymbolicLink() && st.uid===uid && (st.mode & 0o7777)===0o600 &&
        parent.isDirectory() && !parent.isSymbolicLink() && parent.uid===uid && (parent.mode & 0o7777)===0o700 && realpathSync(directory)===directory;
    });
  } catch { return false; }
}

type PlanEvidence = { entries: SettleEntry[]; skippedUids: Record<string, number>; fallbackProcesses: number; requiresPrivate: boolean; otherHuman: boolean; files: Map<string, readonly string[]> };

function planWithEvidence(paths: string[], deps: SettleDeps): PlanEvidence {
  checkPathSet(paths);
  const candidates = paths.map(path => {
    try { return inspect(path); }
    catch (error) {
      if (error instanceof Error && error.message === "sidecar-changed") return { entry: { path, kind: "hold", reason: "changed" } as SettleEntry, files: [] };
      throw error;
    }
  });
  const allFiles = candidates.flatMap(candidate => candidate.files);
  const holders: HolderScan = deps.holders(allFiles);
  const scannedFiles = new Map<string, readonly string[]>();
  const entries = candidates.map<SettleEntry>(({ entry, files }) => {
    if (entry.kind === "hold") return entry;
    let current: Candidate;
    try { current = inspect(entry.path); }
    catch (error) {
      if (error instanceof Error && error.message === "sidecar-changed") return { path: entry.path, kind: "hold", reason: "changed" };
      throw error;
    }
    if (current.entry.kind === "hold") return current.entry;
    if (entry.kind !== current.entry.kind || JSON.stringify(files) !== JSON.stringify(current.files)) return { path: entry.path, kind: "hold", reason: "changed" };
    const pids = new Set(files.flatMap(file => holders.get(file) ?? []));
    if (pids.size) return { path: entry.path, kind: "hold", reason: `held:${pids.size}` };
    if (holders.fallbackProcesses || holders.requiresPrivate && !privateFromOtherUsers(files)) return { path: entry.path, kind: "hold", reason: "holder-unknown" };
    if (current.entry.kind === "settle") scannedFiles.set(entry.path, current.files);
    return current.entry;
  });
  return { entries, skippedUids: holders.skippedUids ?? {}, fallbackProcesses: holders.fallbackProcesses ?? 0, requiresPrivate: holders.requiresPrivate ?? false, otherHuman: holders.otherHuman ?? false, files: scannedFiles };
}

export function planSettle(paths: string[], deps: SettleDeps): SettleEntry[] {
  return planWithEvidence(paths, deps).entries;
}

export function planSettlement(paths: string[], deps: SettleDeps): {entries:SettleEntry[];otherHuman:boolean;digest:string} {
  const {entries,otherHuman}=planWithEvidence(paths,deps);
  return {entries,otherHuman,digest:settleDigest(entries,otherHuman)};
}

export function settleDigest(entries: readonly SettleEntry[], otherHuman = false): string {
  const paths = entries.filter(entry => entry.kind === "settle").map(entry => entry.path).sort();
  const held = entries.filter(entry => entry.kind === "hold").map(entry => entry.path).sort();
  return createHash("sha256").update(JSON.stringify({ version: 1, settle: paths, held, otherHuman })).digest("hex");
}

function canonicalPath(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && !/[\0-\x1f\x7f]/.test(path);
}

function checkPathSet(paths: readonly string[]): void {
  const set = new Set(paths);
  if (set.size !== paths.length) throw new Error("duplicate-path");
  for (const path of paths) {
    if (!canonicalPath(path)) throw new Error("invalid-path");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (path.endsWith(suffix) && set.has(path.slice(0, -suffix.length))) throw new Error("overlapping-paths");
    }
    let index = path.indexOf("-mj", path.lastIndexOf("/") + 1);
    while (index !== -1) {
      if (set.has(path.slice(0, index))) throw new Error("overlapping-paths");
      index = path.indexOf("-mj", index + 3);
    }
  }
}

function privateDirectory(path: string): Stats {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0 || realpathSync(path) !== path) throw new Error("invalid-directory");
  return stat;
}

function readPaths(file: string): string[] {
  if (!canonicalPath(file)) throw new Error("invalid-input");
  const parent = privateDirectory(dirname(file));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd), leaf = lstatSync(file);
    if (!before.isFile() || !leaf.isFile() || before.nlink !== 1 || before.size > 16 * 1024 * 1024 || (before.mode & 0o777) !== 0o600 ||
        (process.getuid && before.uid !== process.getuid()) || before.dev !== leaf.dev || before.ino !== leaf.ino) throw new Error("invalid-input");
    const buffer = Buffer.allocUnsafe(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const bytes = buffer.subarray(0, size), after = fstatSync(fd), current = lstatSync(file), currentParent = privateDirectory(dirname(file));
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.ino !== before.ino || after.dev !== before.dev ||
        current.ino !== before.ino || current.dev !== before.dev || current.nlink !== 1 || (current.mode & 0o777) !== 0o600 ||
        currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || bytes.length !== before.size) throw new Error("input-changed");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const paths = text === "" ? [] : text.replace(/\n$/, "").split("\n");
    if (paths.some(path => !canonicalPath(path)) || new Set(paths).size !== paths.length) throw new Error("invalid-input");
    return paths;
  } finally { closeSync(fd); }
}

function reserveOutput(dir: number, file: string): number {
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (process.platform === "linux") {
    return openSync(`/proc/self/fd/${dir}/${basename(file)}`, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
  }
  if (process.platform !== "darwin") throw new Error("invalid-output");
  // Darwin has no /proc/self/fd traversal and Node exposes no openat. Reserve
  // relative to the inherited directory, then require that inode before writing.
  const identity = execFileSync("/usr/bin/perl", ["-e", `
    use Fcntl qw(O_WRONLY O_CREAT O_EXCL O_NOFOLLOW);
    open(my $dir, "<&=3") or die; chdir($dir) or die;
    sysopen(my $out, $ARGV[0], O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0600) or die;
    print join(":", (stat($out))[0,1]);
  `, "--", basename(file)], { env: {}, stdio: ["ignore", "pipe", "pipe", dir], encoding: "utf8", timeout: 5000 });
  const fd = openSync(file, flags);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || `${st.dev}:${st.ino}` !== identity) throw new Error("invalid-output");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

function writePlan(file: string, produce: () => unknown): void {
  if (!canonicalPath(file)) throw new Error("invalid-output");
  if (!trustedDirectory(dirname(file))) throw new Error("invalid-output");
  const parent = dirname(file), stat = privateDirectory(parent);
  const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const checked = fstatSync(dir);
    if (checked.dev !== stat.dev || checked.ino !== stat.ino || (checked.mode & 0o077) !== 0 || (process.getuid && checked.uid !== process.getuid())) throw new Error("invalid-output");
    const fd = reserveOutput(dir, file);
    try {
      fchmodSync(fd, 0o600);
      const reserved = fstatSync(fd), reservedLeaf = lstatSync(file);
      if (!reserved.isFile() || reserved.nlink !== 1 || reserved.dev !== reservedLeaf.dev || reserved.ino !== reservedLeaf.ino) throw new Error("invalid-output");
      const value = produce();
      writeFileSync(fd, `${JSON.stringify(value)}\n`);
      fsyncSync(fd);
      const saved = fstatSync(fd), leaf = lstatSync(file);
      if (!saved.isFile() || saved.nlink !== 1 || (saved.mode & 0o777) !== 0o600 || (process.getuid && saved.uid !== process.getuid()) || saved.dev !== leaf.dev || saved.ino !== leaf.ino) throw new Error("invalid-output");
    } finally { closeSync(fd); }
    const current = privateDirectory(parent);
    if (current.dev !== checked.dev || current.ino !== checked.ino) throw new Error("invalid-output");
    fsyncSync(dir);
  } finally { closeSync(dir); }
}

function summary(entries: readonly SettleEntry[], digest: string, artifact?: SettleArtifact): string {
  const counts = { clean: 0, settle: 0, hold: 0 };
  const reasons: Record<string, number> = {};
  for (const entry of entries) {
    counts[entry.kind]++;
    if (entry.kind === "hold") {
      const key = entry.reason.startsWith("held:") ? "held" : entry.reason;
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
  }
  const resultReasons: Record<string, number> = {};
  for (const item of artifact?.held ?? []) {
    const key = item.reason.startsWith("held:") ? "held" : item.reason;
    resultReasons[key] = (resultReasons[key] ?? 0) + 1;
  }
  return `${JSON.stringify({ digest, counts, reasons, ...(artifact ? { results: { settled: artifact.settled.length, held: artifact.held.length, clean: artifact.clean.length, reasons: resultReasons } } : {}) })}\n`;
}

export function runSettleCli(args: readonly string[], io: { out(text: string): void; err(text: string): void }, deps: SettleDeps = { holders: productionHolders }): number {
  const options = new Map<string, string>();
  if (args.length !== 4 && args.length !== 6) { io.err("Invalid settle arguments: invalid-input.\n"); return 2; }
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!["--paths-file", "--out", "--confirm"].includes(key) || options.has(key) || !value || value.startsWith("--")) { io.err("Invalid settle arguments: invalid-input.\n"); return 2; }
    options.set(key, value);
  }
  const input = options.get("--paths-file"), output = options.get("--out"), confirm = options.get("--confirm");
  if (!input || !output || !canonicalPath(input) || !canonicalPath(output) || (confirm !== undefined && !/^[a-f0-9]{64}$/.test(confirm))) {
    io.err("Invalid settle arguments: invalid-input.\n"); return 2;
  }
  try {
    const paths = readPaths(input);
    if (paths.some(path => output === path || output === `${path}-wal` || output === `${path}-shm` || output === `${path}-journal` || output.startsWith(`${path}-mj`))) throw new Error("invalid-output");
    const { entries, skippedUids, fallbackProcesses, otherHuman } = planWithEvidence(paths, deps), digest = settleDigest(entries, otherHuman);
    const plan = { version: 1, digest, entries, skippedUids, fallbackProcesses, otherHuman };
    let result: SettleArtifact | undefined, stopped: SettleStopped | undefined;
    writePlan(output, () => {
      if (confirm === undefined) return plan;
      if (confirm !== digest) {
        result = { version: 1, digest, settled: [], held: [], clean: [] };
        return { plan, results: result, error: { code: "digest-mismatch" } };
      }
      try { result = settleStores(entries, deps, otherHuman); }
      catch (error) {
        if (!(error instanceof SettleStopped)) throw error;
        result = error.artifact; stopped = error;
      }
      return { plan, results: result };
    });
    if (confirm !== undefined && confirm !== digest) throw new Error("digest-mismatch");
    if (stopped) throw stopped;
    io.out(summary(entries, digest, result));
    return 0;
  } catch (error) {
    const code = error instanceof SettleStopped ? error.artifact.stopped!.code : reasonCode(error);
    const cause = error instanceof SettleStopped ? error.cause : error;
    const detail = cause instanceof Error && /^holder-scan-failed:[A-Z][A-Z0-9]{0,15}$/.test(cause.message) ? cause.message : code;
    io.err(code === "main-changed" ? `Settle failed: ${MAIN_CHANGED}.\n` : `Settle refused: ${detail}.\n`);
    return 1;
  }
}
