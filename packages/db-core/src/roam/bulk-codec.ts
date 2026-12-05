import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { batchRecord, batchRecordValidator, HARD_BATCH_BYTES, validateBatchHeaderLine, type BatchExpectation } from "./codec";
import { FutureRoamingClockError } from "./hlc";
import type { BatchArtifact, BatchHeader, BatchRecord } from "./types";

export const HARD_BULK_BYTES: number = 512 * 1024 * 1024;
export const HARD_BULK_ROWS = 1_000_000;
export const HARD_BULK_APPLY_ROWS = 20_000;

export type RawBulkFile = Omit<BatchArtifact, "header">;
interface Window {
  through: number; offset: number; length: number; sha256: string;
}

export class InvalidBulkPayload extends Error {}

function readExact(fd: number, position: number, size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  for (let at = 0; at < size;) {
    const n = readSync(fd, bytes, at, size - at, position + at);
    if (!n) throw new InvalidBulkPayload("Truncated roaming bulk file");
    at += n;
  }
  return bytes;
}

function* lines(fd: number, size: number): Iterable<Buffer> {
  let fragments: Buffer[] = [], length = 0;
  for (let position = 0; position < size;) {
    const bytes = readExact(fd, position, Math.min(128 * 1024, size - position));
    position += bytes.length;
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline + 1;
      const piece = bytes.subarray(start, end);
      start = end;
      length += piece.length;
      if (length > HARD_BATCH_BYTES) throw new InvalidBulkPayload("Roaming bulk record exceeds size limit");
      if (newline < 0) { fragments.push(piece); continue; }
      yield fragments.length ? Buffer.concat([...fragments, piece], length) : piece;
      length = 0; fragments = [];
    }
  }
  if (length) throw new InvalidBulkPayload("Incomplete roaming bulk file");
}

/** Validate every record first. Save only offsets and hashes for the later merge. */
export async function scanBulkFile(fd: number, raw: RawBulkFile, header: BatchHeader, expected: BatchExpectation,
  maxRows: number, admitRecord: (record: BatchRecord) => void): Promise<Window[]> {
  const windows: Window[] = [];
  const whole = createHash("sha256");
  // Fixed-size digests avoid retaining a view into a large line for each ID.
  const validator = batchRecordValidator(header, expected, id => createHash("sha256").update(id).digest("base64"));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = 0, length = 0, rows = 0, through = header.after, digest = createHash("sha256");
  const closeWindow = () => {
    windows.push({ through, offset: offset - length, length, sha256: digest.digest("hex") });
    length = rows = 0;
    digest = createHash("sha256");
  };
  for (const bytes of lines(fd, raw.byteLength)) {
    let record: BatchRecord | undefined;
    try {
      const text = decoder.decode(bytes.subarray(0, -1));
      if (offset === 0) validateBatchHeaderLine(text, header, expected);
      else record = validator.read(text);
    } catch (error) {
      if (error instanceof FutureRoamingClockError) throw error;
      throw new InvalidBulkPayload(error instanceof Error ? error.message : "Invalid roaming bulk record", { cause: error });
    }
    whole.update(bytes);
    if (record) {
      admitRecord(record);
      if (rows === maxRows || length + bytes.length > HARD_BATCH_BYTES) {
        closeWindow();
        await setImmediate();
      }
      digest.update(bytes);
      length += bytes.length;
      through = record.seq;
      rows++;
    }
    offset += bytes.length;
  }
  if (through !== header.through || !rows || offset !== raw.byteLength || whole.digest("hex") !== raw.sha256) {
    throw new InvalidBulkPayload("Roaming bulk digest, length or record count does not match");
  }
  closeWindow();
  return windows;
}

export function readBulkWindow(fd: number, window: Window, key: BatchHeader["storeKey"]): BatchRecord[] {
  const bytes = readExact(fd, window.offset, window.length);
  if (createHash("sha256").update(bytes).digest("hex") !== window.sha256) {
    throw new InvalidBulkPayload("Roaming bulk file changed after validation");
  }
  return bytes.toString("utf8").slice(0, -1).split("\n").map(line => batchRecord(JSON.parse(line), key));
}
