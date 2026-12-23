import { expect, it, onTestFinished } from "vitest";
import { commitChange, readWork, resolveWorkId } from "@spider/ledger";
import { makeRunHandler } from "../../../subagents/src/actions/run";
import { teardownCoordinators } from "../../../subagents/src/coordinators";
import { createLedgerAssignments } from "../ledger/assignments";
import { createLedgerRunRuntime } from "../ledger/run-runtime";
import { executeLedger } from "../ledger/action";
import { convertNative } from "./fixtures/ledger-upgrade";
import { add, fixture, machine, sessionId } from "./ledger-parent-fixture";

function heldRuns(f: ReturnType<typeof fixture>) {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let launched = 0, delivered = 0, notify: (() => void) | undefined;
  const send = f.actionCtx.pi.sendMessage.bind(f.actionCtx.pi);
  f.actionCtx.pi.sendMessage = message => {
    send(message);
    if (message.customType === "spider.subagent_done") { delivered++; notify?.(); }
  };
  return {
    spawner: () => {
      launched++;
      return { async wait() { await wait; return { exitCode: 0 }; }, detach() {}, kill() {} };
    },
    async drain() {
      release();
      if (delivered < launched) await new Promise<void>(resolve => {
        notify = () => { if (delivered >= launched) resolve(); };
        notify();
      });
    },
  };
}

it("binds and updates L1 only in the authorized parent session", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("other", machine);
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("empty", machine);
  const other = { ...f.owner, sessionId: "other" };
  const empty = { ...f.owner, sessionId: "empty" };
  const theirs = commitChange(f.db, other, { op: "add", operationId: "other", goal: "Other work",
    doneWhen: "Done", next: "Check", steps: ["Verify"] });
  expect(theirs.displayNumber).toBe(1);
  await f.start();
  const ours = await f.execute({ ...add, steps: ["Verify"] }, "add-own");
  const id = ours.details.rows[0].id;
  expect(ours.details.rows[0].info?.displayNumber).toBe(1);
  expect(id).not.toBe(theirs.id);
  const update = await f.execute({ action: "ledger", op: "update", id: "L1", expectedRevision: 1,
    reason: "Clarify", next: "Review" }, "update-own");
  expect(update.isError, update.content[0].text).not.toBe(true);
  expect(update.details.rows[0].id).toBe(id);
  const db = f.opened[0];
  expect(() => resolveWorkId(db, empty, "L1")).toThrow("Work not found");
  const emptyBinding = createLedgerAssignments(() => ({ db, owner: empty })).bindLedger;
  expect(() => emptyBinding.resolveWorkId!(db, "empty", "L1")).toThrow("Work not found");
  const absent = await executeLedger({ authorize: () => ({ db, reader: { kind: "parent", owner: empty, indexRevision: 1 },
    assertCanWrite() {} }) }, { action: "ledger", op: "update", id: "L1", expectedRevision: 1,
    reason: "Clarify", next: "Review" }, "empty-update");
  expect(absent.content[0].text).toMatch(/not found/i);
  const steps = await f.execute({ action: "ledger", op: "steps", id: "L1" });
  const held = heldRuns(f);
  const runtime = createLedgerRunRuntime(() => ({ kind: "parent", ctx: f.ctx, db, project: f.actionCtx.project }));
  onTestFinished(async () => { await held.drain(); runtime.dispose(); teardownCoordinators(sessionId); });
  const run = makeRunHandler({ ledger: runtime, spawner: held.spawner });
  await run({ agent: "worker", task: "Verify", ledger: { id: "L1", stepId: steps.details.rows[0].id,
    expectedRevision: 2 } }, { ...f.actionCtx, db });
  expect(db.prepare("SELECT work_id FROM ledger_assignments").pluck().all()).toEqual([id]);
  expect(readWork(db, other, theirs.id)).toMatchObject({ revision: 1, next: "Check" });
});

