import type { Db } from "@spider/db-core";
import type { Owner } from "@spider/ledger";
import { createLedgerAssignments } from "./assignments";
import { readOwned } from "./owner-read";

const assignmentPageSize = 20;
type Reserve = (run: () => void) => void;

interface ResultPages {
  enqueue: (runId: string | null) => void;
  advance: () => void;
  readonly pending: boolean;
}

/** One synchronous page per turn. The host owns scheduling and checks the
 * visit before reserving. Discard the whole queue when that visit ends. */
export function createResultPages(db: Db, owner: Owner, read: Reserve, write: Reserve): ResultPages {
  const port = createLedgerAssignments(() => ({ db, owner }));
  const consumers = new Map<string, ReturnType<typeof port.resultsFor>>();
  // null stands for one assignment discovery page. Put continuations at
  // the back so neither a busy run nor repeated recovery can starve peers.
  const pending = new Set<string | null>();
  let after = "";
  let rescan = false;
  function enqueue(runId: string | null) {
    // A new import may affect a run we already passed. Finish the current
    // sweep first and coalesce such requests into one trailing sweep.
    if (runId === null && after) rescan = true;
    pending.add(runId);
  }
  function discover() {
    // Bound the raw assignment range before filtering by owner. Include
    // superseded, terminal and already-notified runs, even after a move.
    const rows = db.prepare(`SELECT a.id, CASE WHEN w.project=? AND w.session_id=? THEN a.run_id END AS runId
      FROM ledger_assignments a LEFT JOIN ledger_work w ON w.id=a.work_id
      WHERE a.id>? ORDER BY a.id LIMIT ?`).all(owner.project, owner.sessionId, after, assignmentPageSize) as
      { id: string; runId: string | null }[];
    for (const row of rows) if (row.runId) pending.add(row.runId);
    after = rows.length === assignmentPageSize ? rows[rows.length - 1].id : "";
    if (after || rescan) pending.add(null);
    if (!after) rescan = false;
  }
  function advance() {
    const [runId] = pending;
    pending.delete(runId);
    if (runId === null) return read(() => readOwned(db, owner, discover));
    const consume = consumers.get(runId) ?? port.resultsFor(db, runId);
    let page: ReturnType<typeof consume>;
    write(() => { page = consume(); });
    if (page) consumers.set(runId, consume);
    if (page?.more) pending.add(runId);
  }
  return { enqueue, advance, get pending() { return pending.size > 0; } };
}
