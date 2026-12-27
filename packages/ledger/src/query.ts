import { sanitizeQuery, type Db } from "@spider/db-core";
import { createCursors, type Position } from "./cursor.js";
import { pageLimit, type Page, type PageRow, type PageWork } from "./pages.js";
import { searchSql, type SearchQuery } from "./search.js";
import { assertOwner } from "./store.js";
import type { Owner, Work } from "./types.js";

/** indexRevision tracks search and publication changes; cursorAuthority is stable only for one host binding. */
export type Reader = { kind: "worker" | "reporter" } | ({ indexRevision: number; cursorAuthority?: string; incomplete?: boolean; unverified?: true } & (
  | { kind: "parent"; owner: Owner }
  | { kind: "human"; project: string; sessionId: string; readerId: string }
));

const workFields = {
  goal: "goal", doneWhen: "done_when", next: "next", checkpoint: "checkpoint", reason: "reason",
  waitingFor: "waiting_for", resumeWhen: "resume_when", outcome: "outcome", warning: "warning",
};
const eventFields = { decision: "decision", reason: "reason", evidence: "evidence", result: "result", stepFacts: "step_facts" };
const stepFields = { requiredResult: "required_result", result: "result", reason: "reason" };
const referenceFields = {
  label: "label", destination: "destination", kind: "kind", state: "state",
  dependencyOwner: "dependency_owner", requiredOutcome: "required_outcome",
};

type Field = { field: keyof typeof workFields }
  | { eventId: string; field: keyof typeof eventFields }
  | { stepId: string; field: keyof typeof stepFields }
  | { referenceId: string; field: keyof typeof referenceFields };

type Window = { since?: string; until?: string };
export type ReadRequest = { cursor?: string; limit?: number; sessionId?: string } & (
  | ({ op: "list"; state?: Work["state"] | "all"; id?: string } & Window)
  | { op: "view" | "steps"; id: string }
  | ({ op: "history"; id: string } & Window)
  | { op: "evidence"; id: string; eventId?: string }
  | ({ op: "field"; id: string } & Field)
  | ({ op: "search" } & SearchQuery)
);

const bind = createCursors();
const chunkSize = 2048;
const invalid = { error: "Check the Ledger selector and try again." };
const denied = { error: "Ledger access unavailable." };

interface Projection {
  sql: string;
  descending?: boolean;
  numeric?: boolean;
  child?: string;
}

// One extra scalar distinguishes an exact end from another chunk. Only the
// resumed row starts partway through its text; later rows start at zero.
function chunk(id: string, column: string): string {
  return `substr(coalesce(${column}, ''), 1 + CASE WHEN ${id}=@lastId THEN @offset ELSE 0 END, ${chunkSize + 1}) AS text`;
}

// Stored times use UTC milliseconds. Normalize date-only and UTC-second inputs
// before lexical comparison, and reject dates JavaScript would silently roll over.
function searchTime(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z)?$/.exec(value);
  if (!match) return;
  const canonical = `${match[1]}T${match[2] ?? "00:00:00"}.${(match[3] ?? "").padEnd(3, "0")}Z`;
  const time = Date.parse(canonical);
  if (Number.isFinite(time) && new Date(time).toISOString() === canonical) return canonical;
}

function bounded(column: string, length: number): string {
  return `CASE WHEN length(${column})>${length} THEN substr(${column},1,${length})||'…' ELSE ${column} END`;
}

