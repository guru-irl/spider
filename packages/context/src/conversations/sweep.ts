import type { Db } from "@spider/db-core";
import { statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { listSessionFiles } from "../transcript.js";
import { catchUpFile, type CatchUpOptions } from "./catch-up.js";
import { membership, normalizeDirectory } from "./repository.js";
import { readSessionHeader } from "./session-file.js";
import { releaseLease, takeLease } from "./store.js";

export interface SweepInput { directories: string[]; sessions: { cwd: string; sessionDirectory?: string } }
export interface SweepOptions extends Omit<CatchUpOptions, "isMember"> { owner: string; now?(): number; leaseMs?: number }
export interface SweepResult { status: "swept" | "busy" | "cancelled"; files: number; inserted: number; droppedPositions: number }

const LEASE = "sweep";

function isMissing(path: string): boolean {
  try { statSync(path); return false; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export async function sweepRepository(db: Db, input: SweepInput, options: SweepOptions): Promise<SweepResult> {
  const { owner, now = Date.now, leaseMs = 60_000, pause = setImmediate } = options;
  const result: SweepResult = { status: "swept", files: 0, inserted: 0, droppedPositions: 0 };
  const take = () => takeLease(db, LEASE, owner, now(), leaseMs);
  if (!take()) return { ...result, status: "busy" };

  const lease = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lease.signal]) : lease.signal;
  const cancelled = (): SweepResult => ({ ...result, status: "cancelled" });
  const refresh = () => {
    if (!signal.aborted && !take()) lease.abort();
    return !signal.aborted;
  };
  try {
    if (signal.aborted) return cancelled();
    const isMember = membership(input.directories);
    const files = listSessionFiles(input.directories.map(normalizeDirectory), input.sessions).flatMap(file => {
      const header = readSessionHeader(file);
      if (!header || !isMember(header.cwd)) return [];
      const time = Date.parse(header.timestamp);
      return [{ file, time: Number.isFinite(time) ? time : Infinity }];
    });
    files.sort((a, b) => a.time - b.time || a.file.localeCompare(b.file));
    if (!refresh()) return cancelled();

    for (const { file } of files) {
      const caught = await catchUpFile(db, file, {
        ...options, isMember, signal,
        async pause() {
          await pause();
          refresh();
        },
      });
      result.inserted += caught.inserted;
      if (caught.status === "indexed") result.files++;
      // The final batch of a file does not call pause.
      if (!refresh()) return cancelled();
    }

    const positions = db.prepare("SELECT session_id, path FROM conversation_progress").all() as Array<{ session_id: string; path: string }>;
    const drop = db.prepare("DELETE FROM conversation_progress WHERE session_id = ? AND path = ?");
    for (const { session_id, path } of positions) {
      if (isMissing(path)) {
        // Catch-up may already have moved this checkpoint to a new path.
        result.droppedPositions += db.withRetry(() => drop.run(session_id, path).changes);
      }
    }
    return result;
  } finally {
    releaseLease(db, LEASE, owner);
  }
}
