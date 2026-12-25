import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { seedSession } from "../roam/seed";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { migrate } from "../migrate";
import { copyOpenTodos, upgradeLedgerV15, verifyNativeConversion, verifyRepoDisposition } from "../ledger-v15-upgrade";
import { LEDGER_CORE_SQL } from "../ledger-schema";
import { LEDGER_REVIEW_SQL } from "../ledger-review-schema";
import { LEDGER_SNAPSHOT_SQL } from "../ledger-snapshot-schema";
import { LEDGER_PUBLICATION_SQL } from "../ledger-publication-schema";
import { acknowledgeStore, describeNativeEnrollment, verifySeedHistory } from "../roam/upgrade-readback";
import { readScopedStoreIdentity, scopedFileIdentity, scopedHomeDigest } from "../roam/scoped-prefix";
import type { CheckedFile, HomeCut, HomeProof, RootProof, Selected, Sha } from "../roam/upgrade-contracts";
import type { LegacyInventory } from "../roam/upgrade-input";
import { GENERATED_SESSION_ROW_TRIGGERS, GENERATED_TRIGGERS } from "../roam/generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "../roam/generate";
import { inspectRoamLayoutV15 } from "../roam/ledger-layout";
import type { Scope, StoreKey } from "../roam/types";
import { createReplica } from "./roam-v14-replica";
import { V6, V13 } from "./fixtures/historical-schemas";

import { confirmNativeReadback, installCheckedProof, readAck, readRoot, readUpgrade, saveBinding } from "../roam/upgrade-state";
import { canonicalScopedJson } from "../roam/scoped-prefix";

const machine = "11111111-1111-4111-8111-111111111111";
const first = "a".repeat(32);
const second = "b".repeat(32);

const digest = "0".repeat(64) as Sha;
type SelectedFields = Omit<Selected, "digest">;

// The source digest is SHA-256 of these selected fields in canonical key order.
function selected(fields: SelectedFields): Selected {
  const { created, id, instance, seq, session, text, updated, uuid } = fields;
  const bytes = JSON.stringify({ created, id, instance, seq, session, text, updated, uuid });
  return { ...fields, digest: createHash("sha256").update(bytes).digest("hex") as Sha };
}

function selectedFixture() {
  const replica = createReplica("worktree", machine);
  const { db, storeKey } = replica;
  db.exec(`${LEDGER_CORE_SQL};${LEDGER_REVIEW_SQL};${LEDGER_SNAPSHOT_SQL};${LEDGER_PUBLICATION_SQL}`);
  const instance = scopedFileIdentity(db.raw.name).instance;
  const input = digest;
  const home = { machine, key: storeKey, instance, stream: "stream", through: 0, digest };
  const origin = { project: storeKey, input, home, epoch: 1, history: { count: 1, sha256: digest } };
  return { ...replica, instance, origin };
}

it("converts selected home rows and leaves a waiting replica without an owner", () => {
  const { db, instance, origin, storeKey } = selectedFixture();
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at) VALUES
    ('parent',NULL,1),('worker','parent',2),('replica',NULL,3);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at,updated_at) VALUES
    (1,'parent',9,'${first}','Fix café',1000,2000),
    (2,'worker',1,'${second}','Fix   café',3000,NULL),
    (3,'replica',1,'${"c".repeat(32)}','Replica only',4000,NULL);
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active'),('replica',1,'retired')`);
  const rows = [
    selected({ instance, id: 2, session: "worker", uuid: second, seq: 1, text: "Fix   café", created: 3000, updated: null }),
    selected({ instance, id: 1, session: "parent", uuid: first, seq: 9, text: "Fix café", created: 1000, updated: 2000 }),
  ];
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows },
    { ...origin, root: "replica", kind: "waiting" }];
  db.raw.transaction(() => {
    copyOpenTodos(db, roots);
  }).immediate();
  const op1 = JSON.stringify(["todo", "parent", first]);
  const op2 = JSON.stringify(["todo", "worker", second]);
  expect(db.prepare("SELECT project,session_id,revision,next_number FROM ledger_owners").all())
    .toEqual([{ project: storeKey, session_id: "parent", revision: 2, next_number: 3 }]);
  expect(db.prepare(`SELECT id,session_id,display_number,goal,normalized_goal,next,revision,owner_revision,created_at,updated_at
    FROM ledger_work ORDER BY display_number`).all()).toEqual([
    { id: `work:${op1}`, session_id: "parent", display_number: 1, goal: "Fix café", normalized_goal: "Fix café", next: "Fix café",
      revision: 1, owner_revision: 1, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:02.000Z" },
    { id: `work:${op2}`, session_id: "parent", display_number: 2, goal: `Fix   café (${second})`, normalized_goal: `Fix café (${second})`, next: "Fix   café",
      revision: 1, owner_revision: 2, created_at: "1970-01-01T00:00:03.000Z", updated_at: "1970-01-01T00:00:03.000Z" },
  ]);
  expect(db.prepare("SELECT id,source_event_id,owner_revision FROM ledger_events ORDER BY owner_revision").all()).toEqual([
    { id: `event:${op1}`, source_event_id: `parent:${op1}`, owner_revision: 1 },
    { id: `event:${op2}`, source_event_id: `parent:${op2}`, owner_revision: 2 },
  ]);
  expect(db.prepare("SELECT operation_id,receipt_json FROM ledger_operations ORDER BY operation_id").all()).toEqual([
    { operation_id: op1, receipt_json: JSON.stringify({ id: `work:${op1}`, displayNumber: 1, revision: 1, ownerRevision: 1 }) },
    { operation_id: op2, receipt_json: JSON.stringify({ id: `work:${op2}`, displayNumber: 2, revision: 1, ownerRevision: 2 }) },
  ]);
  const command = { op: "add", operationId: op1, goal: "Fix café",
    doneWhen: "Verify the outcome described in the goal.", next: "Fix café" };
  expect(db.prepare("SELECT change_json FROM ledger_events WHERE id=?").pluck().get(`event:${op1}`))
    .toBe(JSON.stringify({ command }));
  const canonicalCommand = JSON.stringify({ doneWhen: command.doneWhen, goal: command.goal, next: command.next,
    op: command.op, operationId: command.operationId });
  expect(db.prepare("SELECT digest FROM ledger_operations WHERE operation_id=?").pluck().get(op1))
    .toBe(createHash("sha256").update(canonicalCommand).digest("hex"));
});

it("sorts distinct Unicode session IDs in SQLite binary order", () => {
  const { db, origin } = selectedFixture();
  const rows = [
    selected({ instance: "f".repeat(64), id: 1, session: "worker𐀀", uuid: first, seq: 1, text: "Astral", created: 1, updated: null }),
    selected({ instance: "f".repeat(64), id: 2, session: "worker", uuid: second, seq: 1, text: "Private", created: 2, updated: null }),
  ];
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows }];
  let failure: unknown;
  try { db.raw.transaction(() => copyOpenTodos(db, roots)).immediate(); } catch (error) { failure = error; }
  expect(failure).toBeUndefined();
  expect(db.prepare("SELECT display_number,goal FROM ledger_work ORDER BY display_number").all()).toEqual([
    { display_number: 1, goal: "Private" }, { display_number: 2, goal: "Astral" },
  ]);
});

it("coalesces exact worktree and repo originals into one work item", () => {
  const { db, instance, origin } = selectedFixture();
  db.exec(`INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'parent',1,'${first}','Same',1)`);
  const local = selected({ instance, id: 1, session: "parent", uuid: first, seq: 1, text: "Same", created: 1, updated: null });
  const routed = selected({ instance: "f".repeat(64), id: 41, session: "parent", uuid: first, seq: 1,
    text: "Same", created: 1, updated: null });
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [local, routed] }];
  db.raw.transaction(() => copyOpenTodos(db, roots)).immediate();
  expect(db.prepare("SELECT revision,next_number FROM ledger_owners").all()).toEqual([{ revision: 1, next_number: 2 }]);
  expect(db.prepare("SELECT goal,display_number FROM ledger_work").all()).toEqual([{ goal: "Same", display_number: 1 }]);
  expect(db.prepare("SELECT phase FROM ledger_events").all()).toEqual([{ phase: "add" }]);
  expect(db.prepare("SELECT operation_id FROM ledger_operations").pluck().all()).toEqual([JSON.stringify(["todo", "parent", first])]);
});

