import type { Db } from "../db";
import type { GeneratedTrigger } from "./generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "./generate";
import { LEDGER_DESCRIPTORS } from "./ledger-descriptors";
import { hasRetiredStorageV15 } from "./ledger-retired";
import { checkRoamStructure, indexPresent } from "./layout";
import type { Scope } from "./types";

export const GENERATED_LEDGER_LAYOUT: readonly { type: string; name: string; sql: string }[] = [
  { type: "index", name: "idx_ledger_operations_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_operations_roam_key ON ledger_operations(roam_key)` },
  { type: "index", name: "idx_ledger_owners_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_owners_roam_key ON ledger_owners(roam_key)` },
  { type: "index", name: "idx_ledger_pending_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_pending_roam_key ON ledger_pending(roam_key)` },
  { type: "index", name: "idx_ledger_report_causes_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_report_causes_roam_key ON ledger_report_causes(roam_key)` },
  { type: "index", name: "idx_ledger_report_sections_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_report_sections_roam_key ON ledger_report_sections(roam_key)` },
  { type: "index", name: "idx_ledger_reviews_roam_key", sql: `CREATE UNIQUE INDEX idx_ledger_reviews_roam_key ON ledger_reviews(roam_key)` },
  { type: "index", name: "ledger_assignment_run", sql: `CREATE INDEX ledger_assignment_run ON ledger_assignments(run_id, stage_id)` },
  { type: "table", name: "ledger_assignments", sql: `CREATE TABLE ledger_assignments (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, step_id TEXT NOT NULL,
  run_id TEXT NOT NULL, stage_id TEXT, generation INTEGER NOT NULL CHECK(generation > 0),
  worker_name TEXT NOT NULL, assigned_at TEXT NOT NULL, ended_at TEXT,
  UNIQUE(step_id, generation), FOREIGN KEY(work_id, step_id) REFERENCES ledger_steps(work_id, id)
)` },
  { type: "index", name: "ledger_current_assignment", sql: `CREATE UNIQUE INDEX ledger_current_assignment ON ledger_assignments(step_id) WHERE ended_at IS NULL` },
  { type: "view", name: "ledger_current_reviews", sql: `CREATE VIEW ledger_current_reviews AS
      SELECT r.* FROM ledger_reviews r WHERE NOT EXISTS (
        SELECT 1 FROM ledger_reviews f WHERE f.project=r.project AND f.session_id=r.session_id
          AND f.source=r.source AND f.original=r.original AND f.revision>r.revision
      )` },
  { type: "trigger", name: "ledger_discard_snapshot", sql: `CREATE TRIGGER ledger_discard_snapshot AFTER UPDATE OF lease_id ON ledger_pending
    WHEN OLD.lease_id IS NOT NEW.lease_id BEGIN
      DELETE FROM ledger_snapshot_leases WHERE group_id=OLD.group_id AND lease_id=OLD.lease_id;
    END` },
  { type: "table", name: "ledger_draft_parts", sql: `CREATE TABLE ledger_draft_parts (
      lease_id TEXT NOT NULL REFERENCES ledger_snapshot_leases(lease_id) ON DELETE CASCADE,
      part_id TEXT NOT NULL, part_json TEXT NOT NULL CHECK(length(CAST(part_json AS BLOB)) <= 8192),
      PRIMARY KEY(lease_id, part_id)
    )` },
  { type: "table", name: "ledger_event_fts", sql: `CREATE VIRTUAL TABLE ledger_event_fts USING fts5(decision, reason, result, step_facts)` },
  { type: "trigger", name: "ledger_event_fts_delete", sql: `CREATE TRIGGER ledger_event_fts_delete AFTER DELETE ON ledger_events BEGIN DELETE FROM ledger_event_fts WHERE rowid=OLD.rowid; END` },
  { type: "trigger", name: "ledger_event_fts_insert", sql: `CREATE TRIGGER ledger_event_fts_insert AFTER INSERT ON ledger_events BEGIN INSERT INTO ledger_event_fts(rowid, decision, reason, result, step_facts) VALUES (NEW.rowid, NEW.decision, NEW.reason, NEW.result, NEW.step_facts); END` },
  { type: "trigger", name: "ledger_event_fts_update", sql: `CREATE TRIGGER ledger_event_fts_update AFTER UPDATE ON ledger_events BEGIN DELETE FROM ledger_event_fts WHERE rowid=OLD.rowid; INSERT INTO ledger_event_fts(rowid, decision, reason, result, step_facts) VALUES (NEW.rowid, NEW.decision, NEW.reason, NEW.result, NEW.step_facts); END` },
  { type: "table", name: "ledger_events", sql: `CREATE TABLE ledger_events (
  id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  work_id TEXT NOT NULL, step_id TEXT, revision INTEGER NOT NULL, owner_revision INTEGER NOT NULL,
  actor TEXT NOT NULL, source_event_id TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0 CHECK(late IN (0,1)),
  time TEXT NOT NULL, phase TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL,
  evidence TEXT NOT NULL, result TEXT NOT NULL, step_facts TEXT NOT NULL DEFAULT '', change_json TEXT NOT NULL,
  UNIQUE(project, session_id, source_event_id), UNIQUE(work_id, id),
  FOREIGN KEY(project, session_id, work_id) REFERENCES ledger_work(project, session_id, id),
  FOREIGN KEY(work_id, step_id) REFERENCES ledger_steps(work_id, id)
)` },
  { type: "trigger", name: "ledger_events_immutable", sql: `CREATE TRIGGER ledger_events_immutable BEFORE UPDATE ON ledger_events BEGIN
  SELECT RAISE(ABORT, 'Ledger events are immutable');
END` },
  { type: "index", name: "ledger_history", sql: `CREATE INDEX ledger_history ON ledger_events(work_id, owner_revision, id)` },
  { type: "table", name: "ledger_notice_intents", sql: `CREATE TABLE ledger_notice_intents (
      publication_id TEXT PRIMARY KEY NOT NULL REFERENCES ledger_publications(publication_id),
      acknowledged_at TEXT
    )` },
  { type: "index", name: "ledger_open_goal", sql: `CREATE UNIQUE INDEX ledger_open_goal ON ledger_work(project, session_id, normalized_goal)
  WHERE state NOT IN ('delivered','abandoned')` },
  { type: "table", name: "ledger_operations", sql: `CREATE TABLE ledger_operations (
  project TEXT NOT NULL, session_id TEXT NOT NULL, operation_id TEXT NOT NULL,
  digest TEXT NOT NULL, receipt_json TEXT NOT NULL, review_json TEXT,
  roam_key TEXT GENERATED ALWAYS AS (json_array(project, session_id, operation_id) || '') VIRTUAL NOT NULL,
  PRIMARY KEY(project, session_id, operation_id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
)` },
  { type: "index", name: "ledger_owner_history", sql: `CREATE INDEX ledger_owner_history ON ledger_events(project, session_id, owner_revision, id)` },
  { type: "table", name: "ledger_owners", sql: `CREATE TABLE ledger_owners (
  project TEXT NOT NULL, session_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0), next_number INTEGER NOT NULL CHECK(next_number > 0),
  roam_key TEXT GENERATED ALWAYS AS (json_array(project, session_id) || '') VIRTUAL NOT NULL,
  PRIMARY KEY(project, session_id), UNIQUE(session_id)
)` },
  { type: "table", name: "ledger_pending", sql: `CREATE TABLE ledger_pending (
  project TEXT NOT NULL, session_id TEXT NOT NULL, group_id TEXT NOT NULL UNIQUE,
  first_revision INTEGER NOT NULL, requested_revision INTEGER NOT NULL,
  urgent INTEGER NOT NULL CHECK(urgent IN (0,1)), lease_id TEXT,
  roam_key TEXT GENERATED ALWAYS AS (json_array(project, session_id) || '') VIRTUAL NOT NULL,
  PRIMARY KEY(project, session_id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
)` },
  { type: "trigger", name: "ledger_publication_link_delete", sql: `CREATE TRIGGER ledger_publication_link_delete AFTER DELETE ON ledger_references BEGIN
      UPDATE ledger_pending SET lease_id=NULL WHERE lease_id IS NOT NULL AND (project,session_id) IN
        (SELECT project,session_id FROM ledger_work WHERE id=OLD.work_id);
    END` },
  { type: "trigger", name: "ledger_publication_link_update", sql: `CREATE TRIGGER ledger_publication_link_update AFTER UPDATE ON ledger_references BEGIN
      UPDATE ledger_pending SET lease_id=NULL WHERE lease_id IS NOT NULL AND (project,session_id) IN
        (SELECT project,session_id FROM ledger_work WHERE id IN (OLD.work_id,NEW.work_id));
    END` },
  { type: "table", name: "ledger_publications", sql: `CREATE TABLE ledger_publications (
      publication_id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version>0), group_id TEXT NOT NULL,
      covered_revision INTEGER NOT NULL CHECK(covered_revision>0), published_at TEXT NOT NULL,
      headline TEXT NOT NULL, unresolved INTEGER NOT NULL CHECK(unresolved>=0),
      paused_count INTEGER NOT NULL CHECK(paused_count>=0), corrects TEXT,
      UNIQUE(project,session_id,version), UNIQUE(project,session_id,group_id,covered_revision),
      UNIQUE(project,session_id,publication_id),
      FOREIGN KEY(project,session_id) REFERENCES ledger_owners(project,session_id),
      FOREIGN KEY(project,session_id,corrects) REFERENCES ledger_publications(project,session_id,publication_id)
    )` },
  { type: "trigger", name: "ledger_publications_immutable", sql: `CREATE TRIGGER ledger_publications_immutable BEFORE UPDATE ON ledger_publications BEGIN
      SELECT RAISE(ABORT,'Published reports are immutable');
    END` },
  { type: "table", name: "ledger_reference_fts", sql: `CREATE VIRTUAL TABLE ledger_reference_fts USING fts5(label)` },
  { type: "trigger", name: "ledger_reference_fts_delete", sql: `CREATE TRIGGER ledger_reference_fts_delete AFTER DELETE ON ledger_references BEGIN DELETE FROM ledger_reference_fts WHERE rowid=OLD.rowid; END` },
  { type: "trigger", name: "ledger_reference_fts_insert", sql: `CREATE TRIGGER ledger_reference_fts_insert AFTER INSERT ON ledger_references BEGIN INSERT INTO ledger_reference_fts(rowid, label) VALUES (NEW.rowid, NEW.label); END` },
  { type: "trigger", name: "ledger_reference_fts_update", sql: `CREATE TRIGGER ledger_reference_fts_update AFTER UPDATE ON ledger_references BEGIN DELETE FROM ledger_reference_fts WHERE rowid=OLD.rowid; INSERT INTO ledger_reference_fts(rowid, label) VALUES (NEW.rowid, NEW.label); END` },
  { type: "table", name: "ledger_references", sql: `CREATE TABLE ledger_references (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, event_id TEXT NOT NULL,
  role TEXT NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL, label TEXT NOT NULL, state TEXT,
  dependency_owner TEXT, required_outcome TEXT,
  CHECK((role = 'dependency') = (dependency_owner IS NOT NULL AND required_outcome IS NOT NULL)),
  FOREIGN KEY(work_id, event_id) REFERENCES ledger_events(work_id, id)
)` },
  { type: "table", name: "ledger_report_causes", sql: `CREATE TABLE ledger_report_causes (
      project TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL, group_id TEXT NOT NULL,
      roam_key TEXT GENERATED ALWAYS AS (json_array(project, session_id, event_id) || '') VIRTUAL NOT NULL,
      PRIMARY KEY(project, session_id, event_id),
      FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
    )` },
  { type: "table", name: "ledger_report_sections", sql: `CREATE TABLE ledger_report_sections (
      publication_id TEXT NOT NULL REFERENCES ledger_publications(publication_id),
      position INTEGER NOT NULL CHECK(position>=0), section_id TEXT NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      roam_key TEXT GENERATED ALWAYS AS (json_array(publication_id, position) || '') VIRTUAL NOT NULL,
      PRIMARY KEY(publication_id,position), UNIQUE(publication_id,section_id),
      CHECK((position=0)=(section_id='overview'))
    )` },
  { type: "trigger", name: "ledger_report_sections_immutable", sql: `CREATE TRIGGER ledger_report_sections_immutable BEFORE UPDATE ON ledger_report_sections BEGIN
      SELECT RAISE(ABORT,'Published sections are immutable');
    END` },
  { type: "trigger", name: "ledger_report_sections_index", sql: `CREATE TRIGGER ledger_report_sections_index AFTER INSERT ON ledger_report_sections BEGIN
      INSERT INTO ledger_status_fts(rowid,project,session_id,report_id,section_id,headline,body,labels,destinations)
        SELECT * FROM ledger_status_projection WHERE section_row=NEW.rowid;
    END` },
  { type: "trigger", name: "ledger_report_sections_remove", sql: `CREATE TRIGGER ledger_report_sections_remove AFTER DELETE ON ledger_report_sections BEGIN
      DELETE FROM ledger_status_fts WHERE rowid=OLD.rowid;
    END` },
  { type: "table", name: "ledger_reviews", sql: `CREATE TABLE ledger_reviews (
      project TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, original TEXT NOT NULL,
      archive_id TEXT NOT NULL, source_version INTEGER NOT NULL, source_digest TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision IN (1,2)), owner_revision INTEGER NOT NULL,
      operation_id TEXT NOT NULL, input_digest TEXT NOT NULL, time TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK(disposition IN ('pending-review','completed','obsolete','withdrawn','carry')),
      reason TEXT NOT NULL CHECK(length(trim(reason)) > 0), work_id TEXT,
      roam_key TEXT GENERATED ALWAYS AS (json_array(project, session_id, source, original, revision) || '') VIRTUAL NOT NULL,
      PRIMARY KEY(project, session_id, source, original, revision),
      UNIQUE(project, session_id, operation_id), UNIQUE(project, session_id, owner_revision),
      CHECK(revision=1 OR disposition<>'pending-review'),
      CHECK((disposition='carry')=(work_id IS NOT NULL)),
      FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id),
      FOREIGN KEY(project, session_id, work_id) REFERENCES ledger_work(project, session_id, id)
    )` },
  { type: "trigger", name: "ledger_reviews_immutable", sql: `CREATE TRIGGER ledger_reviews_immutable BEFORE UPDATE ON ledger_reviews BEGIN
      SELECT RAISE(ABORT, 'Source decisions are immutable');
    END` },
  { type: "trigger", name: "ledger_reviews_resolve", sql: `CREATE TRIGGER ledger_reviews_resolve BEFORE INSERT ON ledger_reviews
    WHEN NEW.revision=2 AND NOT EXISTS (
      SELECT 1 FROM ledger_reviews r WHERE r.project=NEW.project AND r.session_id=NEW.session_id
        AND r.source=NEW.source AND r.original=NEW.original AND r.revision=1 AND r.disposition='pending-review'
        AND r.archive_id=NEW.archive_id AND r.source_version=NEW.source_version AND r.source_digest=NEW.source_digest
    ) BEGIN SELECT RAISE(ABORT, 'No matching pending review'); END` },
  { type: "table", name: "ledger_snapshot_leases", sql: `CREATE TABLE ledger_snapshot_leases (
      lease_id TEXT PRIMARY KEY NOT NULL,
      group_id TEXT NOT NULL UNIQUE REFERENCES ledger_pending(group_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL, home TEXT NOT NULL, covered_revision INTEGER NOT NULL,
      previous_version INTEGER, previous_revision INTEGER, unresolved INTEGER NOT NULL CHECK(unresolved >= 0)
    )` },
  { type: "table", name: "ledger_snapshot_sources", sql: `CREATE TABLE ledger_snapshot_sources (
      lease_id TEXT NOT NULL REFERENCES ledger_snapshot_leases(lease_id) ON DELETE CASCADE,
      work_id TEXT NOT NULL REFERENCES ledger_work(id), source_revision INTEGER NOT NULL,
      PRIMARY KEY(lease_id, work_id)
    )` },
  { type: "table", name: "ledger_status_fts", sql: `CREATE VIRTUAL TABLE ledger_status_fts USING fts5(
  project UNINDEXED, session_id UNINDEXED, report_id UNINDEXED, section_id UNINDEXED,
  headline, body, labels, destinations
)` },
  { type: "view", name: "ledger_status_projection", sql: `CREATE VIEW ledger_status_projection AS
      SELECT s.rowid AS section_row, p.project, p.session_id, p.publication_id AS report_id, s.section_id,
        CASE WHEN s.position=0 THEN p.headline ELSE '' END AS headline,
        CASE WHEN s.position=0 THEN '' ELSE concat_ws(' ',
          payload->>'text', payload->>'goal', payload->>'state', payload->>'nextAction', payload->>'blocker',
          payload->>'waitingFor', payload->>'reason', payload->>'resumeWhen', payload->>'outcome') END AS body,
        (SELECT group_concat(value->>'label',' ') FROM json_each(payload,'$.references')) AS labels,
        (SELECT group_concat(value->>'destination',' ') FROM json_each(payload,'$.references')) AS destinations
      FROM ledger_report_sections s JOIN ledger_publications p USING(publication_id)` },
  { type: "table", name: "ledger_steps", sql: `CREATE TABLE ledger_steps (
  id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES ledger_work(id),
  position INTEGER NOT NULL, required_result TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('pending','completed','removed')),
  result TEXT, reason TEXT,
  UNIQUE(work_id, position), UNIQUE(work_id, id)
)` },
  { type: "table", name: "ledger_work", sql: `CREATE TABLE ledger_work (
  id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  display_number INTEGER NOT NULL CHECK(display_number > 0),
  goal TEXT NOT NULL, normalized_goal TEXT NOT NULL, done_when TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('next','ongoing','blocked','paused','delivered','abandoned')),
  next TEXT, checkpoint TEXT, reason TEXT, waiting_for TEXT, resume_when TEXT, outcome TEXT, warning TEXT,
  revision INTEGER NOT NULL CHECK(revision > 0), owner_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project, session_id, display_number), UNIQUE(project, session_id, id),
  FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
)` },
  { type: "index", name: "ledger_work_by_revision", sql: `CREATE INDEX ledger_work_by_revision ON ledger_work(project, session_id, owner_revision, id)` },
  { type: "table", name: "ledger_work_fts", sql: `CREATE VIRTUAL TABLE ledger_work_fts USING fts5(goal, state, next, reason, waiting_for)` },
  { type: "trigger", name: "ledger_work_fts_delete", sql: `CREATE TRIGGER ledger_work_fts_delete AFTER DELETE ON ledger_work BEGIN DELETE FROM ledger_work_fts WHERE rowid=OLD.rowid; END` },
  { type: "trigger", name: "ledger_work_fts_insert", sql: `CREATE TRIGGER ledger_work_fts_insert AFTER INSERT ON ledger_work BEGIN INSERT INTO ledger_work_fts(rowid, goal, state, next, reason, waiting_for) VALUES (NEW.rowid, NEW.goal, NEW.state, NEW.next, NEW.reason, NEW.waiting_for); END` },
  { type: "trigger", name: "ledger_work_fts_update", sql: `CREATE TRIGGER ledger_work_fts_update AFTER UPDATE ON ledger_work BEGIN DELETE FROM ledger_work_fts WHERE rowid=OLD.rowid; INSERT INTO ledger_work_fts(rowid, goal, state, next, reason, waiting_for) VALUES (NEW.rowid, NEW.goal, NEW.state, NEW.next, NEW.reason, NEW.waiting_for); END` },
  { type: "index", name: "ledger_work_references", sql: `CREATE INDEX ledger_work_references ON ledger_references(work_id, event_id, id)` },
];

export const worktreeTriggers: readonly GeneratedTrigger[] = [
  ...GENERATED_V15_TRIGGERS.worktree,
  ...GENERATED_LEDGER_LAYOUT.filter(object => object.type === "trigger"),
];

export function checkLedger(db: Db): void {
  // Include FKs, virtual expressions, partial unique predicates, local tables and projection views.
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND name=?").pluck();
  for (const { type, name, sql } of GENERATED_LEDGER_LAYOUT) {
    if (type !== "trigger" && definition.get(type, name) !== sql) throw new Error(`Invalid Ledger layout: ${name}`);
  }
  for (const { table, key, generatedKey, columns, primaryKey } of Object.values(LEDGER_DESCRIPTORS)) {
    const actual = db.prepare(`PRAGMA table_xinfo(${table})`).all() as { name: string; pk: number; hidden: number }[];
    const pk = actual.filter(c => c.pk).sort((a, b) => a.pk - b.pk);
    if (pk.length !== primaryKey.length || pk.some((c, i) => c.name !== primaryKey[i])) {
      throw new Error(`Invalid Ledger primary key: ${table}`);
    }
    const expected = new Set(columns);
    if (table === "ledger_pending") expected.add("lease_id");
    if (actual.length !== expected.size || actual.some(c => !expected.has(c.name) || c.hidden !== (generatedKey && c.name === key ? 2 : 0))) {
      throw new Error(`Invalid Ledger columns: ${table}`);
    }
    if (generatedKey && !indexPresent(db, table, `idx_${table}_roam_key`, [key])) {
      throw new Error(`Missing Ledger key index: ${table}`);
    }
  }
}

/** Inspect the layout without modifying diagnostics. */
export function inspectRoamLayoutV15(db: Db, scope: Scope): {
  captureSafe: boolean; diagnostic: string | null; triggerDrift: readonly string[]; sessionRowsActive: boolean;
} {
  if (hasRetiredStorageV15(db.raw)) throw new Error("Retired todo storage in schema 15 layout");
  if (scope === "worktree") checkLedger(db);
  const triggers = scope === "worktree" ? worktreeTriggers : GENERATED_V15_TRIGGERS[scope];
  const { meta, drift, hasSessionRows } = checkRoamStructure(db, scope, triggers, GENERATED_V15_SESSION_ROW_TRIGGERS, 15);
  const triggerDrift = [...drift].sort();
  return {
    captureSafe: meta.roamable === 1 && !meta.problem && !drift.size,
    diagnostic: meta.problem,
    triggerDrift,
    sessionRowsActive: hasSessionRows && !drift.size,
  };
}
