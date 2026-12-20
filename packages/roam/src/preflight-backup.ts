import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertNotPlantable } from "./preflight-launch.js";

const DEFAULT_BUDGET_MS = 10 * 60 * 1000;
const SPACE_MARGIN = 16n * 1024n * 1024n;

/** A guard must deny source writes, enforce the request budget, and reap its child before settling. */
export type BackupGuard = {
  run(request: { sources: readonly string[]; output: string; outputIdentity: { dev: string; ino: string }; budgetMs: number }): Promise<readonly { source: string; copy: string }[]>;
};
// The guard must pin Node, this source, and the absolute wrapper and addon paths.
// It passes the latter as argv[1] and argv[2], and the request on private stdin.
export const BACKUP_WORKER: string = `
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
if (!path.isAbsolute(process.argv[1]) || !path.isAbsolute(process.argv[2])) process.exit(1);
const Database = require(process.argv[1]);
const binding = process.argv[2];
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
if (!Array.isArray(request.sources) || request.sources.length > 64 || !path.isAbsolute(request.output) ||
    !request.outputIdentity || typeof request.outputIdentity.dev !== 'string' || !/^\\d+$/.test(request.outputIdentity.dev) ||
    typeof request.outputIdentity.ino !== 'string' || !/^\\d+$/.test(request.outputIdentity.ino) ||
    !Number.isSafeInteger(request.budgetMs) || request.budgetMs < 1 || request.budgetMs > 2147483647) process.exit(1);
const deadline = process.hrtime.bigint() + BigInt(request.budgetMs) * 1000000n;
const timer = setTimeout(() => process.exit(1), request.budgetMs);
function checkBudget() { if (process.hrtime.bigint() >= deadline) throw Error('Backup time budget exhausted'); }
function checkOutput() {
  const st = fs.lstatSync(request.output, { bigint: true });
  if (!st.isDirectory() || typeof process.getuid !== 'function' || st.uid !== BigInt(process.getuid()) ||
      st.dev !== BigInt(request.outputIdentity.dev) || st.ino !== BigInt(request.outputIdentity.ino) ||
      (st.mode & 0o7777n) !== 0o700n || fs.realpathSync(request.output) !== request.output) throw Error();
}
function checkSpace(bytes) {
  const space = fs.statfsSync(request.output, { bigint: true });
  if (space.bavail * space.bsize < (bytes * 11n + 9n) / 10n + ${SPACE_MARGIN}n) throw Error('Insufficient backup space');
}
function absentSidecars(source) { return ['-wal', '-shm', '-journal'].every(s => !fs.lstatSync(source + s, { throwIfNoEntry: false })); }
function digest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536);
    let n; while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) { checkBudget(); hash.update(buffer.subarray(0, n)); }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
(async () => {
  const result = [];
  for (const [i, source] of request.sources.entries()) {
    const copy = path.join(request.output, i + '.db');
    const before = fs.lstatSync(source, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || typeof process.getuid !== 'function' ||
        before.uid !== BigInt(process.getuid()) || fs.realpathSync(source) !== source) throw Error();
    checkOutput();
    const head = Buffer.alloc(20), fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let n; try { n = fs.readSync(fd, head, 0, 20, 0); } finally { fs.closeSync(fd); }
    const wal = n === 20 && head[18] === 2 && head[19] === 2;
    const sidecars = ['-wal', '-shm', '-journal'].map(s => !!fs.lstatSync(source + s, { throwIfNoEntry: false }));
    if (wal && (!sidecars[0] || !sidecars[1]) && sidecars.some(Boolean)) throw Error();
    const idle = wal && !sidecars.some(Boolean);
    const input = idle ? path.join(request.output, '.input-' + i + '.db') : source;
    let originalHash;
    if (idle) {
      originalHash = digest(source);
      if (!absentSidecars(source)) throw Error();
      fs.copyFileSync(source, input, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(input, 0o600);
      if (digest(input) !== originalHash || digest(source) !== originalHash || !absentSidecars(source)) throw Error();
    }
    fs.closeSync(fs.openSync(copy, 'wx', 0o600));
    const db = new Database(input, { readonly: true, fileMustExist: true, timeout: 1000, nativeBinding: binding });
    try {
      checkBudget();
      const pageSize = BigInt(db.pragma('page_size', { simple: true }));
      await db.backup(copy, { progress: info => {
        checkBudget();
        checkSpace(BigInt(info.remainingPages) * pageSize);
        return 128;
      } });
      checkBudget();
    } finally { db.close(); }
    const after = fs.lstatSync(source, { bigint: true });
    if (!after.isFile() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino ||
        before.uid !== after.uid || fs.realpathSync(source) !== source) throw Error();
    if (idle) {
      if (!absentSidecars(source) || digest(source) !== originalHash) throw Error();
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try { fs.unlinkSync(input + suffix); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    const dest = new Database(copy, { fileMustExist: true, timeout: 1000, nativeBinding: binding });
    try {
      if (dest.pragma('journal_mode = DELETE', { simple: true }) !== 'delete' ||
          dest.pragma('integrity_check', { simple: true }) !== 'ok') throw Error();
    } finally { dest.close(); }
    checkBudget();
    if (['-wal', '-shm', '-journal'].some(s => fs.existsSync(copy + s))) throw Error();
    result.push({ source, copy });
  }
  process.stdout.write(JSON.stringify(result));
})().then(() => clearTimeout(timer), error => {
  clearTimeout(timer);
  if (error.message === 'Backup time budget exhausted' || error.message === 'Insufficient backup space') process.stderr.write(error.message);
  process.exitCode = 1;
});
`;