it("holds conflicting originals with the same todo identity instead of coalescing them", () => {
  const { db, instance, origin } = selectedFixture();
  db.exec(`INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'parent',1,'${first}','Local',1)`);
  const local = selected({ instance, id: 1, session: "parent", uuid: first, seq: 1, text: "Local", created: 1, updated: null });
  const routed = selected({ instance: "f".repeat(64), id: 41, session: "parent", uuid: first, seq: 1,
    text: "Different original", created: 1, updated: null });
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [local, routed] }];
  expect(() => db.raw.transaction(() => copyOpenTodos(db, roots)).immediate()).toThrow();
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  expect(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Local"]);
});

it("allows waiting and routed originals when the local todo table is absent", () => {
  const { db, origin, storeKey } = selectedFixture();
  db.exec("DROP TABLE todos_fts; DROP TABLE todos");
  const routed = selected({ instance: "f".repeat(64), id: 41, session: "worker", uuid: second,
    seq: 1, text: "Routed", created: 1, updated: null });
  const roots: HomeCut[] = [{ ...origin, root: "replica", kind: "waiting" },
    { ...origin, root: "parent", kind: "home", rows: [routed] }];
  db.raw.transaction(() => copyOpenTodos(db, roots)).immediate();
  expect(db.prepare("SELECT project,session_id,goal FROM ledger_work").all()).toEqual([
    { project: storeKey, session_id: "parent", goal: "Routed" },
  ]);
  expect(db.prepare("SELECT session_id FROM ledger_owners").pluck().all()).toEqual(["parent"]);
});

it("refuses a locally substituted selected UUID before inserting work", () => {
  const { db, instance, origin } = selectedFixture();
  db.exec(`INSERT INTO sessions(id,started_at) VALUES ('parent',1);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'parent',1,'${first}','Original',1)`);
  const row = selected({ instance, id: 1, session: "parent", uuid: second, seq: 1, text: "Original", created: 1, updated: null });
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [row] }];
  expect(() => db.raw.transaction(() => {
    copyOpenTodos(db, roots);
  }).immediate()).toThrow();
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
});

it("rejects a routed row whose original update timestamp field is missing", () => {
  const { db, origin } = selectedFixture();
  const fields = { created: 1, id: 41, instance: "f".repeat(64), seq: 1, session: "worker", text: "Routed", uuid: second };
  const incomplete = { ...fields, digest: createHash("sha256").update(JSON.stringify(fields)).digest("hex") } as unknown as Selected;
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [incomplete] }];
  expect(() => db.raw.transaction(() => copyOpenTodos(db, roots)).immediate()).toThrow();
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
});

it.each(["exact", "changed"] as const)("checks a %s routed repo row without opening its source", variant => {
  const { db, origin, storeKey } = selectedFixture();
  const row = selected({ instance: "f".repeat(64), id: 41, session: "worker", uuid: second,
    seq: 3, text: "Routed", created: 10, updated: null });
  const source = variant === "changed" ? { ...row, text: "Substituted" } : row;
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [source] }];
  const run = () => db.raw.transaction(() => {
    copyOpenTodos(db, roots);
  }).immediate();
  if (variant === "changed") {
    expect(run).toThrow();
    expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  } else {
    run();
    expect(db.prepare("SELECT project,session_id,display_number,goal FROM ledger_work").all()).toEqual([
      { project: storeKey, session_id: "parent", display_number: 1, goal: "Routed" },
    ]);
  }
});

function checkedHomeMigration() {
  const replica = createReplica("worktree", machine);
  const { db, root, storeKey } = replica;
  db.exec(`INSERT INTO sessions(id,started_at) VALUES ('parent',1),('replica',1);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'parent',1,'${first}','Keep',1);
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active'),('replica',1,'retired');
    UPDATE roam_meta SET capture_enabled=1;
    CREATE TABLE roam_ledger_upgrade(k TEXT PRIMARY KEY,proof TEXT NOT NULL) WITHOUT ROWID`);
  const identity = scopedFileIdentity(db.raw.name);
  const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const row = selected({ instance: identity.instance, id: 1, session: "parent", uuid: first,
    seq: 1, text: "Keep", created: 1, updated: null });
  const origin = { project: storeKey, input: digest, home: { machine, key: storeKey, instance: identity.instance,
    stream, through: 0, digest }, epoch: 1, history: { count: 1, sha256: digest } };
  const roots: HomeCut[] = [{ ...origin, root: "parent", kind: "home", rows: [row] },
    { ...origin, root: "replica", kind: "waiting" }];
  const inventory: LegacyInventory = { version: 14, scope: "worktree", file: { ...identity, sha256: digest },
    machine, stream, storeKey, nativeProject: null, head: 0, digest, schema: [], tables: {} };
  const upgrade: CheckedFile = { inventory, globalRoot: root, release: digest, manifest: digest, machine,
    generation: digest, roots, dispositions: [], homes: [], plan: null };
  return { ...replica, upgrade };
}

function checkedNativeMigration(empty: boolean) {
  const fixture = checkedHomeMigration();
  const { db, root, upgrade } = fixture;
  db.exec(`DELETE FROM roam_sessions; UPDATE roam_meta SET store_key=NULL,capture_enabled=0;
    ${empty ? "UPDATE todos SET done=1 WHERE id=1;" : ""}`);
  const prior = upgrade.roots[0];
  if (prior.kind !== "home") throw new Error("Expected a selected source");
  const native: HomeCut = { kind: "native", project: root, root: "parent", input: digest, rows: empty ? [] : prior.rows };
  const checked: CheckedFile = { ...upgrade, inventory: { ...upgrade.inventory, storeKey: null, nativeProject: root }, roots: [native] };
  return { ...fixture, upgrade: checked };
}

it.each([false, true])("commits and reads back a native result, empty: %s", empty => {
  const { db, root, upgrade } = checkedNativeMigration(empty);
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const proof = readRoot(db, root, "parent");
  expect(proof.kind).toBe("native");
  if (proof.kind !== "native") throw new Error("Expected a native proof");
  expect(proof.owner).toEqual({ project: root, root: "parent", input: digest });
  expect(proof.enrollment).toBeNull();
  expect(proof.rows).toMatch(/^[a-f0-9]{64}$/);
  expect(proof.mapping).toHaveLength(empty ? 0 : 1);
  expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(empty ? [] : ["Keep"]);
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_sessions").all()).toEqual([]);
  expect(db.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: null, capture_enabled: 0 });
  if (empty) expect(proof.rows).toBe(createHash("sha256").update("[]").digest("hex"));
  expect(() => verifyNativeConversion(db, proof)).not.toThrow();
  if (!empty) {
    db.exec("UPDATE ledger_work SET goal='Changed' WHERE display_number=1");
    expect(() => verifyNativeConversion(db, proof)).toThrow(/readback|digest/i);
  }
});

