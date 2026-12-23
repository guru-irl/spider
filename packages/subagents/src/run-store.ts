import { appendRunEvent, type Db } from "@spider/db-core";
import { randomUUID } from "node:crypto";
import { localRunPredicate } from "@spider/db-core/roam/run-origin";
import type { RunLedgerTarget } from "./schemas";
import { emitStatus } from "./run-events";
import { deriveRunName } from "./self-name";
import { attachOwnership, rememberOwnedRun } from "./roam-origin";

export { deriveRunName };

export type TerminalRunStatus = "done" | "failed" | "cancelled";
export type RunStatus = "queued" | "running" | "paused" | "waiting" | TerminalRunStatus;

export function isTerminalRunStatus(status: string | undefined): status is TerminalRunStatus {
  return status === "done" || status === "failed" || status === "cancelled";
}

export type RpcWaitEdge =
  | { status: "waiting"; waitId: string; severity: "question" | "blocked"; summary: string }
  | { status: "running" };

export const RPC_WAIT_RESUMED_EVENT = "rpc_wait_resumed";

const ACTIVE_STATUSES = "('queued', 'running', 'paused', 'waiting')";

export interface RunLedgerBinding {
  stageId: "single" | `parallel-${number}` | `step-${number}` | `stage-${number}`;
  target: RunLedgerTarget;
}

/** Authorize and persist on this Db synchronously. Only true permits launch. */
export interface BindRunLedger {
  (
    db: Db,
    run: { sessionId: string; runId: string; stageId: RunLedgerBinding["stageId"]; workerName: string },
    target: RunLedgerTarget,
  ): boolean;
  /** Resolve work aliases before routing or launching any stage. */
  resolveWorkId?: (db: Db, sessionId: string, id: string) => string;
  /** A fresh binder for one preflighted parallel request, never for deferred stages. */
  forParallel?: () => BindRunLedger;
  /** Pin one chain or pipeline to its own committed observations. */
  forDeferred?: () => BindRunLedger;
}

/** Only a refusal before launch can say the next stage did not start. */
export class AssignmentRefused extends Error {}

export function warnAssignmentRefused(db: Db, prior: RunRow, mode: "chain" | "pipeline", position: number): void {
  const message = `${mode === "chain" ? "Chain step" : "Pipeline stage"} ${position} did not start: Ledger assignment refused. Refresh the work before retrying.`;
  appendRunEvent(db, { runId: prior.id, sessionId: prior.session_id, ts: Date.now(), type: "warning", summary: message,
    payload: { assignmentRefused: true, chainInterrupted: mode === "chain", message } });
}

export interface NewRun {
  binding?: RunLedgerBinding;
  sessionId: string;
  parentRunId?: string;
  agent: string;
  role?: string;
  name?: string;
  phase?: string;
  model?: string;
  task?: string;
  thinking?: string;
  hostPid?: number;
}

export interface RunRow {
  id: string;
  session_id: string;
  parent_run_id: string | null;
  agent: string;
  role: string | null;
  name: string | null;
  status: RunStatus;
  phase: string | null;
  model: string | null;
  task: string | null;
  thinking: string | null;
  started_at: number | null;
  ended_at: number | null;
  step_count: number;
  token_count: number;
  result: string | null;
  pid: number | null;
  host_pid: number | null;
  pid_start_time?: string | null;
  child_mode?: "rpc" | "print";
  intercom_session?: string | null;
  origin_machine?: string;
}

function toRow(r: NewRun & { id: string; name: string; status: RunStatus }) {
  return {
    id: r.id,
    session_id: r.sessionId,
    parent_run_id: r.parentRunId ?? null,
    agent: r.agent,
    role: r.role ?? null,
    name: r.name,
    status: r.status,
    phase: r.phase ?? null,
    model: r.model ?? null,
    task: r.task ?? null,
    thinking: r.thinking ?? null,
    host_pid: r.hostPid ?? null,
  };
}

export class RunStore {
  constructor(private db: Db, private globalDb?: Db, private bindLedger?: BindRunLedger) {}

  private local(): string { return localRunPredicate(this.db, "runs"); }

  private removeRoute(id: string): void {
    try { this.globalDb?.prepare("DELETE FROM run_routes WHERE run_id=?").run(id); } catch { /* outcome persistence takes priority over locator cleanup */ }
  }

  create(r: NewRun): { id: string; name: string } {
    const id = randomUUID();
    const name = r.name ?? deriveRunName({ agent: r.agent, role: r.role, task: r.task });
    const row = toRow({ ...r, id, name, status: "queued" });
    const insert = this.db.prepare(
      `INSERT INTO runs (id, session_id, parent_run_id, agent, role, name, status, phase, model, task, thinking, host_pid, step_count, token_count)
       VALUES (@id, @session_id, @parent_run_id, @agent, @role, @name, @status, @phase, @model, @task, @thinking, @host_pid, 0, 0)`
    );
    const binding = r.binding;
    if (binding) {
      try {
        // Runner launches on return. Releasing a savepoint would not commit the binding.
        if (this.db.raw.inTransaction) throw Error("Ledger dispatch requires its own transaction.");
        const run = { sessionId: row.session_id, runId: id, stageId: binding.stageId, workerName: name };
        this.db.transaction(() => {
          insert.run(row);
          if (this.bindLedger?.(this.db, run, binding.target) !== true) throw Error("Ledger assignment not authorized.");
        })();
      } catch (error) {
        if (!binding.stageId.startsWith("step-") && !binding.stageId.startsWith("stage-")) throw error;
        throw new AssignmentRefused(error instanceof Error ? error.message : "Ledger assignment refused.", { cause: error });
      }
    } else {
      insert.run(row);
    }
    rememberOwnedRun(this.db, id);
    return { id, name };
  }

