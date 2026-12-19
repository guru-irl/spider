import type { Db } from "@spider/db-core";
import type { LedgerPage } from "@spider/ui";
import type { Owner } from "@spider/ledger";

// SQLite also accepts numbers and time-only strings. Only parse dated conditions.
const pauseDueAt = `CASE WHEN state='paused' AND resume_when GLOB '????-??-??*'
  THEN round(unixepoch(resume_when, 'subsec') * 1000) END`;
const scope = "project=@project AND session_id=@sessionId";
const due = (deadline: string) => `coalesce(${deadline} <= @now, 0)`;
export const pauseIsDue: string = due(pauseDueAt);
const nextDue = `min(due_at) FILTER (WHERE due_at>@now)`;

export function nextPauseDue(db: Db, { project, sessionId }: Owner, now: number): number | null {
  return db.prepare(`SELECT ${nextDue} FROM (
    SELECT ${pauseDueAt} AS due_at FROM ledger_work WHERE ${scope} AND state='paused'
  )`).pluck().get({ project, sessionId, now }) as number | null;
}

// A pending request can exist even at the covered revision. Conversely, an
// ordinary edit advances the revision without necessarily requesting a draft.
const stale = `EXISTS(SELECT 1 FROM ledger_pending WHERE ${scope}) OR
  coalesce((SELECT revision FROM ledger_owners WHERE ${scope}),0) >
  coalesce((SELECT covered_revision FROM ledger_publications WHERE ${scope} ORDER BY version DESC LIMIT 1),0)`;

export function reportIsStale(db: Db, { project, sessionId }: Owner): boolean {
  return Boolean(db.prepare(`SELECT ${stale}`).pluck().get({ project, sessionId }));
}

export const workStates = {
  active: "state IN ('next','ongoing','blocked')",
  paused: "state='paused'",
  ended: "state IN ('delivered','abandoned')",
};
const totals = `WITH work AS (SELECT state, ${pauseDueAt} AS due_at FROM ledger_work WHERE ${scope})
  SELECT count(*) FILTER (WHERE ${workStates.active}) AS active,
    count(*) FILTER (WHERE ${workStates.paused}) AS paused,
    count(*) FILTER (WHERE ${workStates.ended}) AS ended,
    count(*) FILTER (WHERE ${due("due_at")}) AS due`;

type Counts = LedgerPage["counts"];

export function readWorkCounts(db: Db, { project, sessionId }: Pick<Owner, "project" | "sessionId">, now: number): Counts {
  return db.prepare(`${totals} FROM work`).get({ project, sessionId, now }) as Counts;
}

interface LedgerSummary {
  counts: Counts & { review: number; staleReport: boolean };
  nextDue: number | null;
}

/** Called inside the authorized header or feed snapshot. Never return work text. */
export function readLedgerSummary(db: Db, { project, sessionId }: Owner, now: number): LedgerSummary {
  const { nextDue: deadline, staleReport, ...counts } = db.prepare(`${totals}, ${nextDue} AS nextDue,
    (SELECT count(*) FROM ledger_current_reviews WHERE ${scope} AND disposition='pending-review') AS review,
    (${stale}) AS staleReport FROM work`).get({ project, sessionId, now }) as
      Counts & { review: number; nextDue: number | null; staleReport: number };
  return { counts: { ...counts, staleReport: Boolean(staleReport) }, nextDue: deadline };
}
