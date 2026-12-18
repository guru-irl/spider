import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, commitReviewedAdd, readWork } from "../store";
import { applyTransition } from "../transitions";
import type { Add, Owner, Transition } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };
const add: Add = { op: "add", operationId: "create", goal: "Ship changes", doneWhen: "Both agents verified", next: "Verify both agents" };
const link = { kind: "check", destination: "https://example.org/checks/7", label: "Canary", state: "passed" };
const delivery = { op: "deliver", outcome: "Both agents verified", verification: link } as const;

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "ledger-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key = ?").run(owner.project);
  db.exec(`INSERT INTO sessions(id, parent_session_id, started_at, origin_machine) VALUES
    ('parent', NULL, 1, 'local'), ('other', NULL, 1, 'local'), ('worker', 'parent', 1, 'local')`);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='ledger_work'").get()).toBeUndefined();
  installLedgerSchema(db);
  return db;
}

it("keeps a merge active until verified delivery", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["First agent", "Second agent"] });
  const edit = (expectedRevision: number, change: Transition) => commitChange(db, owner, {
    ...change, id, expectedRevision, operationId: `edit-${expectedRevision}`,
  });
  edit(1, { op: "record", checkpoint: "Merged", references: [link], milestone: true });
  const afterMerge = readWork(db, owner, id);
  expect(afterMerge.state).toBe("ongoing");
  expect(afterMerge.next).toBe("Verify both agents");
  const [first, second] = afterMerge.steps;
  const complete = { stepId: first.id, disposition: "completed", result: "Verified" } as const;
  const deliverWithMissingStep = () => edit(2, { ...delivery, dispositions: [complete] });
  expect(deliverWithMissingStep).toThrow(/step/i);
  expect(() => edit(2, { ...delivery, dispositions: [complete, { ...complete, stepId: "unknown" }] })).toThrow();
  expect(() => edit(2, { ...delivery, dispositions: [complete, { stepId: second.id, disposition: "removed", reason: " " }] })).toThrow();
  edit(2, { ...delivery, dispositions: [complete, { stepId: second.id, disposition: "removed", reason: "Retired" }] });
  expect(readWork(db, owner, id)).toMatchObject({ state: "delivered", outcome: delivery.outcome, next: null,
    steps: [{ id: first.id, disposition: "completed" }, { id: second.id, disposition: "removed", reason: "Retired" }] });
  expect(() => edit(3, { op: "record", checkpoint: "Recheck" })).toThrow();
  edit(3, { op: "reopen", reason: "New build", next: "Recheck" });
  expect(readWork(db, owner, id)).toMatchObject({ state: "ongoing", next: "Recheck", outcome: null });
  expect(db.prepare("SELECT result FROM ledger_events WHERE revision=3").get()).toEqual({ result: delivery.outcome });
  expect(db.prepare("SELECT destination FROM ledger_references WHERE kind='check'").all()).toHaveLength(2);
});

it("requires the facts for each transition, including a reason to change scope", () => {
  const db = fixture();
  for (const field of ["goal", "doneWhen", "next", "operationId"]) {
    expect(() => commitChange(db, owner, { ...add, [field]: " " })).toThrow();
  }
  const initial = readWork(db, owner, commitChange(db, owner, add).id);
  const started = applyTransition(initial, { op: "record", checkpoint: "Installing" });
  const block = { op: "block", reason: "No access", waitingFor: "Owner", next: "Ask" } as const;
  const blocked = applyTransition(started, block);
  const paused = applyTransition(blocked, { op: "pause", reason: "Deferred", resumeWhen: "2000-01-01" });
  expect(paused.state).toBe("paused");
  const abandoned = applyTransition(paused, { op: "abandon", reason: "Replaced", replacement: link });
  expect(abandoned.state).toBe("abandoned");
  expect(applyTransition(abandoned, { op: "reopen", reason: "Needed", next: "Retry" }).state).toBe("ongoing");
  for (const current of [blocked, paused]) {
    expect(applyTransition(current, { op: "resume", reason: "Granted", next: "Retry" })).toMatchObject({
      state: "ongoing", next: "Retry", waitingFor: null, resumeWhen: null,
    });
    expect(() => applyTransition(current, { op: "resume", reason: "", next: "Retry" })).toThrow();
  }
  for (const invalid of [
    { op: "record", checkpoint: "" }, { op: "update", goal: "Changed", reason: "" },
    { op: "update", reason: "Nothing changed" }, { op: "update", reason: "No change", goal: add.goal },
    { ...block, reason: "" }, { ...block, waitingFor: "" }, { ...block, next: "" },
    { op: "pause", reason: "", resumeWhen: "Monday" }, { op: "pause", reason: "Wait", resumeWhen: "" },
    { op: "abandon", reason: "" }, { ...delivery, outcome: " " },
    { ...delivery, verification: { ...link, destination: " " } },
    { op: "reopen", reason: "Again", next: "Check" }, { op: "resume", reason: "Again", next: "Check" },
  ] satisfies Transition[]) expect(() => applyTransition(started, invalid)).toThrow();
  expect(() => applyTransition(initial, delivery)).toThrow();
  expect(() => applyTransition(blocked, delivery)).toThrow();
  expect(() => applyTransition(paused, { op: "record", checkpoint: "Due" })).toThrow();
  expect(() => applyTransition(abandoned, { op: "reopen", reason: "", next: "Retry" })).toThrow();
  expect(() => applyTransition(abandoned, { op: "reopen", reason: "Needed", next: "" })).toThrow();
});

