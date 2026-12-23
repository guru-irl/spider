import type { Db } from "./db";
import { ledgerKeyColumn, ledgerKeyIndex } from "./ledger-row-keys";

export class LedgerConversionUnfinished extends Error {
  constructor(store: string, cause?: unknown) {
    super(`Ledger conversion unfinished in ${store}`, { cause });
  }
}

/** A committed native conversion is incomplete until its readback commits. */
export function nativeReadbackPending(db: Db): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_ledger_upgrade'").get()) return false;
  const has = db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?");
  if (has.get('["native-readback"]')) return false;
  if (has.get('["native-source"]')) return true;
  const encoded = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck().get('["store"]');
  try { return typeof encoded === "string" && JSON.parse(encoded)?.kind === "native"; } catch { return false; }
}

export function assertLedgerConversionComplete(db: Db): void {
  if (nativeReadbackPending(db)) throw new LedgerConversionUnfinished(db.raw.name);
}

const schema = `
CREATE TABLE IF NOT EXISTS ledger_owners (
  project TEXT NOT NULL, session_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0), next_number INTEGER NOT NULL CHECK(next_number > 0),
  ${ledgerKeyColumn("ledger_owners")},
  PRIMARY KEY(project, session_id), UNIQUE(session_id)
);
${ledgerKeyIndex("ledger_owners")}
CREATE TABLE IF NOT EXISTS ledger_work (
  id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  display_number INTEGER NOT NULL CHECK(display_number > 0),
  goal TEXT NOT NULL, normalized_goal TEXT NOT NULL, done_when TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('next','ongoing','blocked','paused','delivered','abandoned')),
  next TEXT, checkpoint TEXT, reason TEXT, waiting_for TEXT, resume_when TEXT, outcome TEXT, warning TEXT,
  revision INTEGER NOT NULL CHECK(revision > 0), owner_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project, session_id, display_number), UNIQUE(project, session_id, id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_open_goal ON ledger_work(project, session_id, normalized_goal)
  WHERE state NOT IN ('delivered','abandoned');
CREATE INDEX IF NOT EXISTS ledger_work_by_revision ON ledger_work(project, session_id, owner_revision, id);
CREATE TABLE IF NOT EXISTS ledger_steps (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES ledger_work(id),
  position INTEGER NOT NULL, required_result TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('pending','completed','removed')),
  result TEXT, reason TEXT,
  UNIQUE(work_id, position), UNIQUE(work_id, id)
);
CREATE TABLE IF NOT EXISTS ledger_assignments (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, step_id TEXT NOT NULL,
  run_id TEXT NOT NULL, stage_id TEXT, generation INTEGER NOT NULL CHECK(generation > 0),
  worker_name TEXT NOT NULL, assigned_at TEXT NOT NULL, ended_at TEXT,
  UNIQUE(step_id, generation), FOREIGN KEY(work_id, step_id) REFERENCES ledger_steps(work_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_current_assignment ON ledger_assignments(step_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS ledger_assignment_run ON ledger_assignments(run_id, stage_id);
CREATE TABLE IF NOT EXISTS ledger_events (
  id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  work_id TEXT NOT NULL, step_id TEXT, revision INTEGER NOT NULL, owner_revision INTEGER NOT NULL,
  actor TEXT NOT NULL, source_event_id TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0 CHECK(late IN (0,1)),
  time TEXT NOT NULL, phase TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL,
  evidence TEXT NOT NULL, result TEXT NOT NULL, step_facts TEXT NOT NULL DEFAULT '', change_json TEXT NOT NULL,
  UNIQUE(project, session_id, source_event_id), UNIQUE(work_id, id),
  FOREIGN KEY(project, session_id, work_id) REFERENCES ledger_work(project, session_id, id),
  FOREIGN KEY(work_id, step_id) REFERENCES ledger_steps(work_id, id)
);
CREATE INDEX IF NOT EXISTS ledger_history ON ledger_events(work_id, owner_revision, id);
CREATE INDEX IF NOT EXISTS ledger_owner_history ON ledger_events(project, session_id, owner_revision, id);
CREATE TRIGGER IF NOT EXISTS ledger_events_immutable BEFORE UPDATE ON ledger_events BEGIN
  SELECT RAISE(ABORT, 'Ledger events are immutable');
END;
CREATE TABLE IF NOT EXISTS ledger_references (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, event_id TEXT NOT NULL,
  role TEXT NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL, label TEXT NOT NULL, state TEXT,
  dependency_owner TEXT, required_outcome TEXT,
  CHECK((role = 'dependency') = (dependency_owner IS NOT NULL AND required_outcome IS NOT NULL)),
  FOREIGN KEY(work_id, event_id) REFERENCES ledger_events(work_id, id)
);
CREATE INDEX IF NOT EXISTS ledger_work_references ON ledger_references(work_id, event_id, id);
CREATE TABLE IF NOT EXISTS ledger_operations (
  project TEXT NOT NULL, session_id TEXT NOT NULL, operation_id TEXT NOT NULL,
  digest TEXT NOT NULL, receipt_json TEXT NOT NULL, review_json TEXT,
  ${ledgerKeyColumn("ledger_operations")},
  PRIMARY KEY(project, session_id, operation_id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
);
${ledgerKeyIndex("ledger_operations")}
CREATE TABLE IF NOT EXISTS ledger_pending (
  project TEXT NOT NULL, session_id TEXT NOT NULL, group_id TEXT NOT NULL UNIQUE,
  first_revision INTEGER NOT NULL, requested_revision INTEGER NOT NULL,
  urgent INTEGER NOT NULL CHECK(urgent IN (0,1)), lease_id TEXT,
  ${ledgerKeyColumn("ledger_pending")},
  PRIMARY KEY(project, session_id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
);
${ledgerKeyIndex("ledger_pending")}
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_status_fts USING fts5(
  project UNINDEXED, session_id UNINDEXED, report_id UNINDEXED, section_id UNINDEXED,
  headline, body, labels, destinations
);`;

