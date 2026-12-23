import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";

const recordSize = 512;
const limit = 256 * 1024;
const codes = new Set([
  "SQLITE_ERROR", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_IOERR", "SQLITE_FULL",
  "SQLITE_CORRUPT", "SQLITE_CANTOPEN", "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_TRIGGER",
  "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_FOREIGNKEY", "SQLITE_CONSTRAINT_NOTNULL",
]);
const sources = ["action.ts", "actions.ts", "status-action.ts", "query.ts", "store.ts", "assignments.ts",
  "authority.ts", "report-flow.ts", "report-preferences.ts", "reporter.ts", "report-input.ts", "report-model.ts",
  "snapshot.ts", "publish.ts", "requests.ts", "ledger-reviewer.ts", "memory-reviewer.ts", "review-candidates.ts", "review-verdict.ts",
  "complete.ts", "control.ts", "extension.js"];

// Keep only known file names and line numbers. Messages and arbitrary stack
// paths can contain session text, cursor tokens or corrupt stored JSON.
function frames(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") return [];
  return error.stack.split("\n").slice(1).flatMap(line => {
    for (const source of sources) {
      const marker = `/${source}`;
      const index = line.lastIndexOf(marker);
      if (index < 0) continue;
      const position = /^(?:\?build=[^:\s)]*)?:(\d{1,7}):(\d{1,7})(?:\)|$)/.exec(line.slice(index + marker.length));
      if (position) return [`${source}:${position[1]}:${position[2]}`];
    }
    return [];
  }).slice(0, 6);
}

export function isLedgerAuthorityError(error: unknown): boolean {
  return error instanceof Error &&
    (error.message === "Ledger authority changed." || error.message === "Ledger owner unavailable.");
}

/** Return a truthful log hint, or an unavailable message. Never use stderr. */
export function logLedgerError(area: "ledger" | "status", error: unknown): string {
  if (area === "ledger" && isLedgerAuthorityError(error)) return "";
  const unavailable = "Host diagnostic log unavailable.";
  let fd: number | undefined;
  try {
    const logs = join(paths.globalRoot, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    if (!lstatSync(logs).isDirectory()) return unavailable;
    const dir = join(logs, "ledger");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const directory = lstatSync(dir);
    if (!directory.isDirectory() || (process.getuid && directory.uid !== process.getuid())) return unavailable;
    if (process.platform !== "win32" && (directory.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    const file = join(dir, "host.log");
    fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) return unavailable;
    if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (info.size > limit) ftruncateSync(fd, limit);
    const ref = randomBytes(6).toString("hex");
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" && codes.has(error.code)
      ? error.code : undefined;
    const type = error instanceof SyntaxError ? "SyntaxError" : error instanceof TypeError ? "TypeError" : "Error";
    const text = JSON.stringify({ time: new Date().toISOString(), ref, area, type, code, frames: frames(error) });
    const record = Buffer.alloc(recordSize, 0x20);
    record.write(text.slice(0, recordSize - 1));
    record[recordSize - 1] = 0x0a;
    // Fixed-size slots bound the file even when several hosts write at once.
    // At capacity, overwrite a random slot; concurrent diagnostics may replace
    // each other, but cannot append past the limit.
    const slots = limit / recordSize;
    const slot = info.size < limit ? Math.floor(info.size / recordSize) : randomBytes(4).readUInt32BE() % slots;
    if (writeSync(fd, record, 0, recordSize, slot * recordSize) !== recordSize) return unavailable;
    return `Check ${file} (reference ${ref}).`;
  } catch { return unavailable; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* Diagnostics must not change the operation. */ } }
}
