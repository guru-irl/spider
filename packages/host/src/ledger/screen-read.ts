import type { Db } from "@spider/db-core";
import { assertLedgerReady } from "@spider/db-core/roam/upgrade-state";
import type { LedgerPage, LedgerWork } from "@spider/ui";
import { createCursors, fitReply, type ToolReply, readPage, type Reader, type Work } from "@spider/ledger";
import { pauseIsDue, readWorkCounts, workStates as states } from "./summary";

export interface LedgerSelection {
  db: Db;
  reader: Extract<Reader, { kind: "human" }>;
  ownerLabel: string;
  staleReport: boolean;
  /** Resolve a permitted, immutable event reference only when history is visible. */
  historyLink?(workId: string, eventId: string): { reference: string; targetId?: string } | undefined;
  /** Return only display identities and reasons, with a reader- and revision-bound cursor. */
}

type Filter = "active" | "paused" | "ended";
export type Location = { kind: Filter } | { kind: "details" | "steps" | "history" | "evidence"; id: string };
type Context = Pick<LedgerPage, "owner" | "counts" | "staleReport">;
const bind = createCursors();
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
  due: number;
  skipped: number;
}

const projection = `SELECT w.id, owner_revision AS position, substr(goal,1,160) AS goal, state, substr(next,1,96) AS next,
  substr(reason,1,96) AS reason, substr(resume_when,1,96) AS resume, substr(outcome,1,96) AS outcome,
  warning IS NOT NULL AS skipped, ${pauseIsDue} AS due,
  coalesce((SELECT substr(CASE WHEN e.phase='assign' THEN 'Assigned '||e.result WHEN e.phase='deliver' THEN e.result
    WHEN e.phase='add' THEN 'Added' ELSE coalesce(nullif(e.reason,''),e.decision) END,1,128)
    FROM ledger_events e WHERE e.work_id=w.id AND e.project=w.project AND e.session_id=w.session_id
    ORDER BY e.owner_revision DESC,e.id LIMIT 1), updated_at) AS latest
  FROM ledger_work w WHERE ${scoped}`;

function work(row: Summary): LedgerWork {
  const common = { id: row.id, goal: row.goal, latest: row.latest, skippedReview: !!row.skipped };
  switch (row.state) {
    case "paused": return { ...common, state: "Paused", reason: row.reason, resume: row.resume, due: !!row.due };
    case "abandoned": return { ...common, state: "Abandoned", outcome: row.reason };
    case "delivered": return { ...common, state: "Delivered", outcome: row.outcome };
    default: return { ...common, state: row.state === "next" ? "Next" : row.state === "ongoing" ? "Ongoing" : "Blocked", next: row.next };
  }
}

function checked(reply: ToolReply) {
  if (reply.isError) throw new Error("Refresh Ledger");
  return reply.details;
}

// The human list needs a combined ended filter, due flags and latest events not present in tool summaries.
function list({ db, reader }: LedgerSelection, context: Context, now: number, kind: Filter, cursor?: string, focus?: string): LedgerPage {
  const { readerId, project, sessionId, indexRevision, incomplete } = reader;
  const revision = db.prepare("SELECT revision FROM ledger_owners WHERE project=? AND session_id=?")
    .get(project, sessionId) as { revision: number } | undefined;
  const cursors = bind({ reader: readerId, project, authority: JSON.stringify([sessionId, indexRevision, !!incomplete]),
    filters: kind, revision: revision?.revision ?? 0 });
  const position = cursor ? cursors.open(cursor) : undefined;
  if (position && "error" in position) throw new Error("Refresh Ledger");
  const params = { project, sessionId, now };
  const newer = position?.sortKey.startsWith("newer:") ?? false;
  const direction = newer ? "ASC" : "DESC";
  const order = `ORDER BY owner_revision ${direction},id ${direction} LIMIT 6`;
  const query = `${projection} AND ${states[kind]}`;
  let rows = position ? db.prepare(`${query} AND (owner_revision,id) ${newer ? ">" : "<"} (@revision,@id) ${order}`)
    .all({ ...params, revision: Number(position.sortKey.replace(/^newer:/, "")), id: position.id }) as Summary[]
    : db.prepare(`${query} ${order}`).all(params) as Summary[];
  const fit = (items: Summary[]) => checked(fitReply({ cursors, rows: items.map(({ id, goal, position, ...info }) => ({
    id, sortKey: String(position), text: goal, info,
  })) }));
  let page = fit(rows);
  let anchored = false;
  // A saved cursor belongs to the old snapshot. Seek to the focused ID, not through intervening pages.
  if (!position && focus && !page.rows.some(row => row.id === focus)) {
    const around = db.prepare(`${query} AND (owner_revision,id) <= (SELECT owner_revision,id FROM ledger_work
      WHERE ${scoped} AND ${states[kind]} AND id=@focus) ${order}`).all({ ...params, focus }) as Summary[];
    if (around.length) {
      rows = around;
      page = fit(rows);
      anchored = true;
    }
  }
  const slice = rows.slice(0, page.rows.length);
  if (newer) slice.reverse();
  const first = slice[0], last = slice.at(-1);
  const previousCursor = first && (newer ? page.cursor : position || anchored)
    ? cursors.seal({ id: first.id, sortKey: `newer:${first.position}`, offset: 0 }) : undefined;
  const nextCursor = newer && last ? cursors.seal({ id: last.id, sortKey: String(last.position), offset: 0 }) : page.cursor;
  const visible = slice.map(work);
  const base = { ...context, nextCursor, previousCursor };
  if (kind === "paused") return { ...base, kind, rows: visible.filter(row => row.state === "Paused") };
  if (kind === "ended") return { ...base, kind, rows: visible.filter(row => "outcome" in row) };
  return { ...base, kind, rows: visible.filter(row => "next" in row) };
}

