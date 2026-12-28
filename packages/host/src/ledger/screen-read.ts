import type { Db } from "@spider/db-core";
import { type LedgerDetail, type LedgerPage, type LedgerWork } from "@spider/ui";
import { fitReply, readPage, type Reader, type Work } from "@spider/ledger";
import { pauseIsDue, readWorkCounts, workStates as states } from "./summary";
import { readOwned } from "./owner-read";

export interface LedgerSelection {
  db: Db;
  reader: Extract<Reader, { kind: "human" }>;
  ownerLabel: string;
  staleReport: boolean;
  assertCurrent?(): void;
  /** Resolve a permitted, immutable event reference only when history is visible. */
  historyLink?(workId: string, eventId: string): { reference: string; targetId?: string } | undefined;
}

type Filter = "active" | "paused" | "ended";
export type Anchor = { id: string; sortKey: string; offset: number };
export type ScreenBookmark = { anchor?: Anchor; selected?: string; index?: number; direction?: "next" | "previous" };
type ScreenRead = { page: LedgerPage; anchor?: Anchor; next?: Anchor };
class DataFailure extends Error {}
function data<T>(fetch: () => T): T {
  try { return fetch(); } catch { throw new DataFailure(); }
}
export type Location = { kind: Filter } | { kind: "details" | "history" | "evidence"; id: string };
type Context = Pick<LedgerPage, "owner" | "counts" | "staleReport" | "now" | "incomplete">;
const scoped = "project=@project AND session_id=@sessionId";

interface Summary {
  id: string;
  position: number;
  goal: string;
  state: Work["state"];
  next: string;
  reason: string;
  resume: string;
  outcome: string;
  latest: string;
  checkpoint: string | null;
  due: number;
  priority: number;
  displayNumber: number;
  changedAt: string;
  doneWhen: string;
  waitingFor: string;
  stepsDone: number;
  stepsTotal: number;
}

const priority = "CASE w.state WHEN 'blocked' THEN 2 WHEN 'ongoing' THEN 1 ELSE 0 END";
const projection = `SELECT w.id, owner_revision AS position, ${priority} AS priority, goal, state, next,
  reason, resume_when AS resume, outcome, waiting_for AS waitingFor, done_when AS doneWhen, checkpoint,
  display_number AS displayNumber, updated_at AS changedAt,
  (SELECT count(*) FROM ledger_steps s WHERE s.work_id=w.id AND s.disposition='completed') AS stepsDone,
  (SELECT count(*) FROM ledger_steps s WHERE s.work_id=w.id AND s.disposition<>'removed') AS stepsTotal,
  ${pauseIsDue} AS due,
  coalesce((SELECT CASE WHEN e.phase='assign' THEN 'Assigned '||e.result WHEN e.phase='deliver' THEN e.result
    WHEN e.phase='add' THEN 'Added' ELSE coalesce(nullif(e.reason,''),e.decision) END
    FROM ledger_events e INDEXED BY ledger_history WHERE e.work_id=w.id AND e.project=w.project AND e.session_id=w.session_id
    ORDER BY e.owner_revision DESC,e.id LIMIT 1), '') AS latest
  FROM ledger_work w WHERE ${scoped}`;

function work(row: Summary): LedgerWork {
  const common = { id: row.id, goal: row.goal, latest: row.latest,
    displayNumber: row.displayNumber, changedAt: Date.parse(row.changedAt),
    progress: { done: row.stepsDone, total: row.stepsTotal } };
  switch (row.state) {
    case "paused": return { ...common, state: "Paused", reason: row.reason, resume: row.resume, due: !!row.due };
    case "abandoned": return { ...common, state: "Abandoned", outcome: row.reason };
    case "delivered": return { ...common, state: "Delivered", outcome: row.outcome };
    default: return { ...common, state: row.state === "next" ? "Next" : row.state === "ongoing" ? "Ongoing" : "Blocked", next: row.next };
  }
}

