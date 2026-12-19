import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { attachResult, bindAssignment, readAssignment, type BindStep } from "../assignments";
import { commitChange, readWork } from "../store";
import type { Owner } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "assignment-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent',1,'local'), ('other',1,'local');
    INSERT INTO runs(id,session_id,agent,name,status,phase,origin_machine) VALUES
      ('one','parent','worker','Scout','queued','custom','local'),
      ('two','parent','worker','Verifier','queued',NULL,'local'),
      ('foreign','other','worker','Other','queued',NULL,'local')`);
  installLedgerSchema(db);
  const { id } = commitChange(db, owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Check", steps: ["Verify", "Publish"] });
  const [first, second] = readWork(db, owner, id).steps;
  const target = { id, stepId: first.id, expectedRevision: 1 };
  const input: BindStep = { target, runId: "one", stageId: "stage-0" };
  const bind = () => bindAssignment(db, owner, input);
  const replace = () => bindAssignment(db, owner, { runId: "two", stageId: "single", target: { ...target, expectedRevision: 2 } });
  return { db, id, target, input, bind, replace, second };
}

function event(db: Db, uuid = "fact", type = "status", payload: unknown = { status: "done" }, runId = "one", session = "parent") {
  db.prepare(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary,payload)
    VALUES (?,?,?,1,?,'private transcript',?)`).run(uuid, runId, session, type, JSON.stringify(payload));
  return { uuid };
}

function finish(db: Db) {
  db.exec("UPDATE runs SET status='done', result='private transcript' WHERE id='one'");
  return event(db, "finished", "status", { status: "done", actor: "private", stepId: "private", link: "file:///private" });
}

it("binds the queued run once and keeps the dispatch position independent of phase", () => {
  const { db, bind, input, target, second } = fixture();
  const assignment = bind();
  expect(assignment).toMatchObject({ workId: target.id, stepId: target.stepId, runId: "one", stageId: "stage-0",
    workerName: "Scout", generation: 1 });
  expect(bind()).toEqual(assignment);
  expect(readAssignment(db, owner, "one")).toEqual(assignment);
  expect(readAssignment(db, owner, "two")).toBeUndefined();
  expect(() => bindAssignment(db, owner, { ...input, stageId: "single" })).toThrow();
  expect(() => bindAssignment(db, owner, { ...input, target: { ...target, stepId: second.id, expectedRevision: 2 } })).toThrow();
  expect(() => bindAssignment(db, owner, { ...input, target: { ...target, expectedRevision: 2 } })).toThrow();
  expect(db.prepare("SELECT actor,step_id FROM ledger_events WHERE revision=2").all()).toEqual([{ actor: "parent", step_id: target.stepId }]);
});

it("rejects unowned or missing runs, stale revisions, forged steps and finished runs", () => {
  const { db, input, target, bind } = fixture();
  for (const invalid of [{ runId: "missing" }, { runId: "foreign" }, { target: { ...target, expectedRevision: 2 } },
    { target: { ...target, stepId: "missing" } }, { target: { ...target, id: "missing" } }]) {
    expect(() => bindAssignment(db, owner, { ...input, ...invalid })).toThrow();
  }
  expect(() => bindAssignment(db, { ...owner, sessionId: "other" }, { ...input, runId: "foreign" })).toThrow();
  finish(db);
  expect(() => bind()).toThrow();
  expect(readWork(db, owner, target.id).revision).toBe(1);
});

it("retains one late result after replacement without completing the step", () => {
  const { db, id, bind, replace } = fixture();
  const assignment = bind();
  const replacement = replace();
  expect(replacement.generation).toBe(2);
  const source = finish(db);
  const run = { owner, assignment };
  const receipt = attachResult(db, run, source);
  expect(receipt).toMatchObject({ late: true, revision: 4, ownerRevision: 4 });
  expect(attachResult(db, run, source)).toEqual(receipt);
  expect(db.prepare("SELECT actor, result FROM ledger_events WHERE late=1").all()).toEqual([{ actor: "Scout", result: "done" }]);
  expect(db.prepare("SELECT id FROM ledger_assignments WHERE ended_at IS NULL").all()).toEqual([{ id: replacement.id }]);
  expect(readWork(db, owner, id)).toMatchObject({ revision: 4, state: "next", next: "Check",
    steps: [{ disposition: "pending" }, { disposition: "pending" }] });
});

