import { setImmediate } from "node:timers/promises";
import type { BigIntStats } from "node:fs";
import { type Db } from "@spider/db-core";
import { entryRows, type ConversationRow } from "./rows.js";
import { openSessionFile, parseSessionLine, SessionReadError, sha256, TAIL_BYTES, type LineOptions } from "./session-file.js";
import { commitBatch, readProgress } from "./store.js";
import { cutText } from "./text.js";

const MAX_BATCH_ROWS = 500;
const MAX_BATCH_TEXT = 4 * 1024 * 1024;
const MAX_CONFLICTS = 5;
const FIRST_WORDS = 60;

export interface CatchUpOptions extends LineOptions {
  isMember(cwd: string): boolean;
  /** Optional proof for a stopped-return file. Throw if this exact source is no longer safe to index. */
  verifySource?(sessionId: string, stat: BigIntStats): void;
  batchRows?: number;
  signal?: AbortSignal;
  pause?(): Promise<void>;
}

export interface CatchUpResult {
  status: "indexed" | "skipped" | "cancelled";
  reason?: "header" | "not-member" | "unreadable" | "busy" | "duplicate";
  inserted: number;
  badLines: number;
  rewritten: boolean;
  conflicts: number;
}

function hasPreferredCopy(path: string, size: number, headerSha256: string): boolean {
  try {
    const other = openSessionFile(path);
    try {
      if (other.size < size) return false;
      const header = other.readHeader();
      return header !== undefined && sha256(header.line) === headerSha256;
    } finally { other.close(); }
  } catch (error) {
    if (error instanceof SessionReadError) return false;
    throw error;
  }
}

type SourceChecks = Pick<CatchUpOptions, "isMember" | "verifySource"> & { expectedSessionId?: string };

function inspectSource(db: Db, file: string, source: ReturnType<typeof openSessionFile>, options: SourceChecks) {
  const header = source.readHeader();
  if (!header || options.expectedSessionId !== undefined && options.expectedSessionId !== header.id) return "header" as const;
  if (!options.isMember(header.cwd)) return "not-member" as const;
  const verify = options.verifySource && (() => options.verifySource!(header.id, source.stat()));
  verify?.();
  const saved = readProgress(db, header.id);
  const headerSha256 = sha256(header.line);
  if (saved && saved.path !== file && hasPreferredCopy(saved.path, source.size, headerSha256)) return "duplicate" as const;
  return { header, headerSha256, saved, verify };
}

/** Find deterministic skips with a bounded header read, without opening a writer or scanning entries. */
export function preflightCatchUpFile(db: Db, file: string, options: SourceChecks): "index" | "header" | "not-member" | "duplicate" {
  const source = openSessionFile(file, true);
  try {
    const inspected = inspectSource(db, file, source, options);
    return typeof inspected === "string" ? inspected : "index";
  } finally { source.close(); }
}

export async function catchUpFile(db: Db, file: string, options: CatchUpOptions): Promise<CatchUpResult> {
  const { batchRows = MAX_BATCH_ROWS, signal, pause = setImmediate } = options;
  if (!Number.isSafeInteger(batchRows) || batchRows < 1) throw new RangeError("batchRows must be a positive integer");
  const limit = Math.min(batchRows, MAX_BATCH_ROWS);
  const result: CatchUpResult = { status: "indexed", inserted: 0, badLines: 0, rewritten: false, conflicts: 0 };
  const skipped = (reason: NonNullable<CatchUpResult["reason"]>): CatchUpResult => ({ ...result, status: "skipped", reason });
  const cancelled = (): CatchUpResult => ({ ...result, status: "cancelled" });

  try {
    retry: while (result.conflicts < MAX_CONFLICTS) {
      if (signal?.aborted) return cancelled();
      const source = openSessionFile(file, options.verifySource !== undefined);
      try {
        const inspected = inspectSource(db, file, source, options);
        if (typeof inspected === "string") return skipped(inspected);
        const { header, headerSha256, saved, verify } = inspected;
        const session = { id: header.id, startedAt: header.timestamp };
        let expect = saved?.readBytes ?? null;
        const savedTail = saved && saved.headerSha256 === headerSha256 &&
          saved.readBytes >= header.end && saved.readBytes <= source.size
          ? source.readTail(saved.readBytes)
          : undefined;
        const resume = saved && savedTail && sha256(savedTail) === saved.tailSha256;
        const rewritten = saved !== undefined && !resume;
        result.rewritten ||= rewritten;
        const start = resume ? saved.readBytes : header.end;
        // The header has already been read from byte zero. Seed the tail with
        // that complete line when no saved checkpoint can be used.
        const tail = resume ? savedTail : Buffer.concat([header.line.subarray(1 - TAIL_BYTES), Buffer.from("\n")]);

        let checkpoint = { end: start, tailSha256: () => sha256(tail) };
        let rows: ConversationRow[] = [];
        let textLength = 0;
        let name: string | null | undefined;
        let badLines = 0;
        let checkpointChanged = saved?.path !== file || rewritten;
        const flush = (at: typeof checkpoint): boolean => {
          verify?.();
          const firstWords = cutText(rows.find(row => row.kind === "user")?.text ?? "", FIRST_WORDS) || undefined;
          const committed = commitBatch(db, {
            session, rows, name, firstWords, expect,
            progress: { sessionId: session.id, path: file, headerSha256, readBytes: at.end, tailSha256: at.tailSha256() },
          });
          if (committed === "conflict") {
            result.conflicts++;
            return false;
          }
          result.inserted += committed.inserted;
          result.badLines += badLines;
          badLines = 0;
          rows = [];
          textLength = 0;
          name = undefined;
          expect = at.end;
          checkpointChanged = false;
          return true;
        };

        for await (const completed of source.scan(start, tail, options)) {
          if (signal?.aborted) return cancelled();
          const beforeLine = checkpoint;
          checkpoint = completed;
          checkpointChanged = true;
          if (!completed.line) {
            badLines++;
            continue;
          }
          let entry: unknown;
          try {
            entry = parseSessionLine(completed.line);
          } catch {
            badLines++;
            continue;
          }
          const parsed = entryRows(entry);
          if (parsed.name !== undefined) name = parsed.name;
          for (const [index, row] of parsed.rows.entries()) {
            rows.push(row);
            textLength += row.text.length;
            if (rows.length === limit || textLength >= MAX_BATCH_TEXT) {
              // A line can produce more than one batch. Keep the checkpoint
              // before it until every row is committed, so a restart can replay it.
              const finishedLine = index === parsed.rows.length - 1;
              if (!flush(finishedLine ? checkpoint : beforeLine)) continue retry;
              checkpointChanged = !finishedLine;
              await pause();
              if (signal?.aborted) return cancelled();
            }
          }
        }
        if (signal?.aborted) return cancelled();
        if (checkpointChanged && !flush(checkpoint)) continue;
        return result;
      } finally {
        source.close();
      }
    }
    return skipped("busy");
  } catch (error) {
    if (error instanceof SessionReadError) return skipped("unreadable");
    throw error;
  }
}
