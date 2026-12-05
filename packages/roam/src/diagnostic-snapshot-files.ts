import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { endianness, platform } from "node:os";
import { dirname, join } from "node:path";

// SQLite's ordinary read-only open can create -wal/-shm files or modify an
// existing -shm. Inspect private copies instead; never open a source with SQLite.
// Frames through an index read taken after the main copy and before opening the
// WAL are immutable within that generation, even when later writes overwrite a
// stale tail in place. Validate the entire chosen prefix; retry generation resets.
// Linux coarse timestamps use jiffies (10 ms at HZ=100). Allow 50 ms,
// also covering APFS nanoseconds and the Linux clock used by WSL2 ext4.
// https://docs.kernel.org/filesystems/multigrain-ts.html
export const timestampWindowMs = 50;
export class Changed extends Error {
  readonly code: string;
  constructor(message = "Store changed while preparing a diagnostic snapshot", code = "diagnostic-snapshot-changing") { super(message); this.code = code; }
}
export class Unpublished extends Changed {
  readonly fingerprint: string;
  constructor(fingerprint: string) { super("WAL frames beyond the published commit boundary are changing or need recovery", "diagnostic-snapshot-wal-unpublished"); this.fingerprint = fingerprint; }
}
class MissingIndex extends Changed {
  constructor() { super("WAL commit index is missing while the store is opening or closing", "diagnostic-snapshot-wal-index-missing"); }
}
class InvalidWal extends Error {
  readonly code = "diagnostic-snapshot-wal-invalid";
  constructor() { super("Cannot verify the WAL commit boundary"); }
}
function prefix(file: string, length: number, position = 0, expected?: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (expected !== undefined && stamp(fstatSync(fd, { bigint: true })) !== expected) throw new Changed();
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = readSync(fd, bytes, offset, length - offset, position + offset);
      if (!count) throw new InvalidWal();
      offset += count;
    }
    return bytes;
  } finally { closeSync(fd); }
}
interface WalIndex {
  frames: number;
  pages: number;
  pageSize: number;
  first: number;
  second: number;
  salt: Buffer;
  bigEndChecksum: boolean;
}
function checksum(bytes: Buffer, bigEndian: boolean, first = 0, second = 0): [number, number] {
  const word = (offset: number) => bigEndian ? bytes.readUInt32BE(offset) : bytes.readUInt32LE(offset);
  for (let offset = 0; offset < bytes.length; offset += 8) {
    first = (first + word(offset) + second) >>> 0;
    second = (second + word(offset + 4) + first) >>> 0;
  }
  return [first, second];
}
function indexBytes(file: string): Buffer {
  // Keep both copies of the checksummed commit header together.
  try { return prefix(file, 96); }
  catch (error) {
    if (error instanceof InvalidWal) throw new Changed();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingIndex();
    throw error;
  }
}
export function walIndex(index: Buffer): WalIndex {
  if (!index.subarray(0, 48).equals(index.subarray(48, 96)) || index[12] !== 1) throw new Changed();
  const bigEndian = endianness() === "BE";
  const word = (offset: number) => bigEndian ? index.readUInt32BE(offset) : index.readUInt32LE(offset);
  const short = (offset: number) => bigEndian ? index.readUInt16BE(offset) : index.readUInt16LE(offset);
  const [first, second] = checksum(index.subarray(0, 40), bigEndian);
  const pageSize = short(14) === 1 ? 65_536 : short(14);
  if (word(0) !== 3_007_000 || first !== word(40) || second !== word(44) || index[13] > 1 ||
      !(pageSize === 0 && word(16) === 0) && (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0)) throw new InvalidWal();
  return { frames: word(16), pages: word(20), pageSize, first: word(24), second: word(28),
    salt: index.subarray(32, 40), bigEndChecksum: index[13] === 1 };
}
function sameGeneration(initial: WalIndex, limit: WalIndex, published: WalIndex): void {
  if (!initial.salt.equals(limit.salt) || !limit.salt.equals(published.salt) ||
      initial.pageSize !== limit.pageSize || limit.pageSize !== published.pageSize ||
      initial.frames > limit.frames || limit.frames > published.frames) throw new Changed();
}
function constrainWal(walFile: string, initial: WalIndex, limit: WalIndex, published: WalIndex): string | undefined {
  sameGeneration(initial, limit, published);
  const size = statSync(walFile).size;
  if (size === 0) {
    if (limit.frames !== 0) throw new Changed();
    return;
  }
  if (size < 32) throw new Changed();
  const header = prefix(walFile, 32), magic = header.readUInt32BE(0);
  // walRestartHdr publishes new index salts before rewriting/truncating the WAL.
  if (!limit.salt.equals(header.subarray(16, 24))) throw new Changed();
  if (magic !== 0x377f0682 && magic !== 0x377f0683 || header.readUInt32BE(4) !== 3_007_000 ||
      header.readUInt32BE(8) !== limit.pageSize || !!(magic & 1) !== limit.bigEndChecksum) throw new InvalidWal();
  let [first, second] = checksum(header.subarray(0, 24), limit.bigEndChecksum);
  if (first !== header.readUInt32BE(24) || second !== header.readUInt32BE(28)) throw new InvalidWal();
  const frameSize = limit.pageSize + 24, end = 32 + limit.frames * frameSize;
  if (end > size) throw new Changed();
  const available = Math.floor((size - 32) / frameSize), digest = createHash("sha256").update(header);
  let tail: string | undefined;
  for (let frame = 1; frame <= available; frame++) {
    const bytes = prefix(walFile, frameSize, 32 + (frame - 1) * frameSize);
    const [nextFirst, nextSecond] = checksum(bytes.subarray(24), limit.bigEndChecksum,
      ...checksum(bytes.subarray(0, 8), limit.bigEndChecksum, first, second));
    const valid = bytes.readUInt32BE(0) !== 0 && bytes.subarray(8, 16).equals(limit.salt) &&
      nextFirst === bytes.readUInt32BE(16) && nextSecond === bytes.readUInt32BE(20);
    if (!valid) {
      if (frame <= limit.frames) throw new InvalidWal();
      break; // Stale generations, torn tails and uncommitted residue are ignored.
    }
    first = nextFirst; second = nextSecond;
    if (frame === limit.frames && (bytes.readUInt32BE(4) !== limit.pages || !limit.pages ||
        first !== limit.first || second !== limit.second)) throw new InvalidWal();
    digest.update(bytes);
    if (frame > published.frames && bytes.readUInt32BE(4) !== 0) tail = digest.copy().digest("hex");
  }
  if (tail) return tail;
  truncateSync(walFile, end);
}
export function stamp(stat: BigIntStats, contentStable = true): string {
  return (contentStable ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs] : [stat.dev, stat.ino]).join(":");
}
export function ownedFileStat(file: string): BigIntStats | null {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) {
      throw Object.assign(new Error("Unsafe diagnostic source"), { code: "diagnostic-snapshot-unsafe" });
    }
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export function fileStamp(file: string, contentStable = true): string | null {
  const stat = ownedFileStat(file);
  return stat && stamp(stat, contentStable);
}