const MAX_SOURCES = 64;
const SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
type Identity = { dev: bigint; ino: bigint; uid: bigint; size: bigint; mode: bigint };
function canonical(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error("Unsafe backup path");
}
function directory(path: string): Identity {
  canonical(path);
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory() || (typeof process.getuid === "function" && st.uid !== BigInt(process.getuid()))) throw new Error("Unsafe backup directory");
  return st;
}
function file(path: string, optional = false): Identity | null {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st && optional) return null;
  if (!st || !st.isFile() || st.nlink !== 1n || (typeof process.getuid === "function" && st.uid !== BigInt(process.getuid()))) throw new Error("Unsafe backup file");
  return st;
}
function sourceFile(path: string, optional = false): Identity | null {
  const st = file(path, optional);
  if (st && (st.mode & 0o022n) !== 0n) throw new Error("Unsafe backup file");
  return st;
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
function same(a: Identity | null, b: Identity | null): boolean {
  return a === null ? b === null : b !== null && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}
function outputFile(path: string): void {
  const st = file(path);
  if (!st || st.size < 100n) throw new Error("Invalid backup copy");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true }), header = Buffer.alloc(100);
    if (!same(st, opened) || (opened.mode & 0o7777n) !== 0o600n || readSync(fd, header, 0, 100, 0) !== 100 ||
        header.subarray(0, 16).toString("binary") !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) throw new Error("Invalid backup copy");
  } finally { closeSync(fd); }
}

