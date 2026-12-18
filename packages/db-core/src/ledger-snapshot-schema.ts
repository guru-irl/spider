import type { Db } from "./db";
import { ledgerKeyColumn, ledgerKeyIndex } from "./ledger-row-keys";

export const LEDGER_SNAPSHOT_SQL: string = `
    CREATE TABLE IF NOT EXISTS ledger_report_causes (
      project TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL, group_id TEXT NOT NULL,
      ${ledgerKeyColumn("ledger_report_causes")},
      PRIMARY KEY(project, session_id, event_id),
      FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id)
    );
    ${ledgerKeyIndex("ledger_report_causes")}
    CREATE TABLE IF NOT EXISTS ledger_snapshot_leases (
      lease_id TEXT PRIMARY KEY NOT NULL,
      group_id TEXT NOT NULL UNIQUE REFERENCES ledger_pending(group_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL, home TEXT NOT NULL, covered_revision INTEGER NOT NULL,
      previous_version INTEGER, previous_revision INTEGER, unresolved INTEGER NOT NULL CHECK(unresolved >= 0)
    );
    CREATE TABLE IF NOT EXISTS ledger_snapshot_sources (
      lease_id TEXT NOT NULL REFERENCES ledger_snapshot_leases(lease_id) ON DELETE CASCADE,
      work_id TEXT NOT NULL REFERENCES ledger_work(id), source_revision INTEGER NOT NULL,
      PRIMARY KEY(lease_id, work_id)
    );
    CREATE TABLE IF NOT EXISTS ledger_draft_parts (
      lease_id TEXT NOT NULL REFERENCES ledger_snapshot_leases(lease_id) ON DELETE CASCADE,
      part_id TEXT NOT NULL, part_json TEXT NOT NULL CHECK(length(CAST(part_json AS BLOB)) <= 8192),
      PRIMARY KEY(lease_id, part_id)
    );
    CREATE TRIGGER IF NOT EXISTS ledger_discard_snapshot AFTER UPDATE OF lease_id ON ledger_pending
    WHEN OLD.lease_id IS NOT NEW.lease_id BEGIN
      DELETE FROM ledger_snapshot_leases WHERE group_id=OLD.group_id AND lease_id=OLD.lease_id;
    END;
  `;

/** Explicit opt-in after installLedgerSchema. Not part of startup or migration. */
export function installLedgerSnapshotSchema(db: Db): void {
  db.transaction(() => db.exec(LEDGER_SNAPSHOT_SQL))();
}
