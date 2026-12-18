import type { Db } from "./db";
import { ledgerKeyColumn, ledgerKeyIndex } from "./ledger-row-keys";

export const LEDGER_REVIEW_SQL: string = `
    CREATE TABLE IF NOT EXISTS ledger_reviews (
      project TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, original TEXT NOT NULL,
      archive_id TEXT NOT NULL, source_version INTEGER NOT NULL, source_digest TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision IN (1,2)), owner_revision INTEGER NOT NULL,
      operation_id TEXT NOT NULL, input_digest TEXT NOT NULL, time TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK(disposition IN ('pending-review','completed','obsolete','withdrawn','carry')),
      reason TEXT NOT NULL CHECK(length(trim(reason)) > 0), work_id TEXT,
      ${ledgerKeyColumn("ledger_reviews")},
      PRIMARY KEY(project, session_id, source, original, revision),
      UNIQUE(project, session_id, operation_id), UNIQUE(project, session_id, owner_revision),
      CHECK(revision=1 OR disposition<>'pending-review'),
      CHECK((disposition='carry')=(work_id IS NOT NULL)),
      FOREIGN KEY(project, session_id) REFERENCES ledger_owners(project, session_id),
      FOREIGN KEY(project, session_id, work_id) REFERENCES ledger_work(project, session_id, id)
    );
    ${ledgerKeyIndex("ledger_reviews")}
    CREATE TRIGGER IF NOT EXISTS ledger_reviews_resolve BEFORE INSERT ON ledger_reviews
    WHEN NEW.revision=2 AND NOT EXISTS (
      SELECT 1 FROM ledger_reviews r WHERE r.project=NEW.project AND r.session_id=NEW.session_id
        AND r.source=NEW.source AND r.original=NEW.original AND r.revision=1 AND r.disposition='pending-review'
        AND r.archive_id=NEW.archive_id AND r.source_version=NEW.source_version AND r.source_digest=NEW.source_digest
    ) BEGIN SELECT RAISE(ABORT, 'No matching pending review'); END;
    CREATE TRIGGER IF NOT EXISTS ledger_reviews_immutable BEFORE UPDATE ON ledger_reviews BEGIN
      SELECT RAISE(ABORT, 'Source decisions are immutable');
    END;
    CREATE VIEW IF NOT EXISTS ledger_current_reviews AS
      SELECT r.* FROM ledger_reviews r WHERE NOT EXISTS (
        SELECT 1 FROM ledger_reviews f WHERE f.project=r.project AND f.session_id=r.session_id
          AND f.source=r.source AND f.original=r.original AND f.revision>r.revision
      );
  `;

/** Install only after installLedgerSchema on the authorized migration target. */
export function installLedgerReviewSchema(db: Db): void {
  db.transaction(() => db.exec(LEDGER_REVIEW_SQL))();
}