/** The returned copies are independent local evidence, not a fleet-wide restore set. */
export async function backupStores(sources: readonly string[], scratch: string, guard: BackupGuard, options: { budgetMs?: number } = {}): Promise<ReadonlyMap<string, string>> {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 2147483647) throw new Error("Invalid backup time budget");
  if (!guard || typeof guard.run !== "function") throw new Error("Backup guard required");
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) throw new Error("Invalid backup sources"); sources = [...sources];
  const scratchStat = directory(scratch);
  assertNotPlantable([{ path: scratch, kind: "source-dir" }]);
  if ((lstatSync(scratch).mode & 0o7777) !== 0o700) throw new Error("Unsafe backup scratch");
  const identities = new Set<string>(); let bytes = 0n;
  const observed = sources.map(source => {
    canonical(source); assertNotPlantable([{ path: source, kind: "source-file" }]);
    const parent = dirname(source), parentStat = directory(parent);
    if (inside(scratch, source) || inside(parent, scratch)) throw new Error("Backup paths overlap");
    const parts = SIDECARS.map((suffix, index) => sourceFile(source + suffix, index !== 0));
    for (const part of parts) if (part) {
      const key = `${part.dev}:${part.ino}`;
      if (identities.has(key)) throw new Error("Aliased backup sources");
      identities.add(key);
      bytes += part.size;
    }
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(100);
      const opened = fstatSync(fd, { bigint: true });
      if (!same(parts[0], opened) || (opened.mode & 0o022n) !== 0n) throw new Error("Backup source changed");
      const count = readSync(fd, header, 0, 100, 0);
      if (count < 100 && opened.size !== 0n) throw new Error("Invalid backup source header");
      if (count === 100 && header[18] === 2 && header[19] === 2 && (!parts[1] || !parts[2])) {
        if (parts[1] || parts[2] || parts[3]) throw new Error("Backup would create sidecar");
        bytes += opened.size; // The idle main file is also copied to private scratch.
      }
    } finally { closeSync(fd); }
    return { parts, parentStat };
  });
  const space = statfsSync(scratch, { bigint: true });
  if (space.bavail * space.bsize < (bytes * 11n + 9n) / 10n + SPACE_MARGIN) throw new Error("Insufficient backup space");
  assertNotPlantable([{ path: scratch, kind: "source-dir" }]);
  if (!same(scratchStat, directory(scratch))) throw new Error("Unsafe backup scratch");
  const output = mkdtempSync(join(scratch, "backup-"));
  const outputStat = directory(output);
  const names = sources.map((_, i) => `${i}.db`);
  try {
    assertNotPlantable([{ path: output, kind: "source-dir" }]);
    if (!same(scratchStat, directory(scratch))) throw new Error("Unsafe backup scratch");
    const rows = await guard.run({ sources: [...sources], output, outputIdentity: { dev: String(outputStat.dev), ino: String(outputStat.ino) }, budgetMs });
    assertNotPlantable([{ path: output, kind: "source-dir" }]);
    if (!same(scratchStat, directory(scratch)) || !same(outputStat, directory(output)) ||
        (lstatSync(scratch).mode & 0o7777) !== 0o700 || (lstatSync(output).mode & 0o7777) !== 0o700 ||
        !Array.isArray(rows) || rows.length !== sources.length) throw new Error("Invalid backup result");
    const result = new Map<string, string>();
    for (const [i, source] of sources.entries()) {
      canonical(source); assertNotPlantable([{ path: source, kind: "source-file" }]);
      if (!same(observed[i].parentStat, directory(dirname(source))) ||
          SIDECARS.some((suffix, n) => !same(observed[i].parts[n], sourceFile(source + suffix, n !== 0)))) throw new Error("Backup source changed");
      const copy = join(output, names[i]);
      if (!rows.some(row => row?.source === source && row.copy === copy)) throw new Error("Invalid backup result");
      outputFile(copy); result.set(source, copy);
    }
    if (readdirSync(output).sort().join("\0") !== [...names].sort().join("\0")) throw new Error("Unexpected backup output");
    return result;
  } catch (error) {
    // Only delete the names in our owned manifest and only under the original directory.
    let safe = false;
    try {
      assertNotPlantable([{ path: output, kind: "source-dir" }]);
      safe = same(outputStat, directory(output)) && same(scratchStat, directory(scratch));
    } catch { /* Do not clean through an unsafe path. */ }
    if (safe) {
      for (const name of [...names, ...sources.map((_, i) => `.input-${i}.db`)]) for (const suffix of SIDECARS) {
        try { unlinkSync(join(output, name + suffix)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      }
      rmdirSync(output);
    }
    throw error;
  }
}
