import type { Db } from "@spider/db-core";

// SQLite also accepts numbers and time-only strings. Only parse dated conditions.
export function pauseDueAt(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return `CASE WHEN ${prefix}state='paused' AND ${prefix}resume_when GLOB '????-??-??*'
    THEN round(unixepoch(${prefix}resume_when, 'subsec') * 1000) END`;
}
export function pauseIsDue(alias = ""): string {
  return `coalesce(${pauseDueAt(alias)} <= @now, 0)`;
}

// A late worker result advances the work row, not the date it ended. Rank
// deliveries by the last delivery event, even when work reopened and ended again.
export const reportScope: string = `WITH ended AS (
  SELECT s.work_id, w.state, (SELECT max(e.owner_revision) FROM ledger_events e
    WHERE e.work_id=w.id AND e.owner_revision>@since AND e.phase=CASE w.state
      WHEN 'delivered' THEN 'deliver' ELSE 'abandon' END) AS ended_at
  FROM ledger_snapshot_sources s JOIN ledger_work w ON w.id=s.work_id
  WHERE s.lease_id=@lease AND w.state IN ('delivered','abandoned') AND w.owner_revision>@since
), recent AS (
  SELECT work_id, state, row_number() OVER (PARTITION BY state ORDER BY ended_at DESC, work_id) AS rank
  FROM ended WHERE ended_at IS NOT NULL
), report_scope AS (
  SELECT s.work_id, s.source_revision, w.state AS work_state, w.owner_revision AS changed_at,
    (w.state='paused' AND w.owner_revision<=@since AND NOT ${pauseIsDue("w")}) AS fold_pause, CASE
    WHEN w.state NOT IN ('delivered','abandoned') THEN 'section'
    WHEN r.state='abandoned' THEN 'closed'
    WHEN r.rank<=10 THEN 'section'
    WHEN r.state='delivered' THEN 'finished'
  END AS inclusion
  FROM ledger_snapshot_sources s JOIN ledger_work w ON w.id=s.work_id
  LEFT JOIN recent r ON r.work_id=s.work_id WHERE s.lease_id=@lease
)`;

export function countReportScope(db: Db, scope: { lease: string; since: number; now: number }) {
  return db.prepare(`${reportScope} SELECT count(*) FILTER (WHERE inclusion='section') AS requiredWorkCount,
    count(*) FILTER (WHERE inclusion='section' AND NOT fold_pause) AS proseWorkCount,
    count(*) FILTER (WHERE work_state='paused') AS pausedCount,
    count(*) FILTER (WHERE inclusion='closed') AS closed,
    count(*) FILTER (WHERE inclusion='finished') AS finished,
    (SELECT count(*) FROM ledger_events e JOIN report_scope s ON s.work_id=e.work_id
      WHERE s.work_state='delivered' AND s.inclusion IS NULL AND e.owner_revision>@since
        AND e.late=1 AND e.phase IN ('result','blocker')) AS lateWorkers FROM report_scope`).get(scope) as
    { requiredWorkCount: number; proseWorkCount: number; pausedCount: number; closed: number; finished: number; lateWorkers: number };
}

export function endedSentence({ closed, finished }: { closed: number; finished: number }): string {
  if (!closed && !finished) return "";
  const items = (n: number) => `${n} ${n === 1 ? "item was" : "items were"}`;
  if (!closed) return `${items(finished)} finished.`;
  const closure = `${items(closed)} closed`;
  return finished ? `${closure} and ${finished} more ${finished === 1 ? "was" : "were"} finished.` : `${closure}.`;
}
