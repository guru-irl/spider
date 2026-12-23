import type { Db } from "@spider/db-core";
import { createCursors } from "../cursor";
import { pageLimit, type Page } from "../pages";
import type { Reader } from "../query";
import { assertOwner } from "../store";
import type { Owner } from "../types";
import type { PreviousReport } from "./snapshot";
import { reportScope } from "./scope";

const bind = createCursors();
const chunk = 2048;
const latest = `SELECT version, covered_revision AS coveredRevision FROM ledger_publications
  WHERE project=? AND session_id=? ORDER BY version DESC LIMIT 1`;

/** Snapshot storage ports. The lease supplies the transaction and current run. */
export function previous(db: Db, owner: Owner): PreviousReport | null {
  assertOwner(db, owner);
  return db.prepare(latest).get(owner.project, owner.sessionId) as PreviousReport | undefined ?? null;
}

function fragment(value: string): { text: string; moreText: boolean } {
  const scalars = Array.from(value);
  return { text: scalars.slice(0, chunk).join(""), moreText: scalars.length > chunk };
}

export function previousRow(db: Db, owner: Owner, version: number, index: number, offset: number):
    { text: string; moreText: boolean } | null {
  assertOwner(db, owner);
  const row = db.prepare(`SELECT substr(s.payload,?,?) AS text FROM ledger_publications p
    JOIN ledger_report_sections s USING(publication_id)
    WHERE p.project=? AND p.session_id=? AND p.version=? AND s.position=?`)
    .get(offset + 1, chunk + 1, owner.project, owner.sessionId, version, index) as { text: string } | undefined;
  return row ? fragment(row.text) : null;
}

/** Next previous section for work that still needs prose; positions remain stable within a publication. */
export function nextPreviousPosition(db: Db, owner: Owner, version: number,
  scope: { lease: string; since: number; now: number }, index: number): number | null {
  assertOwner(db, owner);
  return db.prepare(`${reportScope} SELECT ps.position FROM ledger_publications p
    JOIN ledger_report_sections ps USING(publication_id) JOIN report_scope s ON s.work_id=ps.section_id
    WHERE p.project=@project AND p.session_id=@session AND p.version=@version AND ps.position>=@index
      AND s.inclusion='section' AND NOT s.fold_pause AND ps.payload->>'kind'='section'
    ORDER BY ps.position LIMIT 1`).pluck().get({ ...scope, project: owner.project, session: owner.sessionId, version, index }) as number | undefined ?? null;
}

export type ReportSelector = number | { reportId: string; sectionId?: string };

type Row = {
  id: string; position: number; text: string; version: number; publicationId: string; publishedAt: string;
  coveredRevision: number; unresolvedReviewCount: number; pausedCount: number; corrects: string | null;
  workstream?: string | null; state?: string | null; action?: string | null;
};

// Read one extra scalar to mark clipped cells. The original section still pages in full.
const cellLimit = 120;
const tableColumns = `substr(s.payload->>'goal',1,${cellLimit + 1}) AS workstream,
  substr(s.payload->>'state',1,16) AS state,
  substr(CASE WHEN s.payload->>'state'='paused' THEN s.payload->>'resumeWhen'
    ELSE s.payload->>'nextAction' END,1,${cellLimit + 1}) AS action,`;

function cell(value: string): string {
  const scalars = Array.from(value);
  return scalars.length > cellLimit ? scalars.slice(0, cellLimit).join("") + "…" : value;
}

/** Latest by default, or an exact version or historical search target. Fit at the host boundary. */
export function readReport(db: Db, reader: Reader, version?: ReportSelector, cursor?: string, table = false): Page {
  if (version !== undefined && !(typeof version === "number" ? Number.isSafeInteger(version) && version > 0 :
      version && typeof version.reportId === "string" && version.reportId &&
      (version.sectionId === undefined || (typeof version.sectionId === "string" && version.sectionId)))) {
    return { error: "Invalid report selector." };
  }
  return page(db, reader, version, cursor, table);
}

