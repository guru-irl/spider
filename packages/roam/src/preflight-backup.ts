import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A guard must deny source writes, enforce a 30s deadline, and reap its child before settling. */
export type BackupGuard = {
  run(request: { sources: readonly string[]; output: string }): Promise<readonly { source: string; copy: string }[]>;
};
// The guard must pin Node, this source, and the absolute wrapper and addon paths.
// It passes the latter as argv[1] and argv[2], and the request on private stdin.
export const BACKUP_WORKER = `
const fs = require('node:fs');
const path = require('node:path');
if (!path.isAbsolute(process.argv[1]) || !path.isAbsolute(process.argv[2])) process.exit(1);
const Database = require(process.argv[1]);
const binding = process.argv[2];
const deadline = Date.now() + 30000;
const timer = setTimeout(() => process.exit(1), 30000);
(async () => {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!Array.isArray(request.sources) || request.sources.length > 64 || !path.isAbsolute(request.output)) throw Error();
  let total = 0;
  const result = [];
  for (const [i, source] of request.sources.entries()) {
    const copy = path.join(request.output, i + '.db');
    const before = fs.lstatSync(source, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || fs.realpathSync(source) !== source) throw Error();
    fs.closeSync(fs.openSync(copy, 'wx', 0o600));
    const db = new Database(source, { readonly: true, fileMustExist: true, timeout: 1000, nativeBinding: binding });
    let pageSizeBytes = 0;
    try {
      const pageSize = db.pragma('page_size', { simple: true });
      const pages = db.pragma('page_count', { simple: true });
      if (!Number.isSafeInteger(pageSize * pages) || pageSize * pages > 268435456) throw Error();
      pageSizeBytes = pageSize * pages;
      total += pageSizeBytes;
      if (total > 536870912) throw Error();
      await db.backup(copy, { progress: info => {
        if (Date.now() >= deadline || info.totalPages * pageSize > 268435456 ||
            total - pageSize * pages + info.totalPages * pageSize > 536870912) throw Error();
        return 128;
      } });
    } finally { db.close(); }
    total += fs.statSync(copy).size - pageSizeBytes;
    if (total > 536870912) throw Error();
    const after = fs.lstatSync(source, { bigint: true });
    if (!after.isFile() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino ||
        fs.realpathSync(source) !== source) throw Error();
    const dest = new Database(copy, { fileMustExist: true, timeout: 1000, nativeBinding: binding });
    try {
      if (dest.pragma('journal_mode = DELETE', { simple: true }) !== 'delete' ||
          dest.pragma('integrity_check', { simple: true }) !== 'ok') throw Error();
    } finally { dest.close(); }
    if (['-wal', '-shm', '-journal'].some(s => fs.existsSync(copy + s))) throw Error();
    result.push({ source, copy });
  }
  process.stdout.write(JSON.stringify(result));
})().then(() => clearTimeout(timer), () => { clearTimeout(timer); process.exitCode = 1; });
`;

const MAX_SOURCES = 64;
const MAX_DB = 256n * 1024n * 1024n;
const MAX_TOTAL = 512n * 1024n * 1024n;
const SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
type Identity = { dev: bigint; ino: bigint; size: bigint };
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
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
function same(a: Identity | null, b: Identity | null): boolean {
  return a === null ? b === null : b !== null && a.dev === b.dev && a.ino === b.ino;
}
function outputFile(path: string): void {
  const st = file(path);
  if (!st || st.size < 100n || st.size > MAX_DB) throw new Error("Invalid backup copy");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true }), header = Buffer.alloc(100);
    if (!same(st, opened) || (opened.mode & 0o7777n) !== 0o600n || readSync(fd, header, 0, 100, 0) !== 100 ||
        header.subarray(0, 16).toString("binary") !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) throw new Error("Invalid backup copy");
  } finally { closeSync(fd); }
}

/** The returned copies are independent local evidence, not a fleet-wide restore set. */
export async function backupStores(sources: readonly string[], scratch: string, guard: BackupGuard): Promise<ReadonlyMap<string, string>> {
  if (!guard || typeof guard.run !== "function") throw new Error("Backup guard required");
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) throw new Error("Invalid backup sources"); sources = [...sources];
  const scratchStat = directory(scratch);
  if ((lstatSync(scratch).mode & 0o7777) !== 0o700) throw new Error("Unsafe backup scratch");
  const identities = new Set<string>(); let bytes = 0n;
  const observed = sources.map(source => {
    canonical(source); const parent = dirname(source), parentStat = directory(parent);
    if (inside(scratch, source) || inside(parent, scratch)) throw new Error("Backup paths overlap");
    const parts = SIDECARS.map((suffix, index) => file(source + suffix, index !== 0));
    for (const part of parts) if (part) {
      const key = `${part.dev}:${part.ino}`;
      if (identities.has(key)) throw new Error("Aliased backup sources");
      identities.add(key);
      if (part.size > MAX_DB) throw new Error("Backup source exceeds limit"); bytes += part.size;
    }
    return { parts, parentStat };
  });
  if (bytes > MAX_TOTAL) throw new Error("Backup sources exceed limit");
  const space = statfsSync(scratch, { bigint: true });
  if (space.bavail * space.bsize < bytes + 16n * 1024n * 1024n) throw new Error("Insufficient backup space");
  const output = mkdtempSync(join(scratch, "backup-"));
  const outputStat = directory(output);
  const names = sources.map((_, i) => `${i}.db`);
  try {
    const rows = await guard.run({ sources: [...sources], output });
    if (!same(scratchStat, directory(scratch)) || !same(outputStat, directory(output)) ||
        (lstatSync(scratch).mode & 0o7777) !== 0o700 || (lstatSync(output).mode & 0o7777) !== 0o700 ||
        !Array.isArray(rows) || rows.length !== sources.length) throw new Error("Invalid backup result");
    const result = new Map<string, string>();
    for (const [i, source] of sources.entries()) {
      canonical(source);
      if (!same(observed[i].parentStat, directory(dirname(source))) ||
          SIDECARS.some((suffix, n) => !same(observed[i].parts[n], file(source + suffix, n !== 0)))) throw new Error("Backup source changed");
      const copy = join(output, names[i]);
      if (!rows.some(row => row?.source === source && row.copy === copy)) throw new Error("Invalid backup result");
      outputFile(copy); result.set(source, copy);
    }
    if (readdirSync(output).sort().join("\0") !== [...names].sort().join("\0")) throw new Error("Unexpected backup output");
    return result;
  } catch (error) {
    // Only delete the names in our owned manifest and only under the original directory.
    if (same(outputStat, directory(output)) && same(scratchStat, directory(scratch))) {
      for (const name of names) for (const suffix of SIDECARS) {
        try { unlinkSync(join(output, name + suffix)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      }
      rmdirSync(output);
    }
    throw error;
  }
}