it("checks every binding field and the durable event even on replay", () => {
  const { db, bind, second } = fixture();
  const assignment = bind();
  const source = finish(db);
  const run = { owner, assignment };
  for (const invalid of [{ uuid: "absent" }, event(db, "other-run", "status", { status: "done" }, "two"),
    event(db, "other-session", "status", { status: "done" }, "one", "other"), event(db, "message", "message"),
    event(db, "wrong", "status", { status: "failed" })]) {
    expect(() => attachResult(db, run, invalid)).toThrow();
  }
  for (const replay of [false, true]) {
    if (replay) attachResult(db, run, source);
    for (const invalid of [{ runId: "two" }, { id: "other" }, { stepId: second.id }, { workId: "other" },
      { stageId: "stage-1" as const }, { generation: 2 }, { workerName: "Other" }]) {
      expect(() => attachResult(db, { owner, assignment: { ...assignment, ...invalid } }, source)).toThrow();
    }
    expect(() => attachResult(db, { owner: { ...owner, sessionId: "other" }, assignment }, source)).toThrow();
  }
});

it("records only safe run evidence and refreshes a leased report exactly once", () => {
  const { db, bind, id } = fixture();
  const run = { owner, assignment: bind() };
  db.exec("UPDATE ledger_pending SET lease_id='draft'");
  const source = finish(db);
  const receipt = attachResult(db, run, source);
  expect(receipt).toMatchObject({ late: false, revision: 3 });
  expect(db.prepare("SELECT requested_revision,lease_id FROM ledger_pending").get()).toEqual({ requested_revision: 3, lease_id: null });
  db.exec("UPDATE ledger_pending SET lease_id='fresh'");
  expect(attachResult(db, run, source)).toEqual(receipt);
  expect(db.prepare("SELECT lease_id FROM ledger_pending").get()).toEqual({ lease_id: "fresh" });
  const refs = db.prepare("SELECT * FROM ledger_references").all();
  expect(refs).toMatchObject([{ kind: "run-event", destination: "run-event:finished" }]);
  expect(JSON.stringify([refs, db.prepare("SELECT * FROM ledger_events").all()])).not.toContain("private");
  expect(db.prepare("SELECT result FROM ledger_event_fts WHERE ledger_event_fts MATCH 'done'").all()).toEqual([{ result: "done" }]);
  expect(readWork(db, owner, id).steps[0].disposition).toBe("pending");
});

it("requests urgent attention for a blocker without changing the parent state", () => {
  const { db, bind, id } = fixture();
  const run = { owner, assignment: bind() };
  db.exec("DELETE FROM ledger_pending");
  const blocker = event(db, "blocker", "escalation", { severity: "blocked" });
  expect(attachResult(db, run, blocker).late).toBe(false);
  expect(db.prepare("SELECT urgent,requested_revision FROM ledger_pending").get()).toEqual({ urgent: 1, requested_revision: 3 });
  expect(readWork(db, owner, id).state).toBe("next");
  expect(attachResult(db, run, finish(db)).revision).toBe(4);
  expect(attachResult(db, run, blocker).revision).toBe(3);
});

it("preserves a delayed fact on ended work without reopening or requesting a report", () => {
  const { db, bind, target, id } = fixture();
  const assignment = bind();
  commitChange(db, owner, { id, operationId: "end", expectedRevision: 2, op: "abandon", reason: "Retired" });
  db.exec("DELETE FROM ledger_pending");
  expect(attachResult(db, { owner, assignment }, finish(db)).late).toBe(true);
  expect(readWork(db, owner, id).state).toBe("abandoned");
  expect(db.prepare("SELECT * FROM ledger_pending").all()).toEqual([]);
  expect(() => bindAssignment(db, owner, { runId: "two", stageId: "single",
    target: { ...target, expectedRevision: 4 } })).toThrow(/closed/i);
});