// The human list needs a combined ended filter, due flags and latest events not present in tool summaries.
function list({ db, reader }: LedgerSelection, context: Context, now: number, kind: Filter,
  bookmark?: ScreenBookmark): ScreenRead {
  const { project, sessionId } = reader;
  const params = { project, sessionId, now };
  const anchor = bookmark?.anchor;
  const newer = bookmark?.direction === "previous";
  const direction = newer ? "ASC" : "DESC";
  const order = `ORDER BY priority ${direction},position ${direction},id ${direction} LIMIT 51`;
  // Restrict expensive per-row projections to the selected page.
  const page = (seek = "") => `${projection} AND id IN (SELECT id FROM ledger_work w WHERE ${scoped} AND ${states[kind]}
    ${seek} ORDER BY ${priority} ${direction},owner_revision ${direction},id ${direction} LIMIT 51) ${order}`;
  const key: [number, number] | undefined = anchor ? JSON.parse(anchor.sortKey) : undefined;
  const operator = bookmark?.direction ? newer ? ">" : "<" : "<=";
  // Seek the live anchor, falling back to its saved key if the row has gone.
  let rows = anchor ? data(() => db.prepare(page(`AND (${priority},owner_revision,id) ${operator} (
      SELECT ${priority},owner_revision,id FROM ledger_work w WHERE ${scoped} AND ${states[kind]} AND id=@id
      UNION ALL SELECT @priority,@revision,@id LIMIT 1)`))
    .all({ ...params, priority: key![0], revision: key![1], id: anchor.id })) as Summary[]
    : data(() => db.prepare(page()).all(params)) as Summary[];
  if (!bookmark?.direction && anchor && !rows.length) rows = data(() => db.prepare(page()).all(params)) as Summary[];
  const focus = bookmark?.selected;
  if (!bookmark?.direction && focus && !rows.slice(0, 50).some(row => row.id === focus)) {
    const around = data(() => db.prepare(page(`AND (${priority},owner_revision,id) <= (SELECT ${priority},owner_revision,id FROM ledger_work w
      WHERE ${scoped} AND ${states[kind]} AND id=@focus)`)).all({ ...params, focus })) as Summary[];
    if (around.length) rows = around;
  }
  const slice = rows.slice(0, 50);
  if (newer) slice.reverse();
  const first = slice[0], last = slice.at(-1);
  const visible = slice.map(work);
  const focused = slice.find(row => row.id === focus) ?? slice[Math.min(bookmark?.index ?? 0, slice.length - 1)];
  const selected = focused ? detail(db, reader, focused) : undefined;
  const hiddenBefore = first ? data(() => db.prepare(`SELECT count(*) FROM ledger_work w WHERE ${scoped} AND ${states[kind]}
    AND (${priority},owner_revision,id) > (@priority,@revision,@id)`)
    .pluck().get({ project, sessionId, priority: first.priority, revision: first.position, id: first.id })) as number : 0;
  const hiddenAfter = Math.max(0, context.counts[kind] - hiddenBefore - slice.length);
  const base = { ...context, hasNext: !!last && hiddenAfter > 0, hasPrevious: hiddenBefore > 0, hiddenBefore, hiddenAfter };
  const position = (row: Summary | undefined) => row && ({ id: row.id, sortKey: JSON.stringify([row.priority, row.position]), offset: 0 });
  const bounds = { anchor: position(first), next: position(last) };
  if (kind === "paused") {
    const rows = visible.filter(row => row.state === "Paused");
    return { ...bounds, page: selected && rows.length ? { ...base, kind, rows: rows as [typeof rows[number], ...typeof rows], selected } : { ...base, kind, rows: [] } };
  }
  if (kind === "ended") {
    const rows = visible.filter(row => "outcome" in row);
    return { ...bounds, page: selected && rows.length ? { ...base, kind, rows: rows as [typeof rows[number], ...typeof rows], selected } : { ...base, kind, rows: [] } };
  }
  const activeRows = visible.filter(row => "next" in row);
  return { ...bounds, page: selected && activeRows.length ? { ...base, kind, rows: activeRows as [typeof activeRows[number], ...typeof activeRows], selected } : { ...base, kind, rows: [] } };
}

function detail(db: Db, reader: LedgerSelection["reader"], row: Summary): LedgerDetail {
  const { project, sessionId } = reader;
  const params = { project, sessionId, id: row.id };
  const steps = data(() => db.prepare(`SELECT s.required_result AS text, s.disposition='completed' AS done FROM ledger_steps s
    JOIN ledger_work w ON w.id=s.work_id WHERE ${scoped} AND w.id=@id AND s.disposition<>'removed'
    ORDER BY s.position LIMIT 100`).all(params)) as { text: string; done: number }[];
  const workers = data(() => db.prepare(`SELECT a.worker_name AS name FROM ledger_assignments a
    JOIN ledger_work w ON w.id=a.work_id WHERE ${scoped} AND w.id=@id AND a.ended_at IS NULL
    ORDER BY a.assigned_at DESC,a.id LIMIT 5`).all(params)) as { name: string }[];
  const linkCount = data(() => db.prepare(`SELECT count(*) FROM ledger_references r JOIN ledger_work w ON w.id=r.work_id
    WHERE ${scoped} AND w.id=@id`).pluck().get(params)) as number;
  return { work: work(row), completion: row.doneWhen, checkpoint: row.checkpoint ?? undefined, workers: workers.map(item => item.name),
    blockers: row.state === "blocked" ? [row.reason ?? "", row.waitingFor ?? ""] : [],
    linkCount, steps: steps.map(step => ({ text: step.text, done: !!step.done })) };
}

function reference(destination: unknown): string | undefined {
  return typeof destination === "string" && /^https?:\/\/[^\s@]+$/iu.test(destination) ? destination : undefined;
}

