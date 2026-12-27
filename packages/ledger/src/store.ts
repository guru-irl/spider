import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertLedgerConversionComplete, type Db } from "@spider/db-core";
import { applyTransition, initialWork, required } from "./transitions";
import type { Add, AddReview, Change, Owner, Receipt, Reference, Step, Work } from "./types";

type ReceiptCard = { goal: string; state: Work["state"]; currentRevision: number; done: number; total: number;
  next?: string; now?: string; waitingFor?: string; resumeWhen?: string; outcome?: string;
  reason?: string; verification?: string; changes?: string };
// Reply-only data never becomes a field on the portable receipt.
const cards = new WeakMap<Receipt, ReceiptCard>();
export function receiptCard(result: Receipt): ReceiptCard | undefined { return cards.get(result); }

/** The host chooses the caller; storage checks that it is a top-level owner. */
export function assertOwner(db: Db, owner: Owner): void {
  assertLedgerConversionComplete(db);
  const { project, sessionId } = owner;
  required(project, "project");
  required(sessionId, "session");
  const row = db.prepare(`SELECT 1 FROM sessions s WHERE s.id=? AND s.parent_session_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM ledger_owners WHERE session_id=s.id AND project<>?)`).get(sessionId, project);
  if (!row) throw new Error("Ledger owner unavailable.");
}

/** Resolve a session-local display number without widening the owner scope. */
export function resolveWorkId(db: Db, owner: Owner, id: string): string {
  if (!/^L[1-9]\d*$/.test(id)) return id;
  assertOwner(db, owner);
  const found = db.prepare("SELECT id FROM ledger_work WHERE project=? AND session_id=? AND display_number=?")
    .pluck().get(owner.project, owner.sessionId, id.slice(1));
  if (typeof found !== "string") throw new Error("Work not found");
  return found;
}

export function normalizeGoal(goal: string): string {
  return required(goal, "goal").normalize("NFC").replace(/\s+/gu, " ").trim();
}

function loadWork(db: Db, owner: Owner, id: string): Work {
  const row = db.prepare(`SELECT id, display_number AS displayNumber, revision, owner_revision AS ownerRevision,
    goal, done_when AS doneWhen, state, next, checkpoint, reason, waiting_for AS waitingFor,
    resume_when AS resumeWhen, outcome, warning FROM ledger_work WHERE project=? AND session_id=? AND id=?`)
    .get(owner.project, owner.sessionId, id) as Omit<Work, "steps"> | undefined;
  if (!row) throw new Error("Work not found");
  const steps = db.prepare(`SELECT id, required_result AS requiredResult, disposition, result, reason
    FROM ledger_steps WHERE work_id=? ORDER BY position`).all(id) as Step[];
  return { ...row, steps };
}

/** Internal owner-side read for mutation, not a tool response. */
export function readWork(db: Db, owner: Owner, id: string): Work {
  return db.transaction(() => {
    assertOwner(db, owner);
    return loadWork(db, owner, id);
  })();
}

