import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitPreparedAdd, prepareAdd, type ReviewOptions } from "../reviewed-add";
import { commitChange, readWork } from "../store";
import type { Add, Owner } from "../types";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };
const other = { ...owner, sessionId: "other" };
const input: Add = { op: "add", operationId: "create", goal: "Verify café rollout", doneWhen: "Both sites pass", next: "Check logs" };
const link = { kind: "check", destination: "https://example.org/1", label: "First site" };
const detail = "Start with the west site.";
const extended = { ...input, operationId: "more", goal: `${input.goal}. ${detail}` };
const similar = { ...input, operationId: "similar", goal: `${input.goal}.` };
const approve = async () => ({ verdict: "add", reason: "Distinct promise" });
const refine = (id: string) => ({ verdict: "update", reason: "More detail", detail, id });
const duplicate = (id: string) => ({ verdict: "duplicate", reason: "Same promise", id });

function fixture() {
  const root = mkdtempSync(scratchDbPath("reviewed-add"));
  const handles: Db[] = [];
  onTestFinished(() => {
    for (const db of handles) db.close();
    rmSync(root, { recursive: true });
  });
  function open() {
    const db = openDb(join(root, "target.db"));
    handles.push(db);
    return db;
  }
  const db = open();
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id, parent_session_id, started_at, origin_machine) VALUES
    ('parent', NULL, 1, 'local'), ('other', NULL, 1, 'local'), ('worker', 'parent', 1, 'local')`);
  installLedgerSchema(db);
  return { db, open };
}

async function add(db: Db, command: Add, options: ReviewOptions = {}) {
  return commitPreparedAdd(db, owner, await prepareAdd(db, owner, command, options));
}

it("coalesces same-owner exact adds even when both reviews start before either commit", async () => {
  const { db, open } = fixture();
  const peer = open();
  const [first, second] = await Promise.all([
    prepareAdd(db, owner, input, { reviewer: approve }),
    prepareAdd(peer, owner, { ...input, operationId: "again", goal: " Verify  cafe\u0301\nrollout " }, {}),
  ]);
  const receipts = [commitPreparedAdd(db, owner, first), commitPreparedAdd(peer, owner, second)];
  expect(new Set(receipts.map(r => r.id)).size).toBe(1);
  expect(receipts[1].warning).toMatch(/duplicate.*not applied/i);
  expect(db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(1);
});

it("returns a paused survivor without applying proposed facts or claiming them on replay", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, { ...input, steps: ["West"], references: [link] });
  commitChange(db, owner, { op: "pause", id, operationId: "hold", expectedRevision: 1, reason: "Holiday", resumeWhen: "Monday" });
  const before = readWork(db, owner, id);
  const proposal = { ...input, operationId: "again", doneWhen: "One site", next: "Skip checks", steps: ["East"],
    references: [{ ...link, label: "Replacement" }] };
  const reviewer = vi.fn(approve);
  const receipt = await add(db, proposal, { reviewer });
  expect(receipt.id).toBe(id);
  expect(receipt.warning).toMatch(/duplicate.*not applied/i);
  expect(readWork(db, owner, id)).toEqual(before);
  expect(db.prepare("SELECT label FROM ledger_references").pluck().all()).toEqual([link.label]);
  commitChange(db, owner, { op: "resume", id, operationId: "resume", expectedRevision: 2, reason: "Monday", next: input.next });
  expect(await add(db, proposal, { reviewer })).toEqual(receipt);
  await expect(add(db, { ...proposal, next: input.next }, { reviewer })).rejects.toThrow(/different input/i);
  expect(reviewer).not.toHaveBeenCalled();
});

it("keeps distinct deliberate goals and visible reasons during an outage", async () => {
  const { db, open } = fixture();
  const reviewer = async () => { throw new Error("private provider message"); };
  const receipts = await Promise.all([add(db, input, { reviewer }), add(open(), similar, { reviewer })]);
  expect(receipts[0].id).not.toBe(receipts[1].id);
  for (const { id, warning } of receipts) {
    expect(warning).toBe("Duplicate review skipped: reviewer unavailable");
    expect(readWork(db, owner, id).warning).toBe(warning);
  }
});

it("does not send another owner's work or accept an unlisted target", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, other, input);
  const reviewer = vi.fn(async (_payload: string) => duplicate(id));
  const receipt = await add(db, input, { reviewer });
  expect(JSON.parse(reviewer.mock.calls[0][0]).open_entries).toEqual([]);
  expect(receipt.id).not.toBe(id);
  expect(receipt.warning).toMatch(/Duplicate review skipped: invalid reviewer verdict/);
});

it("rejects invalid requests and non-parents before review, even for an exact goal", async () => {
  const { db } = fixture();
  commitChange(db, owner, input);
  const reviewer = vi.fn(approve);
  await expect(add(db, { ...input, operationId: "bad", next: " " }, { reviewer })).rejects.toThrow(/first action/);
  await expect(prepareAdd(db, { ...owner, sessionId: "worker" }, input, { reviewer })).rejects.toThrow(/home/i);
  const { pending } = db.transaction(() => ({ pending: prepareAdd(db, owner, similar, { reviewer }) }))();
  await expect(pending).rejects.toThrow(/transaction/i);
  expect(reviewer).not.toHaveBeenCalled();
});

it("pins authority and nested command facts to preparation and joins the outer transaction", async () => {
  const { db } = fixture();
  const command = { ...input, steps: ["West"], references: [{ ...link }] };
  const original = structuredClone(command);
  const pending = prepareAdd(db, owner, command, { reviewer: approve });
  command.references[0].label = "Different";
  command.steps[0] = "East";
  command.operationId = "changed";
  const prepared = await pending;
  expect(() => commitPreparedAdd(db, other, prepared)).toThrow(/owner/i);
  expect(() => db.transaction(() => {
    commitPreparedAdd(db, owner, prepared);
    throw new Error("Outer rollback");
  })()).toThrow("Outer rollback");
  expect(db.prepare("SELECT count(*) FROM ledger_operations").pluck().get()).toBe(0);
  const receipt = commitPreparedAdd(db, owner, prepared);
  expect(readWork(db, owner, receipt.id).steps[0].requiredResult).toBe("West");
  expect(db.prepare("SELECT label FROM ledger_references").pluck().get()).toBe(link.label);
  expect(await add(db, original)).toEqual(receipt);
});

it("rejects loss of home while the reviewer is pending even on provider failure", async () => {
  const { db, open } = fixture();
  const peer = open();
  let inTransaction: boolean | undefined;
  const pending = add(db, input, { reviewer: async () => {
    inTransaction = db.raw.inTransaction;
    peer.exec("INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('parent', 2, 'active')");
    throw new Error("Unavailable");
  } });
  await expect(pending).rejects.toThrow(/home/i);
  expect(inTransaction).toBe(false);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(0);
});

it("honors host revocation before reading or committing while the local home still looks active", async () => {
  const { db } = fixture();
  let writable = true;
  const reviewer = vi.fn(approve);
  const options = { reviewer, assertCanWrite() { if (!writable) throw new Error("Session suspended"); } };
  const pending = prepareAdd(db, owner, input, options);
  writable = false;
  const prepared = await pending;
  expect(() => commitPreparedAdd(db, owner, prepared)).toThrow("Session suspended");
  await expect(add(db, similar, options)).rejects.toThrow("Session suspended");
  expect(reviewer).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT count(*) FROM ledger_operations").pluck().get()).toBe(0);
});

it("cannot redirect a prepared command if the host changes sessions during its final access check", async () => {
  const { db } = fixture();
  const session = { ...owner };
  let switched = false;
  const prepared = await prepareAdd(db, session, input, {
    reviewer: approve,
    assertCanWrite() { if (switched) session.sessionId = other.sessionId; },
  });
  switched = true;
  expect(() => commitPreparedAdd(db, session, prepared)).toThrow(/owner/i);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(0);
});

it("never converts cancellation during review or before commit into an add", async () => {
  const { db } = fixture();
  const during = new AbortController();
  const pending = add(db, input, { signal: during.signal, reviewer: () => new Promise(() => {}) });
  during.abort(new Error("Stopped"));
  await expect(pending).rejects.toThrow("Stopped");
  const after = new AbortController();
  const prepared = await prepareAdd(db, owner, input, { signal: after.signal });
  after.abort(new Error("Cancelled"));
  expect(() => commitPreparedAdd(db, owner, prepared)).toThrow("Cancelled");
  expect(db.prepare("SELECT count(*) FROM ledger_operations").pluck().get()).toBe(0);
});

it("records a timeout without waiting for an uncooperative reviewer", async () => {
  const { db } = fixture();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const pending = add(db, input, { timeoutMs: 1_000, reviewer: () => new Promise(() => {}) });
  await vi.advanceTimersByTimeAsync(1_000);
  const receipt = await pending;
  expect(receipt.warning).toBe("Duplicate review skipped: timeout after 1000 ms");
  expect(db.prepare("SELECT reason FROM ledger_events").pluck().get()).toBe(receipt.warning);
});

it("returns a semantic duplicate, then appends only validated detail once", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, { ...input, steps: ["West"], references: [link] });
  const before = readWork(db, owner, id);
  const same = await add(db, similar, { reviewer: async () => duplicate(id) });
  expect(same.id).toBe(id);
  expect(same.warning).toMatch(/duplicate.*not applied/i);
  const receipt = await add(db, extended, { reviewer: async () => refine(id) });
  expect(receipt).toMatchObject({ id, revision: 2 });
  expect(await add(db, extended)).toEqual(receipt);
  expect(readWork(db, owner, id)).toEqual({ ...before, revision: 2, ownerRevision: 2 });
  expect(db.prepare("SELECT decision FROM ledger_events WHERE phase='refine'").pluck().all()).toEqual([detail]);
  expect(db.prepare("SELECT label FROM ledger_references").pluck().all()).toEqual([link.label]);
});

it("returns a semantic duplicate with a different action and replays its original notice", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, { ...input, steps: ["West"], references: [link] });
  const before = readWork(db, owner, id);
  const proposal = { ...similar, next: "Call support" };
  const reviewer = vi.fn(async () => duplicate(id));
  const receipt = await add(db, proposal, { reviewer });
  expect(receipt.id).toBe(id);
  expect(receipt.warning).toBe("Duplicate: existing work returned. Proposed changes were not applied.");
  expect(readWork(db, owner, id)).toEqual(before);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([{ id }]);
  expect(db.prepare("SELECT label FROM ledger_references").pluck().all()).toEqual([link.label]);
  expect(db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(1);
  commitChange(db, owner, { op: "record", id, operationId: "later", expectedRevision: 1, checkpoint: "Checked" });
  const after = readWork(db, owner, id);
  expect(await add(db, proposal, { reviewer })).toEqual(receipt);
  expect(readWork(db, owner, id)).toEqual(after);
  await expect(add(db, { ...proposal, next: "Changed" }, { reviewer })).rejects.toThrow(/different input/i);
  expect(reviewer).toHaveBeenCalledTimes(1);
});

it("does not apply proposed steps, evidence or dependencies to a semantic duplicate", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, { ...input, steps: ["West"], references: [link] });
  const before = readWork(db, owner, id);
  const proposal = { ...similar, next: "Call support", steps: ["East"], references: [{ ...link, label: "New" }],
    dependency: { owner: "other", outcome: "Ready", reference: { ...link, label: "Dependency" } } };
  const receipt = await add(db, proposal, { reviewer: async () => duplicate(id) });
  expect(receipt.id).toBe(id);
  expect(receipt.warning).toMatch(/duplicate.*proposed changes.*not applied/i);
  expect(readWork(db, owner, id)).toEqual(before);
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([{ id }]);
  expect(db.prepare("SELECT role, label FROM ledger_references").all()).toEqual([{ role: "evidence", label: link.label }]);
  expect(db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(1);
  expect(await add(db, proposal)).toEqual(receipt);
});

it.each([
  ["action", { next: "Call support" }],
  ["steps", { steps: ["East"] }],
  ["evidence", { references: [{ ...link, label: "New" }] }],
  ["dependency", { dependency: { owner: "other", outcome: "Ready", reference: { ...link, label: "Dependency" } } }],
] as const)("preserves a refinement's independent %s without claiming review was skipped", async (_kind, facts) => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, { ...input, steps: ["West"], references: [link] });
  const before = readWork(db, owner, id);
  const proposal: Add = { ...extended, ...facts };
  const reviewer = vi.fn(async () => refine(id));
  const receipt = await add(db, proposal, { reviewer });
  expect(receipt.id).not.toBe(id);
  const created = readWork(db, owner, receipt.id);
  expect(created).toMatchObject({ goal: extended.goal, doneWhen: input.doneWhen, next: proposal.next });
  expect(created.steps.map(step => step.requiredResult)).toEqual(proposal.steps ?? []);
  const references = db.prepare("SELECT role, label FROM ledger_references WHERE work_id=? ORDER BY role").all(receipt.id);
  const expected = [
    ...(proposal.dependency ? [{ role: "dependency", label: proposal.dependency.reference.label }] : []),
    ...(proposal.references ?? []).map(ref => ({ role: "evidence", label: ref.label })),
  ];
  expect(references).toEqual(expected);
  expect(readWork(db, owner, id)).toEqual(before);
  expect(receipt.warning).toMatch(/refinement.*not applied/i);
  expect(receipt.warning).toContain(id);
  expect(receipt.warning).not.toMatch(/review skipped/i);
  expect(created.warning).toBe(receipt.warning);
  expect(await add(db, proposal, { reviewer })).toEqual(receipt);
  expect(reviewer).toHaveBeenCalledTimes(1);
});

it("keeps the original completion condition when a reviewer attempts to edit it", async () => {
  const { db } = fixture();
  const { id } = commitChange(db, owner, input);
  const receipt = await add(db, extended, { reviewer: async () => ({ ...refine(id), done_when: "One site" }) });
  expect(receipt.id).not.toBe(id);
  expect(receipt.warning).toMatch(/invalid reviewer verdict/);
  expect(readWork(db, owner, id)).toMatchObject({ revision: 1, doneWhen: input.doneWhen });
});

it("prefers a concurrent exact survivor over a proposed refinement", async () => {
  const { db, open } = fixture();
  const { id } = commitChange(db, owner, input);
  const prepared = await prepareAdd(db, owner, extended, { reviewer: async () => refine(id) });
  const winner = commitChange(open(), owner, { ...extended, operationId: "first", next: "Call support" });
  const receipt = commitPreparedAdd(db, owner, prepared);
  expect(receipt.id).toBe(winner.id);
  expect(receipt.warning).toMatch(/not applied/i);
  expect(readWork(db, owner, winner.id).next).toBe("Call support");
  expect(readWork(db, owner, id).revision).toBe(1);
});

it.each(["duplicate", "refine"])("falls back when a %s target changes after review", async kind => {
  const { db, open } = fixture();
  const { id } = commitChange(db, owner, input);
  const prepared = await prepareAdd(db, owner, kind === "duplicate" ? { ...similar, next: "Call support" } : extended,
    { reviewer: async () => kind === "duplicate" ? duplicate(id) : refine(id) });
  commitChange(open(), owner, { op: "record", operationId: "progress", id, expectedRevision: 1, checkpoint: "Started" });
  const receipt = commitPreparedAdd(db, owner, prepared);
  expect(receipt.id).not.toBe(id);
  expect(receipt.warning).toMatch(/Duplicate review skipped: .*stale/i);
  expect(readWork(db, owner, id)).toMatchObject({ revision: 2, checkpoint: "Started" });
});