it.each([true, false])("seeds a converted native root across real first-enrollment pages and reopens, intact: %s", intact => {
  const { db, root, storeKey, upgrade } = checkedNativeMigration(false);
  db.prepare("UPDATE sessions SET origin_machine=? WHERE id='parent'").run(machine);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,ended_at,origin_machine) VALUES ('old','parent','worker','done',1,?)").run(machine);
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    installCheckedProof(db, upgrade, digest);
    saveBinding(db, { hub: machine, generation: digest });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const original = readRoot(db, root, "parent"), store = readUpgrade(db);
  if (original.kind !== "native") throw new Error("Expected a native proof");
  verifyNativeConversion(db, original);
  confirmNativeReadback(db);
  const file = db.raw.name;
  db.close();
  let current = openDb(file, { fileMustExist: true });
  try {
    let complete = false;
    let pages = 0;
    for (; pages < 8 && !complete; pages++) {
      const result = seedSession(current, "parent", 1, storeKey, 1);
      complete = result.complete;
      if (!complete) expect(() => readRoot(current, storeKey, "parent")).toThrow();
      current.close();
      current = openDb(file, { fileMustExist: true });
    }
    expect(complete).toBe(true);
    expect(pages).toBeGreaterThan(1);
    expect(current.prepare("SELECT project,session_id,goal FROM ledger_work").all())
      .toEqual([{ project: storeKey, session_id: "parent", goal: "Keep" }]);
    expect(current.prepare("SELECT entity,writer_session,writer_epoch FROM roam_changes WHERE entity LIKE 'ledger_%' ORDER BY seq").all())
      .toEqual(["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"].map(entity =>
        ({ entity, writer_session: "parent", writer_epoch: 1 })));
    const ids = current.prepare("SELECT change_id FROM roam_changes WHERE entity LIKE 'ledger_%' ORDER BY seq").pluck().all();
    expect(new Set(ids).size).toBe(4);
    expect(current.prepare("SELECT count(*) FROM roam_versions WHERE entity LIKE 'ledger_%'").pluck().get()).toBe(4);
    const after = readRoot(current, root, "parent");
    if (after.kind !== "native") throw new Error("Original native proof missing");
    expect(after).toEqual(original);
    expect(readUpgrade(current)).toEqual(store);
    expect(after.mapping).toEqual(original.mapping);
    const enrollment = current.raw.transaction(() => describeNativeEnrollment(current, root, "parent")).immediate();
    expect(enrollment).toMatchObject({ after: 2, through: 6, ids, count: 1, project: storeKey, root: "parent", epoch: 1,
      history: scopedHomeDigest([]), home: { machine, key: storeKey, instance: upgrade.inventory.file.instance,
        stream: upgrade.inventory.stream, through: 2 } });
    expect(enrollment.rows).not.toBe(original.rows);
    const key = JSON.stringify(["root", storeKey, "parent"]);
    expect(readRoot(current, storeKey, "parent")).toEqual({ ...original, enrollment });
    expect(readAck(current, storeKey, machine)?.entries).toEqual([
      { kind: "verified", root: "parent", result: enrollment.result, rows: enrollment.rows },
    ]);
    expect(() => verifySeedHistory(current, enrollment)).not.toThrow();
    if (!intact) current.prepare("DELETE FROM roam_versions WHERE entity='ledger_work'").run();
    const ack = acknowledgeStore(current, [enrollment], readScopedStoreIdentity(current));
    expect(ack.entries[0].kind).toBe(intact ? "verified" : "held");
    const link = JSON.parse(current.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string);
    current.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...link,
      native: "9".repeat(64) }), key);
    expect(() => verifySeedHistory(current, enrollment)).toThrow(/authority/i);
  } finally { current.close(); }
});

it("enrolls a native session that keeps working between the pages", () => {
  const { db, root, storeKey, upgrade } = checkedNativeMigration(false);
  db.prepare("UPDATE sessions SET origin_machine=? WHERE id='parent'").run(machine);
  const run = db.prepare("INSERT INTO runs(id,session_id,agent,status,ended_at,origin_machine) VALUES (?,'parent','worker','done',1,?)");
  run.run("old-1", machine); run.run("old-2", machine);
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    installCheckedProof(db, upgrade, digest);
    saveBinding(db, { hub: machine, generation: digest });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const original = readRoot(db, root, "parent");
  if (original.kind !== "native") throw new Error("Expected a native proof");
  verifyNativeConversion(db, original); confirmNativeReadback(db);
  expect(seedSession(db, "parent", 1, storeKey, 1).complete).toBe(false);
  // Captured edits land between the pages, before the first Ledger page.
  db.prepare("UPDATE ledger_work SET next='Changed meanwhile' WHERE session_id='parent'").run();
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity='ledger_work'").pluck().get()).toBe(1);
  let result = seedSession(db, "parent", 1, storeKey, 1);
  for (let page = 0; page < 8 && !result.complete; page++) {
    run.run(`live-${page}`, machine);
    result = seedSession(db, "parent", 1, storeKey, 65536);
  }
  expect(result.complete).toBe(true);
  const enrolled = readRoot(db, storeKey, "parent");
  if (enrolled.kind !== "native" || !enrolled.enrollment) throw new Error("Expected an enrollment");
  expect(enrolled.enrollment.through - enrolled.enrollment.after).toBe(enrolled.enrollment.ids.length);
  expect(readAck(db, storeKey, machine)?.entries[0]).toMatchObject({ kind: "verified", root: "parent" });
  expect(() => verifySeedHistory(db, enrolled.enrollment!)).not.toThrow();
  const changes = db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
  expect(seedSession(db, "parent", 1, storeKey, 65536).complete).toBe(true);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(changes);
});

it("binds explicit native zero to the completed ordinary seed without fabricating Ledger slots", () => {
  const { db, root, storeKey, upgrade } = checkedNativeMigration(true);
  db.prepare("UPDATE sessions SET origin_machine=? WHERE id='parent'").run(machine);
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    installCheckedProof(db, upgrade, digest);
    saveBinding(db, { hub: machine, generation: digest });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const original = readRoot(db, root, "parent");
  if (original.kind !== "native") throw new Error("Expected a native proof");
  verifyNativeConversion(db, original);
  confirmNativeReadback(db);
  const seeded = seedSession(db, "parent", 1, storeKey, 65536);
  expect(seeded.complete).toBe(true);
  const enrollment = db.raw.transaction(() => describeNativeEnrollment(db, root, "parent")).immediate();
  expect(enrollment).toMatchObject({ count: 0, after: seeded.through, through: seeded.through, ids: [], envelopes: [],
    rows: createHash("sha256").update("[]").digest("hex") });
  expect(readRoot(db, storeKey, "parent")).toEqual({ ...original, enrollment });
  expect(readAck(db, storeKey, machine)?.entries[0]).toMatchObject({ kind: "verified", root: "parent" });
  expect(acknowledgeStore(db, [enrollment], readScopedStoreIdentity(db)).entries).toEqual([
    { kind: "verified", root: "parent", result: enrollment.result, rows: enrollment.rows },
  ]);
});

it("keeps a repo through a crash until the committed native mapping is read back", () => {
  const repo = repoEvidence();
  const native = checkedNativeMigration(true);
  const repoInventory = repo.inventory();
  const routed = selected({ instance: repoInventory.file.instance, id: 7, session: "parent", uuid: first,
    seq: 1, text: "Repo original", created: 10, updated: null });
  const rootCut = native.upgrade.roots[0];
  if (rootCut.kind !== "native") throw new Error("Expected a native root");
  const homeUpgrade: CheckedFile = { ...native.upgrade, roots: [{ ...rootCut, rows: [routed] }] };
  native.db.raw.transaction(() => {
    upgradeLedgerV15(native.db, "worktree", { from: "v14", upgrade: homeUpgrade });
    native.db.raw.pragma("user_version = 15");
  }).immediate();
  const homePath = native.db.raw.name;
  const repoPath = repo.db.raw.name;
  const repoUpgrade: CheckedFile = { inventory: repoInventory, globalRoot: repo.root, release: digest, manifest: digest,
    machine, generation: digest, roots: [], dispositions: [], homes: [], plan: null };
  const before = repo.db.prepare("SELECT * FROM todos ORDER BY id").all();
  expect(() => repo.db.raw.transaction(() => upgradeLedgerV15(repo.db, "repo", { from: "v14", upgrade: repoUpgrade }))
    .immediate()).toThrow(/mapping/i);
  expect(repo.db.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before);
  expect(repo.db.pragma("user_version")).toBe(14);
  native.db.close();
  repo.db.close();
  const reopenedHome = openDb(homePath, { fileMustExist: true });
  const reopenedRepo = openDb(repoPath, { fileMustExist: true });
  try {
    const proof = readRoot(reopenedHome, native.root, "parent");
    if (proof.kind !== "native") throw new Error("Expected a native proof");
    verifyNativeConversion(reopenedHome, proof);
    expect(proof.mapping).toHaveLength(1);
    const committed: HomeProof = { kind: "native", manifest: digest, readback: proof.rows,
      instance: scopedFileIdentity(homePath).instance, root: proof };
    reopenedRepo.raw.transaction(() => {
      upgradeLedgerV15(reopenedRepo, "repo", { from: "v14", upgrade: { ...repoUpgrade, homes: [committed] } });
      reopenedRepo.raw.pragma("user_version = 15");
    }).immediate();
    expect(reopenedRepo.prepare("SELECT name FROM sqlite_master WHERE name='todos'").get()).toBeUndefined();
    expect(reopenedRepo.pragma("user_version")).toBe(15);
    expect(reopenedHome.prepare("SELECT goal,display_number FROM ledger_work").all()).toEqual([
      { goal: "Repo original", display_number: 1 },
    ]);
  } finally { reopenedHome.close(); reopenedRepo.close(); }
});