it.each([false, true])("binds a run by session work number (converted=%s)", async converted => {
  const f = converted ? fixture(14, false, false, true) : fixture();
  if (converted) {
    f.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,1,'Converted work',1)")
      .run("a".repeat(32), sessionId);
    f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
    convertNative(f.db, f.owner.project, sessionId, machine);
  }
  await f.start();
  const initial = converted ? await f.execute({ action: "ledger", op: "list" })
    : await f.execute({ ...add, steps: ["Verify", "Publish"] }, "add");
  const id = initial.details.rows[0].id;
  if (converted) {
    const edit = await f.execute({ action: "ledger", op: "update", id, expectedRevision: 1,
      reason: "Add verification", addSteps: ["Verify", "Publish"] }, "edit");
    expect(edit.isError, edit.content[0].text).not.toBe(true);
  }
  const steps = await f.execute({ action: "ledger", op: "steps", id, limit: 1 });
  expect(steps.details.cursor).toBeTruthy();
  const db = f.opened[0];
  const assignments = createLedgerAssignments(() => ({ db, owner: f.owner }));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => { release(); teardownCoordinators(sessionId); });
  const run = makeRunHandler({ bindLedger: assignments.bindLedger, spawner: () => ({
    async wait() { await wait; return { exitCode: 0 }; }, detach() {}, kill() {},
  }) });
  const reply = await run({ agent: "worker", task: "Verify", ledger: {
    id: "L1", stepId: steps.details.rows[0].id, expectedRevision: converted ? 2 : 1,
  } }, { ...f.actionCtx, db });
  expect(reply).toBeTruthy();
  expect(db.prepare("SELECT work_id FROM ledger_assignments").pluck().all()).toEqual([id]);
  const stale = await f.execute({ action: "ledger", op: "steps", id, limit: 1, cursor: steps.details.cursor });
  expect(stale.isError).toBe(true);
  expect(stale.content[0].text).toMatch(/refresh/i);
  const view = await f.execute({ action: "ledger", op: "view", id });
  expect(view.details.rows[0].info?.revision).toBe(converted ? 3 : 2);
  const update = await f.execute({ action: "ledger", op: "update", id, expectedRevision: converted ? 3 : 2,
    reason: "Clarify next action", next: "Review verification" }, "update-assigned");
  expect(update.isError, update.content[0].text).not.toBe(true);
  expect(update.details.rows[0].info?.revision).toBe(converted ? 4 : 3);
});

it("binds parallel steps to one work item using mixed selectors", async () => {
  const f = fixture();
  await f.start();
  const created = await f.execute({ ...add, steps: ["Verify", "Publish"] }, "add");
  const id = created.details.rows[0].id;
  const steps = (await f.execute({ action: "ledger", op: "steps", id })).details.rows;
  const db = f.opened[0];
  const runtime = createLedgerRunRuntime(() => ({ kind: "parent", ctx: f.ctx, db, project: f.actionCtx.project }));
  const held = heldRuns(f);
  onTestFinished(async () => { await held.drain(); runtime.dispose(); teardownCoordinators(sessionId); });
  const run = makeRunHandler({ ledger: runtime, spawner: held.spawner });
  await run({ tasks: steps.map((step, index) => ({ agent: "worker", task: "Verify",
    ledger: { id: index ? "L1" : id, stepId: step.id, expectedRevision: 1 } })) }, { ...f.actionCtx, db });
  expect(db.prepare("SELECT work_id FROM ledger_assignments ORDER BY stage_id").pluck().all()).toEqual([id, id]);
  const view = await f.execute({ action: "ledger", op: "view", id });
  expect(view.details.rows[0].info?.revision).toBe(3);
});

it("rejects conflicting revisions under mixed selectors before any launch", async () => {
  const f = fixture();
  await f.start();
  const created = await f.execute({ ...add, steps: ["Verify", "Publish"] }, "add");
  const id = created.details.rows[0].id;
  const steps = (await f.execute({ action: "ledger", op: "steps", id })).details.rows;
  const db = f.opened[0];
  const port = createLedgerAssignments(() => ({ db, owner: f.owner }));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => { release(); teardownCoordinators(sessionId); });
  const launches: number[] = [];
  const run = makeRunHandler({ bindLedger: port.bindLedger, spawner: () => {
    launches.push(1);
    return { async wait() { await wait; return { exitCode: 0 }; }, detach() {}, kill() {} };
  } });
  await expect(run({ tasks: steps.map((step, index) => ({ agent: "worker", task: "Verify",
    ledger: { id: index ? "L1" : id, stepId: step.id, expectedRevision: index + 1 } })) },
  { ...f.actionCtx, db })).rejects.toThrow();
  expect(launches).toHaveLength(0);
  expect(db.prepare("SELECT id FROM ledger_assignments").all()).toEqual([]);
});