function read(selection: LedgerSelection, location: Location, bookmark?: ScreenBookmark): ScreenRead | undefined {
  const { db, reader, ownerLabel } = selection;
  const staleReport = data(() => selection.staleReport);
  const { project, sessionId, incomplete } = reader;
  const now = Date.now();
  const totals = data(() => readWorkCounts(db, reader, now));
  const context = { owner: incomplete ? `Incomplete · ${ownerLabel}` : ownerLabel, staleReport,
    counts: totals, now, incomplete: !!incomplete };
  const { kind } = location;
  if (!("id" in location)) return list(selection, context, now, location.kind, bookmark);
  const { id } = location;
  const row = data(() => db.prepare(`${projection} AND id=@id`).get({ project, sessionId, now, id })) as Summary | undefined;
  if (!row) return undefined;
  if (location.kind === "details") return { page: { ...context, kind: "details", ...detail(db, reader, row) } };
  const request = { op: location.kind, id } as const;
  const seed = data(() => readPage(db, reader, request));
  if ("error" in seed) throw new Error(seed.error);
  let position: Anchor | undefined;
  if (bookmark?.anchor) {
    const anchor = bookmark.anchor;
    const table = location.kind === "history" ? "ledger_events" : "ledger_references";
    const sort = location.kind === "history" ? "t.owner_revision" : "t.event_id";
    const direction = location.kind === "history" ? ">" : "<";
    const ordering = location.kind === "history" ? "ASC" : "DESC";
    const params = { project, sessionId, id, anchor: anchor.id };
    const key = data(() => db.prepare(`SELECT ${sort} AS sortKey FROM ${table} t JOIN ledger_work w ON w.id=t.work_id
      WHERE w.project=@project AND w.session_id=@sessionId AND w.id=@id AND t.id=@anchor`).get(params)) as { sortKey: string | number } | undefined;
    const sortKey = key ? String(key.sortKey) : anchor.sortKey;
    if (bookmark.direction || (anchor.offset && key)) {
      position = { id: anchor.id, sortKey, offset: key ? anchor.offset : 0 };
    } else {
      const prev = data(() => db.prepare(`SELECT t.id, ${sort} AS sortKey FROM ${table} t JOIN ledger_work w ON w.id=t.work_id
        WHERE w.project=@project AND w.session_id=@sessionId AND w.id=@id
          AND (${sort} ${direction} @sortKey OR (${sort}=@sortKey AND t.id<@anchor))
        ORDER BY ${sort} ${ordering}, t.id DESC LIMIT 1`).get({ ...params, sortKey })) as { id: string; sortKey: string | number } | undefined;
      if (prev) position = { id: prev.id, sortKey: String(prev.sortKey), offset: 0 };
    }
  }
  const raw = position ? data(() => readPage(db, reader, { ...request, cursor: seed.cursors.seal(position) })) : seed;
  if ("error" in raw) throw new Error(raw.error);
  const reply = fitReply(raw);
  if (reply.isError) throw new Error("Refresh Ledger");
  const page = reply.details;
  const first = raw.rows[0];
  const anchor = first && page.rows.length ? { id: first.id, sortKey: first.sortKey,
    offset: position && first.id === position.id ? position.offset : 0 } : undefined;
  const next = page.cursor ? raw.cursors.open(page.cursor) : undefined;
  if (next && "error" in next) throw new Error("Refresh Ledger");
  // Match the Ledger input schema's 2,000-character limit without truncating links.
  const destination = kind === "evidence" ? data(() => db.prepare(`SELECT CASE WHEN length(r.destination)<=2000 THEN r.destination END
    FROM ledger_references r JOIN ledger_work w ON w.id=r.work_id
    WHERE ${scoped} AND w.id=@workId AND r.id=@referenceId`)) : undefined;
  return { anchor, next, page: { ...context, kind: location.kind, workId: id, goal: row.goal, hasNext: !!page.cursor,
    rows: page.rows.map(({ id: entryId, text, info }) => {
      if (kind === "evidence") return { id: entryId, label: text,
        reference: reference(data(() => destination!.pluck().get({ project, sessionId, workId: id, referenceId: entryId }))) };
      const at = Date.parse(String(info?.time ?? ""));
      const prefix = `${info?.phase}${info?.late ? " (late)" : ""}`;
      let link: ReturnType<NonNullable<LedgerSelection["historyLink"]>>;
      try { link = kind === "history" ? selection.historyLink?.(location.id, entryId) : undefined; }
      catch (error) {
        if (error && typeof error === "object" && "code" in error && typeof error.code === "string" && error.code.startsWith("SQLITE_")) throw new DataFailure();
        throw new Error("History link unavailable");
      }
      if (link && Buffer.byteLength(JSON.stringify([link.reference, link.targetId])) > 512) throw new Error("Oversized link");
      return { id: entryId, at: Number.isFinite(at) ? at : undefined, label: [prefix, text, info?.reason, info?.result].filter(Boolean).join(" · "),
        reference: link?.reference, targetId: link?.targetId };
    }) } };
}

/** A data failure is retryable only after both grant assertions succeed. */
export function readLedgerBookmark(selection: LedgerSelection, location: Location,
  bookmark?: ScreenBookmark): ScreenRead | false | undefined {
  const { db, reader } = selection;
  if (reader.kind !== "human" || !reader.readerId || !reader.project || !reader.sessionId) throw new Error("No human selection");
  return readOwned(db, { project: reader.project, sessionId: reader.sessionId }, () => {
    try { return read(selection, location, bookmark); }
    catch (error) {
      if (error instanceof DataFailure) return false;
      throw error;
    }
  }, selection.assertCurrent);
}