export interface SnapshotSource {
  main: string; walIdentity: string | null; shmIdentity: string | null; index: string | null;
}
function tryCloneMain(source: BigIntStats, destination: string): boolean {
  // Apple's clone tool has a process start cost; small files are cheaper to copy.
  if (platform() !== "darwin" || source.size < 8n * 1024n * 1024n) return false;
  try {
    if (lstatSync(dirname(destination), { bigint: true }).dev !== source.dev) return false;
    // libuv's FICLONE is not available on macOS. With the source fd still
    // open, the system's inode alias cannot resolve to a replacement at the
    // public path, even if a writer swaps that path and restores it.
    const pinned = `/.vol/${source.dev}/${source.ino}`, identity = lstatSync(pinned, { bigint: true });
    if (!identity.isFile() || stamp(identity) !== stamp(source)) return false;
    execFileSync("/bin/cp", ["-c", "--", pinned, destination], { stdio: "ignore", timeout: 2_000, killSignal: "SIGKILL" });
    const copy = lstatSync(destination, { bigint: true });
    if (!copy.isFile() || copy.nlink !== 1n || copy.dev === source.dev && copy.ino === source.ino || copy.size !== source.size) {
      throw new Error("Cannot verify the private clone");
    }
    if ((copy.mode & 0o7777n) !== 0o600n) chmodSync(destination, 0o600);
    return true;
  } catch {
    // An unsupported volume or a failed clone leaves the fd copy available.
    rmSync(destination, { force: true });
    return false;
  }
}
function copyStable(source: string, destination: string, expected: string, contentStable = true): BigIntStats {
  let input: number | undefined, output: number | undefined;
  try {
    try { input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Changed(); throw error; }
    const stat = fstatSync(input, { bigint: true });
    if (stamp(stat, contentStable) !== expected) throw new Changed();
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Diagnostic source is too large");
    if (!contentStable || !tryCloneMain(stat, destination)) {
      output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      const buffer = Buffer.allocUnsafe(256 * 1024);
      let position = 0;
      while (position < size) {
        const length = readSync(input, buffer, 0, Math.min(buffer.length, size - position), position);
        if (!length) throw new Changed();
        let written = 0;
        while (written < length) {
          const count = writeSync(output, buffer, written, length - written);
          if (count <= 0) throw new Error("Cannot write diagnostic snapshot");
          written += count;
        }
        position += length;
      }
    }
    if (stamp(fstatSync(input, { bigint: true }), contentStable) !== expected) throw new Changed();
    return stat;
  } finally {
    if (output !== undefined) closeSync(output);
    if (input !== undefined) closeSync(input);
  }
}

