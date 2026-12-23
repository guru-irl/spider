import { createHash } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Db } from "../db";
import type { LedgerChange, OrdinaryChange } from "../roam/types";
import { A, B, C, NOW, SA, SB, artifact, batch, clock, effects, replica, session } from "./roam-apply-fixture";
import { applyBatch, applyBulkBatch } from "../roam/apply";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import { acknowledgeStore, verifySeedHistory } from "../roam/upgrade-readback";

// Supply migration records at the storage boundary; merge and readback stay real.
vi.mock("../roam/upgrade-state", async importOriginal => {
  const actual = await importOriginal<typeof import("../roam/upgrade-state")>();
  const get = (db: Db, key: unknown[]) => {
    const proof = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(key)) as string | undefined;
    return proof === undefined ? undefined : JSON.parse(proof);
  };
  return { ...actual,
    readBinding: (db: Db) => get(db, ["store"])?.binding,
    readUpgrade: (db: Db) => get(db, ["store"]),
    readRoot: (db: Db, key: string, root: string) => get(db, ["root", key, root])?.value,
    readAck: (db: Db, key: string, receiver: string) => get(db, ["ack", key, receiver])?.value,
  };
});

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function sealResult<T extends { result: string }>(result: T): T {
  const { result: _result, ...description } = result;
  result.result = createHash("sha256").update(canonical(description)).digest("hex");
  return result;
}

function skippedStatus(): OrdinaryChange {
  return {
    entity: "status_reports", rowKey: "held/1", changeId: "held-status", op: "put",
    clock: clock(1000, 0, B, SB), writerSession: "held", writerEpoch: 1, schema: 15,
    body: { roam_key: "held/1", session_id: "held", version: 1, created_at: 1,
      report_json: JSON.stringify({ headline: "Held", done: [], now: ["Wait"], next: ["Check"] }) },
  };
}

function receiver(machine = A) {
  const root = replica("worktree", machine);
  root.db.prepare("DELETE FROM main.roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["store"]));
  return root;
}

function healthySession(): OrdinaryChange {
  const change = session(clock(2000, 0, B, SB), "healthy-session");
  return { ...change, body: { ...change.body!, origin_machine: B } };
}

function owner(key: `worktree:${string}:${string}`, id: string): Extract<LedgerChange, { op: "put" }> {
  return { entity: "ledger_owners", rowKey: JSON.stringify([key, "held"]), changeId: id, op: "put",
    clock: clock(1000, 0, B, SB), writerSession: "held", writerEpoch: 1, schema: 15,
    body: { roam_key: JSON.stringify([key, "held"]), project: key, session_id: "held", revision: 1, next_number: 2 } };
}

function work(key: `worktree:${string}:${string}`): Extract<LedgerChange, { op: "put" }> {
  const time = "2026-12-01T12:00:00.000Z";
  return { entity: "ledger_work", rowKey: "work-1", changeId: "work", op: "put",
    clock: clock(1001, 0, B, SB), writerSession: "held", writerEpoch: 1, schema: 15,
    body: { id: "work-1", project: key, session_id: "held", display_number: 1, created_at: time,
      goal: "Ship", normalized_goal: "Ship", done_when: "Done", state: "next", next: "Test",
      checkpoint: null, reason: null, waiting_for: null, resume_when: null, outcome: null, warning: null,
      revision: 1, owner_revision: 1, updated_at: time } };
}

function eventAndOperation(key: `worktree:${string}:${string}`): Extract<LedgerChange, { op: "put" }>[] {
  const time = "2026-12-01T12:00:00.000Z";
  const command = { op: "add", operationId: "op-1", goal: "Ship", doneWhen: "Done", next: "Test" };
  const event: Extract<LedgerChange, { op: "put" }> = { entity: "ledger_events", rowKey: "event-1", changeId: "event", op: "put",
    clock: clock(1002, 0, B, SB), writerSession: "held", writerEpoch: 1, schema: 15,
    body: { id: "event-1", project: key, session_id: "held", work_id: "work-1", step_id: null, revision: 1,
      owner_revision: 1, actor: "held", source_event_id: "parent:op-1", late: 0, time, phase: "add",
      decision: "Ship", reason: "", evidence: "[]", result: "next", step_facts: "", change_json: JSON.stringify({ command }) } };
  const tuple = JSON.stringify([key, "held", "op-1"]);
  const operation: Extract<LedgerChange, { op: "put" }> = { entity: "ledger_operations", rowKey: tuple, changeId: "operation", op: "put",
    clock: clock(1003, 0, B, SB), writerSession: "held", writerEpoch: 1, schema: 15,
    body: { roam_key: tuple, project: key, session_id: "held", operation_id: "op-1", digest: "b".repeat(64),
      receipt_json: JSON.stringify({ id: "work-1", displayNumber: 1, revision: 1, ownerRevision: 1 }), review_json: null } };
  return [event, operation];
}

function pinWaiting(root: ReturnType<typeof receiver>, expected: LedgerChange): void {
  const sha = "a".repeat(64);
  const home = { machine: B, key: root.storeKey, instance: sha, stream: SB, through: 0, digest: sha };
  const origin = { project: root.storeKey, root: "held", input: sha, home, epoch: 1, history: { count: 1, sha256: sha } };
  const digest = createHash("sha256").update(canonical(expected)).digest("hex");
  const result = { ...origin, after: 0, through: 4, ids: [expected.changeId, "work", "event", "operation"],
    count: 1, envelopes: [digest, sha, sha, sha], rows: sha, result: sha };
  sealResult(result);
  const identity = readScopedStoreIdentity(root.db);
  const proof = { version: 1, kind: "upgrade", scope: "worktree", instance: identity.instance, machine: root.machineId,
    key: root.storeKey, stream: identity.store.stream, release: sha, manifest: sha, backup: sha, inventory: sha, roots: sha,
    cut: home, dispositions: [], binding: { hub: A, generation: sha } };
  const put = root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)");
  put.run(JSON.stringify(["store"]), canonical(proof));
  put.run(JSON.stringify(["root", root.storeKey, "held"]), canonical({ version: 1, value: { kind: "waiting", origin, expected: result } }));
}