it("does not infer native authority from an empty peer list after a prior membership", () => {
  const { db, upgrade } = checkedNativeMigration(false);
  db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('old',1,'retired')");
  const before = db.prepare("SELECT * FROM todos").all();
  expect(() => db.raw.transaction(() => upgradeLedgerV15(db, "worktree", { from: "v14", upgrade })).immediate()).toThrow();
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT * FROM todos").all()).toEqual(before);
});

it("commits the selected home, seed and waiting proof with the v15 layout", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    db.raw.pragma("user_version = 15");
  }).immediate();
  expect(db.pragma("user_version")).toBe(15);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='todos'").get()).toBeUndefined();
  expect(db.prepare("SELECT goal,display_number FROM ledger_work").all()).toEqual([{ goal: "Keep", display_number: 1 }]);
  expect(db.prepare("SELECT entity,writer_session,writer_epoch FROM roam_changes ORDER BY seq").all()).toEqual(
    ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"]
      .map(entity => ({ entity, writer_session: "parent", writer_epoch: 1 })));
  const home = readRoot(db, storeKey, "parent");
  const waiting = readRoot(db, storeKey, "replica");
  expect(home.kind).toBe("home");
  if (home.kind !== "home") throw new Error("Expected a home proof");
  expect(home.value).toMatchObject({ root: "parent", after: 0, through: 4, count: 1 });
  expect(home.value.envelopes).not.toContain(digest);
  expect(home.value.result).not.toBe(digest);
  expect(home.value.ids).toEqual(db.prepare("SELECT change_id FROM roam_changes ORDER BY seq").pluck().all());
  const cut = upgrade.roots[0];
  if (cut.kind !== "home") throw new Error("Expected a selected home");
  expect(home.mapping).toEqual([{ instance: cut.rows[0].instance, id: 1, session: "parent", uuid: first,
    digest: cut.rows[0].digest, workId: `work:${JSON.stringify(["todo", "parent", first])}`, number: 1 }]);
  expect(waiting).toMatchObject({ kind: "waiting", origin: { root: "replica" }, expected: null });
});

it("commits ordered home ranges without seeding a populated waiting sibling", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.exec(`UPDATE roam_meta SET capture_enabled=0, importing=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('zulu',2,'active');
    INSERT INTO sessions(id,started_at) VALUES ('zulu',1);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES
      (2,'zulu',1,'${second}','Second home',2),(3,'replica',1,'${"c".repeat(32)}','Wait',3);
    UPDATE roam_meta SET capture_enabled=1, importing=0;`);
  const row = selected({ instance: upgrade.inventory.file.instance, id: 2, session: "zulu", uuid: second,
    seq: 1, text: "Second home", created: 2, updated: null });
  const firstHome = upgrade.roots[0];
  if (firstHome.kind !== "home") throw new Error("Expected a home cut");
  const secondHome: HomeCut = { ...firstHome, root: "zulu", epoch: 2, rows: [row] };
  const waiting = upgrade.roots[1];
  if (waiting.kind !== "waiting") throw new Error("Expected a waiting cut");
  const checked: CheckedFile = { ...upgrade, roots: [secondHome, waiting, upgrade.roots[0]] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: checked });
    db.raw.pragma("user_version = 15");
  }).immediate();
  expect(db.prepare("SELECT session_id,goal FROM ledger_work ORDER BY session_id").all()).toEqual([
    { session_id: "parent", goal: "Keep" }, { session_id: "zulu", goal: "Second home" },
  ]);
  expect(db.prepare("SELECT writer_session FROM roam_changes ORDER BY seq").pluck().all()).toEqual([
    "parent", "parent", "parent", "parent", "zulu", "zulu", "zulu", "zulu",
  ]);
  const proof = (root: string) => readRoot(db, storeKey, root);
  for (const [root, after, through] of [["parent", 0, 4], ["zulu", 4, 8]] as const) {
    const ids = db.prepare("SELECT change_id FROM roam_changes WHERE seq>? AND seq<=? ORDER BY seq").pluck().all(after, through);
    expect(proof(root)).toMatchObject({ kind: "home", value: { after, through, ids } });
  }
  expect(proof("replica")).toMatchObject({ kind: "waiting" });
  expect(db.prepare("SELECT 1 FROM ledger_owners WHERE session_id='replica'").get()).toBeUndefined();
});

it("converts a local home while leaving populated replica work waiting", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (2,'replica',1,'${second}','Replica',2);
    UPDATE roam_meta SET importing=0`);
  expect(db.prepare("SELECT session_id,text FROM todos ORDER BY id").all()).toEqual([
    { session_id: "parent", text: "Keep" }, { session_id: "replica", text: "Replica" },
  ]);
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    db.raw.pragma("user_version = 15");
  }).immediate();
  expect(db.prepare("SELECT session_id,goal FROM ledger_work").all()).toEqual([{ session_id: "parent", goal: "Keep" }]);
  expect(db.prepare("SELECT session_id FROM ledger_owners").pluck().all()).toEqual(["parent"]);
  expect(db.prepare("SELECT writer_session FROM roam_changes ORDER BY seq").pluck().all())
    .toEqual(["parent", "parent", "parent", "parent"]);
  const waiting = readRoot(db, storeKey, "replica");
  expect(waiting).toMatchObject({ kind: "waiting", expected: null, origin: { root: "replica" } });
});

it("retains both source mappings for a coalesced checked home", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  const original = upgrade.roots[0];
  if (original.kind !== "home") throw new Error("Expected a selected home");
  const source = original.rows[0];
  const alias = selected({ instance: "f".repeat(64), id: 41, session: source.session, uuid: source.uuid,
    seq: source.seq, text: source.text, created: source.created, updated: source.updated });
  const withAlias: CheckedFile = { ...upgrade, roots: [{ ...original, rows: [source, alias] }, upgrade.roots[1]] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: withAlias });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const proof = readRoot(db, storeKey, "parent");
  if (proof.kind !== "home") throw new Error("Expected a home proof");
  expect(proof.mapping).toHaveLength(2);
  expect(proof.mapping).toEqual(expect.arrayContaining([source, alias].map(row => ({
    instance: row.instance, id: row.id, session: row.session, uuid: row.uuid, digest: row.digest,
    workId: `work:${JSON.stringify(["todo", "parent", first])}`, number: 1,
  }))));
  expect(db.prepare("SELECT display_number,goal FROM ledger_work").all()).toEqual([{ display_number: 1, goal: "Keep" }]);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(4);
});

it("seeds multiple homes in stable root order regardless of input order", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO sessions(id,started_at) VALUES ('zeta',1);
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('zeta',1,'active');
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (2,'zeta',1,'${second}','Later root',2);
    UPDATE roam_meta SET importing=0`);
  const parent = upgrade.roots[0];
  if (parent.kind !== "home") throw new Error("Expected a selected home");
  const zeta = selected({ instance: upgrade.inventory.file.instance, id: 2, session: "zeta", uuid: second,
    seq: 1, text: "Later root", created: 2, updated: null });
  const checked: CheckedFile = { ...upgrade, roots: [{ ...parent, root: "zeta", rows: [zeta] }, parent, upgrade.roots[1]] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: checked });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const parentProof = readRoot(db, storeKey, "parent");
  const zetaProof = readRoot(db, storeKey, "zeta");
  expect(parentProof.kind).toBe("home");
  expect(zetaProof.kind).toBe("home");
  if (parentProof.kind !== "home" || zetaProof.kind !== "home") throw new Error("Expected home proofs");
  expect([parentProof.value.after, parentProof.value.through, zetaProof.value.after, zetaProof.value.through])
    .toEqual([0, 4, 4, 8]);
  expect(db.prepare("SELECT writer_session FROM roam_changes ORDER BY seq").pluck().all()).toEqual([
    "parent", "parent", "parent", "parent", "zeta", "zeta", "zeta", "zeta",
  ]);
});

it.each(["new change", "stale home cut"] as const)("refuses a %s before dropping legacy rows", problem => {
  const { db, upgrade } = checkedHomeMigration();
  if (problem === "new change") {
    db.exec(`INSERT INTO sessions(id,started_at) VALUES ('other',1);
      INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('other',1,'active');
      INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (9,'other',1,'${second}','New work',2)`);
  } else {
    const home = upgrade.roots[0];
    if (home.kind !== "home") throw new Error("Expected a selected home");
    home.home.through = 1;
  }
  const before = db.prepare("SELECT id,text FROM todos ORDER BY id").all();
  expect(() => db.raw.transaction(() => upgradeLedgerV15(db, "worktree", { from: "v14", upgrade })).immediate()).toThrow();
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT id,text FROM todos ORDER BY id").all()).toEqual(before);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='ledger_work'").get()).toBeUndefined();
});