function projection(request: ReadRequest): Projection | undefined {
  if (request.op === "search") {
    if (request.kind !== undefined && request.kind !== "ledger" && request.kind !== "status") return;
    if (typeof request.query !== "string" || !request.query.trim() || request.query.length > 1024) return;
    if ((request.since !== undefined && !searchTime(request.since)) ||
        (request.until !== undefined && !searchTime(request.until))) return;
    return { sql: searchSql(request.kind) };
  }
  if (request.op !== "list" || request.id !== undefined) {
    if (typeof request.id !== "string" || !request.id.trim()) return;
  }
  const selector = request.id === undefined ? "" : /^L[1-9]\d*$/.test(request.id) ? " AND w.display_number=@number" : " AND w.id=@id";
  const from = (join = "") => `FROM ledger_work w ${join} WHERE w.project=@project AND w.session_id=@session${selector}`;
  const events = "JOIN ledger_events e ON e.work_id=w.id AND e.project=w.project AND e.session_id=w.session_id";
  const steps = "JOIN ledger_steps s ON s.work_id=w.id";
  const refs = "JOIN ledger_references r ON r.work_id=w.id";
  switch (request.op) {
    case "list":
    case "view": {
      const state = request.op !== "list" || request.state === "all" ? "" : request.state === undefined
        ? " AND w.state IN ('next','ongoing','blocked')" : " AND w.state=@state";
      const details = request.op === "view" ? `, w.done_when AS doneWhen, w.checkpoint AS checkpoint, w.outcome AS outcome,
        w.reason AS reason, w.waiting_for AS waitingFor, w.resume_when AS resumeWhen, w.warning AS warning` : "";
      return { descending: true, sql: `SELECT w.id, w.updated_at AS sortKey, ${chunk("w.id", "w.goal")},
        w.display_number AS displayNumber, w.state, w.revision, ${request.op === "list" ? "CASE WHEN length(w.next)>96 THEN substr(w.next,1,96)||'…' ELSE w.next END" : "w.next"} AS next${details}
        ${from()}${state} AND (@since IS NULL OR w.updated_at>=@since) AND (@until IS NULL OR w.updated_at<@until)` };
    }
    case "history":
      return { descending: true, numeric: true, sql: `SELECT e.id, e.owner_revision AS sortKey, ${chunk("e.id", "e.decision")},
        e.time, substr(e.phase,1,48) AS phase, e.late, e.revision, e.step_id AS stepId,
        ${bounded("e.reason", 96)} AS reason, ${bounded("e.result", 96)} AS result,
        (coalesce(length(e.reason)>96,0) OR coalesce(length(e.result)>96,0)) AS cutValues
        ${from(events)} AND (@since IS NULL OR e.time>=@since) AND (@until IS NULL OR e.time<@until)` };
    case "steps":
      return { numeric: true, sql: `SELECT s.id, s.position AS sortKey, ${chunk("s.id", "s.required_result")},
        s.disposition, ${bounded("s.result", 96)} AS result, ${bounded("s.reason", 96)} AS reason,
        (coalesce(length(s.result)>96,0) OR coalesce(length(s.reason)>96,0)) AS cutValues ${from(steps)}` };
    case "evidence":
      return { child: request.eventId, sql: `SELECT r.id, r.event_id AS sortKey, ${chunk("r.id", "r.label")},
        r.event_id AS eventId, substr(r.role,1,32) AS role, ${bounded("r.kind", 48)} AS kind,
        ${bounded("r.state", 48)} AS state, CASE WHEN length(r.destination)<=160 THEN r.destination END AS destination,
        (length(r.destination)>160) AS destinationCut
        ${from(refs)} AND (@child IS NULL OR r.event_id=@child)` };
    case "field": {
      const { field } = request;
      const select = (alias: string, columns: Record<string, string>, join = "", child?: string) => {
        if (typeof field !== "string" || !Object.hasOwn(columns, field)) return;
        if (join && !child) return;
        const id = `${alias}.id`;
        const text = chunk(id, `${alias}.${columns[field]}`);
        return { child, sql: `SELECT ${id}, ${id} AS sortKey, ${text} ${from(join)}${join ? ` AND ${id}=@child` : ""}` };
      };
      if ("eventId" in request) return select("e", eventFields, events, request.eventId);
      if ("stepId" in request) return select("s", stepFields, steps, request.stepId);
      if ("referenceId" in request) return select("r", referenceFields, refs, request.referenceId);
      return select("w", workFields);
    }
  }
}

type StoredRow = { id: string; sortKey: string | number; text: string } & Record<string, string | number | null>;

function rows(db: Db, scope: { project: string; session: string }, request: ReadRequest,
  plan: Projection, limit: number, position?: Position): PageRow[] {
  const { descending, numeric, sql, child } = plan;
  const offset = position?.offset ?? 0;
  const after = position ? `WHERE sortKey ${descending ? "<" : ">"} @lastKey
    OR (sortKey=@lastKey AND id ${offset ? ">=" : ">"} @lastId)` : "";
  const id = "id" in request ? request.id : undefined;
  const result = db.prepare(`SELECT * FROM (${sql}) ${after}
    ORDER BY sortKey ${descending ? "DESC" : "ASC"}, id ASC LIMIT @count`).all({
    ...scope, count: limit + 1, lastId: position?.id ?? null, offset,
    lastKey: position ? numeric ? Number(position.sortKey) : position.sortKey : null,
    id: id ?? null, number: id?.slice(1) ?? null, child: child ?? null,
    state: request.op === "list" ? request.state ?? null : null,
    since: request.op === "search" ? searchTime(request.since) ?? null : "since" in request ? request.since ?? null : null,
    until: request.op === "search" ? searchTime(request.until) ?? null : "until" in request ? request.until ?? null : null,
    match: request.op === "search" ? sanitizeQuery(request.query, "OR") : null,
  }) as StoredRow[];
  return result.map(({ id, sortKey, text, ...info }) => {
    const resumed = position?.id === id && position.sortKey === String(sortKey) ? offset : 0;
    const scalars = Array.from(text);
    if (request.op === "search") {
      info.source = sortKey;
      info.sessionId = scope.session;
      // Snippets are already bounded, unlike fields fetched at a SQL offset.
      scalars.splice(0, resumed);
    }
    return { id, sortKey: String(sortKey), info, text: scalars.slice(0, chunkSize).join(""),
      offset: resumed, moreText: scalars.length > chunkSize };
  });
}