function reference(destination: unknown): string | undefined {
  return typeof destination === "string" && /^https?:\/\/[^\s@]+$/iu.test(destination) ? destination : undefined;
}

function read(selection: LedgerSelection, location: Location, cursor?: string, focus?: string): LedgerPage {
  const { db, reader, ownerLabel, staleReport } = selection;
  const { project, sessionId, incomplete } = reader;
  const now = Date.now();
  const totals = readWorkCounts(db, reader, now);
  const context = { owner: incomplete ? `Incomplete · ${ownerLabel}` : ownerLabel, staleReport,
    counts: totals };
  const { kind } = location;
  if (!("id" in location)) return list(selection, context, now, location.kind, cursor, focus);
  const { id } = location;
  const row = db.prepare(`${projection} AND id=@id`).get({ project, sessionId, now, id }) as Summary | undefined;
  if (!row) throw new Error("Work unavailable");
  if (location.kind === "details") {
    const page = checked(fitReply(readPage(db, reader, { op: "view", id, cursor })));
    const item = page.rows[0];
    if (!item || item.id !== id) throw new Error("Work unavailable");
    const workers = db.prepare(`SELECT substr(a.worker_name,1,96) AS name FROM ledger_assignments a
      JOIN ledger_work w ON w.id=a.work_id WHERE ${scoped} AND w.id=@id AND a.ended_at IS NULL
      ORDER BY a.assigned_at DESC,a.id LIMIT 5`).all({ project, sessionId, id }) as { name: string }[];
    const links = db.prepare(`SELECT substr(r.label,1,96) AS label FROM ledger_references r
      JOIN ledger_work w ON w.id=r.work_id WHERE ${scoped} AND w.id=@id
      ORDER BY r.event_id,r.id LIMIT 5`).all({ project, sessionId, id }) as { label: string }[];
    return { ...context, kind: "details", work: work({ ...row, goal: item.text }), nextCursor: page.cursor,
      completion: String(item.info?.doneWhen), workers: workers.map(worker => worker.name),
      blockers: row.state === "blocked" ? [row.reason, String(item.info?.waitingFor)] : [],
      links: links.map(link => link.label) };
  }
  const page = checked(fitReply(readPage(db, reader, { op: location.kind, id, cursor })));
  return { ...context, kind: location.kind, workId: id, goal: row.goal, nextCursor: page.cursor,
    rows: page.rows.map(({ id, text, info }) => {
      if (kind === "evidence") return { id, label: text, reference: reference(info?.destination) };
      const prefix = kind === "steps" ? info?.disposition : `${info?.time} · ${info?.phase}${info?.late ? " (late)" : ""}`;
      const link = kind === "history" ? selection.historyLink?.(location.id, id) : undefined;
      if (link && Buffer.byteLength(JSON.stringify([link.reference, link.targetId])) > 512) throw new Error("Oversized link");
      return { id, label: [prefix, text, info?.reason, info?.result].filter(Boolean).join(" · "),
        reference: link?.reference, targetId: link?.targetId };
    }) };
}

export function readLedgerScreen(selection: LedgerSelection, location: Location, cursor?: string, focus?: string): LedgerPage {
  const { db, reader } = selection;
  if (reader.kind !== "human" || !reader.readerId || !reader.project || !reader.sessionId) throw new Error("No human selection");
  const snapshot = () => {
    assertLedgerReady(db, reader.project, reader.sessionId);
    return read(selection, location, cursor, focus);
  };
  return db.raw.readonly ? db.raw.transaction(snapshot)() : db.transaction(snapshot)();
}