it("keeps a checked source intact if its retired todo trigger layout has drifted", () => {
  const { db, upgrade } = checkedHomeMigration();
  db.exec("CREATE TRIGGER extra_todo AFTER INSERT ON todos BEGIN SELECT 1; END");
  const before = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  expect(() => db.raw.transaction(() => upgradeLedgerV15(db, "worktree", { from: "v14", upgrade })).immediate()).toThrow(/drift/i);
  expect(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(before);
  expect(db.prepare("SELECT id,text FROM todos").all()).toEqual([{ id: 1, text: "Keep" }]);
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
});

it("anchors an empty sibling to the original cut after another home seeded work", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO sessions(id,started_at) VALUES ('zeta',1);
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('zeta',1,'active');
    UPDATE roam_meta SET importing=0`);
  const parent = upgrade.roots[0];
  if (parent.kind !== "home") throw new Error("Expected a selected home");
  const checked: CheckedFile = { ...upgrade, roots: [...upgrade.roots, { ...parent, root: "zeta", rows: [] }] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: checked });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const proof = readRoot(db, storeKey, "zeta");
  expect(proof).toMatchObject({ kind: "home", mapping: [], value: { count: 0, after: 0, through: 0, ids: [],
    rows: createHash("sha256").update("[]").digest("hex") } });
  expect(db.prepare("SELECT writer_session FROM roam_changes ORDER BY seq").pluck().all()).toEqual(Array(4).fill("parent"));
});

it("stores an explicit zero home result without creating an owner", () => {
  const { db, storeKey, upgrade } = checkedHomeMigration();
  db.exec("UPDATE roam_meta SET importing=1; UPDATE todos SET done=1 WHERE id=1; UPDATE roam_meta SET importing=0");
  const home = upgrade.roots[0];
  if (home.kind !== "home") throw new Error("Expected a selected home");
  const empty: CheckedFile = { ...upgrade, roots: [{ ...home, rows: [] }, upgrade.roots[1]] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: empty });
    db.raw.pragma("user_version = 15");
  }).immediate();
  const proof = readRoot(db, storeKey, "parent");
  expect(proof.kind).toBe("home");
  if (proof.kind !== "home") throw new Error("Expected a home proof");
  expect(proof.value).toMatchObject({ root: "parent", after: 0, through: 0, count: 0, ids: [] });
  expect(proof.mapping).toEqual([]);
  expect(db.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
});

it("rolls back layout and proof when the first converted seed insert fails", () => {
  const { db, upgrade } = checkedHomeMigration();
  db.exec(`CREATE TEMP TRIGGER fail_conversion BEFORE INSERT ON main.roam_changes BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM main.sqlite_master WHERE type='trigger' AND name='roam_todos_capture_ai')
      THEN RAISE(ABORT, 'legacy trigger removed early') ELSE RAISE(ABORT, 'seed fault') END;
    END`);
  const beforeSchema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  const beforeTodos = db.prepare("SELECT * FROM todos").all();
  expect(() => db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade });
    db.raw.pragma("user_version = 15");
  }).immediate()).toThrow("seed fault");
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(beforeSchema);
  expect(db.prepare("SELECT * FROM todos").all()).toEqual(beforeTodos);
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_versions").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_ledger_upgrade").all()).toEqual([]);
});

function repoEvidence() {
  const { db, storeKey, ...rest } = createReplica("repo", machine);
  db.exec(`${V6.worktree}; ALTER TABLE todos ADD COLUMN uuid TEXT`);
  db.exec(`INSERT INTO todos(id,session_id,seq,uuid,text,done,created_at,updated_at) VALUES
    (7,'parent',1,'${first}','Repo original',0,10,NULL),
    (8,'parent',2,'${second}','Done',1,20,21)`);
  const identity = scopedFileIdentity(db.raw.name);
  const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const source = selected({ instance: identity.instance, id: 7, session: "parent", uuid: first,
    seq: 1, text: "Repo original", created: 10, updated: null });
  const inventory = (): LegacyInventory => ({
    version: 14, scope: "repo", file: { ...identity, sha256: digest }, machine, stream, storeKey,
    nativeProject: null, head: 0, digest, schema: [], tables: { todos: {
      columns: (db.prepare("PRAGMA table_info(todos)").all() as { name: string }[]).map(column => column.name),
      rows: db.prepare("SELECT * FROM todos ORDER BY id").all() as Record<string, unknown>[],
    } },
  });
  const home: HomeProof = { kind: "native", manifest: digest, readback: digest, instance: "a".repeat(64),
    root: { kind: "native", owner: { project: "/project", root: "parent", input: digest }, rows: digest, enrollment: null,
      mapping: [{ instance: source.instance, id: source.id, session: source.session, uuid: source.uuid, digest: source.digest,
        workId: `work:${JSON.stringify(["todo", source.session, source.uuid])}`, number: 1 }] } };
  return { db, inventory, home, ...rest };
}

it.each([false, true])("rechecks an all done repo with a retired name view: %s", invalidView => {
  const { db, root, inventory } = repoEvidence();
  db.exec("UPDATE todos SET done=1; UPDATE todos SET uuid=NULL");
  if (invalidView) db.exec("CREATE VIEW idx_todos_uuid AS SELECT 1");
  const observed = inventory();
  const upgrade: CheckedFile = { inventory: observed, globalRoot: root, release: digest, manifest: digest,
    machine, generation: digest, roots: [], dispositions: [], homes: [], plan: null };
  const before = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  const original = db.prepare("SELECT * FROM todos ORDER BY id").all();
  const run = () => db.raw.transaction(() => {
    upgradeLedgerV15(db, "repo", { from: "v14", upgrade });
    db.raw.pragma("user_version = 15");
  }).immediate();
  if (invalidView) {
    expect(run).toThrow(/retired todo storage/i);
    expect(db.pragma("user_version")).toBe(14);
    expect(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(before);
    expect(db.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(original);
  } else {
    run();
    expect(db.pragma("user_version")).toBe(15);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
  }
});

it.each(["content", "done", "extra", "deleted"] as const)("keeps a repo whose %s changed after collection", problem => {
  const { db, root, inventory, home } = repoEvidence();
  const frozen = inventory();
  if (problem === "content") db.exec("UPDATE todos SET text='Changed' WHERE id=7");
  if (problem === "done") db.exec("UPDATE todos SET done=1 WHERE id=7");
  if (problem === "extra") db.exec(`INSERT INTO todos(id,session_id,seq,uuid,text,done,created_at) VALUES
    (9,'other',3,'${"c".repeat(32)}','Added',0,30)`);
  if (problem === "deleted") db.exec("DELETE FROM todos WHERE id=8");
  const before = db.prepare("SELECT * FROM todos ORDER BY id").all();
  const checked: CheckedFile = { inventory: frozen, globalRoot: root, release: digest, manifest: digest,
    machine, generation: digest, roots: [], dispositions: [], homes: [home], plan: null };
  expect(() => db.raw.transaction(() => upgradeLedgerV15(db, "repo", { from: "v14", upgrade: checked })).immediate()).toThrow();
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT * FROM todos ORDER BY id").all()).toEqual(before);
});

it("accepts a routed repo original only after matching committed home readback", () => {
  const { db, inventory, home } = repoEvidence();
  expect(() => verifyRepoDisposition(inventory(), [])).toThrow();
  expect(db.prepare("SELECT id,text FROM todos ORDER BY id").all()).toEqual([
    { id: 7, text: "Repo original" }, { id: 8, text: "Done" },
  ]);
  expect(() => verifyRepoDisposition(inventory(), [home])).not.toThrow();
  db.exec("UPDATE todos SET text='Changed original' WHERE id=7");
  expect(() => verifyRepoDisposition(inventory(), [home])).toThrow();
  expect(db.prepare("SELECT text FROM todos WHERE id=7").pluck().get()).toBe("Changed original");
});

it("holds an ownerless open repo row and accepts an all done legacy repo", () => {
  const { db, inventory } = repoEvidence();
  expect(() => verifyRepoDisposition(inventory(), [])).toThrow();
  db.exec("UPDATE todos SET done=1 WHERE id=7; UPDATE todos SET uuid=NULL");
  expect(() => verifyRepoDisposition(inventory(), [])).not.toThrow();
  expect(db.prepare("SELECT count(*) FROM todos").pluck().get()).toBe(2);
});

it("holds conflicting mappings for the same repo original", () => {
  const { inventory, home } = repoEvidence();
  expect(() => verifyRepoDisposition(inventory(), [home, home])).toThrow();
});

it("holds a repo source changed to done after it was mapped", () => {
  const { db, inventory, home } = repoEvidence();
  db.exec("UPDATE todos SET done=1 WHERE id=7");
  expect(() => verifyRepoDisposition(inventory(), [home])).toThrow();
  expect(db.prepare("SELECT count(*) FROM todos").pluck().get()).toBe(2);
});

it("accepts a home mapping that coalesced the same item from another source", () => {
  const { inventory, home } = repoEvidence();
  if (home.kind !== "native") throw new Error("Expected a native home fixture");
  const original = home.root.mapping[0];
  const alias = { ...original, instance: "b".repeat(64), id: 21, digest };
  const coalesced: HomeProof = { ...home, root: { ...home.root, mapping: [original, alias] } };
  expect(() => verifyRepoDisposition(inventory(), [coalesced])).not.toThrow();
});

it.each([0, 6, 13] as const)("holds populated schema %s before touching legacy work", version => {
  const { root } = createReplica("repo", machine);
  const db = openDb(join(root, `old-${version}.db`));
  onTestFinished(() => db.close());
  db.exec(version === 13 ? V13.worktree : V6.worktree);
  db.exec("INSERT INTO todos(id,session_id,seq,text,done,created_at) VALUES (9,'owner',1,'Keep',0,1)");
  db.raw.pragma(`user_version = ${version}`);
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
  const todos = db.prepare("SELECT * FROM todos").all();
  let error: unknown;
  try { startup(db, version === 13 ? "worktree" : "repo", root); } catch (caught) { error = caught; }
  expect.soft(error).toMatchObject({ hold: { code: "migration-required" } });
  expect.soft(db.pragma("user_version")).toBe(version);
  expect.soft(db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(schema);
  expect.soft(db.prepare("SELECT * FROM todos").all()).toEqual(todos);
});

it.each(["fresh", "v14"] as const)("does not retire populated legacy work through %s layout", from => {
  const { db } = createReplica("worktree", machine);
  db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,'parent',1,'Keep',1)").run(first);
  const before = db.prepare("SELECT * FROM todos").all();
  let error: unknown;
  try { upgradeLedgerV15(db, "worktree", { from }); } catch (caught) { error = caught; }
  expect.soft(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "migration-required", needs: expect.stringMatching(/\S/) } });
  expect.soft(JSON.stringify((error as { hold?: unknown } | undefined)?.hold)).not.toContain("Keep");
  expect.soft(String(error)).not.toContain("Keep");
  expect.soft(db.pragma("user_version")).toBe(14);
  const exists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='todos'").get();
  expect.soft(exists).toBe(true);
  if (exists) expect.soft(db.prepare("SELECT * FROM todos").all()).toEqual(before);
  expect.soft(db.prepare("SELECT name FROM sqlite_master WHERE name='ledger_work'").get()).toBeUndefined();
});

it("rejects an omitted layout source before changing a v14 store", () => {
  const { db } = createReplica("worktree", machine);
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
  // JavaScript callers can omit an argument even though TypeScript requires it.
  // @ts-expect-error Testing the runtime boundary.
  expect(() => upgradeLedgerV15(db, "worktree", {})).toThrow(/explicit.*source/i);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(schema);
});

it("does not accept an empty old worktree as fresh", () => {
  const { db } = createReplica("worktree", machine);
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
  let error: unknown;
  try { upgradeLedgerV15(db, "worktree", { from: "fresh" }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ hold: { code: "migration-required" } });
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(schema);
});

it("rechecks an old schema inside the immediate transaction", () => {
  const { root } = createReplica("repo", machine);
  const db = openDb(join(root, "concurrent.db"));
  onTestFinished(() => db.close());
  const retry = db.withRetry;
  db.withRetry = fn => {
    // Simulate another opener committing after the initial version read.
    db.exec(V6.worktree);
    db.exec("INSERT INTO todos(id,session_id,seq,text,done,created_at) VALUES (9,'owner',1,'Keep',0,1)");
    db.raw.pragma("user_version = 14");
    return retry(fn);
  };
  let error: unknown;
  try { startup(db, "repo", root); } catch (caught) { error = caught; }
  expect.soft(error).toMatchObject({ hold: { code: "migration-required" } });
  expect.soft(db.pragma("user_version")).toBe(14);
  expect.soft(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Keep"]);
  expect.soft(db.prepare("SELECT name FROM sqlite_master WHERE name='ledger_work'").get()).toBeUndefined();
});

function startup(db: Db, scope: Scope, globalRoot: string) {
  migrate(db, scope, { machineId: machine, globalRoot });
}

function history(db: Db) {
  return ["roam_meta", "roam_changes", "roam_versions", "roam_sessions", "roam_receipts", "roam_cursors"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

// Direct layout exercise on a disposable empty copy, not an authorized startup.
function layoutOnly(db: Db, scope: Scope) {
  db.raw.transaction(() => {
    const { key, stream } = db.prepare("SELECT store_key AS key,stream_id AS stream FROM roam_meta").get() as
      { key: StoreKey; stream: string };
    const file = { ...scopedFileIdentity(db.raw.name), sha256: digest };
    const inventory: LegacyInventory = { version: 14, scope, file, machine, stream, storeKey: key,
      nativeProject: null, head: 0, digest, schema: [], tables: { roam_changes: { columns: [], rows: [] } } };
    upgradeLedgerV15(db, scope, { from: "v14" });
    installCheckedProof(db, { inventory, globalRoot: dirname(db.raw.name), machine, release: digest, manifest: digest,
      generation: digest, roots: [], dispositions: [], homes: [], plan: scope === "global" ? { hub: machine, digest,
        holders: [{ machine, key, instance: file.instance, stream }] } : null }, digest);
    saveBinding(db, { generation: digest, hub: machine });
    db.raw.pragma("user_version = 15");
  })();
}

function assertHeld(db: Db, scope: Scope, root: string, machineId = machine) {
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  const tables = ["todos", "sessions", "decisions", "memory", "session_homes", "roam_meta", "roam_changes",
    "roam_versions", "roam_sessions", "roam_seed_progress", "roam_receipts", "roam_cursors"];
  const contents = () => tables.map(table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    ? db.prepare(`SELECT * FROM ${table}`).all() : null);
  const before = contents();
  const version = db.pragma("user_version");
  let error: unknown;
  try { migrate(db, scope, { machineId, globalRoot: root }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ hold: { code: "migration-required", root: null, needs: expect.any(String) } });
  expect(db.pragma("user_version")).toBe(version);
  expect(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(schema);
  expect(contents()).toEqual(before);
  for (const table of ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"]) {
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)).toBeUndefined();
  }
}

it("holds open root and worker todos without changing history, including after reopen", () => {
  const { db, root } = createReplica("worktree", machine);
  for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at) VALUES ('parent',NULL,1),('worker','parent',2),('other',NULL,3);
    INSERT INTO decisions(session_id,number,title,why,question,options_json,created_at,updated_at)
      VALUES ('parent',1,'Plan','why','which','[]',1,2);
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',3,'active');
    INSERT INTO roam_cursors VALUES ('peer','stream',9);
    INSERT INTO roam_receipts VALUES ('peer','batch','stream',0,9,'hash',1);
    UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO todos(session_id,seq,uuid,text,done,created_at,updated_at) VALUES
      ('worker',1,'${second}','Fix   café',0,3000,NULL),('parent',9,'${first}','Fix café',0,1000,2000),
      ('parent',2,'${"c".repeat(32)}','Done',1,1,NULL),('other',3,'${"d".repeat(32)}','Check',0,4,NULL)`);
  const before = history(db);
  expect(before[1]).toHaveLength(2);
  expect(before[1][0]).toMatchObject({ entity: "todos", schema_version: 14 });
  expect(db.prepare("SELECT text FROM todos WHERE done=0 ORDER BY session_id,seq").pluck().all()).toEqual(["Check", "Fix café", "Fix   café"]);
  assertHeld(db, "worktree", root);
  expect(history(db)).toEqual(before);
  expect(db.prepare("SELECT title FROM decisions").pluck().get()).toBe("Plan");
  const file = db.raw.name;
  db.close();
  const reopened = openDb(file, { fileMustExist: true });
  try {
    assertHeld(reopened, "worktree", root);
    expect(history(reopened)).toEqual(before);
  } finally { reopened.close(); }
});

