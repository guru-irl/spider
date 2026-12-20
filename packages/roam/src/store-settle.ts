import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, readdirSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

const MAIN_CHANGED = "main-changed: concurrent writer or unexpected write; run stopped";

export type HoldReason = "wal-nonempty" | "hot-journal" | `held:${number}` | "not-regular" | "owner" | "symlink" | "multi-link";
export type SettleEntry = { path: string; kind: "clean" } | { path: string; kind: "settle" } | { path: string; kind: "hold"; reason: HoldReason };
export type SettleDeps = { holders(paths: readonly string[]): Map<string, readonly number[]>; open?: (path: string) => { prepare(sql: string): { get(): unknown }; close(): void } };
export type AfterHoldReason = HoldReason | "already-clean" | "sidecars-remain";
export type SettleResult = { path: string; kind: "settled"; mainSha256: string } | { path: string; kind: "held-after"; reason: AfterHoldReason };
export type SettleArtifact = { version: 1; settled: { path: string; mainSha256: string }[]; held: { path: string; reason: AfterHoldReason }[] };

export function settleStores(entries: readonly SettleEntry[], deps: SettleDeps): SettleArtifact {
  const artifact: SettleArtifact = { version: 1, settled: [], held: [] };
  const ordered = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  checkPathSet(ordered.map(entry => entry.path));
  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i];
    if (entry.kind === "hold") artifact.held.push({ path: entry.path, reason: entry.reason });
    else if (entry.kind === "settle") {
      const result = settleOne(entry.path, deps);
      if (result.kind === "settled") artifact.settled.push({ path: entry.path, mainSha256: result.mainSha256 });
      else artifact.held.push({ path: entry.path, reason: result.reason });
    }
  }
  return artifact;
}

export function assertVisibleProcMounts(mounts: string): void {
  const proc = mounts.split("\n").map(line => line.split(" ")).filter(fields => fields[1] === "/proc" && fields[2] === "proc");
  if (!proc.length || proc.some(fields => !fields[3] || fields[3].split(",").some(option => option.startsWith("hidepid=") && option !== "hidepid=0" && option !== "hidepid=off"))) {
    throw new Error("holder-scan-unavailable");
  }
}