it("replicates an enrolled session's Ledger without a home or Ledger proof", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const base = session(clock(999, 0, B, SB), "unhomed-session");
  const parent: OrdinaryChange = { ...base, rowKey: "held", writerSession: "held",
    body: { ...base.body!, id: "held", origin_machine: B } };
  const input = await batch(root, [parent, owner(key, "unhomed-owner"), work(key), ...eventAndOperation(key)],
    { sender: B, stream: SB });
  expect(applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects }).through).toBe(5);
  expect(root.db.prepare("SELECT id,revision FROM ledger_work WHERE session_id='held'").all())
    .toEqual([{ id: "work-1", revision: 1 }]);
  expect(root.db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(1);
});

it("accepts an exact hub echo at an active unhomed writer", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const base = session(clock(999, 0, B, SB), "unhomed-session");
  const parent: OrdinaryChange = { ...base, rowKey: "held", writerSession: "held",
    body: { ...base.body!, id: "held", origin_machine: B } };
  const row = owner(key, "unhomed-owner");
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  applyBatch(root.db, await batch(root, [parent, row], { sender: B, stream: SB }), options);
  root.db.prepare("UPDATE roam_sessions SET state='active' WHERE session_id='held'").run();
  const echoed = await batch(root, [row], { sender: A, stream: SA });
  expect(applyBatch(root.db, echoed, options).through).toBe(1);
  expect(root.db.prepare("SELECT count(*) FROM ledger_owners").pluck().get()).toBe(1);
});

it("rejects an unhomed echo after the local membership advanced", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const base = session(clock(999, 0, B, SB), "unhomed-session");
  const parent: OrdinaryChange = { ...base, rowKey: "held", writerSession: "held",
    body: { ...base.body!, id: "held", origin_machine: B } };
  const row = owner(key, "unhomed-owner");
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  applyBatch(root.db, await batch(root, [parent, row], { sender: B, stream: SB }), options);
  root.db.prepare("UPDATE roam_sessions SET epoch=3, state='active' WHERE session_id='held'").run();
  const echoed = await batch(root, [row], { sender: A, stream: SA });
  expect(() => applyBatch(root.db, echoed, options)).toThrow(/Ledger writer/);
  expect(root.db.prepare("SELECT count(*) FROM roam_cursors WHERE peer_machine=?").pluck().get(A)).toBe(0);
});

