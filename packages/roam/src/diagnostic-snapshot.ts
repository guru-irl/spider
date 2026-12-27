import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertTestDbPath, openDbReadOnly, type Db } from "@spider/db-core";
import { Changed, Unpublished, fileStamp, ownedFileStat, performSnapshotFileRequest, stamp, timestampWindowMs, walIndex, type SnapshotSource } from "./diagnostic-snapshot-files";
import { snapshotFileRequest } from "./diagnostic-snapshot-process";

const snapshots = new Set<string>();
let cleanupRegistered = false;
function cleanup(directory: string): void {
  snapshots.delete(directory);
  rmSync(directory, { recursive: true, force: true });
}
function register(directory: string): void {
  snapshots.add(directory);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once("exit", () => { for (const item of snapshots) { try { cleanup(item); } catch { /* process is exiting */ } } });
  }
}
function reuseStamps(file: string) {
  try {
    const walFile = `${file}-wal`, shmFile = `${file}-shm`;
    const db = ownedFileStat(file), wal = ownedFileStat(walFile), shm = ownedFileStat(shmFile);
    if (!db || (wal === null) !== (shm === null)) return undefined;
    const now = BigInt(Date.now()) * 1_000_000n;
    const fineCutoff = now - BigInt(timestampWindowMs) * 1_000_000n;
    const coarseCutoff = now - 2_500_000_000n;
    // Whole-second stamps may come from a filesystem with up to 2 s ticks.
    // This reuse guard does not change validation or timing for a fresh copy.
    const tooRecent = (time: bigint) => time > (time % 1_000_000_000n === 0n ? coarseCutoff : fineCutoff);
    if ([db, wal, shm].some(stat => stat && (tooRecent(stat.mtimeNs) || tooRecent(stat.ctimeNs)))) return undefined;
    const main = stamp(db), walStamp = wal && stamp(wal), shmStamp = shm && stamp(shm);
    return { main, walStamp, shmStamp, walIdentity: wal && stamp(wal, false), shmIdentity: shm && stamp(shm, false) };
  } catch { return undefined; }
}

function reuseKey(file: string, source = reuseStamps(file)): string | undefined {
  if (!source) return undefined;
  const { main, walStamp, shmStamp } = source;
  const walFile = `${file}-wal`, shmFile = `${file}-shm`;
  try {
    // SQLite publishes commits in shared memory without necessarily changing
    // the SHM timestamps. A reuse decision always has to read the header.
    const index = shmStamp === null ? null : snapshotFileRequest({ kind: "index", file: shmFile, expected: shmStamp });
    if (fileStamp(file) !== main || fileStamp(walFile) !== walStamp || fileStamp(shmFile) !== shmStamp) return undefined;
    return [main, walStamp, shmStamp, index].join("|");
  } catch { return undefined; }
}

type OpenSnapshot = (file: string) => Db | undefined;
interface DiagnosticSnapshotReader {
  open: OpenSnapshot;
  unchanged(file: string, db: Db): boolean;
  memo<T>(inspect: (db: Db) => T): ((file: string, read?: OpenSnapshot) => T | undefined) & { remember(file: string, db: Db): void };
}

/** Track verified observations without extending any snapshot's lifetime. */
export function createDiagnosticSnapshotReader(): DiagnosticSnapshotReader {
  const keys = new WeakMap<Db, string>();
  const open = (file: string): Db | undefined => {
    const source = reuseStamps(file);
    if (!source) return openDiagnosticSnapshot(file);
    let key: string | undefined;
    const db = openDiagnosticSnapshot(file, copied => {
      const after = reuseStamps(file);
      if (copied.main === source.main && copied.walIdentity === source.walIdentity && copied.shmIdentity === source.shmIdentity &&
          after?.main === source.main && after.walStamp === source.walStamp && after.shmStamp === source.shmStamp) {
        key = [source.main, source.walStamp, source.shmStamp, copied.index].join("|");
      }
    });
    if (db && key) keys.set(db, key);
    return db;
  };
  return {
    open,
    unchanged(file: string, db: Db): boolean {
      const key = keys.get(db);
      return key !== undefined && reuseKey(file) === key;
    },
    memo<T>(inspect: (db: Db) => T) {
      const observations = new Map<string, { key: string; value: T }>();
      const remember = (file: string, db: Db, value: T) => {
        const key = keys.get(db);
        if (key && (observations.has(file) || observations.size < 4096)) observations.set(file, { key, value });
      };
      const readMemo = (file: string, read = open) => {
        const prior = observations.get(file);
        if (prior && reuseKey(file) === prior.key) return prior.value;
        const db = read(file);
        if (!db) return undefined;
        let value: T;
        try { value = inspect(db); } finally { db.close(); }
        remember(file, db, value);
        return value;
      };
      return Object.assign(readMemo, { remember(file: string, db: Db) {
        if (keys.has(db)) remember(file, db, inspect(db));
      } });
    },
  };
}
/** A bounded snapshot at an observed WAL commit, removed on close. */
export function openDiagnosticSnapshot(file: string, observedSource?: (source: SnapshotSource) => void): Db | undefined {
  assertTestDbPath(file);
  let unpublished: { fingerprint: string; attempts: number } | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const previousUnpublished = unpublished;
    unpublished = undefined;
    const main = fileStamp(file);
    if (main === null) return undefined;
    const directory = mkdtempSync(join(tmpdir(), "spider-roam-inspect-"));
    register(directory);
    try {
      const { source, indexMoving, limit } = snapshotFileRequest({ kind: "copy", file, directory, main });
      const copy = join(directory, "snapshot.db");
      const db = openDbReadOnly(copy);
      if (!db) throw new Error("Diagnostic snapshot disappeared");
      try {
        const pages = db.pragma("page_count"); // Force private WAL recovery.
        if (limit) {
          // Nobody else opens the private copy, so losing its locks here is harmless.
          const recovered = walIndex(Buffer.from(performSnapshotFileRequest({ kind: "index", file: `${copy}-shm` }), "hex"));
          if (recovered.frames !== limit.frames || limit.frames !== 0 &&
              (pages !== limit.pages || recovered.first !== limit.first || recovered.second !== limit.second)) throw new Changed();
        }
        if (!indexMoving) observedSource?.(source);
        return { ...db, close() { try { db.close(); } finally { cleanup(directory); } } };
      } catch (error) { db.close(); throw error; }
    } catch (caught) {
      cleanup(directory);
      let error = caught;
      if (error instanceof Unpublished) {
        unpublished = { fingerprint: error.fingerprint, attempts: previousUnpublished?.fingerprint === error.fingerprint ? previousUnpublished.attempts + 1 : 1 };
        // A live writer can leave complete commit frames ahead of publication
        // on every copy. Only the same tail and index on all attempts persist.
        if (unpublished.attempts !== 3) error = new Changed();
      }
      if (error instanceof Changed && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error("Cannot prepare a diagnostic snapshot");
}
