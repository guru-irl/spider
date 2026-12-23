import { randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import { localRunPredicate } from "@spider/db-core/roam/run-origin";
import { assertOwner, emitWorkMilestone, requestMilestone, resolveWorkId } from "./store";
import { required } from "./transitions";
import type { Owner } from "./types";

/** Only target comes from the public selector. The dispatcher owns both IDs. */
export interface BindStep {
  target: { id: string; stepId: string; expectedRevision: number };
  runId: string;
  stageId: "single" | `parallel-${number}` | `step-${number}` | `stage-${number}`;
}

export interface Assignment {
  id: string;
  runId: string;
  stageId: BindStep["stageId"];
  workId: string;
  stepId: string;
  generation: number;
  workerName: string;
}

export interface VerifiedRun { owner: Owner; assignment: Assignment }
export interface ResultEvent { uuid: string }
export interface FactReceipt { eventId: string; revision: number; ownerRevision: number; late: boolean }

function checkStage(stageId: string): void {
  if (stageId === "single") return;
  const match = /^(parallel|stage|step)-(0|[1-9]\d*)$/.exec(stageId);
  if (!match || !Number.isSafeInteger(Number(match[2])) || (match[1] === "step" && match[2] === "0")) {
    throw new Error("Invalid dispatch stage");
  }
}

/** The run ID comes from the host, never a worker's choice of target. Historical
 * bindings remain readable for replay, including runs from a previous home. */
export function readAssignment(db: Db, owner: Owner, runId: string): Assignment | undefined {
  return db.transaction(() => {
    assertOwner(db, owner);
    const rows = db.prepare(`SELECT a.id, a.work_id AS workId, a.step_id AS stepId, a.run_id AS runId,
        a.stage_id AS stageId, a.generation, a.worker_name AS workerName
      FROM ledger_assignments a JOIN ledger_work w ON w.id=a.work_id
      JOIN runs r ON r.id=a.run_id AND r.session_id=w.session_id
      WHERE w.project=? AND w.session_id=? AND a.run_id=? LIMIT 2`)
      .all(owner.project, owner.sessionId, required(runId, "run ID")) as Assignment[];
    if (rows.length > 1) throw new Error("Ambiguous run assignment");
    if (rows[0]) checkStage(rows[0].stageId);
    return rows[0];
  })();
}

function step(db: Db, owner: Owner, workId: string, stepId: string) {
  const row = db.prepare(`SELECT w.revision, w.state, s.disposition FROM ledger_work w
    JOIN ledger_steps s ON s.work_id=w.id WHERE w.project=? AND w.session_id=? AND w.id=? AND s.id=?`)
    .get(owner.project, owner.sessionId, workId, stepId) as { revision: number; state: string; disposition: string } | undefined;
  if (!row) throw new Error("Required step not found");
  return { revision: row.revision, open: row.disposition === "pending" && row.state !== "delivered" && row.state !== "abandoned" };
}

function advance(db: Db, owner: Owner, workId: string, previous: number, time: string, milestone?: "result" | "blocker") {
  const counter = db.prepare(`UPDATE ledger_owners SET revision=revision+1 WHERE project=? AND session_id=? RETURNING revision`)
    .get(owner.project, owner.sessionId) as { revision: number };
  const ownerRevision = counter.revision;
  const revision = previous + 1;
  const changed = db.prepare(`UPDATE ledger_work SET owner_revision=?, revision=?, updated_at=?
    WHERE project=? AND session_id=? AND id=? AND revision=?`)
    .run(ownerRevision, revision, time, owner.project, owner.sessionId, workId, previous);
  if (!changed.changes) throw new Error("Work revision changed");
  if (milestone) {
    requestMilestone(db, owner, ownerRevision, milestone === "blocker");
  } else {
    db.prepare(`UPDATE ledger_pending SET requested_revision=?, lease_id=NULL WHERE project=? AND session_id=?`)
      .run(ownerRevision, owner.project, owner.sessionId);
  }
  return { revision, ownerRevision };
}

export function bindAssignment(db: Db, owner: Owner, input: BindStep): Assignment {
  return db.transaction(() => {
    const { runId, stageId, target: { id, stepId, expectedRevision } } = input;
    const workId = resolveWorkId(db, owner, id);
    const prior = readAssignment(db, owner, runId);
    checkStage(stageId);
    const source = `assign:${runId}`;
    if (prior) {
      if (prior.workId !== workId || prior.stepId !== stepId || prior.stageId !== stageId ||
          !db.prepare(`SELECT 1 FROM ledger_events WHERE project=? AND session_id=? AND source_event_id=? AND revision=?`)
            .get(owner.project, owner.sessionId, source, expectedRevision + 1)) throw new Error("Run already assigned");
      return prior;
    }
    const run = db.prepare(`SELECT r.name FROM runs r WHERE r.session_id=? AND r.id=? AND r.status='queued'
      AND ${localRunPredicate(db)}`).get(owner.sessionId, runId) as { name: string } | undefined;
    if (!run) throw new Error("Expected a queued run for this owner");
    const workerName = required(run.name, "worker name");
    const current = step(db, owner, workId, stepId);
    if (!current.open) throw new Error("Step is closed");
    if (current.revision !== expectedRevision) throw new Error(`Work changed. Refresh at revision ${current.revision}`);
    const { generation } = db.prepare(`SELECT coalesce(max(generation),0)+1 AS generation FROM ledger_assignments WHERE step_id=?`)
      .get(stepId) as { generation: number };
    const assignment = { id: randomUUID(), workId, stepId, runId, stageId, generation, workerName };
    const time = new Date().toISOString();
    const { revision, ownerRevision } = advance(db, owner, workId, expectedRevision, time);
    db.prepare(`UPDATE ledger_assignments SET ended_at=? WHERE step_id=? AND ended_at IS NULL`).run(time, stepId);
    db.prepare(`INSERT INTO ledger_assignments(id,work_id,step_id,run_id,stage_id,generation,worker_name,assigned_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(assignment.id, workId, stepId, runId, stageId, generation, workerName, time);
    db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,step_id,revision,owner_revision,actor,
      source_event_id,time,phase,decision,reason,evidence,result,change_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,'assign','Assign required step','','[]',?,?)`)
      .run(randomUUID(), owner.project, owner.sessionId, workId, stepId, revision, ownerRevision, owner.sessionId,
        source, time, workerName, JSON.stringify({ assignment }));
    return assignment;
  }, "immediate")();
}

/** Only project the durable outcome. Summaries, run output and arbitrary
 * payload fields are neither evidence nor safe search text. */
const eventClaim = `CASE
  WHEN e.type NOT IN ('status','escalation') THEN NULL
  WHEN json_valid(e.payload) IS NOT 1 THEN NULL
  WHEN e.type='status' AND json_extract(e.payload,'$.status') IN ('done','failed','cancelled')
    THEN json_extract(e.payload,'$.status')
  WHEN (e.type='escalation' OR json_extract(e.payload,'$.status')='waiting')
    AND json_extract(e.payload,'$.severity') IN ('blocked','question') THEN 'blocked'
  END`;

type Claim = "done" | "failed" | "cancelled" | "blocked" | null;
const eventIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;

function outcome(db: Db, owner: Owner, runId: string, uuid: string) {
  if (!eventIdPattern.test(uuid)) throw new Error("Invalid run event ID");
  // A result imported from another home is still evidence, not a local wakeup.
  // Native stores without capture have no version for a locally written event.
  const row = db.prepare(`SELECT ${eventClaim} AS result, r.status,
      ${localRunPredicate(db)} AND (v.row_key IS NULL OR (v.deleted=0 AND
        v.origin_machine=m.machine_id AND v.origin_stream=m.stream_id)) AS local
    FROM run_events e JOIN runs r ON r.id=e.run_id AND r.session_id=e.session_id
    JOIN roam_meta m ON m.id=1 LEFT JOIN roam_versions v ON v.entity='run_events' AND v.row_key=e.uuid
    WHERE e.session_id=? AND e.run_id=? AND e.uuid=?`).get(owner.sessionId, runId, uuid) as
    { result: Claim; status: string; local: number } | undefined;
  if (!row?.result || (row.result !== "blocked" && row.result !== row.status)) {
    throw new Error("Expected a durable result or blocker for this run");
  }
  return row;
}

/** Local positions are a read optimization only. Never transfer them or use them as fact IDs. */
export interface ResultCursor { after: number; anchor?: string; retryAfter?: number }

const pageSize = 20;

export function attachResultPage(
  db: Db, owner: Owner, runId: string, cursor: ResultCursor,
): { cursor: ResultCursor; scanned: number; more: boolean } | undefined {
  return db.transaction(() => {
    const assignment = readAssignment(db, owner, runId);
    if (!assignment) return;
    const { status } = db.prepare("SELECT status FROM runs WHERE id=? AND session_id=?")
      .get(runId, owner.sessionId) as { status: string };
    const terminal = status === "done" || status === "failed" || status === "cancelled";
    // SQLite can reuse a deleted tail ID (e.g. a failed wait notification).
    // Only seek from a position that still names the same durable event.
    const next = { ...cursor };
    if (next.anchor && !db.prepare("SELECT 1 FROM run_events WHERE id=? AND run_id=? AND uuid=?")
      .get(next.after, runId, next.anchor)) {
      next.after = 0;
      delete next.anchor;
      delete next.retryAfter;
    }
    // An imported terminal event can precede its run update. Revisit that suffix
    // once on settlement, without holding subsequent blockers behind it.
    if (terminal && next.retryAfter !== undefined) {
      next.after = next.retryAfter;
      delete next.retryAfter;
      delete next.anchor;
    }
    // Bound raw rows, not just matches. Foreign session rows count against the
    // page too. Never materialize payloads, transcripts or summaries in the host.
    const rows = db.prepare(`SELECT e.id,
        CASE WHEN typeof(e.uuid)='text' AND length(CAST(e.uuid AS BLOB)) BETWEEN 1 AND 128 THEN e.uuid END AS uuid,
        CASE WHEN e.session_id=? THEN ${eventClaim} END AS claim
      FROM run_events e INDEXED BY idx_run_events_run_id
      WHERE e.run_id=? AND e.id>? ORDER BY e.id LIMIT ?`).all(owner.sessionId, runId, next.after, pageSize + 1) as
      { id: number; uuid: string | null; claim: Claim }[];
    const more = rows.length > pageSize;
    if (more) rows.pop();
    for (const { id, uuid, claim } of rows) {
      if (claim && uuid && eventIdPattern.test(uuid)) {
        if (claim === "blocked" || claim === status) attachResult(db, { owner, assignment }, { uuid });
        else if (!terminal) next.retryAfter ??= next.after;
      }
      next.after = id;
      if (uuid) next.anchor = uuid;
      else delete next.anchor;
    }
    return { cursor: next, scanned: rows.length, more };
  }, "immediate")();
}

export function attachResult(db: Db, run: VerifiedRun, event: ResultEvent): FactReceipt {
  return db.transaction(() => {
    const { owner, assignment: claimed } = run;
    const assignment = readAssignment(db, owner, claimed.runId);
    if (!assignment || assignment.id !== claimed.id || assignment.stageId !== claimed.stageId ||
        assignment.generation !== claimed.generation || assignment.workId !== claimed.workId ||
        assignment.stepId !== claimed.stepId || assignment.workerName !== claimed.workerName) {
      throw new Error("Run assignment does not match");
    }
    const { workId, stepId, runId, workerName } = assignment;
    const current = step(db, owner, workId, stepId);
    const { result, local } = outcome(db, owner, runId, event.uuid);
    const source = `run-event:${event.uuid}`;
    const replay = db.prepare(`SELECT id AS eventId, revision, owner_revision AS ownerRevision, late,
        work_id AS workId, step_id AS stepId, result, json_extract(change_json,'$.assignment.id') AS assignmentId
      FROM ledger_events WHERE project=? AND session_id=? AND source_event_id=?`)
      .get(owner.project, owner.sessionId, source) as {
        eventId: string; revision: number; ownerRevision: number; late: number;
        workId: string; stepId: string; result: string; assignmentId: string;
      } | undefined;
    if (replay) {
      if (replay.workId !== workId || replay.stepId !== stepId || replay.result !== result || replay.assignmentId !== assignment.id) {
        throw new Error("Conflicting run event");
      }
      return { eventId: replay.eventId, revision: replay.revision, ownerRevision: replay.ownerRevision, late: Boolean(replay.late) };
    }
    const late = !current.open || !db.prepare(`SELECT 1 FROM ledger_assignments WHERE id=? AND ended_at IS NULL`).get(assignment.id);
    const phase = result === "blocked" ? "blocker" : "result";
    const time = new Date().toISOString();
    const { revision, ownerRevision } = advance(db, owner, workId, current.revision, time, late ? undefined : phase);
    const eventId = randomUUID();
    const ref = { kind: "run-event", destination: source, label: `Worker ${phase}: ${result}` };
    db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,step_id,revision,owner_revision,actor,
      source_event_id,late,time,phase,decision,reason,evidence,result,change_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(eventId, owner.project, owner.sessionId, workId, stepId, revision, ownerRevision, workerName, source,
        Number(late), time, phase, ref.label, late ? "Assignment or step ended" : "",
        JSON.stringify([{ role: "evidence", ref }]), result, JSON.stringify({ assignment, result }));
    db.prepare(`INSERT INTO ledger_references(id,work_id,event_id,role,kind,destination,label)
      VALUES (?,?,?,'evidence',?,?,?)`).run(randomUUID(), workId, eventId, ref.kind, ref.destination, ref.label);
    if (!late && local) {
      emitWorkMilestone(db, owner, { kind: phase === "blocker" ? "blocked" : "progress", eventId: source });
    }
    return { eventId, revision, ownerRevision, late };
  }, "immediate")();
}
