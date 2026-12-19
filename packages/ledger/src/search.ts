import type { Db } from "@spider/db-core";
import { rebuildStatusIndex } from "./reports/publish.js";

export interface SearchQuery {
  query: string;
  kind?: "ledger" | "status";
  sessionId?: string;
  /** Inclusive lower and exclusive upper bounds: UTC dates or timestamps with at most millisecond precision. */
  since?: string;
  until?: string;
  /** Authenticated by the storage cursor when supplied by context search. */
  contextKinds?: string;
  limit?: number;
  cursor?: string;
}

/** Internal SQL only. readPage supplies the verified project, owner and keyset. */
export function searchSql(kind: SearchQuery["kind"]): string {
  const window = (column: string) => ` AND (@since IS NULL OR ${column}>=@since) AND (@until IS NULL OR ${column}<@until)`;
  // Join all three owner keys, not just the ID carried in the local index.
  const status = `SELECT json_array(ledger_status_fts.report_id, ledger_status_fts.section_id) AS id, 'status' AS sortKey,
      substr(snippet(ledger_status_fts, -1, '', '', '…', 16), 1, 240) AS text,
      NULL AS workId, NULL AS eventId, p.publication_id AS reportId, ledger_status_fts.section_id AS sectionId,
      p.published_at AS time, p.version AS version, p.covered_revision AS coveredRevision
    FROM ledger_status_fts JOIN ledger_publications p ON p.publication_id=ledger_status_fts.report_id
      AND p.project=ledger_status_fts.project AND p.session_id=ledger_status_fts.session_id
    WHERE ledger_status_fts MATCH @match AND p.project=@project AND p.session_id=@session${window("p.published_at")}`;
  if (kind === "status") return status;

  const work = `SELECT w.id, 'work' AS sortKey,
      substr(snippet(ledger_work_fts, -1, '', '', '…', 16), 1, 240) AS text,
      w.id AS workId, NULL AS eventId, NULL AS reportId, NULL AS sectionId, w.updated_at AS time,
      NULL AS version, NULL AS coveredRevision
    FROM ledger_work_fts JOIN ledger_work w ON w.rowid=ledger_work_fts.rowid
    WHERE ledger_work_fts MATCH @match AND w.project=@project AND w.session_id=@session${window("w.updated_at")}
    UNION ALL
    SELECT e.id, 'event', substr(snippet(ledger_event_fts, -1, '', '', '…', 16), 1, 240),
      e.work_id, e.id, NULL, NULL, e.time, NULL, NULL
    FROM ledger_event_fts JOIN ledger_events e ON e.rowid=ledger_event_fts.rowid
    WHERE ledger_event_fts MATCH @match AND e.project=@project AND e.session_id=@session${window("e.time")}
    UNION ALL
    SELECT r.id, 'reference', substr(snippet(ledger_reference_fts, -1, '', '', '…', 16), 1, 240),
      r.work_id, r.event_id, NULL, NULL, e.time, NULL, NULL
    FROM ledger_reference_fts JOIN ledger_references r ON r.rowid=ledger_reference_fts.rowid
    JOIN ledger_events e ON e.work_id=r.work_id AND e.id=r.event_id
    WHERE ledger_reference_fts MATCH @match AND e.project=@project AND e.session_id=@session${window("e.time")}`;
  return kind === "ledger" ? work : `${work} UNION ALL ${status}`;
}

/** Run locally after restoring all canonical Ledger and publication rows. */
export function rebuildLedgerIndex(db: Db): void {
  db.transaction(() => {
    db.exec(`DELETE FROM ledger_work_fts;
      INSERT INTO ledger_work_fts(rowid, goal, state, next, reason, waiting_for)
        SELECT rowid, goal, state, next, reason, waiting_for FROM ledger_work ORDER BY rowid;
      DELETE FROM ledger_event_fts;
      INSERT INTO ledger_event_fts(rowid, decision, reason, result, step_facts)
        SELECT rowid, decision, reason, result, step_facts FROM ledger_events ORDER BY rowid;
      DELETE FROM ledger_reference_fts;
      INSERT INTO ledger_reference_fts(rowid, label)
        SELECT rowid, label FROM ledger_references ORDER BY rowid;`);
    rebuildStatusIndex(db);
  })();
}