it("holds work whose todo session is missing", () => {
  const { db, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO todos(session_id,seq,uuid,text,done,created_at) VALUES
    ('missing',7,'${second}','Later',0,2),('missing',2,'${first}','Earlier',0,1)`);
  expect(db.prepare("SELECT text FROM todos ORDER BY seq").pluck().all()).toEqual(["Earlier", "Later"]);
  assertHeld(db, "worktree", root);
});

it("holds descendants when their parent is missing", () => {
  const { db, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at) VALUES
    ('child','missing-parent',1),('grandchild','child',2),('sibling','missing-parent',3);
    INSERT INTO todos(session_id,seq,uuid,text,done,created_at) VALUES
    ('sibling',1,'${"c".repeat(32)}','Third',0,3),('grandchild',1,'${second}','Second',0,2),
    ('child',1,'${first}','First',0,1)`);
  expect(db.prepare("SELECT text FROM todos ORDER BY text").pluck().all()).toEqual(["First", "Second", "Third"]);
  assertHeld(db, "worktree", root);
});

it.each(["global", "repo", "worktree"] as const)("holds %s startup and exercises capture layout on a copy", scope => {
  const { db, root } = createReplica(scope, machine);
  assertHeld(db, scope, root);
  expect(existsSync(join(root, "roam", "backups"))).toBe(false);
  layoutOnly(db, scope);
  startup(db, scope, root);
  expect(db.pragma("user_version")).toBe(15);
  expect(inspectRoamLayoutV15(db, scope)).toMatchObject({ triggerDrift: [], sessionRowsActive: false });
  expect(!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_work'").get()).toBe(scope === "worktree");
});

it.each(["global", "repo"] as const)("accepts exact v15 %s memory triggers in a v14 layout", scope => {
  const { db, root } = createReplica(scope, machine);
  const table = scope === "global" ? "global_memory" : "memory";
  const triggers = GENERATED_V15_TRIGGERS[scope].filter(trigger => trigger.name.startsWith(`roam_${table}_capture_`));
  expect(triggers).toHaveLength(3);
  for (const trigger of triggers) {
    db.exec(`DROP TRIGGER ${trigger.name}`);
    db.exec(trigger.sql);
  }
  db.exec("UPDATE roam_meta SET capture_enabled=1");

  layoutOnly(db, scope);

  expect(db.pragma("user_version")).toBe(15);
  expect(inspectRoamLayoutV15(db, scope)).toMatchObject({ captureSafe: true, triggerDrift: [] });
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
  db.exec(`INSERT INTO ${table}(uuid,category,content,created_at) VALUES ('${first}','insight','before',1);
    UPDATE ${table} SET content='after' WHERE uuid='${first}';
    DELETE FROM ${table} WHERE uuid='${first}'`);
  expect(db.prepare("SELECT entity,op,schema_version FROM roam_changes ORDER BY seq").all()).toEqual([
    { entity: table, op: "put", schema_version: 15 },
    { entity: table, op: "put", schema_version: 15 },
    { entity: table, op: "delete", schema_version: 15 },
  ]);
});

it("keeps exact v15 optional session row capture active during upgrade", () => {
  const { db, root } = createReplica("worktree", machine);
  for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  db.exec("UPDATE roam_meta SET capture_enabled=1");

  layoutOnly(db, "worktree");

  expect(db.pragma("user_version")).toBe(15);
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ captureSafe: true, triggerDrift: [], sessionRowsActive: true });
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
  db.exec(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('owner',3,'active');
    INSERT INTO decisions(session_id,number,title,why,question,options_json,created_at,updated_at)
      VALUES ('owner',1,'Plan','why','which','[]',1,2)`);
  expect(db.prepare("SELECT entity,op,schema_version,writer_session,writer_epoch FROM roam_changes").all()).toEqual([
    { entity: "decisions", op: "put", schema_version: 15, writer_session: "owner", writer_epoch: 3 },
  ]);
});

it("refuses a modified v15 memory trigger without changing the store", () => {
  const { db, root } = createReplica("repo", machine);
  const triggers = GENERATED_V15_TRIGGERS.repo.filter(trigger => trigger.name.startsWith("roam_memory_capture_"));
  const modified = triggers[0].sql.replace("capture_enabled = 1", "capture_enabled = 1 AND 1 = 1");
  expect(modified).not.toBe(triggers[0].sql);
  for (const trigger of triggers) {
    db.exec(`DROP TRIGGER ${trigger.name}`);
    db.exec(trigger === triggers[0] ? modified : trigger.sql);
  }
  db.exec("UPDATE roam_meta SET capture_enabled=1");

  expect(() => layoutOnly(db, "repo")).toThrow(/^Roaming trigger layout drift: roam_memory_capture_ai$/);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(triggers[0].name))
    .toBe(modified.trim().replace(/;$/, ""));
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
});

it("upgrades the five-column home table before checking historical capture", () => {
  const { db, root } = createReplica("global", machine);
  db.exec(`DROP TABLE session_homes;
    CREATE TABLE session_homes(session_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      move_id TEXT, updated_at INTEGER NOT NULL);
    INSERT INTO session_homes VALUES ('session','original',7,NULL,100)`);
  for (const trigger of GENERATED_TRIGGERS.global) {
    if (trigger.name.startsWith("roam_session_homes_")) {
      db.exec(trigger.sql.replace(/, 'state', (NEW|OLD)\.state,\s+'destination', \1\.destination/g, ""));
    }
  }
  layoutOnly(db, "global");
  expect(db.prepare("SELECT * FROM session_homes").get()).toEqual({
    session_id: "session", machine_id: "original", epoch: 7, move_id: null, updated_at: 100, state: null, destination: null,
  });
});

it("gives a fresh worktree the upgraded Ledger layout without a todo table", () => {
  const { db, root } = createReplica("worktree", machine);
  layoutOnly(db, "worktree");
  const fresh = openDb(join(root, "fresh.db"));
  try {
    migrate(fresh, "project", { machineId: machine, globalRoot: root });
    expect(fresh.pragma("user_version")).toBe(15);
    const layout = (store: Db) => store.prepare(`SELECT name, sql FROM sqlite_master
      WHERE name GLOB 'ledger_*' OR type='trigger' ORDER BY name`).all();
    expect(layout(fresh)).toEqual(layout(db));
    expect(inspectRoamLayoutV15(fresh, "worktree").triggerDrift).toEqual([]);
  } finally { fresh.close(); }
});

it.each(["cycle", "blank", "blank-session", "blank-parent", "time", "uuid", "nul"])("holds valid and invalid legacy todos: %s", problem => {
  const { db, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO sessions(id,started_at) VALUES ('a',1),('b',1);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'a',1,'${first}','Valid',1)`);
  if (problem === "cycle") db.exec("UPDATE sessions SET parent_session_id='b' WHERE id='b'");
  if (problem === "blank-parent") db.exec("UPDATE sessions SET parent_session_id='  ' WHERE id='b'");
  db.prepare("INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (42,?,1,?,?,?)")
    .run(problem === "blank-session" ? "  " : "b", problem === "uuid" ? "bad" : second,
      problem === "blank" ? "  " : problem === "nul" ? "a\0b" : "Goal", problem === "time" ? "bad" : 1);
  expect(db.prepare("SELECT count(*) FROM todos").pluck().get()).toBe(2);
  assertHeld(db, "worktree", root);
});