function digest(command: Change): string {
  const canonical = JSON.stringify(command, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function lookup(db: Db, owner: Owner, operationId: string, hash: string): Receipt | undefined {
  const row = db.prepare(`SELECT digest, receipt_json FROM ledger_operations
    WHERE project=? AND session_id=? AND operation_id=?`).get(owner.project, owner.sessionId, operationId) as
    { digest: string; receipt_json: string } | undefined;
  if (!row) return undefined;
  if (row.digest !== hash) throw new Error("Operation ID already used for different input");
  return JSON.parse(row.receipt_json) as Receipt;
}

export function replayChange(db: Db, owner: Owner, command: Change): Receipt | undefined {
  return db.transaction(() => {
    assertOwner(db, owner);
    const replay = lookup(db, owner, required(command.operationId, "operation ID"), digest(command));
    return replay ? withCard(replay, loadWork(db, owner, replay.id), command, undefined, true) : undefined;
  })();
}

function checkRevision(work: Work, expected: number): void {
  if (work.revision !== expected) throw new Error(`Work changed. Refresh at revision ${work.revision}`);
}

function saveWork(db: Db, owner: Owner, work: Work, previous: Work | undefined, time: string): void {
  const counter = db.prepare(`INSERT INTO ledger_owners(project, session_id, revision, next_number)
    VALUES (?, ?, 1, 2) ON CONFLICT(project, session_id) DO UPDATE SET
      revision=revision+1, next_number=next_number+? RETURNING revision, next_number`)
    .get(owner.project, owner.sessionId, previous ? 0 : 1) as { revision: number; next_number: number };
  work.ownerRevision = counter.revision;
  work.displayNumber = previous?.displayNumber ?? counter.next_number - 1;
  const fields = [work.goal, normalizeGoal(work.goal), work.doneWhen, work.state, work.next, work.checkpoint,
    work.reason, work.waitingFor, work.resumeWhen, work.outcome, work.warning, work.revision, work.ownerRevision, time];
  if (previous) {
    const result = db.prepare(`UPDATE ledger_work SET goal=?, normalized_goal=?, done_when=?, state=?, next=?,
      checkpoint=?, reason=?, waiting_for=?, resume_when=?, outcome=?, warning=?, revision=?, owner_revision=?, updated_at=?
      WHERE project=? AND session_id=? AND id=? AND revision=?`)
      .run(...fields, owner.project, owner.sessionId, work.id, previous.revision);
    if (result.changes !== 1) throw new Error("Work revision changed");
  } else {
    db.prepare(`INSERT INTO ledger_work(goal, normalized_goal, done_when, state, next, checkpoint, reason, waiting_for,
      resume_when, outcome, warning, revision, owner_revision, updated_at, project, session_id, id, display_number, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(...fields, owner.project, owner.sessionId, work.id, work.displayNumber, time);
  }
  work.steps.forEach((step, position) => {
    const old = previous?.steps[position];
    if (step === old) return;
    if (old) {
      db.prepare(`UPDATE ledger_steps SET disposition=?, result=?, reason=? WHERE work_id=? AND id=?`)
        .run(step.disposition, step.result, step.reason, work.id, step.id);
    } else {
      db.prepare(`INSERT INTO ledger_steps(id, work_id, position, required_result, disposition) VALUES (?,?,?,?,?)`)
        .run(step.id, work.id, position, step.requiredResult, step.disposition);
    }
  });
}

function appendEvent(db: Db, owner: Owner, work: Work, command: Change, time: string, review?: AddReview): boolean {
  const eventId = randomUUID();
  const links: { role: string; ref: Reference }[] = (command.references ?? []).map(ref => ({ role: "evidence", ref }));
  if (command.dependency) links.push({ role: "dependency", ref: command.dependency.reference });
  if (command.op === "deliver") links.push({ role: "verification", ref: command.verification });
  if (command.op === "abandon" && command.replacement) links.push({ role: "replacement", ref: command.replacement });
  const refinement = review?.kind === "refine";
  const phase = refinement ? "refine" : command.op;
  const decision = refinement ? review.detail : command.op === "record" ? command.checkpoint : work.goal;
  const reason = "reason" in command ? command.reason : review?.kind === "add" ? review.warning ?? "" : "";
  const dispositions = "dispositions" in command ? command.dispositions : undefined;
  const stepFacts = dispositions?.map(step => step.disposition === "removed" ? step.reason : step.result).join("\n");
  const stepId = dispositions?.length === 1 ? dispositions[0].stepId : null;
  db.prepare(`INSERT INTO ledger_events(id, project, session_id, work_id, step_id, revision, owner_revision,
    actor, source_event_id, time, phase, decision, reason, evidence, result, step_facts, change_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId, owner.project, owner.sessionId, work.id, stepId,
      work.revision, work.ownerRevision, owner.sessionId, `parent:${command.operationId}`, time, phase, decision,
      reason, JSON.stringify(links), work.outcome ?? work.state, stepFacts ?? "", JSON.stringify({ command, review }));
  // Only a first link on this workstream counts. Check before inserting this event's references.
  const active = work.state === "next" || work.state === "ongoing" || work.state === "blocked";
  const needsDecision = active && links.some(({ ref }) => {
    if (ref.kind !== "decision" || !/^D[1-9]\d*$/.test(ref.destination)) return false;
    const number = Number(ref.destination.slice(1));
    return Number.isSafeInteger(number) && !!db.prepare(`SELECT 1 FROM decisions
      WHERE session_id=? AND number=? AND state='open' AND NOT EXISTS (
        SELECT 1 FROM ledger_references WHERE work_id=? AND kind='decision' AND destination=?
      )`).get(owner.sessionId, number, work.id, ref.destination);
  });
  for (const { role, ref } of links) {
    const dependency = role === "dependency" ? command.dependency : undefined;
    db.prepare(`INSERT INTO ledger_references(id, work_id, event_id, role, kind, destination, label, state,
      dependency_owner, required_outcome) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), work.id, eventId,
        role, ref.kind, ref.destination, ref.label, ref.state ?? null, dependency?.owner ?? null, dependency?.outcome ?? null);
  }
  return needsDecision;
}

type WorkMilestone = {
  eventId: string;
  kind: "started" | "progress" | "blocked" | "decision" | "paused" | "resumed" | "finished";
};

// Bind to the exact write handle, not a path or process-wide event bus.
// Prepared adds copy the owner, so verify its value (including generation).
const reports: unique symbol = Symbol("Ledger report milestones");
type ReportStore = Db & { [reports]?: Map<string, (owner: Owner, event: WorkMilestone) => void> };

export function bindReportMilestones(db: ReportStore, owner: Owner, request: (event: WorkMilestone) => void): () => void {
  const bindings = db[reports] ??= new Map();
  const { sessionId } = owner;
  if (bindings.has(sessionId)) throw Error("Ledger reports already active for parent");
  const receive = (source: Owner, event: WorkMilestone) => {
    if (!isDeepStrictEqual(source, owner)) throw Error("Ledger report owner changed");
    request(event);
  };
  bindings.set(sessionId, receive);
  return () => {
    if (bindings.get(sessionId) === receive) bindings.delete(sessionId);
  };
}

export function emitWorkMilestone(db: ReportStore, owner: Owner, event: WorkMilestone): void {
  db[reports]?.get(owner.sessionId)?.(owner, event);
}

const milestoneKinds = {
  add: "started", record: "progress", block: "blocked", pause: "paused",
  resume: "resumed", reopen: "resumed", deliver: "finished", abandon: "finished",
} as const;

export function requestMilestone(db: Db, owner: Owner, revision: number, urgent: boolean): void {
  db.prepare(`INSERT INTO ledger_pending(project, session_id, group_id, first_revision, requested_revision, urgent)
    VALUES (?,?,?,?,?,?) ON CONFLICT(project, session_id) DO UPDATE SET
      requested_revision=excluded.requested_revision, urgent=max(urgent,excluded.urgent), lease_id=NULL`)
    .run(owner.project, owner.sessionId, randomUUID(), revision, revision, urgent ? 1 : 0);
}

function receipt(work: Work, showWarning: boolean): Receipt {
  const { id, displayNumber, revision, ownerRevision, warning } = work;
  return { id, displayNumber, revision, ownerRevision, ...(showWarning && warning ? { warning } : {}) };
}

function withCard(result: Receipt, work: Work, command: Change, previous?: Work, replayOrDuplicate = false): Receipt {
  const card: ReceiptCard = { goal: work.goal, state: work.state, currentRevision: work.revision,
    done: work.steps.filter(step => step.disposition === "completed").length, total: work.steps.length };
  if (work.next) card.next = work.next;
  if (command.op === "record" || command.op === "resume" || command.op === "reopen") card.now = work.checkpoint ?? undefined;
  if (command.op === "block") card.waitingFor = work.waitingFor ?? undefined;
  if (command.op === "pause") card.resumeWhen = work.resumeWhen ?? undefined;
  if (command.op === "abandon") card.reason = work.reason ?? undefined;
  if (command.op === "deliver") {
    card.outcome = work.outcome ?? undefined;
    if (!replayOrDuplicate) card.verification = command.verification.label;
  }
  if (!replayOrDuplicate && command.op === "update" && previous) {
    const changes: string[] = [];
    if (work.goal !== previous.goal) changes.push("Goal changed");
    if (work.doneWhen !== previous.doneWhen) changes.push("Done condition changed");
    for (const step of work.steps.slice(previous.steps.length)) changes.push(`Added step: ${step.requiredResult}`);
    if (work.next !== previous.next && work.next) changes.push(`New next step: ${work.next}`);
    for (let i = 0; i < previous.steps.length; i++) {
      if (previous.steps[i].disposition !== work.steps[i].disposition) {
        changes.push(`${work.steps[i].disposition === "completed" ? "Completed" : "Removed"} step: ${work.steps[i].requiredResult}`);
      }
    }
    if (command.references?.length || command.dependency) changes.push("Evidence updated");
    if (changes.length) card.changes = changes.join("\n");
  }
  cards.set(result, card);
  return result;
}

function commit(db: Db, owner: Owner, command: Change, review?: AddReview): Receipt {
  return db.transaction(() => {
    assertOwner(db, owner);
    const operation = required(command.operationId, "operation ID");
    const hash = digest(command);
    const replay = lookup(db, owner, operation, hash);
    if (replay) {
      const { warning: _warning, ...transitionReceipt } = replay;
      return withCard(command.op === "add" ? replay : transitionReceipt, loadWork(db, owner, replay.id), command, undefined, true);
    }

    let previous: Work | undefined;
    let work: Work;
    let duplicate = false;
    let verdict = review;
    if (command.op === "add") {
      work = initialWork(randomUUID(), command);
      const exact = db.prepare(`SELECT id FROM ledger_work WHERE project=? AND session_id=? AND normalized_goal=?
        AND state NOT IN ('delivered','abandoned')`).get(owner.project, owner.sessionId, normalizeGoal(command.goal)) as
        { id: string } | undefined;
      if (exact) verdict = { kind: "duplicate", id: exact.id };
      if (verdict && verdict.kind !== "add") {
        previous = loadWork(db, owner, verdict.id);
        if (verdict.expectedRevision !== undefined) checkRevision(previous, verdict.expectedRevision);
        if (previous.state === "delivered" || previous.state === "abandoned") throw new Error("Review target closed");
        duplicate = verdict.kind === "duplicate";
        if (verdict.kind === "refine") required(verdict.detail, "review detail");
        work = duplicate ? previous : { ...previous, revision: previous.revision + 1 };
      } else {
        work.warning = verdict?.warning ?? null;
      }
    } else {
      previous = loadWork(db, owner, command.id);
      checkRevision(previous, command.expectedRevision);
      work = applyTransition(previous, command);
    }
    if (!duplicate) {
      const time = new Date().toISOString();
      saveWork(db, owner, work, previous, time);
      const needsDecision = appendEvent(db, owner, work, command, time, verdict);
      const transition = command.op !== "update" &&
        (work.state !== previous?.state || (command.op === "record" && command.milestone))
        ? milestoneKinds[command.op] : undefined;
      const kind = needsDecision ? "decision" : transition;
      if (kind) {
        requestMilestone(db, owner, work.ownerRevision, needsDecision || work.state === "blocked");
        emitWorkMilestone(db, owner, { kind, eventId: `parent:${operation}` });
      } else {
        db.prepare(`UPDATE ledger_pending SET requested_revision=?, lease_id=NULL WHERE project=? AND session_id=?`)
          .run(work.ownerRevision, owner.project, owner.sessionId);
      }
    }
    const result = receipt(work, command.op === "add" && previous === undefined);
    db.prepare(`INSERT INTO ledger_operations(project, session_id, operation_id, digest, receipt_json, review_json)
      VALUES (?,?,?,?,?,?)`).run(owner.project, owner.sessionId, operation, hash, JSON.stringify(result),
        verdict ? JSON.stringify(verdict) : null);
    return withCard(result, loadWork(db, owner, result.id), command, previous, duplicate);
  }, "immediate")();
}

export function commitChange(db: Db, owner: Owner, command: Change): Receipt {
  return commit(db, owner, command);
}

export function commitReviewedAdd(db: Db, owner: Owner, command: Add, review: AddReview): Receipt {
  return commit(db, owner, command, review);
}
