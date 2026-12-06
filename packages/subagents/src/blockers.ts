import type { Db } from "@spider/db-core";
import { localRunPredicate } from "@spider/db-core/roam/run-origin";
import type { Blocker } from "@spider/db-core/roam/types";
import { PENDING_COMPLETION } from "./completion-delivery";

export interface BlockerOptions {
  pendingPipelines?: () => readonly { pipelineId: string; sessionId: string }[];
}

/** The live process may supply its registry; dormant sessions have no pipeline coordinator. */
export function listSessionBlockers(db: Db, sessionId: string, options: BlockerOptions = {}): readonly Blocker[] {
  const rows = db.prepare(`SELECT r.id, r.status FROM runs r
    WHERE r.session_id=? AND ${localRunPredicate(db)}
    AND (r.status IN ('queued','running','paused','waiting') OR (
      r.status IN ('done','failed') AND EXISTS (SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.type='child_supervisor')
      AND ${PENDING_COMPLETION}
    )) ORDER BY r.id`).all(sessionId) as { id: string; status: string }[];
  const blockers: Blocker[] = rows.map(row => ({ kind: "run", id: row.id,
    detail: ["done", "failed"].includes(row.status) ? "Completion has not been delivered." : row.status === "waiting" ? "Child is waiting for a reply. Answer or stop it before moving." : `Child is ${row.status}.` }));
  for (const pipeline of options.pendingPipelines?.() ?? []) {
    if (pipeline.sessionId === sessionId) blockers.push({ kind: "pipeline", id: pipeline.pipelineId, detail: "Pipeline has a pending stage." });
  }
  return blockers;
}