export type SnapshotFileRequest =
  | { kind: "copy"; file: string; directory: string; main: string }
  | { kind: "index"; file: string; expected?: string };
export interface SnapshotCopy {
  source: SnapshotSource;
  indexMoving: boolean;
  limit: Pick<WalIndex, "frames" | "pages" | "first" | "second"> | null;
}

function copyAttempt(file: string, directory: string, main: string): SnapshotCopy {
  const walFile = `${file}-wal`, wal = fileStamp(walFile, false);
  const shmFile = `${file}-shm`, shm = fileStamp(shmFile, false);
  let observed: Buffer | null = null, indexFd: number | undefined;
  try {
    const copy = join(directory, "snapshot.db");
    if (shm !== null) {
      // A full close deletes the index; a reopen can recover the same empty
      // header. Pin its inode so reuse cannot hide that generation change.
      indexFd = openSync(shmFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (stamp(fstatSync(indexFd, { bigint: true }), false) !== shm) throw new Changed();
    }
    observed = shm === null ? null : indexBytes(shmFile);
    const initial = observed === null ? null : walIndex(observed);
    let indexMoving = false, tail: string | undefined;
    const readIndex = () => {
      const bytes = indexBytes(shmFile);
      indexMoving ||= !observed?.equals(bytes);
      return walIndex(bytes);
    };
    const started = Date.now(), copied = copyStable(file, copy, main);
    // An empty recovered index has no WAL generation to bind the main copy.
    // A read-only last close can preserve its inode across another recovery.
    if (wal === null && shm === null || initial?.pageSize === 0) {
      const newest = copied.mtimeNs > copied.ctimeNs ? copied.mtimeNs : copied.ctimeNs;
      const ageMs = Number(BigInt(started) * 1_000_000n - newest) / 1_000_000;
      if (ageMs < timestampWindowMs) {
        // Same-tick writes can leave the stamps equal. Discard this copy,
        // waiting at most one window so the next attempt can use aged stamps.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(timestampWindowMs, Math.ceil(timestampWindowMs - ageMs)));
        throw new Changed();
      }
    }
    // This is the commit bound, not the pre-copy or post-WAL publication.
    const limit = shm === null ? null : readIndex();
    if (wal !== null) {
      copyStable(walFile, `${copy}-wal`, wal, false);
      if (!initial || !limit) throw new MissingIndex();
      tail = constrainWal(`${copy}-wal`, initial, limit, readIndex());
      // Publication may follow the index read. Recheck the same finite
      // copy without chasing a newly extended or overwritten WAL tail.
      if (tail) tail = constrainWal(`${copy}-wal`, initial, limit, readIndex());
    } else if (initial && limit) {
      sameGeneration(initial, limit, readIndex());
      if (limit.frames !== 0) throw new Changed();
    }
    if (tail) readIndex();
    // Both the fd copy and clone were pinned. Verify the public name still
    // points to the same unchanged main file before opening the private copy.
    if (fileStamp(file) !== main) throw new Changed();
    // An initially absent WAL and index must still be absent after the copy.
    if (fileStamp(walFile, false) !== wal || fileStamp(shmFile, false) !== shm ||
        indexFd !== undefined && fstatSync(indexFd).nlink === 0) throw new Changed();
    if (tail) {
      if (indexMoving) throw new Changed();
      throw new Unpublished(`${shm}:${observed?.toString("hex")}:${tail}`);
    }
    return { source: { main, walIdentity: wal, shmIdentity: shm, index: observed?.toString("hex") ?? null },
      indexMoving, limit: limit && { frames: limit.frames, pages: limit.pages, first: limit.first, second: limit.second } };
  } catch (caught) {
    let error = caught;
    try {
      if (error instanceof InvalidWal && (fileStamp(file) !== main || fileStamp(walFile, false) !== wal ||
          fileStamp(shmFile, false) !== shm || observed !== null && !prefix(shmFile, 96).equals(observed.subarray(0, 96)))) error = new Changed();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") error = new Changed();
    } catch (changed) {
      if ((changed as NodeJS.ErrnoException).code === "ENOENT" || changed instanceof InvalidWal) error = new Changed();
      else error = changed;
    }
    throw error;
  } finally { if (indexFd !== undefined) closeSync(indexFd); }
}

export function performSnapshotFileRequest(request: Extract<SnapshotFileRequest, { kind: "copy" }>): SnapshotCopy;
export function performSnapshotFileRequest(request: Extract<SnapshotFileRequest, { kind: "index" }>): string;
export function performSnapshotFileRequest(request: SnapshotFileRequest): SnapshotCopy | string;
export function performSnapshotFileRequest(request: SnapshotFileRequest): SnapshotCopy | string {
  if (request.kind === "copy") return copyAttempt(request.file, request.directory, request.main);
  const bytes = request.expected === undefined ? indexBytes(request.file) : prefix(request.file, 96, 0, request.expected);
  return bytes.toString("hex");
}

export function runSnapshotFileChild(): void {
  try {
    const input = readFileSync(0, "utf8");
    if (input.length > 65536) throw new Error("Invalid diagnostic file request");
    const request = JSON.parse(input) as SnapshotFileRequest;
    if (typeof request.file !== "string" || request.kind !== "copy" && request.kind !== "index" ||
        request.kind === "copy" && (typeof request.directory !== "string" || typeof request.main !== "string") ||
        request.kind === "index" && request.expected !== undefined && typeof request.expected !== "string") {
      throw new Error("Invalid diagnostic file request");
    }
    process.stdout.write(JSON.stringify({ value: performSnapshotFileRequest(request) }));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    process.stdout.write(JSON.stringify({ error: { code, message: message.slice(0, 1024),
      fingerprint: error instanceof Unpublished ? error.fingerprint : undefined } }));
  }
}