it.each(["other author", "later epoch"] as const)("rejects an unhomed Ledger row with %s", async fault => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const base = session(clock(999, 0, B, SB), "unhomed-session");
  const parent: OrdinaryChange = { ...base, rowKey: "held", writerSession: "held",
    body: { ...base.body!, id: "held", origin_machine: B } };
  const row = owner(key, "unhomed-owner");
  const invalid = fault === "other author" ? { ...row, clock: clock(1000, 0, C, SB) } : { ...row, writerEpoch: 2 };
  const input = await batch(root, [parent, invalid], { sender: A, stream: SA });
  expect(() => applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects }))
    .toThrow(/Ledger writer/);
  expect(root.db.prepare("SELECT count(*) FROM ledger_owners").pluck().get()).toBe(0);
});

it("replicates a later row and the exact seed without requiring a proof round", async () => {
  const pending = receiver();
  const expected = owner(pending.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(pending, expected);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const options = { hubMachine: A, now: NOW, sessionHome: (id: string) => id === "held" ? home : null, effects: effects().effects };
  const early = await batch(pending, [owner(pending.storeKey as `worktree:${string}:${string}`, "premature"), healthySession()],
    { sender: B, stream: SB });
  expect(applyBatch(pending.db, early, options).through).toBe(2);
  expect(pending.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
  expect(pending.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
  expect(pending.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?")
    .get(JSON.stringify(["gap", B, SB, 1]))).toBeUndefined();

  const exact = receiver();
  pinWaiting(exact, expected);
  const seed = await batch(exact, [expected], { sender: B, stream: SB });
  expect(applyBatch(exact.db, seed, options).through).toBe(1);
  expect(exact.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
  expect(exact.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get(JSON.stringify(["gap", B, SB, 1]))).toBeUndefined();
});

it.each(["ordinary", "bulk"] as const)("replicates dependent Ledger rows without a seed proof in %s", async mode => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  const dependent = work(root.storeKey as `worktree:${string}:${string}`);
  pinWaiting(root, expected);
  const rootKey = JSON.stringify(["root", root.storeKey, "held"]);
  const text = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string;
  const proof = JSON.parse(text);
  proof.value.expected.envelopes[1] = createHash("sha256").update(canonical(dependent)).digest("hex");
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
  const changes = [owner(root.storeKey as `worktree:${string}:${string}`, "premature"), dependent, healthySession()];
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const options = { hubMachine: A, now: NOW, sessionHome: (id: string) => id === "held" ? home : null, effects: effects().effects };
  if (mode === "ordinary") {
    const input = await batch(root, changes, { sender: B, stream: SB });
    expect(applyBatch(root.db, input, options).through).toBe(3);
  } else {
    const input = artifact(root, changes, { sender: B, stream: SB });
    expect((await applyBulkBatch(root.db, input, input, { ...options, maxRows: 1 })).through).toBe(3);
  }
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
  expect(root.db.prepare("SELECT id FROM ledger_work").all()).toEqual([{ id: "work-1" }]);
  for (const seq of [1, 2]) {
    expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?")
      .get(JSON.stringify(["gap", B, SB, seq]))).toBeUndefined();
  }
});

it("detects a lost original envelope during readback after an edit", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const first = owner(key, "seed-owner");
  const seeds = [first, work(key), ...eventAndOperation(key)];
  pinWaiting(root, first);
  const rootKey = JSON.stringify(["root", key, "held"]);
  const row = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string;
  const proof = JSON.parse(row);
  proof.value.expected.envelopes = seeds.map(seed => createHash("sha256").update(canonical(seed)).digest("hex"));
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const input = await batch(root, seeds, { sender: B, stream: SB });
  expect(applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects }).through).toBe(4);
  const completion = proof.value.expected;
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: completion.input, generation: completion.input,
    cuts: [completion.home], entries: [{ kind: "verified", root: "held", result: completion.result, rows: completion.rows }] };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["ack", key, A]), canonical({ version: 1, value: receipt }));
  const later: LedgerChange = { ...first, changeId: "later-owner", clock: clock(2000, 0, B, SB),
    body: { ...first.body, revision: 2, next_number: 3 } };
  const edit = await batch(root, [later], { sender: B, stream: SB, after: 4, id: "authorized-edit" });
  expect(applyBatch(root.db, edit, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects }).through).toBe(5);
  expect(root.db.prepare("SELECT revision,next_number FROM ledger_owners").get()).toEqual({ revision: 2, next_number: 3 });
  expect(() => verifySeedHistory(root.db, completion)).not.toThrow();
  root.db.prepare("DELETE FROM roam_changes WHERE change_id=?").run("seed-owner");
  expect(() => verifySeedHistory(root.db, completion)).toThrow(/seed/i);
});

