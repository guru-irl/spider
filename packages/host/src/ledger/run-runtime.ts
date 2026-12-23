import { bus, type Db } from "@spider/db-core";
import type { RunLedgerRuntime } from "@spider/subagents";
import { createLedgerAssignments } from "./assignments";
import { createLedgerAuthority, type LedgerGrant, type LedgerHostSession } from "./authority";
import { createResultPages } from "./result-pages";

export interface LedgerRunRuntime extends RunLedgerRuntime {
  recover(): void;
  dispose(): void;
}

/** One activation. The host owns the session handles; each run action borrows
 * its own worktree handle for as long as its deferred stages can launch. */
export function createLedgerRunRuntime(
  session: () => LedgerHostSession | undefined,
  schedule: (task: () => void) => void = setImmediate,
): LedgerRunRuntime {
  let disposed = false;
  const live = () => disposed ? undefined : session();
  const current = createLedgerAuthority(live);

  function forDispatch(db: Db, sessionId: string) {
    const parent = current();
    if (!parent || parent.owner.sessionId !== sessionId) throw Error("Ledger assignment not authorized.");
    // Verify the actual insert connection, not another handle opened at the
    // same path. Pin both grants so a deferred stage cannot cross a rebind.
    const grant = createLedgerAuthority(() => {
      const host = live();
      if (host?.db === parent.db && db.raw.name === parent.db.raw.name) return { ...host, db };
    })();
    if (!grant) throw Error("Ledger assignment not authorized.");
    return createLedgerAssignments(() => {
      parent.assertCanWrite();
      grant.assertCanWrite();
      return grant;
    }).bindLedger;
  }

  let active: ReturnType<typeof recovery> | undefined;
  function recovery(grant: LedgerGrant) {
    const { db, owner } = grant;
    const check = () => grant.assertCanWrite();
    const pages = createResultPages(db, owner, run => {
      grant.assertCanWrite();
      run();
      grant.assertCanWrite();
    }, consume => {
      grant.assertCanWrite();
      db.openForWrite?.();
      const write = () => {
        consume();
        grant.assertCanWrite();
      };
      db.transaction(write, "immediate")();
    });
    let scheduled = false;
    function enqueue(runId: string | null) {
      pages.enqueue(runId);
      if (!scheduled) {
        scheduled = true;
        schedule(turn);
      }
    }
    function turn() {
      if (active?.grant !== grant) return;
      try { check(); } catch { active = undefined; return; }
      try { pages.advance(); } catch { /* Retry the failed page on the next wakeup or recovery. */ }
      scheduled = pages.pending;
      if (scheduled) schedule(turn);
    }
    return { grant, check, enqueue };
  }

  function wake(runId: string | null, sessionId?: string) {
    if (disposed) return;
    try { active?.check(); } catch { active = undefined; }
    if (!active) {
      const grant = current();
      if (!grant) return;
      try { active = recovery(grant); } catch { return; }
    }
    if (sessionId === undefined || sessionId === active.grant.owner.sessionId) active.enqueue(runId);
  }
  const off = bus.on(event => {
    if (event.runId && (event.type === "status" || event.type === "escalation" || event.type === "completion_delivered")) {
      wake(event.runId, event.sessionId);
    }
  });
  return {
    forDispatch,
    settled: (sessionId, runId) => wake(runId, sessionId),
    recover: () => wake(null),
    dispose() { disposed = true; active = undefined; off(); },
  };
}
