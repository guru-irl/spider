import type { Db } from "./db";
import { ledgerKeyColumn, ledgerKeyIndex } from "./ledger-row-keys";

export const LEDGER_PUBLICATION_SQL: string = `
    CREATE TABLE IF NOT EXISTS ledger_publications (
      publication_id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version>0), group_id TEXT NOT NULL,
      covered_revision INTEGER NOT NULL CHECK(covered_revision>0), published_at TEXT NOT NULL,
      headline TEXT NOT NULL, unresolved INTEGER NOT NULL CHECK(unresolved>=0),
      paused_count INTEGER NOT NULL CHECK(paused_count>=0), corrects TEXT,
      UNIQUE(project,session_id,version), UNIQUE(project,session_id,group_id,covered_revision),
      UNIQUE(project,session_id,publication_id),
      FOREIGN KEY(project,session_id) REFERENCES ledger_owners(project,session_id),
      FOREIGN KEY(project,session_id,corrects) REFERENCES ledger_publications(project,session_id,publication_id)
    );
    CREATE TABLE IF NOT EXISTS ledger_report_sections (
      publication_id TEXT NOT NULL REFERENCES ledger_publications(publication_id),
      position INTEGER NOT NULL CHECK(position>=0), section_id TEXT NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      ${ledgerKeyColumn("ledger_report_sections")},
      PRIMARY KEY(publication_id,position), UNIQUE(publication_id,section_id),
      CHECK((position=0)=(section_id='overview'))
    );
    ${ledgerKeyIndex("ledger_report_sections")}
    CREATE TABLE IF NOT EXISTS ledger_notice_intents (
      publication_id TEXT PRIMARY KEY NOT NULL REFERENCES ledger_publications(publication_id),
      acknowledged_at TEXT
    );
    CREATE TRIGGER IF NOT EXISTS ledger_publications_immutable BEFORE UPDATE ON ledger_publications BEGIN
      SELECT RAISE(ABORT,'Published reports are immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS ledger_report_sections_immutable BEFORE UPDATE ON ledger_report_sections BEGIN
      SELECT RAISE(ABORT,'Published sections are immutable');
    END;

    -- References have no independent revision. In-place changes must expire
    -- a live draft even when the work and reference IDs haven't changed.
    CREATE TRIGGER IF NOT EXISTS ledger_publication_link_update AFTER UPDATE ON ledger_references BEGIN
      UPDATE ledger_pending SET lease_id=NULL WHERE lease_id IS NOT NULL AND (project,session_id) IN
        (SELECT project,session_id FROM ledger_work WHERE id IN (OLD.work_id,NEW.work_id));
    END;
    CREATE TRIGGER IF NOT EXISTS ledger_publication_link_delete AFTER DELETE ON ledger_references BEGIN
      UPDATE ledger_pending SET lease_id=NULL WHERE lease_id IS NOT NULL AND (project,session_id) IN
        (SELECT project,session_id FROM ledger_work WHERE id=OLD.work_id);
    END;

    CREATE VIEW IF NOT EXISTS ledger_status_projection AS
      SELECT s.rowid AS section_row, p.project, p.session_id, p.publication_id AS report_id, s.section_id,
        CASE WHEN s.position=0 THEN p.headline ELSE '' END AS headline,
        CASE WHEN s.position=0 THEN '' ELSE concat_ws(' ',
          payload->>'text', payload->>'goal', payload->>'state', payload->>'nextAction', payload->>'blocker',
          payload->>'waitingFor', payload->>'reason', payload->>'resumeWhen', payload->>'outcome') END AS body,
        (SELECT group_concat(value->>'label',' ') FROM json_each(payload,'$.references')) AS labels,
        (SELECT group_concat(value->>'destination',' ') FROM json_each(payload,'$.references')) AS destinations
      FROM ledger_report_sections s JOIN ledger_publications p USING(publication_id);
    CREATE TRIGGER IF NOT EXISTS ledger_report_sections_index AFTER INSERT ON ledger_report_sections BEGIN
      INSERT INTO ledger_status_fts(rowid,project,session_id,report_id,section_id,headline,body,labels,destinations)
        SELECT * FROM ledger_status_projection WHERE section_row=NEW.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS ledger_report_sections_remove AFTER DELETE ON ledger_report_sections BEGIN
      DELETE FROM ledger_status_fts WHERE rowid=OLD.rowid;
    END;
  `;

/** Explicit opt-in after installLedgerSchema. Publication is not a work event. */
export function installLedgerPublicationSchema(db: Db): void {
  db.transaction(() => db.exec(LEDGER_PUBLICATION_SQL))();
}
