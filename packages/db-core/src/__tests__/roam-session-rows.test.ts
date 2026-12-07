import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import type { Db } from "../db";
import { migrate } from "../migrate";
import { applyBatch } from "../roam/apply";
import { batchRecord, parseRoamJson, validateBatch, writePrivateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { ensureScopedStartupIndex, exportBatch, exportBulkRows, exportScopedExchange } from "../roam/export";
import * as generated from "../roam/generated";
import { validateRoamLayout } from "../roam/layout";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedIntent } from "../roam/scoped-types";
import { seedSession } from "../roam/seed";
import type { BatchArtifact, ExportPolicy, RecordChange } from "../roam/types";
import { openSqliteRaw } from "../sqlite-native";
import { createReplica, type ReplicaFixture } from "../testutil";

const HUB = "11111111-1111-4111-8111-111111111111";
const BOX = "22222222-2222-4222-8222-222222222222";
const HUB_STREAM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOX_STREAM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEXT_GENERATION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SESSION = "session-a";
const STORE = "worktree:fixture-repo:fixture-workspace";
const LIMIT = 64 * 1024;
const NOW = 5_000_000_000_000;
const policy: ExportPolicy = { encode: (_entity, body) => body };
const options: Parameters<typeof applyBatch>[2] = { hubMachine: HUB, now: NOW, sessionHome: () => null, effects: createReplicaEffects(() => {}) };

const decision = {
  roam_key: "session-a/1", session_id: SESSION, number: 1,
  title: "Pick a schedule", why: "There is room for one check in the next release.", question: "Which check should run?",
  options_json: JSON.stringify([{ label: "Build", effect: "Run the build against the new inputs." }, { label: "Test", effect: "Run the tests against the new inputs." }]),
  recommended_json: JSON.stringify({ label: "Test", reason: "Covers the changed behavior." }), multi_select: 0, waiting: 1,
  state: "open", revision: 1, answer_json: null, note: null, withdraw_reason: null,
  created_at: 1, updated_at: 1, answer_seq: null, answered_at: null, delivered_at: null,
};
const report = {
  roam_key: "session-a/2", session_id: SESSION, version: 2, created_at: 2,
  report_json: JSON.stringify({ headline: "Build progress", done: [], now: ["Check the build"], next: ["Read the results"] }),
};
const pr = {
  roam_key: "session-a/github:example/repo/42", session_id: SESSION, key: "github:example/repo/42",
  url: "https://github.com/example/repo/pull/42", generation: BOX_STREAM,
};
const bodies = { decisions: decision, status_reports: report, status_pull_requests: pr } as const;
type SessionRow = keyof typeof bodies;

function record(entity: SessionRow): RecordChange {
  return { seq: 1, entity, rowKey: bodies[entity].roam_key, changeId: `put-${entity}`, op: "put", body: { ...bodies[entity] },
    clock: { ms: 1000, count: 0, machine: HUB, stream: HUB_STREAM }, writerEpoch: 1, writerSession: SESSION, schema: 14 };
}