it("holds an acknowledged root when two installed work numbers are swapped", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const first: LedgerChange = { ...owner(key, "seed-owner"), body: { ...owner(key, "seed-owner").body, revision: 2, next_number: 3 } };
  const firstWork = work(key);
  const secondWork: LedgerChange = { ...firstWork, rowKey: "work-2", changeId: "work-2", clock: clock(1002, 0, B, SB),
    body: { ...firstWork.body, id: "work-2", display_number: 2, goal: "Test", normalized_goal: "Test", owner_revision: 2 } };
  const [firstEvent, firstOperation] = eventAndOperation(key);
  const command = { op: "add", operationId: "op-2", goal: "Test", doneWhen: "Done", next: "Test" };
  const secondEvent: LedgerChange = { ...firstEvent, rowKey: "event-2", changeId: "event-2", clock: clock(1004, 0, B, SB),
    body: { ...firstEvent.body, id: "event-2", work_id: "work-2", owner_revision: 2, source_event_id: "parent:op-2",
      decision: "Test", change_json: JSON.stringify({ command }) } };
  const tuple = JSON.stringify([key, "held", "op-2"]);
  const secondOperation: LedgerChange = { ...firstOperation, rowKey: tuple, changeId: "operation-2", clock: clock(1006, 0, B, SB),
    body: { ...firstOperation.body, roam_key: tuple, operation_id: "op-2",
      receipt_json: JSON.stringify({ id: "work-2", displayNumber: 2, revision: 1, ownerRevision: 2 }) } };
  const seeds = [first, firstWork, secondWork, firstEvent, secondEvent, firstOperation, secondOperation];
  pinWaiting(root, first);
  const rootKey = JSON.stringify(["root", key, "held"]);
  const proof = JSON.parse(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string);
  proof.value.expected.count = 2;
  proof.value.expected.through = 7;
  proof.value.expected.ids = seeds.map(seed => seed.changeId);
  proof.value.expected.envelopes = seeds.map(seed => createHash("sha256").update(canonical(seed)).digest("hex"));
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const input = await batch(root, seeds, { sender: B, stream: SB });
  applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects });
  const completion = proof.value.expected;
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: completion.input, generation: completion.input,
    cuts: [completion.home], entries: [{ kind: "verified", root: "held", result: completion.result, rows: completion.rows }] };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["ack", key, A]), canonical({ version: 1, value: receipt }));
  const later: LedgerChange = { ...first, changeId: "later-owner", clock: clock(2000, 0, B, SB),
    body: { ...first.body, revision: 3, next_number: 4 } };
  applyBatch(root.db, await batch(root, [later], { sender: B, stream: SB, after: 7, id: "later" }), { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects });
  expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("verified");
  const trigger = root.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='roam_ledger_work_frozen_bu'").pluck().get() as string;
  root.db.exec(`DROP TRIGGER roam_ledger_work_frozen_bu; UPDATE roam_meta SET importing=1;
    UPDATE ledger_work SET display_number=3 WHERE id='work-1';
    UPDATE ledger_work SET display_number=1 WHERE id='work-2';
    UPDATE ledger_work SET display_number=2 WHERE id='work-1'; UPDATE roam_meta SET importing=0;`);
  root.db.exec(trigger);
  expect(root.db.prepare("SELECT id,display_number FROM ledger_work ORDER BY id").all()).toEqual([
    { id: "work-1", display_number: 2 }, { id: "work-2", display_number: 1 },
  ]);
  expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("held");
});

it("holds an acknowledged root when a tombstone points at a different envelope", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const first = owner(key, "seed-owner");
  const seeds = [first, work(key), ...eventAndOperation(key)];
  pinWaiting(root, first);
  const rootKey = JSON.stringify(["root", key, "held"]);
  const proof = JSON.parse(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string);
  proof.value.expected.envelopes = seeds.map(seed => createHash("sha256").update(canonical(seed)).digest("hex"));
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const options = { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects };
  applyBatch(root.db, await batch(root, seeds, { sender: B, stream: SB }), options);
  const completion = proof.value.expected;
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: completion.input, generation: completion.input,
    cuts: [completion.home], entries: [{ kind: "verified", root: "held", result: completion.result, rows: completion.rows }] };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["ack", key, A]), canonical({ version: 1, value: receipt }));
  const deletion: LedgerChange = { ...seeds[2], op: "delete", body: null, changeId: "delete-event", clock: clock(2000, 0, B, SB) };
  applyBatch(root.db, await batch(root, [deletion], { sender: B, stream: SB, after: 4, id: "delete-event" }), options);
  expect(root.db.prepare("SELECT id FROM ledger_events").all()).toEqual([]);
  expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("verified");
  root.db.prepare("UPDATE roam_versions SET change_id='seed-owner' WHERE entity='ledger_events' AND row_key='event-1'").run();
  expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("held");
});