function workContext(db: Db, scope: { project: string; session: string }, request: ReadRequest): PageWork | undefined {
  if (request.op === "list" || request.op === "search") return;
  const number = /^L[1-9]\d*$/.test(request.id) ? request.id.slice(1) : null;
  const work = db.prepare(`SELECT id, display_number AS displayNumber, goal, state FROM ledger_work
    WHERE project=? AND session_id=? AND (id=? OR display_number=?)`).get(scope.project, scope.session, request.id, number) as
      { id: string; displayNumber: number; goal: string; state: string } | undefined;
  if (!work) return;
  const { removed, ...progress } = db.prepare(`SELECT coalesce(sum(disposition<>'removed'),0) AS total,
    coalesce(sum(disposition='completed'),0) AS done, coalesce(sum(disposition='removed'),0) AS removed
    FROM ledger_steps WHERE work_id=?`).get(work.id) as { total: number; done: number; removed: number };
  const context: PageWork = { displayNumber: work.displayNumber, goal: work.goal, state: work.state, ...progress,
    ...(request.op === "view" ? { removed } : {}) };
  if (request.op === "view") {
    context.steps = db.prepare(`SELECT id, required_result AS text, disposition FROM ledger_steps
      WHERE work_id=? ORDER BY position LIMIT 100`).all(work.id) as PageWork["steps"];
  }
  return context;
}

/** Call fitReply exactly once at the response boundary. Never return the raw page. */
export function readPage(db: Db, reader: Reader, request: ReadRequest, onError?: (error: unknown) => void): Page {
  if (reader.kind !== "parent" && reader.kind !== "human") return denied;
  const { project, sessionId } = reader.kind === "parent" ? reader.owner : reader;
  const plan = projection(request);
  if (!plan) return invalid;
  const read = (): Page => {
    try {
      if (reader.kind === "parent") assertOwner(db, reader.owner);
    } catch (error) {
      if (!(error instanceof Error && error.message === "Ledger owner unavailable.")) throw error;
      try { onError?.(error); } catch { /* Diagnostics cannot change the reply. */ }
      return denied;
    }
    const snapshot = db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?")
      .get(project, sessionId) as { revision: number } | undefined;
    const { cursor, limit: requested, ...selectors } = request;
    const limit = pageLimit(requested);
    const workPage = request.op !== "search" && reader.cursorAuthority !== undefined;
    // Replication can apply an owner revision before later steps, events or
    // references from that revision. Track winning row changes as well as the
    // owner revision; unrelated writes and losing replica records are ignored.
    const ledgerChange = workPage
      ? db.prepare(`SELECT CAST(coalesce(max(c.seq),0) AS TEXT)
      FROM roam_changes c JOIN roam_versions v ON v.entity=c.entity AND v.row_key=c.row_key AND v.change_id=c.change_id
      WHERE c.writer_session=? AND c.entity IN ('ledger_work','ledger_steps','ledger_events','ledger_references')`)
      .pluck().get(sessionId) : null;
    const cursors = bind({
      project, reader: reader.kind === "parent" ? sessionId : reader.readerId,
      authority: JSON.stringify([reader.kind, sessionId,
        workPage ? reader.cursorAuthority : reader.indexRevision, ledgerChange,
        !!reader.incomplete, ...(reader.unverified ? ["unverified"] : [])]),
      filters: JSON.stringify({ ...selectors, limit }, [...Object.keys(selectors).sort(), "limit"]),
      revision: snapshot?.revision ?? 0,
    });
    const position = cursor === undefined ? undefined : cursors.open(cursor);
    if (position && "error" in position) return request.op === "search" ? position
      : { error: `Ledger ${request.op} has an invalid cursor. ${position.error}` };
    const selected = request.sessionId === undefined || request.sessionId === sessionId;
    const scope = { project, session: sessionId };
    return { op: request.op, cursors, limit, incomplete: reader.incomplete, unverified: reader.unverified,
      work: selected ? workContext(db, scope, request) : undefined,
      rows: selected ? rows(db, scope, request, plan, limit, position) : [] };
  };
  // openDbReadOnly disables the writer wrapper. SQLite still supports a
  // deferred read transaction so the revision and rows share one snapshot.
  return db.raw.readonly ? db.raw.transaction(read)() : db.transaction(read)();
}

/** Bind db in the host's context-search port, never in caller-provided filters. */
export function searchLedger(db: Db, reader: Reader, query: SearchQuery): Page {
  return readPage(db, reader, { ...query, op: "search" });
}
