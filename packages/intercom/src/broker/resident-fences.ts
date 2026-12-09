import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identifier } from "../roam-link-identifiers.js";

export interface ResidentFences {
  /** Any unreadable or unsafe marker is a fence, not evidence of absence. */
  has(sessionId: string): boolean;
  /** Returns null only for an absent marker; unsafe state throws. */
  read(sessionId: string): string | null;
  set(sessionId: string, fenceId: string): void;
  clear(sessionId: string, fenceId: string): boolean;
}

const MAX_RECORD_BYTES = 4096;
const noEntry = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function supportsResidentFenceSession(sessionId: string): boolean {
  return identifier(sessionId, 256);
}

function fileName(sessionId: string): string {
  if (!supportsResidentFenceSession(sessionId)) throw new Error("Invalid resident fence session");
  return createHash("sha256").update(sessionId).digest("hex") + ".json";
}

function safeDirectory(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory() || (info.mode & 0o7077) !== 0 || info.uid !== process.getuid?.())
      throw new Error("Unsafe resident fence directory");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

function readToken(path: string, sessionId: string): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (noEntry(error)) return null; throw error; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & 0o7077) !== 0 || info.size < 1 || info.size > MAX_RECORD_BYTES)
      throw new Error("Unsafe resident fence record");
    const bytes = Buffer.alloc(info.size + 1);
    const count = readSync(fd, bytes);
    if (count !== info.size) throw new Error("Incomplete resident fence record");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
    if (!value || typeof value !== "object" || Object.keys(value).length !== 3 ||
        value.version !== 1 || value.sessionId !== sessionId || !identifier(value.fenceId, 256))
      throw new Error("Invalid resident fence record");
    return value.fenceId;
  } finally { closeSync(fd); }
}

/** Called in the broker's synchronous acceptance turn, with no background writer. */
export function openResidentFences(intercomDir: string, namespace: "resident-fences" | "intake-fences" = "resident-fences"): ResidentFences {
  const directory = join(intercomDir, namespace);
  function read(sessionId: string): string | null {
    const path = join(directory, fileName(sessionId));
    const parent = safeDirectory(intercomDir);
    try {
      let dir: number;
      try { dir = safeDirectory(directory); }
      catch (error) { if (noEntry(error)) return null; throw error; }
      try { return readToken(path, sessionId); }
      finally { closeSync(dir); }
    } finally { closeSync(parent); }
  }
  return {
    read,
    has(sessionId) {
      try { return read(sessionId) !== null; }
      catch { return true; }
    },
    set(sessionId, fenceId) {
      const path = join(directory, fileName(sessionId));
      if (!identifier(fenceId, 256)) throw new Error("Invalid resident fence token");
      const parent = safeDirectory(intercomDir);
      try {
        try { mkdirSync(directory, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const dir = safeDirectory(directory);
        try {
          // Do not turn a damaged marker into one a caller can clear.
          readToken(path, sessionId);
          const temp = join(directory, `.new-${randomUUID()}`);
          const fd = openSync(temp, "wx", 0o600);
          try {
            try {
              writeFileSync(fd, JSON.stringify({ version: 1, sessionId, fenceId }));
              fsyncSync(fd);
            } finally { closeSync(fd); }
            renameSync(temp, path);
          } catch (error) {
            try { unlinkSync(temp); } catch { /* Leave an ignored temporary file if cleanup fails. */ }
            throw error;
          }
          fsyncSync(dir);
          // Also flush the directory entry if this is the first marker, including
          // a retry after an earlier call could not confirm the parent flush.
          fsyncSync(parent);
        } finally { closeSync(dir); }
      } finally { closeSync(parent); }
    },
    clear(sessionId, fenceId) {
      const path = join(directory, fileName(sessionId));
      if (!identifier(fenceId, 256)) return false;
      const parent = safeDirectory(intercomDir);
      try {
        let dir: number;
        try { dir = safeDirectory(directory); }
        catch (error) { if (noEntry(error)) return false; throw error; }
        try {
          if (readToken(path, sessionId) !== fenceId) return false;
          unlinkSync(path);
          fsyncSync(dir);
          return true;
        } finally { closeSync(dir); }
      } finally { closeSync(parent); }
    },
  };
}