/** Newest first, one headline per immutable version. */
export function readReportHistory(db: Db, reader: Reader, cursor?: string): Page {
  return page(db, reader, "history", cursor);
}

function page(db: Db, reader: Reader, selector: ReportSelector | "history" | undefined, cursor?: string, table = false): Page {
  const denied = { error: "Report access unavailable." };
  if (reader.kind !== "parent" && reader.kind !== "human") return denied;
  const { project, sessionId } = reader.kind === "parent" ? reader.owner : reader;
  const read = (): Page => {
    try {
      if (reader.kind === "parent") assertOwner(db, reader.owner);
    } catch { return denied; }
    const owner = db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?")
      .get(project, sessionId) as { revision: number } | undefined;
    const revision = owner?.revision ?? 0;
    const last = db.prepare(latest).get(project, sessionId) as PreviousReport | undefined;
    const history = selector === "history";
    const target = typeof selector === "object" ? selector : undefined;
    const version = typeof selector === "number" ? selector : last?.version ?? 0;
    const cursors = bind({ project, revision, reader: reader.kind === "parent" ? sessionId : reader.readerId,
      authority: JSON.stringify([reader.kind, sessionId, reader.cursorAuthority, reader.indexRevision, !!reader.incomplete]),
      filters: JSON.stringify(["reports", history, selector === undefined, last?.version, version,
        target?.reportId, target?.sectionId]),
    });
    const position = cursor === undefined ? undefined : cursors.open(cursor);
    if (position && "error" in position) return position;
    const limit = pageLimit();
    const offset = position?.offset ?? 0;
    const key = history ? "p.version" : "s.position";
    const after = position ? `AND ${key} ${history ? "<" : ">"}${offset ? "=" : ""} @last` : "";
    const results = db.prepare(`SELECT p.version, p.publication_id AS publicationId, p.published_at AS publishedAt,
      p.covered_revision AS coveredRevision, p.unresolved AS unresolvedReviewCount,
      (SELECT count(*) FROM ledger_report_sections ps WHERE ps.publication_id=p.publication_id AND
        (ps.payload->>'kind'='paused' OR (ps.payload->>'kind'='section' AND ps.payload->>'state'='paused'))) AS pausedCount,
      p.corrects, ${key} AS position, ${history ? "p.publication_id" : "s.section_id"} AS id,
      ${table && !history ? tableColumns : ""}
      substr(${history ? "p.headline" : "s.payload"}, CASE WHEN ${key}=@last THEN @start ELSE 1 END, @size) AS text
      FROM ledger_publications p ${history ? "" : "JOIN ledger_report_sections s USING(publication_id)"}
      WHERE p.project=@project AND p.session_id=@session ${after}
      ${history ? "" : target ? "AND p.publication_id=@report" : "AND p.version=@version"}
      ${target?.sectionId ? "AND s.section_id=@section" : ""}
      ORDER BY ${key} ${history ? "DESC" : "ASC"} LIMIT @count`).all({
      project, session: sessionId, last: position ? Number(position.sortKey) : null, start: offset + 1,
      size: chunk + 1, count: limit + 1, version, report: target?.reportId ?? null, section: target?.sectionId ?? null,
    }) as Row[];
    const rows = results.map(({ id, position: key, text, workstream, state, action, ...info }) => {
      const start = id === position?.id ? offset : 0;
      return { id, sortKey: String(key), offset: start, ...fragment(text), info: {
        ...info, newerFacts: revision > info.coveredRevision,
        ...(!start && id !== "overview" && workstream && state
          ? { workstream: cell(workstream), state, action: action ? cell(action) : null } : {}),
      } };
    });
    return { cursors, limit, incomplete: reader.incomplete, rows };
  };
  return db.raw.readonly ? db.raw.transaction(read)() : db.transaction(read)();
}