  start(id: string): void {
    this.db
      .prepare(`UPDATE runs SET status = 'running', started_at = @now WHERE id = @id AND ${this.local()}`)
      .run({ id, now: Date.now() });
  }

  updateProgress(id: string, patch: { stepCount?: number; tokenCount?: number; phase?: string; model?: string; thinking?: string }): void {
    this.db
      .prepare(
        `UPDATE runs SET
           step_count = COALESCE(@stepCount, step_count),
           token_count = COALESCE(@tokenCount, token_count),
           phase = COALESCE(@phase, phase),
           model = COALESCE(@model, model),
           thinking = COALESCE(@thinking, thinking)
         WHERE id = @id AND ${this.local()}`
      )
      .run({
        id,
        stepCount: patch.stepCount ?? null,
        tokenCount: patch.tokenCount ?? null,
        phase: patch.phase ?? null,
        model: patch.model ?? null,
        thinking: patch.thinking ?? null,
      });
  }

  /** Called by the pipe owner only. Its edges arrive in wire order. */
  applyRpcWaitEdge(id: string, edge: RpcWaitEdge): boolean {
    const local = this.local();
    return this.db.transaction(() => {
      const row = this.db.prepare(`UPDATE runs SET status=@status
        WHERE id=@id AND child_mode='rpc' AND status=@previous AND ${local}
        RETURNING session_id`)
        .get({ id, status: edge.status, previous: edge.status === "waiting" ? "running" : "waiting" }) as { session_id: string } | undefined;
      if (edge.status === "running") {
        // A pending stop can hide the transition from the run row. Keep the
        // pipe owner's observation without reviving the cancelled run.
        const owner = row ?? this.db.prepare(`SELECT session_id FROM runs
          WHERE id=? AND child_mode='rpc' AND status='cancelled' AND ${local}`).get(id) as typeof row;
        if (owner) appendRunEvent(this.db, {
          runId: id, sessionId: owner.session_id, ts: Date.now(), type: "rpc_wait_resumed",
        });
      }
      if (!row) return false;
      emitStatus(this.db, {
        runId: id, sessionId: row.session_id, status: edge.status,
        ...(edge.status === "waiting" ? { summary: edge.summary, wait: { waitId: edge.waitId, severity: edge.severity } } : {}),
      });
      return true;
    })();
  }

  finish(id: string, patch: { status: TerminalRunStatus; result?: string }, opts: { removeRoute?: boolean } = {}): boolean {
    const changed = this.db
      .prepare(
        `UPDATE runs SET
           status = @status,
           ended_at = @now,
           result = COALESCE(@result, result)
         WHERE id = @id AND ${this.local()} AND status IN ${ACTIVE_STATUSES}`
      )
      .run({ id, status: patch.status, now: Date.now(), result: patch.result ?? null }).changes;
    if (changed && opts.removeRoute !== false) this.db.afterCommit(() => this.removeRoute(id));
    return changed === 1;
  }

  setLaunch(id: string, launch: { childMode: "rpc" | "print"; intercomSession?: string }): void {
    this.db.prepare(`UPDATE runs SET child_mode=?, intercom_session=? WHERE id=? AND ${this.local()}`)
      .run(launch.childMode, launch.intercomSession ?? null, id);
  }

  setPid(id: string, pid: number, hostPid: number, startTime?: string | null): void {
    this.db
      .prepare(`UPDATE runs SET pid = @pid, host_pid = @hostPid, pid_start_time = @startTime WHERE id = @id AND ${this.local()}`)
      .run({ id, pid, hostPid, startTime: startTime ?? null });
  }

  /** Terminal-cancel a run. No-op if it already reached a terminal status, so a
   *  kill racing a natural exit never rewrites the real outcome or fabricates a
   *  cancellation event. Returns whether this call changed the row. */
  cancel(id: string, reason?: string): boolean {
    const local = this.local();
    const changed = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE runs SET status = 'cancelled', ended_at = @now, result = COALESCE(@reason, result)
           WHERE id = @id AND ${local} AND status IN ${ACTIVE_STATUSES}`
        )
        .run({ id, now: Date.now(), reason: reason ?? null });
      if (result.changes === 0) return false;

      const row = this.get(id)!;
      emitStatus(this.db, {
        runId: id,
        sessionId: row.session_id,
        status: "cancelled",
        summary: row.name ?? undefined,
      });
      return true;
    })();
    if (changed) this.db.afterCommit(() => this.removeRoute(id));
    return changed;
  }

  get(id: string): RunRow | undefined {
    return attachOwnership(this.db, this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined);
  }

  listActive(sessionId: string): RunRow[] {
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE session_id = ? AND ${this.local()} AND status IN ${ACTIVE_STATUSES}
         ORDER BY started_at, id`
      )
      .all(sessionId) as RunRow[];
  }

  listForSession(sessionId: string): RunRow[] {
    return this.db
      .prepare(`SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id`)
      .all(sessionId) as RunRow[];
  }

  linkChild(childId: string, parentRunId: string): void {
    this.db
      .prepare(`UPDATE runs SET parent_run_id = @parentRunId WHERE id = @childId AND ${this.local()}`)
      .run({ childId, parentRunId });
  }
}
