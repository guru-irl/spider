import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, readdirSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

const MAIN_CHANGED = "main-changed: concurrent writer or unexpected write; run stopped";

export type HoldReason = "wal-nonempty" | "hot-journal" | `held:${number}` | "not-regular" | "owner" | "symlink" | "multi-link" | "case-variant" | "sidecar-alias" | "holder-unknown" | "changed";
export type SettleEntry = { path: string; kind: "clean" } | { path: string; kind: "settle" } | { path: string; kind: "hold"; reason: HoldReason };
type HolderScan = Map<string, readonly number[]> & { skippedUids?: Record<string, number>; fallbackProcesses?: number; requiresPrivate?: boolean };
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

export function settleStores(entries: readonly SettleEntry[], deps: SettleDeps): SettleArtifact {
  const artifact: SettleArtifact = { version: 1, digest: settleDigest(entries), settled: [], held: [], clean: [] };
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
    try { scanned = planWithEvidence(chunk.map(entry => entry.path), deps); }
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

export function assertVisibleProcMounts(mounts: string): void {
  const proc = mounts.split("\n").map(line => line.split(" ")).filter(fields => fields[1] === "/proc" && fields[2] === "proc");
  if (!proc.length || proc.some(fields => !fields[3] || fields[3].split(",").some(option => option.startsWith("hidepid=") && option !== "hidepid=0" && option !== "hidepid=off"))) {
    throw new Error("holder-scan-unavailable");
  }
}

export function productionHolders(paths: readonly string[], options: { platform?: NodeJS.Platform; procRoot?: string } = {}): HolderScan {
  const files = [...new Set(paths)], wanted = new Set(files);
  const skippedUids: Record<string, number> = {};
  let requiresPrivate = false, fallbackProcesses = 0;
  if (!files.length) return new Map();
  const found = new Map<string, Set<number>>();
  const add = (path: string, pid: number) => {
    if (!wanted.has(path)) throw new Error("holder-scan-unmapped");
    const pids = found.get(path) ?? new Set<number>();
    pids.add(pid); found.set(path, pids);
  };
  if ((options.platform ?? process.platform) === "darwin") {
    if (!process.getuid) throw new Error("holder-scan-failed");
    const uid = process.getuid();
    const processes = spawnSync("/bin/ps", ["-axo", "ruid="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (processes.error || processes.signal || processes.status !== 0 || processes.stderr || !processes.stdout.trim()) throw new Error("holder-scan-failed");
    for (const line of processes.stdout.trim().split("\n")) {
      const text = line.trim();
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("holder-scan-invalid");
      const other = Number(text);
      if (other !== uid) {
        skippedUids[other] = (skippedUids[other] ?? 0) + 1;
        if (other >= 501) requiresPrivate = true;
      }
    }
    // lsof is scoped to this UID; system accounts and root are trusted.
    for (let i = 0; i < files.length; i += 200) {
      const chunk = files.slice(i, i + 200), requested = new Set(chunk);
      const output = spawnSync("/usr/sbin/lsof", ["-a", "-u", String(uid), "-F", "pn", "--", ...chunk], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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
  } else if ((options.platform ?? process.platform) === "linux") {
    const proc = options.procRoot ?? "/proc";
    const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
    const vanished = (error: unknown) => ["ENOENT", "ESRCH"].includes(errno(error));
    const denied = (error: unknown) => ["EACCES", "EPERM"].includes(errno(error));
    const failed = (error: unknown): Error => {
      const code = errno(error);
      return new Error(`holder-scan-failed:${/^[A-Z][A-Z0-9]{0,15}$/.test(code) ? code : "UNKNOWN"}`);
    };
    let mounts: string, names: string[], locks: string;
    try { mounts = readFileSync(join(proc, "mounts"), "utf8"); names = readdirSync(proc); }
    catch { throw new Error("holder-scan-failed"); }
    assertVisibleProcMounts(mounts);
    for (const name of names) {
      if (!/^[1-9][0-9]*$/.test(name)) continue;
      let stat: string, status: string;
      try { stat = readFileSync(join(proc, name, "stat"), "utf8"); }
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      const state = /^\d+ \([\s\S]*\) ([A-Za-z]) /.exec(stat)?.[1];
      if (!state) throw new Error("holder-scan-failed");
      if (state === "Z" || state === "X" || state === "x") continue;
      try { status = readFileSync(join(proc, name, "status"), "utf8"); }
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      const match = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
      if (!match || !process.getuid) throw new Error("holder-scan-failed");
      const uids = match.slice(1).map(Number), uid = uids[0];
      if (uids.some(value => !Number.isSafeInteger(value))) throw new Error("holder-scan-failed");
      if (!uids.includes(process.getuid())) {
        skippedUids[uid] = (skippedUids[uid] ?? 0) + 1;
        fallbackProcesses++;
        continue;
      }
      const dir = join(proc, name, "fd");
      let descriptors: string[];
      try { descriptors = readdirSync(dir); } catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      let usedFallback = false;
      for (const descriptor of descriptors) {
        let target: string;
        try { target = readlinkSync(join(dir, descriptor)); } catch (error) {
          if (vanished(error)) continue;
          if (denied(error)) { usedFallback = true; continue; }
          throw failed(error);
        }
        if (wanted.has(target)) add(target, Number(name));
      }
      if (usedFallback) fallbackProcesses++;
    }
    try { locks = readFileSync(join(proc, "locks"), "utf8"); }
    catch { throw new Error("holder-scan-failed"); }
    const inodes = new Map<string, string[]>();
    for (const file of files) {
      try {
        const stat = lstatSync(file, { bigint: true });
        // Linux fs/locks.c prints MAJOR:MINOR in hex and inode in decimal.
        // See proc_locks(5), field 6 and kernel fs/locks.c lock_get_status().
        const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & 0xfffff000n);
        const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & 0xffffff00n);
        const key = `${major}:${minor}:${stat.ino}`;
        inodes.set(key, [...(inodes.get(key) ?? []), file]);
      } catch (error) { if (!vanished(error)) throw new Error("holder-scan-failed"); }
    }
    for (const line of locks.split("\n")) {
      if (!line.trim()) continue;
      const match = /(?:^|\s)(-?\d+)\s+([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)(?=\s)/.exec(line);
      if (!match) throw new Error("holder-scan-failed");
      const key = `${BigInt(`0x${match[2]}`)}:${BigInt(`0x${match[3]}`)}:${BigInt(match[4])}`;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid)) throw new Error("holder-scan-failed");
      for (const file of inodes.get(key) ?? []) add(file, pid);
    }
  } else throw new Error("holder-scan-unsupported");
  return Object.assign(new Map([...found].map(([path, pids]) => [path, [...pids].sort((a, b) => a - b)])), { skippedUids, fallbackProcesses, requiresPrivate });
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
    const db = deps.open ? deps.open(path) : new Database(path, { fileMustExist: true });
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
    return files.every(file => (lstatSync(file).mode & 0o777) === 0o600);
  } catch { return false; }
}

type PlanEvidence = { entries: SettleEntry[]; skippedUids: Record<string, number>; fallbackProcesses: number; requiresPrivate: boolean; files: Map<string, readonly string[]> };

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
  const holders: HolderScan = allFiles.length ? deps.holders(allFiles) : new Map();
  const scannedFiles = new Map<string, readonly string[]>();
  const entries = candidates.map<SettleEntry>(({ entry, files }) => {
    if (entry.kind === "hold") return entry;
    let current: Candidate;
    try { current = inspect(entry.path); }
    catch (error) {
      if (error instanceof Error && error.message === "sidecar-changed") return { path: entry.path, kind: "hold", reason: "changed" };
      throw error;
    }
    if (current.entry.kind !== "settle") return current.entry;
    if (entry.kind !== "settle" || JSON.stringify(files) !== JSON.stringify(current.files)) return { path: entry.path, kind: "hold", reason: "changed" };
    const pids = new Set(files.flatMap(file => holders.get(file) ?? []));
    if (pids.size) return { path: entry.path, kind: "hold", reason: `held:${pids.size}` };
    if (holders.requiresPrivate && !privateFromOtherUsers(files)) return { path: entry.path, kind: "hold", reason: "holder-unknown" };
    scannedFiles.set(entry.path, current.files);
    return current.entry;
  });
  return { entries, skippedUids: holders.skippedUids ?? {}, fallbackProcesses: holders.fallbackProcesses ?? 0, requiresPrivate: holders.requiresPrivate ?? false, files: scannedFiles };
}

export function planSettle(paths: string[], deps: SettleDeps): SettleEntry[] {
  return planWithEvidence(paths, deps).entries;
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

function writePlan(file: string, produce: () => unknown): void {
  if (!canonicalPath(file)) throw new Error("invalid-output");
  const parent = dirname(file), stat = privateDirectory(parent);
  const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const checked = fstatSync(dir);
    if (checked.dev !== stat.dev || checked.ino !== stat.ino || (checked.mode & 0o077) !== 0 || (process.getuid && checked.uid !== process.getuid())) throw new Error("invalid-output");
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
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
    const { entries, skippedUids, fallbackProcesses } = planWithEvidence(paths, deps), digest = settleDigest(entries);
    const plan = { version: 1, digest, entries, skippedUids, fallbackProcesses };
    let result: SettleArtifact | undefined, stopped: SettleStopped | undefined;
    writePlan(output, () => {
      if (confirm === undefined) return plan;
      if (confirm !== digest) {
        result = { version: 1, digest, settled: [], held: [], clean: [] };
        return { plan, results: result, error: { code: "digest-mismatch" } };
      }
      try { result = settleStores(entries, deps); }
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