it("preserves the trail, dependencies and replacement references without importing work", () => {
  const db = fixture();
  const dependency = { owner: "other", outcome: "Approval", reference: link };
  const { id } = commitChange(db, owner, { ...add, dependency });
  commitChange(db, owner, { op: "update", id, operationId: "scope", expectedRevision: 1, reason: "New scope",
    goal: "Ship installer", doneWhen: "Verified", next: "Deploy", addSteps: ["Canary test"] });
  const current = readWork(db, owner, id);
  expect(current).toMatchObject({ state: "next", next: "Deploy", steps: [{ requiredResult: "Canary test" }] });
  commitChange(db, owner, { op: "abandon", id, operationId: "stop", expectedRevision: 2, reason: "Superseded", replacement: link });
  expect(db.prepare("SELECT dependency_owner, required_outcome FROM ledger_references WHERE role='dependency'").get())
    .toEqual({ dependency_owner: "other", required_outcome: "Approval" });
  expect(db.prepare("SELECT destination FROM ledger_references WHERE role='replacement'").get()).toEqual({ destination: link.destination });
  expect(db.prepare("SELECT session_id FROM ledger_work").all()).toEqual([{ session_id: "parent" }]);
  expect(db.prepare("SELECT time, phase, decision, reason, evidence, result FROM ledger_events WHERE revision=3").get())
    .toMatchObject({ time: expect.stringMatching(/Z$/), phase: "abandon", decision: expect.any(String), reason: "Superseded",
      evidence: expect.stringContaining(link.destination), result: "abandoned" });
  expect(db.prepare("SELECT reason FROM ledger_events WHERE revision=2").get()).toEqual({ reason: "New scope" });
  expect(() => db.exec("UPDATE ledger_events SET reason='changed'")).toThrow();
});

