import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, read, readSync, type BigIntStats } from "node:fs";
import { promisify } from "node:util";

const HEADER_BYTES = 1024 * 1024;
const INITIAL_HEADER_BYTES = 4 * 1024;
const MIN_CHUNK_BYTES = 64 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
export const TAIL_BYTES = 4096;
const NEWLINE = 10;
const readAsync = promisify(read);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface SessionHeader {
  id: string;
  cwd: string;
  timestamp: string;
  line: Buffer;
  end: number;
}

export interface LineOptions {
  chunkBytes?: number;
  maxLineBytes?: number;
}

export class SessionReadError extends Error {
  constructor(cause: unknown) {
    super("Could not read the session file", { cause });
  }
}

interface CompleteLine {
  line: Buffer | null;
  end: number;
  tailSha256(): string;
}

export function parseSessionLine(bytes: Buffer): unknown {
  return JSON.parse(utf8.decode(bytes));
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class SessionFile {
  constructor(private readonly fd: number, readonly size: number) {}

  close(): void {
    closeSync(this.fd);
  }

  stat(): BigIntStats { return fstatSync(this.fd, { bigint: true }); }

  private readAt(bytes: Buffer, offset: number, start: number): number {
    try {
      return readSync(this.fd, bytes, offset, bytes.length - offset, start);
    } catch (error) {
      throw new SessionReadError(error);
    }
  }

  readHeader(): SessionHeader | undefined {
    const limit = Math.min(HEADER_BYTES, this.size);
    let bytes = Buffer.allocUnsafe(Math.min(INITIAL_HEADER_BYTES, limit));
    let offset = 0;
    while (offset < limit) {
      if (offset === bytes.length) {
        const grown = Buffer.allocUnsafe(Math.min(bytes.length * 2, limit));
        bytes.copy(grown);
        bytes = grown;
      }
      const n = this.readAt(bytes, offset, offset);
      if (!n) break;
      const end = bytes.subarray(offset, offset + n).indexOf(NEWLINE);
      if (end !== -1) {
        const line = Buffer.from(bytes.subarray(0, offset + end));
        let header: unknown;
        try {
          header = parseSessionLine(line);
        } catch {
          return undefined;
        }
        if (!header || typeof header !== "object") return undefined;
        const { type, id, cwd, timestamp } = header as Record<string, unknown>;
        if (type !== "session" || typeof id !== "string" || !id || typeof cwd !== "string" || !cwd ||
            typeof timestamp !== "string" || !timestamp) return undefined;
        return { id, cwd, timestamp, line, end: line.length + 1 };
      }
      offset += n;
    }
    return undefined;
  }

  readTail(end: number): Buffer {
    const bytes = Buffer.allocUnsafe(Math.min(TAIL_BYTES, end));
    let offset = 0;
    while (offset < bytes.length) {
      const n = this.readAt(bytes, offset, end - bytes.length + offset);
      if (!n) break;
      offset += n;
    }
    return bytes.subarray(0, offset);
  }

  async *scan(start: number, previousTail: Buffer, options?: LineOptions): AsyncGenerator<CompleteLine> {
    const { chunkBytes = CHUNK_BYTES, maxLineBytes = MAX_LINE_BYTES } = options ?? {};
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) throw new RangeError("chunkBytes must be a positive integer");
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 0) throw new RangeError("maxLineBytes must be a nonnegative integer");
    if (start >= this.size) return;
    const bufferBytes = Math.min(chunkBytes, Math.max(MIN_CHUNK_BYTES, this.size - start));
    let position = start;
    let parts: Buffer[] = [];
    let lineBytes = 0;
    let overLimit = false;
    while (position < this.size) {
      const buffer = Buffer.allocUnsafe(bufferBytes);
      let bytesRead: number;
      try {
        ({ bytesRead } = await readAsync(this.fd, buffer, 0, Math.min(buffer.length, this.size - position), position));
      } catch (error) {
        throw new SessionReadError(error);
      }
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      const preceding = previousTail;
      // Hash the same bytes the scanner saw, not a later read of a possibly rewritten file.
      const tailAt = (end: number): Buffer => end >= TAIL_BYTES
        ? chunk.subarray(end - TAIL_BYTES, end)
        : Buffer.concat([preceding.subarray(Math.max(0, preceding.length - (TAIL_BYTES - end))), chunk.subarray(0, end)]);
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(NEWLINE, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (!overLimit) {
          const bytes = end - offset;
          if (lineBytes + bytes > maxLineBytes) {
            parts = [];
            overLimit = true;
          } else if (bytes > 0) {
            parts.push(chunk.subarray(offset, end));
            lineBytes += bytes;
          }
        }
        if (newline === -1) break;
        const line = overLimit ? null : parts.length === 1 ? parts[0]! : Buffer.concat(parts, lineBytes);
        parts = [];
        lineBytes = 0;
        overLimit = false;
        offset = end + 1;
        const boundary = offset;
        yield { line, end: position + boundary, tailSha256: () => sha256(tailAt(boundary)) };
      }
      previousTail = tailAt(bytesRead);
      position += bytesRead;
    }
  }
}

// Keep one descriptor for header, tail and entries. An atomic replacement of
// the path cannot splice entries from the new file into a read of the old one.
export function openSessionFile(file: string, noFollow = false): SessionFile {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Not a regular file");
    return new SessionFile(fd, stat.size);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw new SessionReadError(error);
  }
}

export function readSessionHeader(file: string): SessionHeader | undefined {
  try {
    const source = openSessionFile(file);
    try {
      return source.readHeader();
    } finally {
      source.close();
    }
  } catch (error) {
    if (error instanceof SessionReadError) return undefined;
    throw error;
  }
}

export async function* completeLines(file: string, start: number, options?: LineOptions): AsyncGenerator<{ line: Buffer | null; end: number }> {
  const source = openSessionFile(file);
  try {
    for await (const { line, end } of source.scan(start, Buffer.alloc(0), options)) {
      yield { line, end };
    }
  } finally {
    source.close();
  }
}