it("replicates a batch of edits without consulting the seed proof", async () => {
  const root = receiver();
  const key = root.storeKey as `worktree:${string}:${string}`;
  const first = owner(key, "seed-owner");
  const seeds = [first, work(key), ...eventAndOperation(key)];
  pinWaiting(root, first);
  const rootKey = JSON.stringify(["root", key, "held"]);
  const proof = JSON.parse(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string);
  proof.value.expected.envelopes = seeds.map(seed => createHash("sha256").update(canonical(seed)).digest("hex"));
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const options = { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects };
  applyBatch(root.db, await batch(root, seeds, { sender: B, stream: SB }), options);
  const completion = proof.value.expected;
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: completion.input, generation: completion.input,
    cuts: [completion.home], entries: [{ kind: "verified", root: "held", result: completion.result, rows: completion.rows }] };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["ack", key, A]), canonical({ version: 1, value: receipt }));
  const edits: LedgerChange[] = Array.from({ length: 12 }, (_, i) => ({ ...first, changeId: `edit-${i}`,
    clock: clock(3000 + i, 0, B, SB), body: { ...first.body, revision: i + 2 } }));
  const input = await batch(root, edits, { sender: B, stream: SB, after: 4, id: "edits" });
  let checks = 0;
  const prepare = root.db.prepare.bind(root.db);
  const spy = vi.spyOn(root.db, "prepare").mockImplementation(sql => {
    if (sql === "PRAGMA foreign_key_check") checks++;
    return prepare(sql);
  });
  onTestFinished(() => spy.mockRestore());
  expect(applyBatch(root.db, input, options).through).toBe(16);
  expect(root.db.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(13);
  expect(checks).toBe(0);
});

it.each(["event", "receipt", "version", "missing dependent", "extra dependent"] as const)(
  "holds a verified root when its installed %s differs from history", async fault => {
    const root = receiver();
    const key = root.storeKey as `worktree:${string}:${string}`;
    const first = owner(key, "seed-owner");
    const seeds = [first, work(key), ...eventAndOperation(key)];
    pinWaiting(root, first);
    const rootKey = JSON.stringify(["root", key, "held"]);
    const proof = JSON.parse(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(rootKey) as string);
    proof.value.expected.envelopes = seeds.map(seed => createHash("sha256").update(canonical(seed)).digest("hex"));
    root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical({ ...proof,
    value: { ...proof.value, expected: sealResult(proof.value.expected) } }), rootKey);
    const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
    const options = { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects };
    applyBatch(root.db, await batch(root, seeds, { sender: B, stream: SB }), options);
    const completion = proof.value.expected;
    const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: completion.input, generation: completion.input,
      cuts: [completion.home], entries: [{ kind: "verified", root: "held", result: completion.result, rows: completion.rows }] };
    root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
      .run(JSON.stringify(["ack", key, A]), canonical({ version: 1, value: receipt }));
    const later: LedgerChange = { ...first, changeId: "later-owner", clock: clock(2000, 0, B, SB),
      body: { ...first.body, revision: 2, next_number: 3 } };
    applyBatch(root.db, await batch(root, [later], { sender: B, stream: SB, after: 4, id: "later" }), options);
    expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("verified");
    const names = fault === "event" ? ["ledger_events_immutable", "roam_ledger_events_frozen_bu"] :
      fault === "receipt" ? ["roam_ledger_operations_frozen_bu"] : [];
    const definitions = names.map(name => root.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(name) as string);
    for (const name of names) root.db.exec(`DROP TRIGGER ${name}`);
    root.db.exec("UPDATE roam_meta SET importing=1");
    if (fault === "event") root.db.exec("UPDATE ledger_events SET decision='Changed' WHERE id='event-1'");
    if (fault === "receipt") root.db.exec(`UPDATE ledger_operations SET receipt_json='{}' WHERE operation_id='op-1'`);
    if (fault === "version") root.db.exec("UPDATE roam_versions SET change_id='seed-owner' WHERE entity='ledger_work' AND row_key='work-1'");
    if (fault === "missing dependent") root.db.exec("DELETE FROM ledger_events WHERE id='event-1'");
    if (fault === "extra dependent") root.db.exec(`INSERT INTO ledger_steps VALUES ('unexpected','work-1',0,'Check','pending',NULL,NULL)`);
    root.db.exec("UPDATE roam_meta SET importing=0");
    for (const sql of definitions) root.db.exec(sql);
    expect(acknowledgeStore(root.db, [completion], receipt.receiver).entries[0].kind).toBe("held");
  },
);