export function productionHolders(paths: readonly string[]): Map<string, readonly number[]> {
  const files = [...new Set(paths)], wanted = new Set(files);
  if (!files.length) return new Map();
  const found = new Map<string, Set<number>>();
  const add = (path: string, pid: number) => {
    if (!wanted.has(path)) throw new Error("holder-scan-unmapped");
    const pids = found.get(path) ?? new Set<number>();
    pids.add(pid); found.set(path, pids);
  };
  if (process.platform === "darwin") {
    for (let i = 0; i < files.length; i += 200) {
      const chunk = files.slice(i, i + 200), requested = new Set(chunk);
      const output = spawnSync("/usr/sbin/lsof", ["-F", "pn", "--", ...chunk], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      if (output.error || output.signal || ![0, 1].includes(output.status ?? -1) || output.stderr || (output.status === 0 && !output.stdout)) throw new Error("holder-scan-failed");
      let pid = 0, pendingName = false, fileSeen = false;
      for (const line of output.stdout.split("\n")) {
        if (!line) continue;
        if (line.startsWith("p")) {
          if (pendingName || (pid && !fileSeen)) throw new Error("holder-scan-invalid");
          pid = Number(line.slice(1)); fileSeen = false;
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("holder-scan-invalid");
        } else if (line.startsWith("f") && pid && line.length > 1 && !pendingName) {
          pendingName = true; fileSeen = true;
        } else if (line.startsWith("n") && pid && pendingName && requested.has(line.slice(1))) {
          add(line.slice(1), pid); pendingName = false;
        } else throw new Error("holder-scan-invalid");
      }
      if (pendingName || (pid && !fileSeen)) throw new Error("holder-scan-invalid");
    }
  } else if (process.platform === "linux") {
    assertVisibleProcMounts(readFileSync("/proc/mounts", "utf8"));
    const vanished = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
    for (const name of readdirSync("/proc")) {
      if (!/^[1-9][0-9]*$/.test(name)) continue;
      const dir = `/proc/${name}/fd`;
      let descriptors: string[];
      try { descriptors = readdirSync(dir); } catch (error) { if (vanished(error)) continue; throw new Error("holder-scan-failed"); }
      for (const descriptor of descriptors) {
        let target: string;
        try { target = readlinkSync(`${dir}/${descriptor}`); } catch (error) { if (vanished(error)) continue; throw new Error("holder-scan-failed"); }
        if (wanted.has(target)) add(target, Number(name));
      }
    }
  } else throw new Error("holder-scan-unsupported");
  return new Map([...found].map(([path, pids]) => [path, [...pids].sort((a, b) => a - b)]));
}

type Candidate = { entry: SettleEntry; files: string[] };

function inspect(path: string): Candidate {
  if (!isAbsolute(path) || normalize(path) !== path || /[\0-\x1f\x7f]/.test(path)) throw new Error("invalid-path");
  const hold = (reason: HoldReason): Candidate => ({ entry: { path, kind: "hold", reason }, files: [] });
  let names: string[];
  try {
    if (realpathSync(dirname(path)) !== dirname(path)) throw new Error("invalid-path");
    names = readdirSync(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return hold("not-regular");
    throw error;
  }
  const name = basename(path);
  const sidecars = names.filter(n => n === `${name}-wal` || n === `${name}-shm` || n === `${name}-journal` || n.startsWith(`${name}-mj`)).sort().map(n => join(dirname(path), n));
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
  if (!sidecars.length) return { entry: { path, kind: "clean" }, files: [] };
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
  let entry = planSettle([path], deps)[0];
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  const before = mainEvidence(path);
  try { entry = planSettle([path], deps)[0]; }
  catch (error) { assertMainIdentity(path, before); throw error; }
  assertMainIdentity(path, before);
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  try { entry = inspect(path).entry; }
  catch (error) { assertMainIdentity(path, before); throw error; }
  assertMainIdentity(path, before);
  if (entry.kind !== "settle") return { path, kind: "held-after", reason: entry.kind === "hold" ? entry.reason : "already-clean" };
  let failed = false, failure: unknown;
  try {
    const db = deps.open ? deps.open(path) : new Database(path, { fileMustExist: true });
    try { db.prepare("SELECT count(*) FROM sqlite_schema").get(); } finally { db.close(); }
  } catch (error) { failed = true; failure = error; }
  let after: MainEvidence;
  try { after = mainEvidence(path); } catch { throw new Error(MAIN_CHANGED); }
  if (before.sha256 !== after.sha256 || before.size !== after.size || before.dev !== after.dev || before.ino !== after.ino) throw new Error(MAIN_CHANGED);
  if (failed) throw failure;
  const names = readdirSync(dirname(path)), name = basename(path);
  if (names.some(n => n === `${name}-wal` || n === `${name}-shm` || n === `${name}-journal` || n.startsWith(`${name}-mj`))) {
    return { path, kind: "held-after", reason: "sidecars-remain" };
  }
  return { path, kind: "settled", mainSha256: after.sha256 };
}

export function planSettle(paths: string[], deps: SettleDeps): SettleEntry[] {
  checkPathSet(paths);
  const candidates = paths.map(inspect);
  const allFiles = candidates.flatMap(candidate => candidate.files);
  const holders = allFiles.length ? deps.holders(allFiles) : new Map<string, readonly number[]>();
  return candidates.map<SettleEntry>(({ entry, files }) => {
    if (entry.kind === "hold") return entry;
    const current = inspect(entry.path);
    if (current.entry.kind !== "settle") return current.entry;
    if (entry.kind !== "settle" || JSON.stringify(files) !== JSON.stringify(current.files)) throw new Error("sidecar-changed");
    const pids = new Set(files.flatMap(file => holders.get(file) ?? []));
    return pids.size ? { path: entry.path, kind: "hold", reason: `held:${pids.size}` } : current.entry;
  });
}

export function settleDigest(entries: readonly SettleEntry[]): string {
  const paths = entries.filter(entry => entry.kind === "settle").map(entry => entry.path).sort();
  return createHash("sha256").update(JSON.stringify({ version: 1, settle: paths })).digest("hex");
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

function writePlan(file: string, value: unknown): void {
  if (!canonicalPath(file)) throw new Error("invalid-output");
  const parent = dirname(file), stat = privateDirectory(parent);
  const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const checked = fstatSync(dir);
    if (checked.dev !== stat.dev || checked.ino !== stat.ino || (checked.mode & 0o077) !== 0 || (process.getuid && checked.uid !== process.getuid())) throw new Error("invalid-output");
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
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
  return `${JSON.stringify({ digest, counts, reasons, ...(artifact ? { results: { settled: artifact.settled.length, held: artifact.held.length, reasons: resultReasons } } : {}) })}\n`;
}

export function runSettleCli(args: readonly string[], io: { out(text: string): void; err(text: string): void }, deps: SettleDeps = { holders: productionHolders }): number {
  const options = new Map<string, string>();
  if (args.length !== 4 && args.length !== 6) { io.err("Invalid settle arguments.\n"); return 2; }
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!["--paths-file", "--out", "--confirm"].includes(key) || options.has(key) || !value || value.startsWith("--")) { io.err("Invalid settle arguments.\n"); return 2; }
    options.set(key, value);
  }
  const input = options.get("--paths-file"), output = options.get("--out"), confirm = options.get("--confirm");
  if (!input || !output || !canonicalPath(input) || !canonicalPath(output) || (confirm !== undefined && !/^[a-f0-9]{64}$/.test(confirm))) {
    io.err("Invalid settle arguments.\n"); return 2;
  }
  try {
    const paths = readPaths(input);
    if (paths.some(path => output === path || output === `${path}-wal` || output === `${path}-shm` || output === `${path}-journal` || output.startsWith(`${path}-mj`))) throw new Error("invalid-output");
    const entries = planSettle(paths, deps), digest = settleDigest(entries);
    writePlan(output, { version: 1, digest, entries });
    if (confirm !== undefined && confirm !== digest) { io.err("Settle refused: digest-mismatch.\n"); return 1; }
    const result = confirm === undefined ? undefined : settleStores(entries, deps);
    io.out(summary(entries, digest, result));
    return 0;
  } catch (error) {
    io.err(error instanceof Error && error.message === MAIN_CHANGED ? `Settle failed: ${MAIN_CHANGED}.\n` : "Settle refused.\n");
    return 1;
  }
}