it("consumes the durable UUID on the new home, never on a frozen or stale one", () => {
  const { db, bind } = fixture();
  const assignment = bind();
  const source = finish(db);
  db.exec(`UPDATE run_events SET id=42; UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('parent',2,'frozen')`);
  expect(() => attachResult(db, { owner, assignment }, source)).toThrow(/home/i);
  db.exec(`UPDATE roam_meta SET machine_id='next'; UPDATE roam_sessions SET epoch=3,state='active'`);
  const moved = { ...owner, home: { machineId: "next", generation: 3 } };
  const restored = readAssignment(db, moved, "one");
  expect(restored).toEqual(assignment);
  const receipt = attachResult(db, { owner: moved, assignment: restored! }, source);
  expect(() => attachResult(db, { owner, assignment }, source)).toThrow(/home/i);
  expect(() => bind()).toThrow(/home/i);
  expect(attachResult(db, { owner: moved, assignment }, source)).toEqual(receipt);
});

it("rolls back supersession and fact ingestion at the enclosing transaction boundary", () => {
  const { db, bind, replace, id } = fixture();
  const assignment = bind();
  expect(() => db.transaction(() => { replace(); throw new Error("abort"); })()).toThrow("abort");
  const source = finish(db);
  db.exec("CREATE TRIGGER fail_ref BEFORE INSERT ON ledger_references BEGIN SELECT RAISE(ABORT,'stop'); END");
  expect(() => attachResult(db, { owner, assignment }, source)).toThrow("stop");
  expect(readWork(db, owner, id).revision).toBe(2);
  db.exec("DROP TRIGGER fail_ref");
  expect(attachResult(db, { owner, assignment }, source)).toMatchObject({ late: false, revision: 3, ownerRevision: 3 });
});

it("rejects invalid stage positions", () => {
  const { db, input } = fixture();
  for (const stageId of ["step-0", "parallel--1", "stage-1.5"] as const) {
    expect(() => bindAssignment(db, owner, { ...input, stageId })).toThrow(/stage/i);
  }
});

it("never binds a previously assigned run again after a rename", () => {
  const { db, input, bind, target, second } = fixture();
  const assignment = bind();
  db.exec("UPDATE runs SET name='Renamed' WHERE id='one'");
  expect(() => bindAssignment(db, owner, { ...input, target: { ...target, stepId: second.id, expectedRevision: 2 } })).toThrow();
  expect(readAssignment(db, owner, "one")).toEqual(assignment);
  expect(attachResult(db, { owner, assignment }, finish(db)).late).toBe(false);
});

it("replays an earlier on-time fact after supersession and marks only the new fact late", () => {
  const { db, target } = fixture();
  const first = { runId: "one", stageId: "step-1", target } as const;
  const assignment = bindAssignment(db, owner, first);
  const run = { owner, assignment };
  const wait = event(db, "wait", "status", { status: "waiting", severity: "question" });
  const receipt = attachResult(db, run, wait);
  expect(receipt.late).toBe(false);
  const next = bindAssignment(db, owner, { runId: "two", stageId: "parallel-0", target: { ...target, expectedRevision: 3 } });
  expect(bindAssignment(db, owner, first)).toEqual(assignment);
  expect(attachResult(db, run, wait)).toEqual(receipt);
  expect(attachResult(db, run, finish(db))).toMatchObject({ late: true, revision: 5 });
  expect(readAssignment(db, owner, "two")).toEqual(next);
});

it("treats a removed step as ended even while the workstream stays open", () => {
  const { db, target, bind, id } = fixture();
  const assignment = bind();
  commitChange(db, owner, { id, operationId: "remove", op: "update", reason: "Scope change", expectedRevision: 2,
    dispositions: [{ stepId: target.stepId, disposition: "removed", reason: "Retired" }] });
  expect(attachResult(db, { owner, assignment }, finish(db)).late).toBe(true);
  expect(readWork(db, owner, id).steps[0]).toMatchObject({ disposition: "removed", reason: "Retired" });
});
