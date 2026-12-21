import { lstatSync } from "node:fs";
import { assertTestDbPath, bus, openDbReadOnly, openSqliteRaw, type Db } from "@spider/db-core";
import { decideOutcome, summarizeCompletionEvents } from "./completion-output";
import { isLocalRun } from "./roam-origin";
import { isTerminalRunStatus, type RunRow, type TerminalRunStatus } from "./run-store";
import type { ExitInfo, SharedChildEntry } from "./child-registry";

type RunDb = Pick<Db, "raw" | "prepare" | "pragma">;

/**
 * Compatibility for a child dispatched by an older parent with only its recorded
 * DB path. This is not a general writer: it can update only that existing local
 * run and insert its status and completion-delivered events in the same commit.
 * It neither migrates nor registers the store, and never opens a missing file.
 */
export function finalizeExistingRunRow(
  entry: Pick<SharedChildEntry, "dbPath" | "runId" | "sessionId">,
  exit: ExitInfo | undefined,
  options: { cancellationReason?: string; deliver?: (row: RunRow, status: TerminalRunStatus, result?: string) => void } = {},
): "missing" | "finalized" | "delivered" | "already-delivered" {
  const { dbPath, runId, sessionId } = entry;
  let original: ReturnType<typeof lstatSync>;
  try { original = lstatSync(dbPath); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "missing";
    throw error;
  }
  if (!original.isFile()) throw new Error("legacy-run-unverified-store: expected an existing regular file");
  const verifyFile = () => {
    const current = lstatSync(dbPath);
    if (!current.isFile() || current.dev !== original.dev || current.ino !== original.ino)
      throw new Error("legacy-run-store-changed: recorded store identity changed");
  };
  const safeSchema = (db: RunDb) => {
    const trigger = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('runs','run_events') LIMIT 1").get();
    const events = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='run_events'").get() as { sql: string } | undefined;
    if (trigger || !events || /\bAUTOINCREMENT\b/i.test(events.sql))
      throw new Error("legacy-run-unsafe-schema: completion would write additional tables");
  };
  const existing = (db: RunDb) => {
    const row = db.prepare("SELECT * FROM runs WHERE id=? AND session_id=?").get(runId, sessionId) as RunRow | undefined;
    return row && isLocalRun(db, runId) ? row : undefined;
  };
  const snapshot = openDbReadOnly(dbPath);
  if (!snapshot) return "missing";
  try {
    verifyFile();
    const row = existing(snapshot);
    if (!row) return "missing";
    if (snapshot.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered' LIMIT 1").get(runId)) return "already-delivered";
    if (isTerminalRunStatus(row.status) && !options.deliver) return "finalized";
    safeSchema(snapshot);
  } finally { snapshot.close(); }

  // Open without the usual journal-mode setup: the pathname can be replaced
  // after the snapshot, and that setup must never mutate a replacement file.
  assertTestDbPath(dbPath);
  const raw = openSqliteRaw(dbPath, { fileMustExist: true, timeout: 30_000 });
  const db: RunDb = { raw, prepare: (sql: string) => raw.prepare(sql), pragma: (source: string) => raw.pragma(source, { simple: true }) };
  const notification: { published?: { status: TerminalRunStatus; summary?: string; ts: number } } = {};
  try {
    verifyFile();
    const row = existing(db);
    if (!row) return "missing";
    if (db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered' LIMIT 1").get(runId)) return "already-delivered";
    if (isTerminalRunStatus(row.status) && !options.deliver) return "finalized";
    safeSchema(db);
    raw.pragma("journal_mode = WAL");
    verifyFile();
    const result = db.raw.transaction(() => {
      verifyFile(); safeSchema(db);
      const row = existing(db);
      if (!row) return "missing" as const;
      if (db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered' LIMIT 1").get(runId)) return "already-delivered" as const;
      const active = !isTerminalRunStatus(row.status);
      if (!active && !options.deliver) return "finalized" as const;
      let outcome: { status: TerminalRunStatus; result?: string } = active
        ? options.cancellationReason ? { status: "cancelled", result: options.cancellationReason }
          : decideOutcome(db, runId, exit?.exitCode ?? 1, exit?.result)
        : { status: row.status as TerminalRunStatus, result: row.result ?? undefined };
      if (active) {
        const notes = summarizeCompletionEvents(db, runId);
        const extra = [notes.steerSummary, notes.eventsLost ? `${notes.eventsLost} child event(s) were lost during reload; this run's recorded history is incomplete.` : ""].filter(Boolean);
        if (extra.length) outcome = { ...outcome, result: [outcome.result, ...extra].filter(Boolean).join("\n\n") };
      }
      const now = Date.now();
      const changed = db.prepare("UPDATE runs SET status=?, ended_at=CASE WHEN ? THEN ? ELSE ended_at END, result=? WHERE id=? AND session_id=?")
        .run(outcome.status, active ? 1 : 0, now, outcome.result ?? null, runId, sessionId).changes;
      if (!changed) return "missing" as const;
      if (active) {
        db.prepare("INSERT INTO run_events(run_id,session_id,ts,type,summary,payload) VALUES (?,?,?,'status',?,?)")
          .run(runId, sessionId, now, row.name ?? outcome.status, JSON.stringify({ status: outcome.status }));
        notification.published = { status: outcome.status, summary: row.name ?? undefined, ts: now };
      }
      if (options.deliver) {
        db.prepare("INSERT INTO run_events(run_id,session_id,ts,type) VALUES (?,?,?,'completion_delivered')").run(runId, sessionId, now);
        options.deliver({ ...row, status: outcome.status, result: outcome.result ?? null }, outcome.status, outcome.result);
      }
      verifyFile();
      return options.deliver ? "delivered" as const : "finalized" as const;
    }).immediate();
    const published = notification.published;
    if (published) bus.emit({ runId, sessionId, ts: published.ts, type: "status", summary: published.summary ?? published.status, payload: { status: published.status } });
    return result;
  } finally { raw.close(); }
}