it.each(["missing", "extra", "modified-todos", "partial", "global"])("holds startup and diagnoses %s trigger drift in a copy", problem => {
  const scope = problem === "global" ? "global" : "worktree";
  const { db, root } = createReplica(scope, machine);
  db.exec("UPDATE roam_meta SET capture_enabled=1");
  if (problem === "missing") db.exec(`DROP TRIGGER ${GENERATED_TRIGGERS.worktree[0].name}`);
  if (problem === "extra") db.exec("CREATE TRIGGER extra AFTER INSERT ON todos BEGIN SELECT 1; END");
  const todoCapture = GENERATED_TRIGGERS.worktree.find(trigger => trigger.name === "roam_todos_capture_ai")!;
  const changedTodoCapture = todoCapture.sql.replace("capture_enabled = 1", "capture_enabled = 1 AND 1 = 1");
  if (problem === "modified-todos") {
    db.exec(`DROP TRIGGER ${todoCapture.name}`);
    db.exec(changedTodoCapture);
  }
  if (problem === "partial") db.exec(GENERATED_SESSION_ROW_TRIGGERS[0].sql);
  if (problem === "global") db.exec("CREATE TRIGGER extra AFTER INSERT ON session_homes BEGIN SELECT 1; END");
  if (problem === "extra" || problem === "modified-todos") {
    const name = problem === "extra" ? "extra" : todoCapture.name;
    const sql = problem === "extra" ? "CREATE TRIGGER extra AFTER INSERT ON todos BEGIN SELECT 1; END"
      : changedTodoCapture.trim().replace(/;$/, "");
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(name)).toBe(sql);
  }
  assertHeld(db, scope, root);
  layoutOnly(db, scope);
  expect(db.pragma("user_version")).toBe(15);
  startup(db, scope, root);
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({
    capture_enabled: 0, problem: expect.stringMatching(/trigger layout drift/i),
  });
  if (problem === "global") {
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='extra'").pluck().get())
      .toBe("CREATE TRIGGER extra AFTER INSERT ON session_homes BEGIN SELECT 1; END");
  }
  if (problem === "extra" || problem === "modified-todos") {
    const name = problem === "extra" ? "extra" : todoCapture.name;
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)).toBeUndefined();
  }
});