it("rejects a forged Ledger relay even when the target root is pending", async () => {
  const root = receiver(B);
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  const forged = { ...expected, changeId: "forged", clock: clock(1000, 0, C, SA) };
  const input = await batch(root, [forged], { sender: A, stream: SA });
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  expect(() => applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects }))
    .toThrow(/Ledger/);
  expect(root.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get(JSON.stringify(["gap", A, SA, 1]))).toBeUndefined();
});

it("replicates a seed despite a conflicting proof but does not verify that proof", async () => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  const key = JSON.stringify(["root", root.storeKey, "held"]);
  const text = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  const proof = JSON.parse(text);
  proof.value.origin.epoch = 2;
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(proof), key);
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const input = await batch(root, [expected], { sender: B, stream: SB });
  applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects });
  expect(root.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
  expect(() => verifySeedHistory(root.db, proof.value.expected)).toThrow(/authority/i);
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?")
    .get(JSON.stringify(["gap", B, SB, 1]))).toBeUndefined();
});

function pinVerifiedZero(root: ReturnType<typeof receiver>): void {
  const sha = "a".repeat(64), empty = createHash("sha256").update("[]").digest("hex");
  const home = { machine: B, key: root.storeKey, instance: sha, stream: SB, through: 0, digest: sha };
  const origin = { project: root.storeKey, root: "healthy", input: sha, home, epoch: 1, history: { count: 1, sha256: sha } };
  const zero = sealResult({ ...origin, after: 0, through: 0, ids: [], count: 0, envelopes: [], rows: empty, result: sha });
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: sha, generation: sha, cuts: [home],
    entries: [{ kind: "verified", root: "healthy", result: zero.result, rows: empty }] };
  const put = root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)");
  put.run(JSON.stringify(["root", root.storeKey, "healthy"]), canonical({ version: 1, value: { kind: "waiting", origin, expected: zero } }));
  put.run(JSON.stringify(["ack", root.storeKey, A]), canonical({ version: 1, value: receipt }));
}

it("replicates independent roots without altering a verified zero", async () => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  pinVerifiedZero(root);
  const healthy: LedgerChange = { ...expected, changeId: "healthy-owner", rowKey: JSON.stringify([root.storeKey, "healthy"]),
    clock: clock(2000, 0, B, SB), writerSession: "healthy",
    body: { ...expected.body, roam_key: JSON.stringify([root.storeKey, "healthy"]), session_id: "healthy" } };
  const input = await batch(root, [owner(root.storeKey as `worktree:${string}:${string}`, "early"), healthy],
    { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: (id: string) =>
    ({ sessionId: id, machineId: B, epoch: 1, moveId: null, updatedAt: 1 }), effects: effects().effects };
  expect(applyBatch(root.db, input, options).through).toBe(2);
  expect(root.db.prepare("SELECT session_id FROM ledger_owners ORDER BY session_id").all())
    .toEqual([{ session_id: "healthy" }, { session_id: "held" }]);
  const saved = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["root", root.storeKey, "healthy"])) as string;
  expect(() => verifySeedHistory(root.db, JSON.parse(saved).value.expected)).not.toThrow();
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?")
    .get(JSON.stringify(["gap", B, SB, 1]))).toBeUndefined();
});

