import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { attachResult, attachResultPage, bindAssignment, resolveWorkId, type Assignment, type ResultCursor, type Owner } from "@spider/ledger";
import type { BindRunLedger } from "../../../subagents/src/run-store";

export interface LedgerAssignments {
  bindLedger: BindRunLedger;
  resultsFor(db: Db, runId: string): () => { scanned: number; more: boolean } | undefined;
}

interface Observation {
  original: number;
  revision: number;
  assignments: Map<string, Assignment>;
}

// Projection can run on another handle before this stage starts. Walk only the
// suffix since our last commit. Replay checks the immutable fact against the
// actual assignment, run event and outcome without writing a second result.
function afterResults(db: Db, owner: Owner, workId: string, prior: Observation): number {
  let revision = prior.revision;
  const events = db.prepare(`SELECT revision, source_event_id AS source, phase, late,
      json_extract(change_json,'$.assignment.id') AS assignmentId
    FROM ledger_events WHERE project=? AND session_id=? AND work_id=? AND revision>?
    ORDER BY revision`).all(owner.project, owner.sessionId, workId, revision) as {
      revision: number; source: string; phase: string; late: number; assignmentId: string;
    }[];
  for (const event of events) {
    const assignment = prior.assignments.get(event.assignmentId);
    if (!assignment || event.revision !== revision + 1 || event.late || !event.source.startsWith("run-event:") ||
        (event.phase !== "result" && event.phase !== "blocker")) throw Error("Work changed. Refresh before assigning.");
    const receipt = attachResult(db, { owner, assignment }, { uuid: event.source.slice("run-event:".length) });
    if (receipt.late || receipt.revision !== event.revision) throw Error("Work changed. Refresh before assigning.");
    revision = receipt.revision;
  }
  return revision;
}

/** The host verifies the current top-level session and selected store. */
export function createLedgerAssignments(
  current: () => { db: Db; owner: Owner; assertCanWrite?(): void } | undefined,
): LedgerAssignments {
  function binder(dispatch?: { db: Db; owner: Owner; deferred: boolean; assertCanWrite?(): void }): BindRunLedger {
    const committed = dispatch && new Map<string, Observation>();
    const bind: BindRunLedger = (db, run, target) => {
      const scope = current();
      if (!db.raw.inTransaction || scope?.db !== db || scope.owner.sessionId !== run.sessionId) return false;
      if (dispatch && (dispatch.db !== db || !isDeepStrictEqual(dispatch.owner, scope.owner))) return false;
      dispatch?.assertCanWrite?.();

      const workId = resolveWorkId(db, scope.owner, target.id);
      const prior = committed?.get(workId);
      if (prior && prior.original !== target.expectedRevision) return false;
      const expectedRevision = !prior ? target.expectedRevision : dispatch?.deferred
        ? afterResults(db, scope.owner, workId, prior) : prior.revision;
      const assignment = bindAssignment(db, scope.owner, { runId: run.runId, stageId: run.stageId,
        target: { ...target, id: workId, expectedRevision } });
      scope.assertCanWrite?.();
      if (committed) db.afterCommit(() => {
        const assignments = prior?.assignments ?? new Map<string, Assignment>();
        assignments.set(assignment.id, assignment);
        committed.set(assignment.workId, { original: target.expectedRevision, revision: expectedRevision + 1, assignments });
      });
      return true;
    };
    bind.resolveWorkId = (db, sessionId, id) => db.transaction(() => {
      const scope = current();
      if (scope?.db !== db || scope.owner.sessionId !== sessionId ||
          dispatch && (dispatch.db !== db || !isDeepStrictEqual(dispatch.owner, scope.owner))) {
        throw Error("Ledger assignment not authorized.");
      }
      dispatch?.assertCanWrite?.();
      scope.assertCanWrite?.();
      const workId = resolveWorkId(db, scope.owner, id);
      scope.assertCanWrite?.();
      return workId;
    })();
    return bind;
  }

  const bindLedger = binder();
  function scoped(deferred: boolean) {
    const scope = current();
    if (!scope) throw Error("Ledger assignment not authorized.");
    return binder({ db: scope.db, owner: structuredClone(scope.owner), deferred, assertCanWrite: scope.assertCanWrite });
  }
  bindLedger.forParallel = () => scoped(false);
  bindLedger.forDeferred = () => scoped(true);

  /** Keep one consumer per host-selected run and store. A bus notification is
   * only a wakeup. Schedule another page on more; recreate after a move. */
  function resultsFor(db: Db, runId: string) {
    let cursor: ResultCursor = { after: 0 };
    const initial = current();
    return () => db.transaction(() => {
      if (!initial || initial.db !== db) return;
      initial.assertCanWrite?.();
      const scope = current();
      if (scope?.db !== db || !isDeepStrictEqual(scope.owner, initial.owner)) return;
      scope.assertCanWrite?.();
      const page = attachResultPage(db, scope.owner, runId, cursor);
      initial.assertCanWrite?.();
      scope.assertCanWrite?.();
      if (!page) return;
      db.afterCommit(() => { cursor = page.cursor; });
      return { scanned: page.scanned, more: page.more };
    }, "immediate")();
  }

  return { bindLedger, resultsFor };
}
