import type { ProjectInfo } from "@spider/db-core";
import type { LedgerGrant } from "./authority";

// Keep both the goal and verified outcome in a small, well-formed summary.
// Five worst-case JSON-escaped summaries fit within the learner's 8 KiB budget.
function excerpt(text: string): string {
  return text.slice(0, 125).replace(/[\uD800-\uDBFF]$/, "");
}

/** A fresh grant and the host-selected project are required for every drain. */
export function completedWorkReader(
  current: () => LedgerGrant | undefined,
  selectedProject: () => ProjectInfo | undefined,
): (project: ProjectInfo, sessionId: string, limit: number) => readonly string[] {
  return (project, sessionId, limit) => {
    if (process.env.PI_SUBAGENT_CHILD === "1" || !Number.isSafeInteger(limit) || limit < 1) return [];
    const grant = current();
    const selected = selectedProject();
    if (!grant || !selected || project.catalogUnavailable || selected.catalogUnavailable ||
        grant.owner.sessionId !== sessionId || grant.owner.project !== (project.storeKeys?.worktree ?? project.projectKey) ||
        project.projectKey !== selected.projectKey || project.dbPath !== selected.dbPath ||
        project.repoDbPath !== selected.repoDbPath || grant.db.raw.name !== project.dbPath) return [];
    const authorized = () => {
      try { grant.assertCanWrite(); return true; }
      catch { return false; }
    };
    if (!authorized()) return [];
    const rows = grant.db.prepare(`SELECT substr(w.goal, 1, 125) AS goal, substr(w.outcome, 1, 125) AS outcome
      FROM ledger_work w WHERE w.project=? AND w.session_id=? AND w.state='delivered' AND w.outcome IS NOT NULL
      AND EXISTS (SELECT 1 FROM ledger_events e WHERE e.work_id=w.id AND e.project=w.project
        AND e.session_id=w.session_id AND e.revision=w.revision AND e.actor=w.session_id
        AND e.phase='deliver' AND e.result=w.outcome
        AND EXISTS (SELECT 1 FROM ledger_references r WHERE r.work_id=w.id AND r.event_id=e.id AND r.role='verification'))
      ORDER BY w.owner_revision DESC, w.id ASC LIMIT ?`)
      .all(grant.owner.project, sessionId, Math.min(5, limit)) as Array<{ goal: string; outcome: string }>;
    if (!authorized()) return [];
    return rows.map(({ goal, outcome }) => `${excerpt(goal)}: ${excerpt(outcome)}`);
  };
}