// Only these columns enter the local index. Scope and stable IDs come from the
// canonical row, never the search text. Replica writes use the same triggers.
function projection(table: string, index: string, fields: string[]): string {
  const columns = fields.join(", ");
  const values = fields.map(field => `NEW.${field}`).join(", ");
  const insert = `INSERT INTO ${index}(rowid, ${columns}) VALUES (NEW.rowid, ${values});`;
  const remove = `DELETE FROM ${index} WHERE rowid=OLD.rowid;`;
  return `
    CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(${columns});
    CREATE TRIGGER IF NOT EXISTS ${index}_insert AFTER INSERT ON ${table} BEGIN ${insert} END;
    CREATE TRIGGER IF NOT EXISTS ${index}_update AFTER UPDATE ON ${table} BEGIN ${remove} ${insert} END;
    CREATE TRIGGER IF NOT EXISTS ${index}_delete AFTER DELETE ON ${table} BEGIN ${remove} END;`;
}

export const LEDGER_CORE_SQL: string = [
  schema,
  projection("ledger_work", "ledger_work_fts", ["goal", "state", "next", "reason", "waiting_for"]),
  projection("ledger_events", "ledger_event_fts", ["decision", "reason", "result", "step_facts"]),
  projection("ledger_references", "ledger_reference_fts", ["label"]),
].join("\n");

/** A storage label for this file, not a path or an access check. */
export function ledgerProject(db: Db, fallback: string): string {
  const key = db.prepare("SELECT store_key FROM roam_meta WHERE id=1").pluck().get();
  if (typeof key === "string" && key) return key;
  const projects = db.prepare("SELECT DISTINCT project FROM ledger_owners LIMIT 2").pluck().all() as string[];
  if (projects.length > 1) throw new Error("Multiple Ledger projects in one store");
  return projects[0] ?? fallback;
}

/** Opt in explicitly on a disposable worktree. Not part of startup or migrate(). */
export function installLedgerSchema(db: Db): void {
  db.transaction(() => db.exec(LEDGER_CORE_SQL))();
}