it("replicates Ledger despite an unrelated skipped child while preserving the gap", async () => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  pinVerifiedZero(root);
  const status = skippedStatus();
  const child: OrdinaryChange = { ...status, changeId: "child-status", rowKey: "child/1", writerSession: "child",
    body: { ...status.body!, roam_key: "child/1", session_id: "child" } };
  const healthy: LedgerChange = { ...expected, changeId: "healthy-owner", rowKey: JSON.stringify([root.storeKey, "healthy"]),
    clock: clock(2000, 0, B, SB), writerSession: "healthy",
    body: { ...expected.body, roam_key: JSON.stringify([root.storeKey, "healthy"]), session_id: "healthy" } };
  const input = await batch(root, [child, healthy], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: (id: string) => id === "healthy"
    ? { sessionId: id, machineId: B, epoch: 1, moveId: null, updatedAt: 1 } : null, effects: effects().effects };
  expect(applyBatch(root.db, input, options).through).toBe(2);
  expect(root.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "healthy" }]);
  const gap = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["gap", B, SB, 1])) as string | undefined;
  expect(gap && JSON.parse(gap)).toMatchObject({ root: "child", id: "child-status" });
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?")
    .get(JSON.stringify(["gap", B, SB, 2]))).toBeUndefined();
});

it("replicates without treating a receipt missing the home cut as verified", async () => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  const sha = "a".repeat(64);
  const receipt = { receiver: readScopedStoreIdentity(root.db), manifest: sha, generation: sha, cuts: [],
    entries: [{ kind: "verified", root: "held", result: sha, rows: sha }] };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["ack", root.storeKey, A]), canonical({ version: 1, value: receipt }));
  const input = await batch(root, [owner(root.storeKey as `worktree:${string}:${string}`, "not-a-seed")], { sender: B, stream: SB });
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects });
  expect(root.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(["ack", root.storeKey, A])))
    .toBe(canonical({ version: 1, value: receipt }));
});

it("replicates an exact seed without an upgraded store binding", async () => {
  const root = receiver();
  const expected = owner(root.storeKey as `worktree:${string}:${string}`, "seed-owner");
  pinWaiting(root, expected);
  const key = JSON.stringify(["store"]);
  const store = JSON.parse(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string);
  delete store.binding;
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(store), key);
  const input = await batch(root, [expected], { sender: B, stream: SB });
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  expect(applyBatch(root.db, input, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects }).through).toBe(1);
  expect(root.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
  expect(() => acknowledgeStore(root.db, [], readScopedStoreIdentity(root.db))).toThrow(/binding/i);
});

it("preserves ordinary imports into a genuinely fresh store without a binding", async () => {
  const root = receiver(), receiverIdentity = readScopedStoreIdentity(root.db);
  const proof = { version: 1, kind: "fresh", scope: "worktree", instance: receiverIdentity.instance,
    machine: A, key: root.storeKey, stream: receiverIdentity.store.stream };
  root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run(JSON.stringify(["store"]), canonical(proof));
  const home = { sessionId: "held", machineId: B, epoch: 1, moveId: null, updatedAt: 1 };
  const incoming = await batch(root, [owner(root.storeKey as `worktree:${string}:${string}`, "new-owner")], { sender: B, stream: SB });
  expect(applyBatch(root.db, incoming, { hubMachine: A, now: NOW, sessionHome: () => home, effects: effects().effects }).through).toBe(1);
  expect(root.db.prepare("SELECT session_id FROM ledger_owners").all()).toEqual([{ session_id: "held" }]);
});

it("retains the exact unauthorized slot while importing the following healthy session", async () => {
  const root = receiver();
  const held = skippedStatus();
  const incoming = await batch(root, [held, healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  expect(applyBatch(root.db, incoming, options).through).toBe(2);
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
  expect(root.db.prepare("SELECT roam_key FROM status_reports").all()).toEqual([]);
  const gap = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["gap", B, SB, 1])) as string | undefined;
  const digest = createHash("sha256").update(canonical(held)).digest("hex");
  expect(gap && JSON.parse(gap)).toEqual({ version: 1, sender: B, stream: SB, seq: 1,
    id: "held-status", digest, root: "held", reason: "unauthorized" });
  expect(applyBatch(root.db, incoming, options).applyMs).toBeNull();
  expect(root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["gap", B, SB, 1]))).toBe(gap);
});

it("rejects receipt replay if the retained gap no longer matches the original row", async () => {
  const root = receiver();
  const incoming = await batch(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  applyBatch(root.db, incoming, options);
  expect(applyBatch(root.db, incoming, options).applyMs).toBeNull();
  const key = JSON.stringify(["gap", B, SB, 1]);
  const proof = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  const corrupt = { ...JSON.parse(proof), digest: "0".repeat(64) };
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(corrupt), key);
  expect(() => applyBatch(root.db, incoming, options)).toThrow(/gap/i);
});