it.each([
  ["global", "roam_session_homes_capture_ai", false],
  ["worktree", "roam_runs_capture_ai", false],
  ["worktree", "roam_decisions_capture_ai", true],
] as const)("refuses to replace changed %s trigger %s on a surviving table", (scope, name, optional) => {
  const { db, root } = createReplica(scope, machine);
  const triggers = optional ? GENERATED_SESSION_ROW_TRIGGERS : GENERATED_TRIGGERS[scope];
  const trigger = triggers.find(candidate => candidate.name === name)!;
  if (optional) for (const candidate of triggers) db.exec(candidate.sql);
  db.exec(`DROP TRIGGER ${name}`);
  const unknown = trigger.sql.replace("capture_enabled = 1", "capture_enabled = 1 AND 1 = 1");
  expect(unknown).not.toBe(trigger.sql);
  db.exec(unknown);
  db.exec("UPDATE roam_meta SET capture_enabled=1");

  assertHeld(db, scope, root);
  expect(() => layoutOnly(db, scope)).toThrow(/trigger layout drift/i);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(name))
    .toBe(unknown.trim().replace(/;$/, ""));
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
});

it.each([true, false])("holds stray v14 repo todos, FTS present: %s", hasFts => {
  const { db, root } = createReplica("repo", machine);
  db.exec(V6.worktree);
  if (!hasFts) db.exec("DROP TABLE todos_fts");
  db.exec(`INSERT INTO memory(uuid,category,content,created_at) VALUES ('memory','insight','Keep this memory',1);
    INSERT INTO todos(id,session_id,seq,text,done,created_at) VALUES
      (1,'session',1,'Open work',0,1),(2,'session',2,'Done work',1,2)`);
  assertHeld(db, "repo", root);
  expect(db.prepare("SELECT uuid,content FROM memory").all()).toEqual([{ uuid: "memory", content: "Keep this memory" }]);
  expect(db.prepare("SELECT id,session_id,seq,text,done FROM todos ORDER BY id").all()).toEqual([
    { id: 1, session_id: "session", seq: 1, text: "Open work", done: 0 },
    { id: 2, session_id: "session", seq: 2, text: "Done work", done: 1 },
  ]);
  expect(!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='todos_fts'").get()).toBe(hasFts);
  expect(existsSync(join(root, "roam", "backups"))).toBe(false);
});

it("holds stray v6 repo todos before a direct upgrade", () => {
  const { root } = createReplica("repo", machine);
  const db = openDb(join(root, "v6.db"));
  try {
    db.exec(V6.worktree);
    db.raw.pragma("user_version = 6");
    db.exec(`INSERT INTO memory(uuid,category,content,created_at) VALUES ('memory','insight','Keep memory',1);
      INSERT INTO todos(id,session_id,seq,text,created_at) VALUES (7,'session',1,'Keep todo',1)`);
    assertHeld(db, "repo", root);
    expect(db.prepare("SELECT uuid,content FROM memory").all()).toEqual([{ uuid: "memory", content: "Keep memory" }]);
    expect(db.prepare("SELECT id,session_id,seq,text FROM todos").all()).toEqual([
      { id: 7, session_id: "session", seq: 1, text: "Keep todo" },
    ]);
  } finally { db.close(); }
});

it("holds repo todo retirement before checking a conflicting layout", () => {
  const { db, root } = createReplica("repo", machine);
  db.exec(V6.worktree);
  db.exec(`INSERT INTO todos(session_id,seq,text,created_at) VALUES ('session',1,'Keep in backup',1);
    CREATE VIEW idx_todos_uuid AS SELECT 1`);
  assertHeld(db, "repo", root);
  expect(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Keep in backup"]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='todos_fts'").get()).toBeDefined();
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='idx_todos_uuid'").get()).toBeDefined();
});

function nativeWork() {
  const replica = createReplica("worktree", machine);
  const { root } = replica;
  const db = openDb(join(root, "native.db"));
  onTestFinished(() => db.close());
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const project = root;
  db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'parent',1,2)").run(project);
  db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
    revision,owner_revision,created_at,updated_at) VALUES ('work',?,'parent',1,'Calibrate','Calibrate','Done','next','Calibrate',1,1,'t','t')`).run(project);
  db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
    time,phase,decision,reason,evidence,result,change_json) VALUES ('event',?,'parent','work',1,1,'parent','source','t','add','Calibrate','','[]','next','{}')`).run(project);
  db.prepare("INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json) VALUES (?,'parent','op','digest','{}')").run(project);
  return { ...replica, db };
}

it("binds native work before the first seed and preserves immutable history and search", () => {
  const { db, storeKey } = nativeWork();
  db.raw.transaction(() => {
    expect(seedSession(db, "parent", 1, storeKey, 65536).complete).toBe(true);
    expect(db.pragma("defer_foreign_keys")).toBe(0);
  }).immediate();
  for (const table of ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"]) {
    expect(db.prepare(`SELECT project FROM ${table}`).pluck().all()).toEqual([storeKey]);
    expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity=?").pluck().get(table)).toBe(1);
  }
  expect(inspectRoamLayoutV15(db, "worktree").captureSafe).toBe(true);
  expect(() => db.exec("UPDATE ledger_events SET actor='other'")).toThrow(/immutable/);
  expect(db.prepare("SELECT count(*) FROM ledger_work_fts WHERE ledger_work_fts MATCH 'Calibrate'").pluck().get()).toBe(1);
});

it("refuses ambiguous native projects without assigning the roaming key", () => {
  const { db, storeKey } = nativeWork();
  db.exec("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES ('/other','other',1,2)");
  expect(() => seedSession(db, "parent", 1, storeKey, 65536)).toThrow(/multiple Ledger projects/i);
  expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
});

it.each([null, "alpha", "zulu"])("holds the replica and home with worker %s before sync", worker => {
  const source = createReplica("worktree", machine);
  const target = createReplica("worktree", "22222222-2222-4222-8222-222222222222");
  for (const side of [source, target]) {
    side.db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'${machine}');
      INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'${side === source ? "active" : "retired"}');
      UPDATE roam_meta SET capture_enabled=${side === source ? 1 : 0}, importing=${side === source ? 0 : 1};
      INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${first}','parent',1,'Measure',1);
      UPDATE roam_meta SET importing=0;
      INSERT INTO roam_seed_progress(session_id,entity,complete) VALUES ('parent','todos',1)`);
    const child = side === target ? "local-worker" : worker;
    if (child) {
      side.db.prepare("INSERT INTO sessions(id,parent_session_id,started_at) VALUES (?,'parent',2)").run(child);
      side.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,1,?,2)").run(second, child, child);
    }
    expect(side.db.prepare("SELECT text FROM todos ORDER BY session_id").pluck().all())
      .toEqual(child ? (child < "parent" ? [child, "Measure"] : ["Measure", child]) : ["Measure"]);
    assertHeld(side.db, "worktree", side.root, side.machineId);
  }
});