function insertDecision(db: Db, seen = 0): void {
  const { title, why, question, options_json, recommended_json } = decision;
  db.prepare(`INSERT INTO decisions(session_id,number,title,why,question,options_json,recommended_json,waiting,created_at,updated_at,seen_revision)
    VALUES (?,1,?,?,?,?,?,1,1,1,?)`).run(SESSION, title, why, question, options_json, recommended_json, seen);
}
function insertRows(db: Db): void {
  insertDecision(db);
  db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES (?,2,?,2)").run(SESSION, report.report_json);
  db.prepare("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES (?,?,?,?)").run(SESSION, pr.key, pr.url, pr.generation);
}
function replica(machine = HUB): ReplicaFixture {
  const fixture = createReplica("worktree", machine);
  onTestFinished(() => fixture.close());
  fixture.db.raw.pragma("synchronous = OFF");
  return fixture;
}
function seed(fixture: ReplicaFixture): ReturnType<typeof seedSession> {
  return seedSession(fixture.db, SESSION, 1, fixture.storeKey, LIMIT);
}
function insertSession(fixture: ReplicaFixture): void {
  fixture.db.prepare("INSERT INTO sessions(id, started_at) VALUES (?,1)").run(SESSION);
}
function installGroup(db: Db): void {
  expect(generated.GENERATED_SESSION_ROW_TRIGGERS).toBeDefined();
  db.raw.transaction(() => {
    for (const trigger of generated.GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  }).immediate();
}
function rowTriggers(db: Db): unknown[] {
  return db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('decisions','status_reports','status_pull_requests')`).pluck().all();
}
function ledger(db: Db): unknown[] {
  return db.prepare("SELECT entity, row_key, op FROM roam_changes ORDER BY seq").all();
}
function versions(db: Db): unknown[] {
  return db.prepare("SELECT entity, row_key, deleted FROM roam_versions ORDER BY entity, row_key").all();
}
function completeStartup(fixture: ReplicaFixture, startup: boolean) {
  const { store, instance } = readScopedStoreIdentity(fixture.db);
  const moveId = `v0-${HUB_STREAM}`;
  const through = fixture.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const intent: ScopedIntent = { phase: "push-destination", role: "worktree", sessionId: SESSION, moveId,
    planDigest: "1".repeat(64), operationId: "2".repeat(64), hubMachine: HUB, sourceMachine: HUB, destinationMachine: BOX,
    expectedHome: { sessionId: SESSION, moveId, machineId: HUB, epoch: 2, updatedAt: 2, state: "moving", destination: BOX },
    cursor: { sender: store, receiver: { kind: "present", store: { storeKey: STORE, machineId: BOX, stream: BOX_STREAM }, instance: "3".repeat(64) }, after: 0 },
    ...(startup ? { startup: { version: 2 as const, through, sourceInstance: instance, capture: "4".repeat(64) } } : {}) };
  const frame = exportScopedExchange(fixture.db, intent, policy, LIMIT);
  return validateScopedFrame(frame, intent, LIMIT).records.map(row => [row.entity, row.rowKey]);
}
function rowsOf(artifact: BatchArtifact): RecordChange[] {
  const bytes = readFileSync(artifact.file, "utf8");
  expect(bytes.endsWith("\n")).toBe(true);
  return bytes.trimEnd().split("\n").slice(1).map(line => JSON.parse(line) as RecordChange);
}
async function accept(dest: ReplicaFixture, artifact: BatchArtifact, applyOptions = options): Promise<void> {
  const batch = await validateBatch(artifact, { storeKey: STORE, senderMachine: artifact.header.senderMachine,
    senderStream: artifact.header.senderStream, now: NOW, peerToHub: dest.machineId === HUB });
  expect(applyBatch(dest.db, batch, applyOptions)).toMatchObject({ through: artifact.header.through, sha256: artifact.sha256 });
}

it.each(["decisions", "status_reports", "status_pull_requests"] as const)("decodes a schema 14 %s projection", entity => {
  const original = record(entity);
  expect(batchRecord(parseRoamJson(JSON.stringify(original)), STORE)).toEqual(original);
});

it.each([
  ["decision state", "decisions", { state: "pending" }],
  ["decision boolean", "decisions", { waiting: 2 }],
  ["decision options", "decisions", { options_json: JSON.stringify(["Build", "Test"]) }],
  ["decision answer", "decisions", { state: "answered", answer_json: '{"kind":"options","labels":[false]}', answer_seq: 1, answered_at: 2 }],
  ["decision local field", "decisions", { seen_revision: 2 }],
  ["status key", "status_reports", { version: 5 }],
  ["status shape", "status_reports", { report_json: '{"headline":"Progress","done":{},"now":[],"next":[]}' }],
  ["status control characters", "status_reports", { report_json: '{"headline":"Progress\\u001b","done":[],"now":[],"next":[]}' }],
  ["PR cache", "status_pull_requests", { title: "Local title" }],
  ["PR host", "status_pull_requests", { url: "https://unrelated.example/example/repo/pull/42" }],
  ["PR identity", "status_pull_requests", { url: "https://github.com/example/repo/pull/99" }],
] as const)("rejects an invalid %s in a session row", (_label, entity, bad) => {
  const original = record(entity);
  // The unmodified envelope must decode. Rejecting every record would not prove this guard.
  expect(batchRecord(original, STORE)).toEqual(original);
  const invalid = { ...original, body: { ...original.body, ...bad } };
  expect(() => batchRecord(parseRoamJson(JSON.stringify(invalid)), STORE)).toThrow();
});

it("binds tombstones to the session part of the key", () => {
  const change = { ...record("status_pull_requests"), op: "delete", body: null };
  expect(batchRecord(change, STORE)).toEqual(change);
  expect(() => batchRecord({ ...change, writerSession: "unrelated" }, STORE)).toThrow();
  expect(() => batchRecord({ ...change, writerSession: `${SESSION}/github:example` }, STORE)).toThrow();
});

// The three pre-O tables from origin/main. Other tables use the ordinary core fixture.
const preO = `
DROP TABLE decisions;
DROP TABLE status_reports;
DROP TABLE status_pull_requests;
CREATE TABLE decisions (
  session_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, why TEXT NOT NULL, question TEXT NOT NULL,
  options_json TEXT NOT NULL, recommended_json TEXT, multi_select INTEGER NOT NULL DEFAULT 0 CHECK (multi_select IN (0, 1)),
  waiting INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'withdrawn')),
  revision INTEGER NOT NULL DEFAULT 1, seen_revision INTEGER NOT NULL DEFAULT 0, answer_json TEXT, note TEXT, withdraw_reason TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, answer_seq INTEGER, answered_at INTEGER, delivered_at INTEGER,
  PRIMARY KEY (session_id, number)
);
CREATE UNIQUE INDEX idx_decisions_session_answer_seq ON decisions (session_id, answer_seq) WHERE answer_seq IS NOT NULL;
CREATE TABLE status_reports (
  session_id TEXT NOT NULL, version INTEGER NOT NULL, report_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, version)
);
CREATE TABLE status_pull_requests (
  session_id TEXT NOT NULL, key TEXT NOT NULL, url TEXT NOT NULL, generation TEXT NOT NULL, title TEXT,
  state TEXT CHECK (state IN ('open', 'draft')), last_attempt INTEGER, rate_limited INTEGER NOT NULL DEFAULT 0 CHECK (rate_limited IN (0, 1)),
  PRIMARY KEY (session_id, key)
);`;

it("adds deterministic keys to populated pre-O schema 14 without recapturing rows", () => {
  const fixture = replica();
  const { db } = fixture;
  db.exec(preO);
  insertSession(fixture);
  seed(fixture);
  insertRows(db);
  db.exec("UPDATE decisions SET seen_revision=1; UPDATE status_pull_requests SET title='Local title'");
  const before = ledger(db);
  expect(validateRoamLayout(db, "worktree", "inspect").captureSafe).toBe(true);
  migrate(db, "worktree", { machineId: HUB, globalRoot: fixture.root });
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT roam_key, seen_revision FROM decisions").get()).toEqual({ roam_key: "session-a/1", seen_revision: 1 });
  expect(db.prepare("SELECT roam_key, report_json FROM status_reports").get()).toEqual({ roam_key: "session-a/2", report_json: report.report_json });
  expect(db.prepare("SELECT roam_key, title FROM status_pull_requests").get()).toEqual({ roam_key: "session-a/github:example/repo/42", title: "Local title" });
  db.prepare("INSERT INTO status_reports VALUES (?,3,?,3)").run(SESSION, report.report_json);
  expect(db.prepare("SELECT roam_key FROM status_reports WHERE version=3").pluck().get()).toBe("session-a/3");
  expect(() => db.exec("UPDATE status_reports SET roam_key='replacement'")).toThrow();
  expect(rowTriggers(db)).toEqual([]);
  expect(ledger(db)).toEqual(before);
  const layout = db.pragma("schema_version");
  migrate(db, "worktree", { machineId: HUB, globalRoot: fixture.root });
  expect(db.pragma("schema_version")).toBe(layout);
});

it("leaves capture and seeding off for inactive O rows without turning off core capture", () => {
  const fixture = replica();
  const { db } = fixture;
  expect(rowTriggers(db)).toEqual([]);
  expect(validateRoamLayout(db, "worktree", "inspect")).toMatchObject({ captureSafe: true, needsWrite: false, triggerDrift: [] });
  insertSession(fixture);
  insertRows(db);
  expect(seed(fixture)).toEqual({ complete: true, through: 1 });
  db.exec("UPDATE decisions SET revision=2; UPDATE status_reports SET created_at=3; DELETE FROM status_pull_requests");
  expect(seed(fixture)).toEqual({ complete: true, through: 1 });
  expect(ledger(db)).toEqual([{ entity: "sessions", row_key: SESSION, op: "put" }]);
  expect(versions(db)).toEqual([{ entity: "sessions", row_key: SESSION, deleted: 0 }]);
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
  expect(db.prepare("SELECT roam_key FROM decisions").pluck().get()).toBe("session-a/1");
});

it("accepts an exact optional group across writable open and rejects an incomplete group", () => {
  const fixture = replica();
  const { db } = fixture;
  installGroup(db);
  expect(rowTriggers(db).length).toBeGreaterThan(0);
  expect(seed(fixture)).toEqual({ complete: true, through: 0 });
  migrate(db, "worktree", { machineId: HUB, globalRoot: fixture.root });
  expect(validateRoamLayout(db, "worktree", "inspect")).toMatchObject({ captureSafe: true, needsWrite: false, triggerDrift: [] });
  db.exec("DROP TRIGGER roam_decisions_capture_ai");
  expect(validateRoamLayout(db, "worktree", "inspect")).toMatchObject({ captureSafe: false, needsWrite: true, triggerDrift: ["roam_decisions_capture_ai"] });
  expect(validateRoamLayout(db, "worktree").captureSafe).toBe(false);
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(0);
});

it("keeps keys immutable and fences local puts, updates, and deletes with the optional group installed", () => {
  const fixture = replica();
  insertSession(fixture);
  seed(fixture);
  installGroup(fixture.db);
  insertRows(fixture.db);
  const raw = openSqliteRaw(fixture.db.raw.name, { fileMustExist: true });
  onTestFinished(() => { raw.close(); });
  expect(() => raw.exec("UPDATE decisions SET number=7")).toThrow(/identity cannot change/);
  expect(() => raw.exec("UPDATE status_reports SET version=7")).toThrow(/identity cannot change/);
  expect(() => raw.exec("UPDATE status_pull_requests SET session_id='another-session'")).toThrow(/identity cannot change/);
  for (const state of ["frozen", "retired"]) {
    fixture.db.prepare("UPDATE roam_sessions SET state=? WHERE session_id=?").run(state, SESSION);
    for (const sql of [
      "UPDATE decisions SET revision=2",
      "INSERT INTO status_reports VALUES ('session-a',3,'{}',1)",
      "DELETE FROM status_pull_requests",
    ]) expect(() => raw.exec(sql)).toThrow(/session is frozen/);
  }
  expect(ledger(fixture.db)).toHaveLength(4);
});

it("seeds existing rows and exports them in both scoped profiles only after activation", () => {
  const fixture = replica();
  insertSession(fixture);
  seed(fixture);
  insertRows(fixture.db);
  ensureScopedStartupIndex(fixture.db);
  expect(completeStartup(fixture, true)).toEqual([["sessions", SESSION]]);
  installGroup(fixture.db);
  expect(seed(fixture)).toEqual({ complete: true, through: 4 });
  const { db } = fixture;
  db.exec("INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('unrelated', 1, 'active')");
  db.prepare("INSERT INTO status_reports VALUES ('unrelated',2,?,1)").run(report.report_json);
  ensureScopedStartupIndex(fixture.db);
  const expected = [["sessions", SESSION], ["decisions", "session-a/1"], ["status_reports", "session-a/2"],
    ["status_pull_requests", "session-a/github:example/repo/42"]];
  expect(completeStartup(fixture, false)).toEqual(expected);
  expect(completeStartup(fixture, true)).toEqual(expected);
  expect(seed(fixture)).toEqual({ complete: true, through: 5 });
});

it("keeps previously received session rows out of a still-inactive hub's scoped exports", async () => {
  const box = replica(BOX), hub = replica();
  insertSession(box);
  seed(box);
  installGroup(box.db);
  insertRows(box.db);
  const batch = await exportBatch(box.db, { after: 0, targetBytes: LIMIT, batchId: "away" }, policy);
  const home = { sessionId: SESSION, machineId: BOX, epoch: 1, moveId: null, updatedAt: 1 };
  await accept(hub, batch, { ...options, sessionHome: () => home });
  expect(versions(hub.db)).toHaveLength(4);
  ensureScopedStartupIndex(hub.db);
  expect(completeStartup(hub, false)).toEqual([["sessions", SESSION]]);
  expect(completeStartup(hub, true)).toEqual([["sessions", SESSION]]);
});

it.each([false, true])("applies activated changes to a frozen receiver without recapture (receiver group=%s)", async activated => {
  const hub = replica(), box = replica(BOX);
  insertSession(hub);
  seed(hub);
  installGroup(hub.db);
  hub.db.prepare("UPDATE roam_meta SET hlc_ms=?").run(NOW);
  insertRows(hub.db);
  hub.db.exec("UPDATE decisions SET seen_revision=1; UPDATE status_pull_requests SET title='Hub cache', state='draft', last_attempt=9, rate_limited=1");
  insertDecision(box.db, 1);
  box.db.prepare("INSERT INTO status_pull_requests VALUES (?,?,?,?,'Box cache','open',7,1)").run(SESSION, pr.key, pr.url, pr.generation);
  if (activated) installGroup(box.db);
  box.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'frozen')").run(SESSION);
  if (activated) box.db.exec("UPDATE roam_meta SET capture_enabled=1");

  const first = await exportBatch(hub.db, { after: 0, targetBytes: LIMIT, batchId: "before" }, policy);
  const firstRows = rowsOf(first);
  expect(firstRows.slice(1).map(row => row.body)).toEqual([decision, report, pr]);
  await accept(box, first);
  expect(box.db.prepare("SELECT report_json FROM status_reports WHERE roam_key='session-a/2'").pluck().get()).toBe(report.report_json);
  expect(box.db.prepare("SELECT title,state,last_attempt,rate_limited FROM status_pull_requests").get())
    .toEqual({ title: "Box cache", state: "open", last_attempt: 7, rate_limited: 1 });

  hub.db.prepare(`UPDATE decisions SET state='answered', answer_json=?, answer_seq=1, answered_at=3, delivered_at=4, updated_at=3 WHERE session_id=?`)
    .run('{"kind":"options","labels":["Test"]}', SESSION);
  hub.db.prepare("UPDATE status_pull_requests SET generation=? WHERE session_id=?").run(NEXT_GENERATION, SESSION);
  const updated = await exportBatch(hub.db, { after: first.header.through, targetBytes: LIMIT, batchId: "updated" }, policy);
  await accept(box, updated);
  expect(box.db.prepare("SELECT state,answer_seq,delivered_at,seen_revision FROM decisions").get())
    .toEqual({ state: "answered", answer_seq: 1, delivered_at: 4, seen_revision: 1 });
  expect(box.db.prepare("SELECT generation,title,state,last_attempt,rate_limited FROM status_pull_requests").get())
    .toEqual({ generation: NEXT_GENERATION, title: null, state: null, last_attempt: null, rate_limited: 0 });

  hub.db.exec("DELETE FROM status_reports; DELETE FROM status_pull_requests");
  const removed = await exportBatch(hub.db, { after: updated.header.through, targetBytes: LIMIT, batchId: "removed" }, policy);
  await accept(box, removed);
  // A different sender stream can carry an older put the receiver has not yet seen.
  const stale = { ...firstRows[2], seq: 1, changeId: "late-older-report-put", clock: { ...firstRows[2].clock, ms: NOW - 1 } };
  const header = { ...removed.header, senderStream: HUB_STREAM, after: 0, through: 1, count: 1, batchId: "older" };
  const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(stale)}\n`);
  const file = writePrivateBatch(box.root, bytes);
  await accept(box, { header, file, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  await accept(box, removed);
  expect(box.db.prepare("SELECT roam_key FROM status_reports").all()).toEqual([]);
  expect(box.db.prepare("SELECT roam_key FROM status_pull_requests").all()).toEqual([]);
  expect(versions(box.db)).toEqual([
    { entity: "decisions", row_key: "session-a/1", deleted: 0 }, { entity: "sessions", row_key: SESSION, deleted: 0 },
    { entity: "status_pull_requests", row_key: "session-a/github:example/repo/42", deleted: 1 },
    { entity: "status_reports", row_key: "session-a/2", deleted: 1 },
  ]);
  expect(box.db.prepare("SELECT state FROM roam_sessions WHERE session_id=?").pluck().get(SESSION)).toBe("frozen");
  expect(box.db.prepare("SELECT 1 FROM roam_changes WHERE origin_machine=?").get(BOX)).toBeUndefined();
  if (!activated) {
    expect(rowTriggers(box.db)).toEqual([]);
    await expect(exportBatch(box.db, { after: 1, targetBytes: LIMIT, batchId: "blocked" }, policy)).rejects.toThrow(/activation/i);
    await expect(exportBulkRows(box.db, { after: 1, cutoffBytes: 1, maxBytes: LIMIT, batchId: "blocked-bulk" }, policy)).rejects.toThrow(/activation/i);
  }
});