it("keeps a skipped slot through a committed bulk window and checks it on receipt replay", async () => {
  const root = receiver();
  const incoming = artifact(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects, maxRows: 1 };
  let windows = 0;
  await expect(applyBulkBatch(root.db, incoming, incoming, { ...options, beforeApply() {
    if (++windows === 2) throw new Error("interrupted after first window");
  } })).rejects.toThrow(/interrupted/);
  const key = JSON.stringify(["gap", B, SB, 1]);
  const proof = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  expect(JSON.parse(proof)).toMatchObject({ id: "held-status", seq: 1, root: "held" });
  expect(root.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  expect((await applyBulkBatch(root.db, incoming, incoming, options)).through).toBe(2);
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
  expect((await applyBulkBatch(root.db, incoming, incoming, options)).applyMs).toBeNull();
  const corrupt = { ...JSON.parse(proof), digest: "0".repeat(64) };
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(corrupt), key);
  await expect(applyBulkBatch(root.db, incoming, incoming, options)).rejects.toThrow(/gap/i);
});

it("records an unproved relayed ordinary row but replays an exact proved relay without a gap", async () => {
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  const unproved = receiver();
  const relay = session(clock(1000, 0, A, SA), "original-session");
  const input = await batch(unproved, [relay], { sender: B, stream: SB });
  expect(applyBatch(unproved.db, input, options).through).toBe(1);
  expect(unproved.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  const evidence = unproved.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["gap", B, SB, 1])) as string;
  expect(evidence && JSON.parse(evidence)).toMatchObject({ id: "original-session", root: "session-1", reason: "relayed" });

  const proved = receiver();
  const direct = await batch(proved, [relay], { sender: A, stream: SA });
  applyBatch(proved.db, direct, options);
  const returned = await batch(proved, [relay], { sender: B, stream: SB });
  applyBatch(proved.db, returned, options);
  expect(applyBatch(proved.db, returned, options).applyMs).toBeNull();
  expect(proved.db.prepare("SELECT * FROM roam_ledger_upgrade").all()).toEqual([]);
  expect(proved.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
});

it.each(["ordinary", "bulk"] as const)("refuses %s receipt replay if a skipped slot has lost its gap", async mode => {
  const root = receiver();
  const input = artifact(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects, maxRows: 1 };
  if (mode === "ordinary") {
    const incoming = await batch(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
    applyBatch(root.db, incoming, options);
    expect(applyBatch(root.db, incoming, options).applyMs).toBeNull();
    root.db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["gap", B, SB, 1]));
    expect(() => applyBatch(root.db, incoming, options)).toThrow(/gap|evidence/i);
  } else {
    await applyBulkBatch(root.db, input, input, options);
    expect((await applyBulkBatch(root.db, input, input, options)).applyMs).toBeNull();
    root.db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["gap", B, SB, 1]));
    await expect(applyBulkBatch(root.db, input, input, options)).rejects.toThrow(/gap|evidence/i);
  }
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
});

it("does not resume a bulk window after its previously saved gap changes", async () => {
  const root = receiver();
  const incoming = artifact(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects, maxRows: 1 };
  let windows = 0;
  await expect(applyBulkBatch(root.db, incoming, incoming, { ...options, beforeApply() {
    if (++windows === 2) throw new Error("interrupted after first window");
  } })).rejects.toThrow(/interrupted/);
  const key = JSON.stringify(["gap", B, SB, 1]);
  const proof = root.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  root.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonical({ ...JSON.parse(proof), digest: "0".repeat(64) }), key);
  await expect(applyBulkBatch(root.db, incoming, incoming, options)).rejects.toThrow(/gap/i);
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  expect(root.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
});

it("rolls back the healthy row and receipt if the gap cannot be saved", async () => {
  const root = receiver();
  root.db.exec(`CREATE TEMP TRIGGER reject_gap BEFORE INSERT ON main.roam_ledger_upgrade BEGIN SELECT RAISE(ABORT, 'gap write failed'); END`);
  const incoming = await batch(root, [skippedStatus(), healthySession()], { sender: B, stream: SB });
  const options = { hubMachine: A, now: NOW, sessionHome: () => null, effects: effects().effects };
  expect(() => applyBatch(root.db, incoming, options)).toThrow(/gap write failed/);
  expect(root.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  expect(root.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  expect(root.db.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
});