it("checks current home before replay and exact input before stale revision", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  const record = { op: "record", operationId: "progress", id, expectedRevision: 1, checkpoint: "Started", references: [link] } as const;
  const firstReceipt = commitChange(db, owner, record);
  expect(firstReceipt).toMatchObject({ displayNumber: 1, revision: 2, ownerRevision: 2 });
  const { label, ...fields } = link;
  const retry = commitChange(db, owner, { ...record, references: [{ label, ...fields }] });
  expect(retry).toEqual(firstReceipt);
  expect(() => commitChange(db, owner, { ...record, references: [{ ...link, label: "Changed" }] })).toThrow(/operation/i);
  expect(() => commitChange(db, owner, { ...record, operationId: "different" })).toThrow(/revision 2/i);
  for (const wrong of [{ ...owner, project: "other" }, { ...owner, sessionId: "worker" }, { ...owner, sessionId: "unknown" }]) {
    expect(() => commitChange(db, wrong, add)).toThrow();
  }
  db.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('parent', 2, 'active')`);
  const home = { machineId: "local", generation: 2 };
  for (const stale of [owner.home, { ...home, generation: 1 }, { ...home, machineId: "remote" }]) {
    expect(() => commitChange(db, { ...owner, home: stale }, record)).toThrow(/home/i);
  }
  expect(commitChange(db, { ...owner, home }, record)).toEqual(firstReceipt);
  db.exec("UPDATE roam_meta SET importing=1");
  expect(() => commitChange(db, { ...owner, home }, record)).toThrow();
  db.exec("UPDATE roam_meta SET importing=0; UPDATE roam_sessions SET state='frozen'");
  expect(() => commitChange(db, { ...owner, home }, record)).toThrow(/home/i);
  expect(() => commitChange(db, { ...owner, home }, { ...record, expectedRevision: 2, operationId: "later" })).toThrow();
  expect(db.prepare("SELECT revision FROM ledger_owners").all()).toEqual([{ revision: 2 }]);
});

it("scopes identities and exact matches to one owner, including paused work", () => {
  const db = fixture();
  const other = { ...owner, sessionId: "other" };
  const first = commitChange(db, owner, add);
  const separate = commitChange(db, other, add);
  expect(separate).toMatchObject({ displayNumber: 1, ownerRevision: 1 });
  expect(separate.id).not.toBe(first.id);
  expect(() => readWork(db, other, first.id)).toThrow();
  expect(() => commitChange(db, other, { op: "abandon", id: first.id, operationId: "foreign", expectedRevision: 1, reason: "No" })).toThrow();
  commitChange(db, owner, { op: "pause", id: first.id, operationId: "pause", expectedRevision: 1, reason: "Busy", resumeWhen: "Tomorrow" });
  const duplicate = { ...add, operationId: "duplicate", goal: " Ship\n  changes " };
  const receipt = commitChange(db, owner, duplicate);
  expect(receipt).toMatchObject({ id: first.id, revision: 2, ownerRevision: 2 });
  commitChange(db, owner, { op: "abandon", id: first.id, operationId: "stop", expectedRevision: 2, reason: "Changed" });
  expect(commitChange(db, owner, duplicate)).toEqual(receipt);
  expect(commitChange(db, owner, { ...add, operationId: "fresh" })).toMatchObject({ displayNumber: 2, revision: 1, ownerRevision: 4 });
});

it("keeps the original add identity across review decisions and appends detail without starting work", () => {
  const db = fixture();
  const warning = "Duplicate review skipped: unavailable";
  const first = commitReviewedAdd(db, owner, add, { kind: "add", warning });
  expect(first.warning).toBe(warning);
  const second = { ...add, operationId: "more", goal: "Ship with checks" };
  const refined = commitReviewedAdd(db, owner, second, { kind: "refine", id: first.id, expectedRevision: 1, detail: "Check both" });
  expect(refined).toMatchObject({ id: first.id, revision: 2, ownerRevision: 2 });
  expect(readWork(db, owner, first.id)).toMatchObject({ goal: add.goal, doneWhen: add.doneWhen, state: "next", warning });
  expect(commitReviewedAdd(db, owner, second, { kind: "add" })).toEqual(refined);
  expect(db.prepare("SELECT decision FROM ledger_events WHERE revision=2").get()).toEqual({ decision: "Check both" });
  expect(commitReviewedAdd(db, owner, { ...second, operationId: "similar" }, { kind: "duplicate", id: first.id })).toEqual(refined);
});

it("indexes only approved fields and coalesces pending milestones without notifying for ordinary checks", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  const pending = () => db.prepare("SELECT group_id, requested_revision, urgent FROM ledger_pending").all() as
    { group_id: string; requested_revision: number; urgent: number }[];
  const [group] = pending();
  commitChange(db, owner, { op: "record", id, operationId: "start", expectedRevision: 1, checkpoint: "Started" });
  expect(pending()).toEqual([{ ...group, requested_revision: 2, urgent: 0 }]);
  db.exec("DELETE FROM ledger_pending");
  commitChange(db, owner, { op: "record", id, operationId: "check", expectedRevision: 2, checkpoint: "Passed", references: [link] });
  expect(pending()).toEqual([]);
  commitChange(db, owner, { op: "block", id, operationId: "hold", expectedRevision: 3, reason: "Offline", waitingFor: "Operator", next: "Reconnect" });
  expect(pending()).toMatchObject([{ requested_revision: 4, urgent: 1 }]);
  for (const [table, term] of [["work", "Offline"], ["work", "Reconnect"], ["event", "Passed"], ["reference", "Canary"]]) {
    expect(db.prepare(`SELECT rowid FROM ledger_${table}_fts WHERE ledger_${table}_fts MATCH ?`).get(term)).toBeDefined();
  }
  expect(db.prepare("SELECT rowid FROM ledger_work_fts WHERE ledger_work_fts MATCH 'ongoing'").get()).toBeUndefined();
  expect(db.prepare("SELECT rowid FROM ledger_reference_fts WHERE ledger_reference_fts MATCH 'example'").get()).toBeUndefined();
});

it("refuses omitted reasons even when the caller omitted the entire field", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  const current = readWork(db, owner, id);
  for (const command of [{ op: "update", next: "Changed" }, { op: "pause", resumeWhen: "Friday" }, { op: "abandon" }]) {
    expect(() => applyTransition(current, command as Transition)).toThrow(/reason/i);
  }
});

it("refreshes a pending draft after a small change but does not create a new group", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, add);
  db.exec("UPDATE ledger_pending SET lease_id='draft'");
  const group = db.prepare("SELECT group_id FROM ledger_pending").get() as { group_id: string };
  commitChange(db, owner, { op: "update", id, operationId: "adjust", expectedRevision: 1,
    next: "Check versions", reason: "Compare before testing" });
  expect(db.prepare("SELECT group_id, first_revision, requested_revision, lease_id FROM ledger_pending").all())
    .toEqual([{ ...group, first_revision: 1, requested_revision: 2, lease_id: null }]);
});

it("holds a native session to its authorized project before store registration", () => {
  const db = fixture();
  db.exec("UPDATE roam_meta SET store_key=NULL");
  commitChange(db, owner, add);
  expect(() => commitChange(db, { ...owner, project: "other" }, add)).toThrow(/home/i);
  db.exec("UPDATE sessions SET origin_machine='remote' WHERE id='parent'");
  expect(() => commitChange(db, owner, add)).toThrow(/home/i);
});

it("keeps the step result and scope reason searchable after a later checkpoint", () => {
  const db = fixture();
  const { id } = commitChange(db, owner, { ...add, steps: ["Original", "Alternate"] });
  const [first, second] = readWork(db, owner, id).steps;
  commitChange(db, owner, { op: "update", operationId: "scope", id, expectedRevision: 1, reason: "Target changed",
    dispositions: [{ stepId: first.id, disposition: "removed", reason: "Decommissioned" }] });
  commitChange(db, owner, { op: "record", operationId: "verify", id, expectedRevision: 2, checkpoint: "Checked",
    dispositions: [{ stepId: second.id, disposition: "completed", result: "Operational" }] });
  commitChange(db, owner, { op: "record", operationId: "later", id, expectedRevision: 3, checkpoint: "Ready" });
  const hits = db.prepare("SELECT rowid FROM ledger_event_fts WHERE ledger_event_fts MATCH ?");
  expect(hits.all("Decommissioned")).toHaveLength(1);
  expect(hits.all("Operational")).toHaveLength(1);
  expect(() => commitChange(db, owner, { op: "update", operationId: "replace", id, expectedRevision: 4, reason: "Rewrite",
    dispositions: [{ stepId: second.id, disposition: "removed", reason: "Discard" }] })).toThrow();
});

it("rolls back every write boundary, including search, owner counters and pending groups", () => {
  const db = fixture();
  const tables = ["owners", "work", "steps", "events", "references", "operations", "pending"];
  const all = [...tables, "work_fts", "event_fts", "reference_fts"];
  const snapshot = () => all.map(table => db.prepare(`SELECT * FROM ledger_${table}`).all());
  const before = snapshot();
  const create = () => commitChange(db, owner, { ...add, steps: ["Test"], references: [link] });
  for (const table of tables) {
    db.exec(`CREATE TEMP TRIGGER interrupt AFTER INSERT ON ledger_${table} BEGIN SELECT RAISE(ABORT,'interrupt'); END`);
    expect(create).toThrow(/interrupt/);
    expect(snapshot()).toEqual(before);
    db.exec("DROP TRIGGER interrupt");
  }
  const first = create();
  expect(first).toMatchObject({ displayNumber: 1, revision: 1, ownerRevision: 1 });
  const saved = snapshot();
  expect(() => db.transaction(() => {
    commitChange(db, owner, { op: "update", id: first.id, operationId: "update", expectedRevision: 1,
      reason: "Retire", goal: "Changed", dispositions: [{ stepId: readWork(db, owner, first.id).steps[0].id, disposition: "removed", reason: "Retired" }] });
    throw new Error("outer abort");
  })()).toThrow(/outer abort/);
  expect(snapshot()).toEqual(saved);
});
