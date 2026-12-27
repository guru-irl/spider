import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerReviewSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { makeLedger, type LedgerWrites } from "../actions";
import { commitPreparedAdd, prepareAdd } from "../reviewed-add";
import { commitChange, commitReviewedAdd, readWork } from "../store";
import type { Owner } from "../types";

const owner: Owner = { project: "example", sessionId: "parent" };
const reader = { kind: "parent", owner, indexRevision: 1 } as const;
const add = { action: "ledger", op: "add", goal: "Ship widgets", doneWhen: "Verified", next: "Inspect release" } as const;
const verification = { kind: "check", label: "Canary", destination: "https://example.org/result" };
const writes: LedgerWrites = {
  async reviewedAdd(db, grant, input) { return commitReviewedAdd(db, grant, input, { kind: "add" }); },
  assertCanWrite() {
    if (owner.sessionId !== "parent") throw new Error("Host access denied");
  },
};

function fixture(ports = writes) {
  const root = mkdtempSync(scratchDbPath("ledger-actions"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES
    ('parent',NULL,1,'local'), ('other',NULL,1,'local'), ('worker','parent',1,'local')`);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  return { db, ...makeLedger({ db, reader, writes: ports }) };
}

it("builds an add card from stored work even when the receipt is copied", async () => {
  const { execute } = fixture({ ...writes, async reviewedAdd(db, grant, input) {
    return { ...commitReviewedAdd(db, grant, input, { kind: "add" }) };
  } });
  const reply = await execute(add, "copied");
  expect(reply.isError).not.toBe(true);
  expect(reply.details.rows[0].info).toMatchObject({ goal: "Ship widgets", next: "Inspect release" });
});

it("returns a successful receipt when the post-commit add card cannot be read", async () => {
  const { db, execute } = fixture({ ...writes, async reviewedAdd(db, grant, input) {
    const result = commitReviewedAdd(db, grant, input, { kind: "add" });
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.startsWith("SELECT id, display_number AS displayNumber")) throw new Error("card read failed");
      return prepare(sql);
    });
    onTestFinished(() => spy.mockRestore());
    return result;
  } });
  const reply = await execute(add, "read-fails");
  expect(reply.isError).not.toBe(true);
  expect(reply.details.rows[0].info).toMatchObject({ displayNumber: 1, revision: 1 });
  expect(reply.details.rows[0].info?.goal).toBeUndefined();
  expect(db.prepare("SELECT goal FROM ledger_work WHERE display_number=1").pluck().get()).toBe(add.goal);
});

it("returns the receipt without card data when add access ends after commit", async () => {
  let granted = true;
  const { db, execute } = fixture({
    assertCanWrite() { if (!granted) throw new Error("Ledger authority changed."); },
    async reviewedAdd(db, grant, input) {
      const result = commitReviewedAdd(db, grant, input, { kind: "add" });
      granted = false;
      return result;
    },
  });
  const reply = await execute(add, "grant-ended");
  expect(reply.isError).not.toBe(true);
  expect(reply.details.rows[0].info).toMatchObject({ displayNumber: 1, revision: 1 });
  expect(reply.details.rows[0].info?.goal).toBeUndefined();
  expect(db.prepare("SELECT goal FROM ledger_work WHERE display_number=1").pluck().get()).toBe(add.goal);
});

it("returns a successful receipt when a transition card cannot be read", async () => {
  const { db, execute } = fixture();
  await execute(add, "create");
  const prepare = db.prepare.bind(db);
  let workReads = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
    if (sql.startsWith("SELECT id, display_number AS displayNumber") && ++workReads === 3) throw new Error("card read failed");
    return prepare(sql);
  });
  onTestFinished(() => spy.mockRestore());
  const reply = await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Built" }, "record");
  expect(reply.isError).not.toBe(true);
  expect(reply.details.rows[0].info).toMatchObject({ displayNumber: 1, revision: 2 });
  expect(reply.details.rows[0].info?.goal).toBeUndefined();
  expect(db.prepare("SELECT revision FROM ledger_work WHERE display_number=1").pluck().get()).toBe(2);
});

it("suggests only unambiguous safe operations and names missing verification fields", async () => {
  const { execute } = fixture();
  for (const [input, message] of [
    [{ op: "record", id: "L1", expectedRevision: 1, checkpoint: "done", goal: "new" }, "Ledger record doesn't take goal; use update."],
    [{ op: "update", id: "L1", expectedRevision: 1, reason: "scope", steps: ["new"] }, "Ledger update doesn't take steps."],
    [{ op: "pause", id: "L1", expectedRevision: 1, reason: "wait", resumeWhen: "soon", next: "later" }, "Ledger pause doesn't take next."],
    [{ ...add, reason: "later" }, "Ledger add doesn't take reason."],
    [{ op: "view", id: "L1", expectedRevision: 1 }, "Ledger view doesn't take expectedRevision."],
    [{ op: "deliver", id: "L1", expectedRevision: 1, outcome: "done", verification, next: "later" }, "Ledger deliver doesn't take next."],
    [{ op: "record", id: "L1", expectedRevision: 1, checkpoint: "done", addSteps: ["new"] }, "Ledger record doesn't take addSteps; use update."],
    [{ op: "deliver", id: "L1", expectedRevision: 1, outcome: "done", verification: { kind: "check", label: "Proof" } }, "Ledger deliver needs verification.destination."],
  ] as const) {
    const reply = await execute(input, "invalid-fields");
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text.split("\n")[0]).toBe(message);
  }
});

it("keeps long next actions from crowding work out of a list page", async () => {
  const { execute } = fixture();
  for (let n = 1; n <= 20; n++) await execute({ ...add, goal: `Ship item ${n}`, next: "Inspect ".repeat(112) }, `create-${n}`);
  const page = await execute({ op: "list", limit: 20 });
  expect(page.details.rows.length).toBeGreaterThanOrEqual(15);
  expect(page.details.rows[0].info?.next).toMatch(/…$/);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
});

it("does not sacrifice step rows to a large work heading", async () => {
  const { execute } = fixture();
  await execute({ ...add, goal: "界".repeat(1900), steps: ["a".repeat(1500), "b".repeat(1500), "c".repeat(1500)] }, "create");
  const page = await execute({ op: "steps", id: "L1" });
  expect(page.details.rows).toHaveLength(2);
  expect(page.details.rows[0].text).toBe("a".repeat(1500));
  expect(page.details.rows[1].text).toBe("b".repeat(1500));
  expect(page.details.cursor).toBeTruthy();
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
});

it("rejects stale calls without listing or writing", async () => {
  const { db, execute } = fixture();
  await execute(add, "create");
  const before = db.prepare("SELECT total_changes()").pluck().get();
  for (const input of [null, {}, { action: "todo", op: "list" }, { op: "toggle", id: "L1" }, { op: "clear" },
    { op: "search", query: "widgets" }, { op: "view" }, { op: "view", id: "L2" }, { op: "history" },
    { op: "list", state: "open" }, { op: "list", sessionId: "other" }, { op: "list", since: "yesterday" },
    { op: "list", limit: -1 }, { op: "view", id: "L1", state: "all" }, { op: "list", owner },
    { ...add, next: ["array"] }, { ...add, sessionId: "other" }, { ...add, steps: [null] },
    { ...add, references: [{ ...verification, project: "other" }] }, { ...add, dependency: { owner: "other" } },
    { op: "record", id: "L1", checkpoint: "done" }, { op: "abandon", reason: "obsolete", id: "L9", expectedRevision: 1 },
    { op: "pause", id: "L1", expectedRevision: 1, reason: "wait", resumeWhen: "soon", next: "wrong" },
    { op: "record", id: "L1", expectedRevision: 1, checkpoint: "ok", milestone: "false" },
    { op: "field", id: "L1", field: "reason", stepId: "a", eventId: "b" },
  ]) {
    const reply = await execute(input, "invalid");
    expect(reply, JSON.stringify(input)).toMatchObject({ isError: true, details: { rows: [] } });
    expect(JSON.stringify(reply)).not.toContain(add.goal);
  }
  expect(db.prepare("SELECT total_changes()").pluck().get()).toEqual(before);
});

it("uses a stable tool call identity, replays before review or revision checks and reports stale revisions", async () => {
  const reviewed: string[] = [];
  const { execute, db } = fixture({ ...writes, async reviewedAdd(db, grant, input) {
    reviewed.push(input.goal);
    return commitReviewedAdd(db, grant, input, { kind: "add", warning: "Duplicate review skipped: offline" });
  } });
  expect((await execute(add)).isError).toBe(true);
  const created = await execute(add, "create");
  const id = created.details.rows[0].id;
  expect(created.content[0].text).toContain("Duplicate review skipped: offline");
  const record = { op: "record", id: "L1", expectedRevision: 1, checkpoint: "built", operationId: "record" };
  const receipt = await execute(record);
  expect(receipt.details.rows[0]).toMatchObject({ id, info: { displayNumber: 1, revision: 2 } });
  const replayedAdd = await execute(add, "create");
  expect(replayedAdd.content).toEqual(created.content);
  expect(replayedAdd.details.rows[0]).toMatchObject({ id, info: { revision: 1, state: "ongoing" } });
  expect(await execute({ ...record, id }, "retry")).toEqual(receipt);
  expect((await execute({ ...add, goal: "Other" }, "create")).isError).toBe(true);
  expect(reviewed).toEqual([add.goal]);
  const stale = await execute({ ...record, operationId: "stale" });
  expect(stale.isError).toBe(true);
  expect(stale.content[0].text).toMatch(/revision 2/i);
  expect(readWork(db, owner, id).revision).toBe(2);
});

it("keeps delivery evidence on a retry only while that delivery is current", async () => {
  const { db, execute } = fixture();
  await execute(add, "create");
  await execute({ op: "record", id: "L1", expectedRevision: 1, checkpoint: "Built" }, "record");
  const delivery = { op: "deliver", id: "L1", expectedRevision: 2, outcome: "Verified", verification, operationId: "delivery" };
  const first = await execute(delivery);
  expect(first.isError).not.toBe(true);
  expect(first.details.rows[0].info).toMatchObject({ revision: 3, currentRevision: 3, verification: "Canary" });
  const saved = db.prepare("SELECT receipt_json FROM ledger_operations WHERE operation_id=?").pluck().get("delivery");
  const retry = await execute(delivery);
  expect(retry).toEqual(first);
  expect(db.prepare("SELECT receipt_json FROM ledger_operations WHERE operation_id=?").pluck().get("delivery")).toBe(saved);

  await execute({ op: "reopen", id: "L1", expectedRevision: 3, reason: "More work", next: "Recheck" }, "reopen");
  await execute({ op: "deliver", id: "L1", expectedRevision: 4, outcome: "Reverified",
    verification: { ...verification, label: "New report" } }, "new-delivery");
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  const old = await execute(delivery);
  expect(old.isError).not.toBe(true);
  expect(old.details.rows[0].info).toMatchObject({ revision: 3, currentRevision: 5, outcome: "Reverified" });
  expect(old.details.rows[0].info?.verification).toBeUndefined();
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("replays a duplicate add with its original warning after the survivor changes", async () => {
  let modelCalls = 0;
  const { db, execute } = fixture({ ...writes, async reviewedAdd(db, grant, input, signal) {
    const prepared = await prepareAdd(db, grant, input, { signal, reviewer: async () => {
      modelCalls++;
      return { verdict: "add", reason: "Distinct work" };
    } });
    return commitPreparedAdd(db, grant, prepared);
  } });
  const survivor = commitChange(db, owner, { ...add, operationId: "original", steps: ["Original check"] });
  const before = readWork(db, owner, survivor.id);
  const proposal = { ...add, doneWhen: "Different condition", next: "Different action", steps: ["Other check"] };
  const duplicate = await execute(proposal, "duplicate");
  expect(duplicate.isError, duplicate.content[0].text).not.toBe(true);
  expect(duplicate.details.rows[0]).toMatchObject({ id: survivor.id, info: { revision: 1 } });
  expect(duplicate.content[0].text).toMatch(/duplicate.*not applied/i);
  expect(readWork(db, owner, survivor.id)).toEqual(before);
  const changed = await execute({ op: "record", id: survivor.id, expectedRevision: 1, checkpoint: "Changed" }, "change");
  expect(changed.details.rows[0].info?.revision).toBe(2);
  const after = readWork(db, owner, survivor.id);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  const unguarded = makeLedger({ db, reader, writes: undefined });
  expect((await unguarded.execute(proposal, "duplicate")).isError).toBe(true);
  expect((await unguarded.execute({ ...proposal, goal: "Other work" }, "unguarded")).isError).toBe(true);
  const revoked = makeLedger({ db, reader, writes: { ...writes,
    assertCanWrite() { throw new Error("Host access revoked"); } } });
  expect((await revoked.execute(proposal, "duplicate")).isError).toBe(true);
  const switchedOwner = { ...owner };
  const switched = makeLedger({ db, reader: { ...reader, owner: switchedOwner }, writes: { ...writes,
    assertCanWrite() { switchedOwner.sessionId = "other"; } } });
  expect((await switched.execute(proposal, "duplicate")).isError).toBe(true);
  const replay = await execute(proposal, "duplicate");
  expect(replay.content).toEqual(duplicate.content);
  expect(replay.details.rows[0]).toMatchObject({ id: survivor.id, info: { revision: 1, state: "ongoing" } });
  expect(readWork(db, owner, survivor.id)).toEqual(after);
  expect((await execute({ ...proposal, next: "Modified action" }, "duplicate")).isError).toBe(true);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  expect(modelCalls).toBe(0);
  db.exec("UPDATE roam_meta SET importing=1");
  expect(await execute(proposal, "duplicate")).toEqual(replay);
  expect(modelCalls).toBe(0);
});

it("rejects transition mutations and replays after the host grant is revoked", async () => {
  let granted = true;
  const assertCanWrite = () => { if (!granted) throw new Error("Host access revoked"); };
  const { db, execute } = fixture({ ...writes, assertCanWrite });
  const id = (await execute(add, "create")).details.rows[0].id;
  const record = { op: "record", id, expectedRevision: 1, checkpoint: "built" };
  const receipt = await execute(record, "record");
  expect(receipt.details.rows[0].info?.revision).toBe(2);
  const before = readWork(db, owner, id);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  granted = false;
  expect((await execute(record, "record")).isError).toBe(true);
  expect((await execute({ ...record, expectedRevision: 2, checkpoint: "new" }, "new")).isError).toBe(true);
  const unguarded = makeLedger({ db, reader, writes: undefined });
  expect((await unguarded.execute(record, "record")).isError).toBe(true);
  expect((await unguarded.execute({ ...record, expectedRevision: 2, checkpoint: "new" }, "new")).isError).toBe(true);
  expect(readWork(db, owner, id)).toEqual(before);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  granted = true;
  expect(await execute(record, "record")).toEqual(receipt);
});

it("routes each transition and pages steps, evidence and history for the selected work", async () => {
  const { execute, db } = fixture();
  const id = (await execute({ ...add, steps: ["Check release"] }, "add")).details.rows[0].id;
  const stepId = (await execute({ op: "steps", id })).details.rows[0].id;
  let revision = 1;
  for (const change of [
    { op: "update", reason: "new scope", addSteps: ["Check docs"], dependency: { owner: "other", outcome: "docs", reference: verification } },
    { op: "record", checkpoint: "built", references: [verification], milestone: true },
    { op: "block", reason: "waiting", waitingFor: "review", next: "read feedback" },
    { op: "resume", reason: "approved", next: "publish" },
    { op: "pause", reason: "holiday", resumeWhen: "Monday" },
    { op: "resume", reason: "Monday", next: "publish" },
    { op: "abandon", reason: "cancelled", replacement: verification },
    { op: "reopen", reason: "requested", next: "verify" },
  ]) {
    const result = await execute({ ...change, id: "L1", expectedRevision: revision }, `call-${revision}`);
    expect(result.details.rows[0]?.info?.revision, result.content[0].text).toBe(++revision);
  }
  const deliver = { op: "deliver", id, expectedRevision: revision, verification, outcome: "verified" };
  expect((await execute(deliver, "missing")).isError).toBe(true);
  const second = (await execute({ op: "steps", id })).details.rows[1].id;
  const result = await execute({ ...deliver, dispositions: [
    { stepId, disposition: "completed", result: "passed" }, { stepId: second, disposition: "removed", reason: "out of scope" },
  ] }, "finish");
  expect(result.isError).not.toBe(true);
  expect(readWork(db, owner, id).state).toBe("delivered");
  expect(result.details.rows[0].info).toMatchObject({ done: 1, total: 1 });
  expect((await execute({ op: "view", id })).details.work).toMatchObject({ done: 1, total: 1 });
  expect((await execute({ op: "list", state: "active" })).details.rows).toEqual([]);
  expect((await execute({ op: "view", id: "L1" })).details.rows[0].info?.state).toBe("delivered");
  expect((await execute({ op: "field", field: "outcome", id })).details.rows[0].text).toBe("verified");
  expect((await execute({ op: "evidence", id })).details.rows[0].text).toBe("Canary");
  const history = { op: "history", id, limit: 1 };
  const first = await execute(history);
  expect(first.details.cursor).toBeTruthy();
  const next = await execute({ ...history, cursor: first.details.cursor });
  expect(next.details.rows[0].id).not.toBe(first.details.rows[0].id);
});

it("keeps the host's selected reader and never grants writes through a selector", async () => {
  const { db, execute } = fixture();
  const other = { ...owner, sessionId: "other" };
  const foreign = commitChange(db, other, { ...add, operationId: "other", goal: "Private" });
  await execute(add, "create");
  const edit = { op: "abandon", id: foreign.id, expectedRevision: 1, reason: "obsolete" };
  expect((await execute(edit, "edit")).isError).toBe(true);
  expect((await execute({ op: "view", id: foreign.id })).isError).toBe(true);
  const human = makeLedger({ db, reader: { kind: "human", ...other, readerId: "viewer", indexRevision: 3 } });
  expect((await human.execute({ op: "view", id: "L1" })).details.rows[0].text).toBe("Private");
  expect((await human.execute(edit, "edit")).isError).toBe(true);
  for (const kind of ["worker", "reporter"] as const) {
    const restricted = makeLedger({ db, reader: { kind } });
    for (const input of [add, { op: "list" }, edit]) {
      expect((await restricted.execute(input, "call")).isError).toBe(true);
    }
  }
  expect(readWork(db, other, foreign.id).revision).toBe(1);
});

it("bounds warnings, pages and errors without returning raw reviewer errors", async () => {
  const huge = "\n🧭".repeat(5000);
  const { execute } = fixture({ ...writes, async reviewedAdd(db, grant, input) {
    if (input.goal !== add.goal) throw new Error(`private ${huge}`);
    return commitReviewedAdd(db, grant, input, { kind: "add", warning: `Duplicate review skipped: ${huge}` });
  } });
  const receipt = await execute(add, "create");
  expect(receipt.content[0].text).toContain("Duplicate review skipped");
  const page = await execute({ op: "field", id: "L1", field: "warning" });
  expect(page.details.cursor).toBeTruthy();
  const refused = await execute({ ...add, goal: "different" }, "new");
  expect(refused.isError).toBe(true);
  for (const reply of [receipt, page, refused]) {
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(reply)).not.toContain("private");
  }
});

it("distinguishes missing work from empty pages and preserves incomplete coverage", async () => {
  const { db, execute } = fixture();
  await execute(add, "create");
  for (const op of ["history", "steps", "evidence"]) {
    expect((await execute({ op, id: "L9" })).isError, op).toBe(true);
  }
  for (const request of [{ op: "steps" }, { op: "evidence" }, { op: "history", until: "2000-01-01T00:00:00Z" }]) {
    const reply = await execute({ ...request, id: "L1" });
    expect(reply.isError).not.toBe(true);
    expect(reply.details.rows).toEqual([]);
  }
  const replica = makeLedger({ db, reader: { kind: "human", project: owner.project, sessionId: "other",
    readerId: "viewer", indexRevision: 1, incomplete: true } });
  expect((await replica.execute({ op: "view", id: "L1" })).details.incomplete).toBe(true);
});

it("does not call the reviewer after cancellation or activation retirement", async () => {
  const controller = new AbortController();
  const seen: string[] = [];
  let active = true;
  const { db, execute } = fixture({ ...writes, assertCanWrite() { if (!active) throw Error("Ledger authority changed."); }, async reviewedAdd(db, owner, input) {
    seen.push(input.goal);
    return commitReviewedAdd(db, owner, input, { kind: "add" });
  } });
  const cancelled = makeLedger({ db, reader, writes: { ...writes, signal: controller.signal } });
  controller.abort();
  expect((await cancelled.execute(add, "cancelled")).isError).toBe(true);
  await execute(add, "create");
  active = false;
  for (const id of ["create", "new"]) expect((await execute(add, id)).isError).toBe(true);
  expect(seen).toEqual([add.goal]);
  expect(db.prepare("SELECT count(*) FROM ledger_operations").pluck().get()).toBe(1);
});
