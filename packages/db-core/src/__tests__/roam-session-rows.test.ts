import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly, type Db } from "../db";
import { migrate } from "../migrate";
import { applyBatch, readPeerRowSkips } from "../roam/apply";
import { batchRecord, HARD_BATCH_BYTES, parseRoamJson, validateBatch, writePrivateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { ensureScopedStartupIndex, exportBatch, exportBulkRows, exportScopedExchange } from "../roam/export";
import * as generated from "../roam/generated";
import * as sessionLayout from "../roam/layout";
import { prepareStore, validateRoamLayout } from "../roam/layout";
import { readLocal } from "../roam/local-state";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedIntent } from "../roam/scoped-types";
import * as sessionSeed from "../roam/seed";
import { seedSession } from "../roam/seed";
import type { BatchArtifact, BatchRecord, ExportPolicy, JsonObject, RecordChange } from "../roam/types";
import { openSqliteRaw } from "../sqlite-native";
import { createReplica, type ReplicaFixture } from "../testutil";

const HUB = "11111111-1111-4111-8111-111111111111";
const BOX = "22222222-2222-4222-8222-222222222222";
const THIRD = "33333333-3333-4333-8333-333333333333";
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
    planDigest: "1".repeat(64), operationId: "2".repeat(64), hubMachine: store.machineId, sourceMachine: store.machineId, destinationMachine: BOX,
    expectedHome: { sessionId: SESSION, moveId, machineId: store.machineId, epoch: 2, updatedAt: 2, state: "moving", destination: BOX },
    cursor: { sender: store, receiver: { kind: "present", store: { storeKey: store.storeKey, machineId: BOX, stream: BOX_STREAM }, instance: "3".repeat(64) }, after: 0 },
    ...(startup ? { startup: { version: 2 as const, through, sourceInstance: instance, capture: "4".repeat(64) } } : {}) };
  const frame = exportScopedExchange(fixture.db, intent, policy, LIMIT);
  return validateScopedFrame(frame, intent, LIMIT).records.map(row => [row.entity, row.rowKey]);
}
function rowsOf<T extends BatchRecord = RecordChange>(artifact: Pick<BatchArtifact, "file">): T[] {
  const bytes = readFileSync(artifact.file, "utf8");
  expect(bytes.endsWith("\n")).toBe(true);
  return bytes.trimEnd().split("\n").slice(1).map(line => JSON.parse(line) as T);
}
async function accept(dest: ReplicaFixture, artifact: BatchArtifact, applyOptions = options): Promise<void> {
  const batch = await validateBatch(artifact, { storeKey: dest.storeKey, senderMachine: artifact.header.senderMachine,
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

it("adds missing decisions schema despite unrelated trigger drift and records capture off", () => {
  const fixture = replica();
  const { db } = fixture;
  db.exec(preO);
  insertSession(fixture);
  seed(fixture);
  insertDecision(db);
  db.exec("DROP TABLE status_pull_requests; DROP TRIGGER roam_todos_capture_ai");
  const before = ledger(db);
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
  const migration = { machineId: HUB, globalRoot: fixture.root };
  migrate(db, "worktree", migration);
  db.prepare("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES (?,?,?,?)").run(SESSION, pr.key, pr.url, pr.generation);
  expect(db.prepare("SELECT roam_key FROM status_pull_requests").pluck().get()).toBe(pr.roam_key);
  expect(db.prepare("SELECT roam_key FROM decisions").pluck().get()).toBe(decision.roam_key);
  expect(db.prepare("SELECT capture_enabled, problem FROM roam_meta").get()).toEqual({
    capture_enabled: 0, problem: "Roaming trigger layout drift: roam_todos_capture_ai",
  });
  expect(validateRoamLayout(db, "worktree", "inspect")).toMatchObject({ captureSafe: false, needsWrite: false, triggerDrift: ["roam_todos_capture_ai"] });
  expect(rowTriggers(db)).toEqual([]);
  expect(ledger(db)).toEqual(before);
  const version = db.pragma("schema_version");
  migrate(db, "worktree", migration);
  expect(db.pragma("schema_version")).toBe(version);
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

// Release P's approved B-P-v1.1 prepare vector, with a real private file pin and request digest.
const prepareVector = {
  version: 1,
  hubMachineId: "00000000-0000-4000-8000-000000000001",
  manifestDigest: "742955e6ae7974f867a2a98cd2a56bcbc09406fef01f30955b54feb5a62796bf",
  releaseId: "00000000-0000-4000-8000-000000000004",
  request: {
    action: "prepare-store",
    phase: "apply",
    activationDigest: "5a103194530b96a8613d64de347fcdf77521b78db2dcdf85f9719e590e1d23b5",
    step: { workId: "00000000-0000-4000-8000-000000000031", index: 0, previousReceiptDigest: null },
  },
} as const;
const legacyIndex = "CREATE INDEX idx_roam_changes_startup_session ON roam_changes(writer_session, seq) WHERE entity IN ('sessions', 'runs', 'todos')";
const sessionRowsIndex = "CREATE INDEX idx_roam_changes_startup_session_rows ON roam_changes(writer_session, seq) WHERE entity IN ('sessions', 'runs', 'todos', 'decisions', 'status_reports', 'status_pull_requests')";
const receiptTable = "roam_session_row_receipts_v1";

function fixtureDigest(domain: string, value: unknown): string {
  const json = JSON.stringify(value, (_key, entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : entry);
  return createHash("sha256").update(`spider/roam/release-p/v1/${domain}\n${json}`).digest("hex");
}

function prepareFixture(enableCore = false) {
  const fixture = createReplica("worktree", "00000000-0000-4000-8000-000000000002");
  onTestFinished(() => fixture.close());
  const { db, machineId } = fixture;
  const storeKey = "worktree:fixture:main" as const;
  const streamId = "00000000-0000-4000-8000-000000000012";
  db.prepare("UPDATE roam_meta SET store_key=?, stream_id=?").run(storeKey, streamId);
  if (enableCore) {
    insertSession(fixture);
    seedSession(db, SESSION, 1, storeKey, LIMIT);
  }
  const file = realpathSync(db.raw.name);
  const pin = () => {
    const { dev, ino } = lstatSync(file, { bigint: true });
    return { machineId, storeKey, streamId, instanceDigest: fixtureDigest("link", [storeKey, machineId, streamId, "native", file, String(dev), String(ino)]) } as const;
  };
  const unsigned = { ...prepareVector, target: pin() };
  const request = { ...unsigned, requestDigest: fixtureDigest("request", unsigned) };
  const guard = () => {
    if (pin().instanceDigest !== request.target.instanceDigest) throw new Error("Fixture link changed");
  };
  return { ...fixture, storeKey, request, guard };
}

function schemaObjects(db: Db) {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
}

function startupIndexes(db: Db): string[] {
  return db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name IN (?, ?) ORDER BY name")
    .pluck().all("idx_roam_changes_startup_session", "idx_roam_changes_startup_session_rows") as string[];
}

function optionalTriggerSql(db: Db): [string, string][] {
  return db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type='trigger'
    AND tbl_name IN ('decisions','status_reports','status_pull_requests') ORDER BY name`).raw().all() as [string, string][];
}

it.each([false, true])("commits both exact startup indexes and the prepared group without seeding (base capture=%s)", enableCore => {
  const { db, request, guard } = prepareFixture(enableCore);
  if (enableCore) ensureScopedStartupIndex(db); // Preserve the exact pre-existing legacy index.
  insertRows(db);
  // An old row can exceed new writer limits and still fit the existing wire.
  const legacyText = "é".repeat(8 * 1024);
  db.prepare("UPDATE decisions SET why=?").run(legacyText);
  const meta = db.prepare("SELECT * FROM roam_meta").get();
  const before = ledger(db), priorVersions = versions(db);
  expect(optionalTriggerSql(db)).toEqual([]);
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(receiptTable)).toBeUndefined();
  const result = prepareStore(db, request, guard);
  const reader = openDbReadOnly(db.raw.name)!;
  onTestFinished(() => reader.close());
  const triggers = optionalTriggerSql(reader);
  expect(triggers).toEqual(generated.GENERATED_SESSION_ROW_TRIGGERS.map(({ name, sql }) => [name, sql.trim().replace(/;$/, "")]).sort());
  expect(startupIndexes(reader)).toEqual([legacyIndex, sessionRowsIndex]);
  const digests = {
    optionalGroupDigest: fixtureDigest("triggers", triggers),
    legacyStartupIndexDigest: fixtureDigest("index", legacyIndex),
    sessionRowsStartupIndexDigest: fixtureDigest("index", sessionRowsIndex),
  };
  const unsigned = { version: 1, action: "prepare-store", releaseId: request.releaseId, target: request.target,
    requestDigest: request.requestDigest, ...request.request.step, status: "complete",
    proof: { layoutDigest: fixtureDigest("layout", digests), ...digests } };
  const expected = { ...unsigned, receiptDigest: fixtureDigest("receipt", unsigned) };
  expect(result).toEqual(expected);
  const durable = reader.prepare(`SELECT request_digest, receipt_digest, receipt_json FROM ${receiptTable}`).get() as
    { request_digest: string; receipt_digest: string; receipt_json: string };
  expect(durable.request_digest).toBe(request.requestDigest);
  expect(durable.receipt_digest).toBe(expected.receiptDigest);
  expect(JSON.parse(durable.receipt_json)).toEqual(expected);
  expect(reader.prepare("SELECT * FROM roam_meta").get()).toEqual(meta);
  expect(reader.prepare("SELECT why FROM decisions").pluck().get()).toBe(legacyText);
  expect(ledger(reader)).toEqual(before);
  expect(versions(reader)).toEqual(priorVersions);
});

it("rolls back both startup indexes and a partially installed group when a layout step fails", () => {
  const { db, request, guard } = prepareFixture();
  const before = schemaObjects(db);
  const reader = openDbReadOnly(db.raw.name)!;
  onTestFinished(() => reader.close());
  const exec = db.exec;
  const failSql = generated.GENERATED_SESSION_ROW_TRIGGERS.at(-1)!.sql;
  const failure = vi.spyOn(db, "exec").mockImplementation(sql => {
    if (sql === failSql) {
      expect(startupIndexes(db)).toEqual([legacyIndex, sessionRowsIndex]);
      expect(optionalTriggerSql(db).length).toBe(generated.GENERATED_SESSION_ROW_TRIGGERS.length - 1);
      expect(schemaObjects(reader)).toEqual(before);
      throw new Error("controlled layout failure");
    }
    exec(sql);
  });
  onTestFinished(() => failure.mockRestore());
  expect(() => prepareStore(db, request, guard)).toThrow("controlled layout failure");
  expect(schemaObjects(db)).toEqual(before);
  expect(schemaObjects(reader)).toEqual(before);
  expect(db.raw.inTransaction).toBe(false);
});

it("reports a missing optional key index without writes and repairs only that index on migration", () => {
  const fixture = replica();
  const { db } = fixture;
  insertSession(fixture);
  seed(fixture);
  insertRows(db);
  installGroup(db);
  const complete = schemaObjects(db);
  const meta = db.prepare("SELECT * FROM roam_meta").get();
  db.exec("DROP INDEX idx_status_reports_roam_key");
  const incomplete = schemaObjects(db);
  const version = db.pragma("schema_version");
  const reader = openDbReadOnly(db.raw.name)!;
  onTestFinished(() => reader.close());
  expect(validateRoamLayout(reader, "worktree", "inspect")).toEqual({
    captureSafe: false, diagnostic: "Missing core index idx_status_reports_roam_key", needsWrite: true, triggerDrift: [],
  });
  expect(schemaObjects(reader)).toEqual(incomplete);
  expect(reader.pragma("schema_version")).toBe(version);
  migrate(db, "worktree", { machineId: HUB, globalRoot: fixture.root });
  expect(schemaObjects(reader)).toEqual(complete);
  expect(reader.prepare("SELECT * FROM roam_meta").get()).toEqual(meta);
  expect(validateRoamLayout(reader, "worktree", "inspect").needsWrite).toBe(false);
});

it("refuses a wrong optional key index without repairing it", () => {
  const { db, request, guard, root, machineId } = prepareFixture();
  db.exec("DROP INDEX idx_status_reports_roam_key; CREATE UNIQUE INDEX idx_status_reports_roam_key ON status_reports(version)");
  const before = schemaObjects(db);
  expect(() => validateRoamLayout(db, "worktree", "inspect")).toThrow(/Invalid core index idx_status_reports_roam_key/);
  expect(() => migrate(db, "worktree", { machineId, globalRoot: root })).toThrow(/Invalid core index idx_status_reports_roam_key/);
  expect(prepareStore(db, request, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(schemaObjects(db)).toEqual(before);
});

it.each([
  ["legacy", legacyIndex.replace("'todos'", "'todos', 'decisions'")],
  ["session rows", sessionRowsIndex.replace(", 'status_pull_requests'", "")],
])("refuses the %s startup index when its predicate is wrong", (_kind, sql) => {
  const { db, request, guard } = prepareFixture();
  db.exec(sql);
  const before = schemaObjects(db);
  expect(prepareStore(db, request, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(schemaObjects(db)).toEqual(before);
});

it.each(["partial", "edited", "exact but unreceipted"])("holds when the optional group is %s", condition => {
  const { db, request, guard } = prepareFixture(true);
  installGroup(db);
  if (condition !== "exact but unreceipted") db.exec("DROP TRIGGER roam_decisions_capture_ai");
  if (condition === "edited") db.exec("CREATE TRIGGER roam_decisions_capture_ai AFTER INSERT ON decisions BEGIN SELECT 1; END");
  const before = schemaObjects(db);
  expect(prepareStore(db, request, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(schemaObjects(db)).toEqual(before);
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
});

it.each([
  ["nonportable-row", "UPDATE status_reports SET report_json='{}'"],
  ["nonportable-row", "UPDATE decisions SET why=CAST(x'ff' AS TEXT)"],
  ["limit-exceeded", `UPDATE decisions SET why=printf('%.*c',${HARD_BATCH_BYTES},'x')`],
] as const)("holds before layout for a %s in a legacy projection (%s)", (code, sql) => {
  const { db, request, guard } = prepareFixture();
  insertRows(db);
  db.exec(sql);
  const before = schemaObjects(db);
  const exec = vi.spyOn(db, "exec");
  onTestFinished(() => exec.mockRestore());
  const { instanceDigest: _privateDigest, ...publicTarget } = request.target;
  expect(prepareStore(db, request, guard)).toEqual({ version: 1, action: "prepare-store", releaseId: request.releaseId,
    target: publicTarget, requestDigest: request.requestDigest, status: "held", code, lastReceiptDigest: null, feed: null });
  // Rollback alone cannot tell whether an index build started before the audit.
  expect(exec.mock.calls.filter(([statement]) => /^\s*CREATE\b/i.test(statement))).toEqual([]);
  expect(schemaObjects(db)).toEqual(before);
  expect(ledger(db)).toEqual([]);
});

it.each([
  { label: "the default", limits: undefined, deadline: 5_000 },
  { label: "a shorter injected limit", limits: { lockBudgetMs: 25 }, deadline: 25 },
  { label: "a limit above the owner wait", limits: { lockBudgetMs: 60_000 }, deadline: 29_999 },
])("stops before the second index when prepare spends $label", ({ limits, deadline }) => {
  const { db, request, guard } = prepareFixture();
  const before = schemaObjects(db);
  const ownerWait = db.pragma("busy_timeout");
  expect(ownerWait).toBe(30_000);
  let now = 0;
  let ddlWait: unknown;
  const indexes: string[] = [];
  const original = db.exec;
  const exec = vi.spyOn(db, "exec").mockImplementation(sql => {
    if (sql.startsWith("CREATE INDEX")) indexes.push(sql);
    original(sql);
    if (sql === legacyIndex) {
      ddlWait = db.pragma("busy_timeout");
      now = deadline;
    }
  });
  onTestFinished(() => exec.mockRestore());
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    expect(prepareStore(db, request, guard, limits)).toMatchObject({ status: "held", code: "resource-hold" });
  } finally { clock.mockRestore(); }
  expect(indexes).toEqual([legacyIndex]);
  expect(ddlWait).toBe(0);
  expect(db.pragma("busy_timeout")).toBe(ownerWait);
  expect(schemaObjects(db)).toEqual(before);
  expect(db.raw.inTransaction).toBe(false);
});

it("refuses an invalid prepare budget without creating layout objects", () => {
  const { db, request, guard } = prepareFixture();
  const before = schemaObjects(db);
  for (const lockBudgetMs of [0, -1, 0.5, Infinity, NaN]) {
    expect(prepareStore(db, request, guard, { lockBudgetMs })).toMatchObject({ status: "held", code: "resource-hold" });
    expect(schemaObjects(db)).toEqual(before);
  }
});

it("leaves a competing writer and the prepare handle's timeout unchanged", () => {
  const { db, request, guard } = prepareFixture();
  const owner = openDb(db.raw.name, { fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0 });
  onTestFinished(() => owner.close());
  db.raw.pragma("busy_timeout = 10");
  const before = schemaObjects(db);
  owner.raw.transaction(() => {
    expect(prepareStore(db, request, guard, { lockBudgetMs: 5 })).toMatchObject({ status: "held", code: "busy" });
    expect(db.pragma("busy_timeout")).toBe(10);
    expect(schemaObjects(db)).toEqual(before);
    expect(owner.raw.inTransaction).toBe(true);
  }).immediate();
});

it("replays only the bound prepare receipt after reopen and refuses a conflicting request or lost index", () => {
  const { db, request, guard } = prepareFixture();
  const first = prepareStore(db, request, guard);
  expect(first.status).toBe("complete");
  const reopened = openDb(db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  onTestFinished(() => reopened.close());
  const version = reopened.pragma("schema_version");
  expect(prepareStore(reopened, request, guard)).toEqual(first);
  const { requestDigest: _digest, ...unsigned } = request;
  const changed = { ...unsigned, request: { ...unsigned.request, phase: "admit" as const } };
  expect(prepareStore(reopened, { ...changed, requestDigest: fixtureDigest("request", changed) }, guard))
    .toMatchObject({ status: "held", code: "step-conflict" });
  expect(reopened.pragma("schema_version")).toBe(version);
  expect(reopened.prepare(`SELECT count(*) FROM ${receiptTable}`).pluck().get()).toBe(1);
  reopened.exec("DROP INDEX idx_roam_changes_startup_session");
  expect(prepareStore(reopened, request, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(startupIndexes(reopened)).toEqual([sessionRowsIndex]);
});

it("does not prepare a changed stream or commit after authority lapses", () => {
  const { db, request, guard } = prepareFixture();
  const before = schemaObjects(db);
  db.prepare("UPDATE roam_meta SET stream_id=?").run(BOX_STREAM);
  expect(prepareStore(db, request, guard)).toMatchObject({ status: "held", code: "store-changed" });
  db.prepare("UPDATE roam_meta SET stream_id=?").run(request.target.streamId);
  expect(prepareStore(db, request, () => {
    guard();
    if (startupIndexes(db).length > 0) throw new Error("Fixture authority expired during prepare");
  })).toMatchObject({ status: "held", code: "authority-stale" });
  expect(schemaObjects(db)).toEqual(before);
});

// The approved seed0/seed1 vectors use this home and work ID. The fixture
// computes the private link, cut, owner evidence, and step digests from its DB.
const releaseHome = { sessionId: "session-fixture", machineId: "00000000-0000-4000-8000-000000000002",
  homeEpoch: 7, moveId: "v0-00000000-0000-4000-8000-000000000006" } as const;
const seedWork = "00000000-0000-4000-8000-000000000032";
const peakSeedText = "é".repeat(512 * 1024); // Portable singleton above the 1 MiB target.

function releaseSeedFixture(capture = false) {
  const { db, request: prepare, guard, ...fixture } = prepareFixture();
  const id = releaseHome.sessionId;
  db.prepare("INSERT INTO sessions(id, started_at) VALUES (?, 1)").run(id);
  seedSession(db, id, releaseHome.homeEpoch, prepare.target.storeKey, LIMIT);
  if (!capture) db.exec("UPDATE roam_meta SET capture_enabled=0");
  db.prepare("INSERT INTO roam_cursors VALUES (?, ?, 4)").run(HUB, HUB_STREAM);
  const prepareEffect = () => {
    const receipt = prepareStore(db, prepare, guard);
    if (receipt.status !== "complete") throw new Error(`Expected a prepared fixture: ${receipt.code}`);
    return receipt.receiptDigest;
  };
  const requestAtCut = (prepareReceiptDigest: string, phase: "apply" | "first-home" = "apply", home: {
    sessionId: string; machineId: string; homeEpoch: number; moveId: string | null;
  } = releaseHome) => {
    const { requestDigest: _digest, request: { activationDigest }, ...base } = prepare;
    const through = db.prepare("SELECT coalesce(max(seq), 0) FROM roam_changes").pluck().get() as number;
    const projectionDigest = fixtureDigest("fixture-seed-cut", { home, through, rows: seedSourceRows(db) });
    return signSeed({ ...base, request: { action: "seed-store" as const, phase, activationDigest, prepareReceiptDigest, home,
      seedCut: { source: prepare.target, through, projectionDigest }, ownerProofDigest: fixtureDigest("fixture-owner", home),
      step: { workId: seedWork, index: 0, previousReceiptDigest: null as string | null } } });
  };
  return { ...fixture, db, prepare, guard, prepareEffect, requestAtCut };
}

type FixtureSeedInput = Omit<Parameters<typeof sessionSeed.seedStore>[1], "requestDigest">;
function signSeed(unsigned: FixtureSeedInput): FixtureSeedInput & { requestDigest: string } {
  const { requestDigest: _old, ...request } = unsigned as FixtureSeedInput & { requestDigest?: string };
  return { ...request, requestDigest: fixtureDigest("request", request) };
}
function seedStep(args: FixtureSeedInput, index: number, previousReceiptDigest: string | null) {
  return signSeed({ ...args, request: { ...args.request, step: { ...args.request.step, index, previousReceiptDigest } } });
}
function seedSourceRows(db: Db) {
  return {
    decisions: db.prepare("SELECT * FROM decisions ORDER BY session_id, number").all(),
    reports: db.prepare("SELECT * FROM status_reports ORDER BY session_id, version").all(),
    prs: db.prepare("SELECT * FROM status_pull_requests ORDER BY session_id, key").all(),
  };
}
function seedStoreState(db: Db) {
  return {
    meta: db.prepare("SELECT * FROM roam_meta").get(),
    changes: db.prepare("SELECT * FROM roam_changes ORDER BY seq").all(),
    cursors: db.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine, peer_stream").all(),
    versions: db.prepare("SELECT * FROM roam_versions ORDER BY entity, row_key").all(),
    seedProgress: db.prepare("SELECT * FROM roam_seed_progress ORDER BY session_id, entity").all(),
    receipts: db.prepare(`SELECT * FROM ${receiptTable} ORDER BY release_id, action, work_id, step_index`).all(),
    schema: schemaObjects(db),
    rows: seedSourceRows(db),
  };
}
function releaseSeedRows(db: Db, why = decision.why): void {
  const id = releaseHome.sessionId;
  db.prepare(`INSERT INTO decisions(session_id,number,title,why,question,options_json,recommended_json,waiting,
    state,revision,answer_json,answer_seq,answered_at,delivered_at,created_at,updated_at,seen_revision)
    VALUES (?,1,?,?,?,?,?,1,'answered',2,?,1,3,4,1,3,2)`).run(id, decision.title, why, decision.question,
    ` ${decision.options_json} `, decision.recommended_json, '{ "kind": "options", "labels": ["Test"] }');
  db.prepare("INSERT INTO status_reports VALUES (?,2,?,2)").run(id, ` ${report.report_json} `);
  db.prepare("INSERT INTO status_pull_requests VALUES (?,?,?,?,'Local title','draft',7,1)").run(id, pr.key, pr.url, pr.generation);
}

it("seeds a portable singleton, reads it back after a lost reply, and continues by the exact predecessor", async () => {
  const f = releaseSeedFixture();
  const { db, guard } = f;
  const id = releaseHome.sessionId;
  releaseSeedRows(db, peakSeedText);
  db.prepare("INSERT INTO status_reports VALUES ('other-owner',1,?,1)").run(report.report_json);
  const prepared = f.prepareEffect();
  const first = f.requestAtCut(prepared);
  const cut = first.request.seedCut.through;
  const before = seedStoreState(db);
  const reader = openDbReadOnly(db.raw.name)!;
  onTestFinished(() => reader.close());
  expect(() => {
    sessionSeed.seedStore(db, first, guard);
    throw new Error("fixture lost the reply after commit");
  }).toThrow("fixture lost the reply after commit");
  expect(reader.prepare("SELECT seq,entity,row_key,writer_epoch FROM roam_changes WHERE seq>? ORDER BY seq").all(cut))
    .toEqual([{ seq: cut + 1, entity: "decisions", row_key: `${id}/1`, writer_epoch: 7 }]);
  const reopened = openDb(db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  onTestFinished(() => reopened.close());
  const retry = sessionSeed.seedStore(reopened, first, guard);
  if (retry.status !== "progress") throw new Error(`Expected seed progress, got ${retry.status}`);
  expect(retry).toMatchObject({ action: "seed-store", target: first.target, releaseId: first.releaseId,
    requestDigest: first.requestDigest, index: 0, workId: seedWork, previousReceiptDigest: null,
    boundary: { family: "decisions", through: 1, committedRows: 1 },
    proof: { home: releaseHome, sourceCut: first.request.seedCut, seedDigest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  const { receiptDigest, ...unsigned } = retry;
  expect(receiptDigest).toBe(fixtureDigest("receipt", unsigned));
  expect(reopened.prepare(`SELECT receipt_digest FROM ${receiptTable} WHERE action='seed-store'`).pluck().all()).toEqual([receiptDigest]);
  const progress = seedStoreState(reader);
  expect(sessionSeed.seedStore(reopened, seedStep(first, 1, "a".repeat(64)), guard)).toMatchObject({ status: "held", code: "step-conflict" });
  const fork = signSeed({ ...first, request: { ...first.request, ownerProofDigest: "b".repeat(64) } });
  expect(sessionSeed.seedStore(reopened, fork, guard)).toMatchObject({ status: "held", code: "step-conflict" });
  expect(seedStoreState(reader)).toEqual(progress);
  const next = seedStep(first, 1, receiptDigest);
  const done = sessionSeed.seedStore(reopened, next, guard);
  if (done.status !== "complete") throw new Error(`Expected seed complete, got ${done.status}`);
  expect(done).toMatchObject({ index: 1, previousReceiptDigest: receiptDigest,
    boundary: { family: "status_pull_requests", through: pr.key, committedRows: 2 } });
  expect(sessionSeed.seedStore(reopened, next, guard)).toEqual(done);
  expect(sessionSeed.seedStore(reopened, first, guard)).toEqual(retry);
  expect(sessionSeed.seedStore(reopened, seedStep(first, 2, done.receiptDigest), guard)).toMatchObject({ status: "held", code: "step-conflict" });
  const newRelease = signSeed({ ...first, releaseId: "00000000-0000-4000-8000-000000000005" });
  expect(sessionSeed.seedStore(reopened, newRelease, guard)).toMatchObject({ status: "held", code: "step-conflict" });
  const after = seedStoreState(reader);
  expect(after.changes.slice(0, before.changes.length)).toEqual(before.changes);
  expect(after.versions.filter(row => (row as { entity: string }).entity === "sessions")).toEqual(before.versions);
  expect(after.meta).toMatchObject({ capture_enabled: 0, stream_id: first.target.streamId });
  expect(after.cursors).toEqual(before.cursors);
  expect(after.seedProgress).toEqual(before.seedProgress);
  expect(after.rows).toEqual(before.rows);
  expect(after.receipts).toHaveLength(3);
  const exported = await exportBatch(reopened, { after: cut, targetBytes: HARD_BATCH_BYTES, batchId: "seed-proof" }, policy);
  await expect(validateBatch(exported, { storeKey: first.target.storeKey, senderMachine: f.machineId,
    senderStream: first.target.streamId, now: NOW, peerToHub: false })).resolves.toBeDefined();
  const sent = rowsOf(exported);
  expect(sent.map(row => [row.seq, row.entity, row.writerSession, row.writerEpoch])).toEqual([
    [cut + 1, "decisions", id, 7], [cut + 2, "status_reports", id, 7], [cut + 3, "status_pull_requests", id, 7],
  ]);
  const { seen_revision: _localSeen, ...portableDecision } = before.rows.decisions[0] as JsonObject;
  expect(sent[0].body).toStrictEqual(portableDecision);
  expect(sent[1].body).toEqual({ ...report, session_id: id, roam_key: `${id}/2`, report_json: ` ${report.report_json} ` });
  expect(sent[2].body).toEqual({ ...pr, session_id: id, roam_key: `${id}/${pr.key}` });
});

it("limits seed batches to 256 rows in stable numeric key order", () => {
  const f = releaseSeedFixture();
  const { db, guard } = f;
  const insert = db.prepare("INSERT INTO status_reports VALUES (?,?,?,2)");
  db.raw.transaction(() => {
    for (let version = 257; version >= 1; version--) insert.run(releaseHome.sessionId, version, report.report_json);
  }).immediate();
  const first = f.requestAtCut(f.prepareEffect());
  const retry = sessionSeed.seedStore(db, first, guard);
  if (retry.status !== "progress") throw new Error(`Expected seed progress, got ${retry.status}`);
  expect(retry.boundary).toEqual({ family: "status_reports", through: 256, committedRows: 256 });
  expect(db.prepare("SELECT json_extract(body_json, '$.version') FROM roam_changes WHERE entity='status_reports' ORDER BY seq").pluck().all())
    .toEqual(Array.from({ length: 256 }, (_, i) => i + 1));
  expect(sessionSeed.seedStore(db, seedStep(first, 1, retry.receiptDigest), guard)).toMatchObject({
    status: "complete", boundary: { family: "status_reports", through: 257, committedRows: 1 },
  });
});

it("holds a nonportable owner projection before emitting an earlier eligible family", async () => {
  const f = releaseSeedFixture();
  releaseSeedRows(f.db, peakSeedText);
  const prepared = f.prepareEffect();
  // This legacy row changes after prepare without capture. The seed must not
  // append even the portable first family, or write a completion marker.
  f.db.exec("UPDATE status_reports SET report_json='{}'");
  const args = f.requestAtCut(prepared);
  const before = seedStoreState(f.db);
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "nonportable-row", lastReceiptDigest: null });
  expect(seedStoreState(f.db)).toEqual(before);
  const exported = await exportBatch(f.db, { after: 0, targetBytes: LIMIT, batchId: "core-still-readable" }, policy);
  expect(exported.header.through).toBe(args.request.seedCut.through);
  expect(rowsOf(exported).map(row => row.entity)).toEqual(["sessions"]);
});

it("rolls back seed changes and their receipt if authority lapses before commit", () => {
  const f = releaseSeedFixture();
  releaseSeedRows(f.db);
  const args = f.requestAtCut(f.prepareEffect());
  const before = seedStoreState(f.db);
  const reader = openDbReadOnly(f.db.raw.name)!;
  onTestFinished(() => reader.close());
  let beforeCommit: ReturnType<typeof seedStoreState> | undefined;
  const result = sessionSeed.seedStore(f.db, args, () => {
    f.guard();
    if (f.db.prepare(`SELECT 1 FROM ${receiptTable} WHERE action='seed-store'`).get()) {
      beforeCommit = seedStoreState(reader);
      throw new Error("fixture owner proof expired");
    }
  });
  expect(beforeCommit).toEqual(before);
  expect(result).toMatchObject({ status: "held", code: "authority-stale" });
  expect(seedStoreState(reader)).toEqual(before);
  expect(seedStoreState(f.db)).toEqual(before);
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toMatchObject({ status: "complete", boundary: { committedRows: 3 } });
  expect(ledger(reader)).toHaveLength(before.changes.length + 3);
});

it.each(["frozen", "retired", "wrong epoch", "absent"])("does not seed when local membership is %s", state => {
  const f = releaseSeedFixture();
  releaseSeedRows(f.db);
  const args = f.requestAtCut(f.prepareEffect());
  if (state === "absent") f.db.exec("DELETE FROM roam_sessions");
  else if (state === "wrong epoch") f.db.exec("UPDATE roam_sessions SET epoch=8");
  else f.db.prepare("UPDATE roam_sessions SET state=?").run(state);
  const before = seedStoreState(f.db);
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "home-changed" });
  expect(seedStoreState(f.db)).toEqual(before);
});

it("requires the prepared receipt and current exact layout and store pin", () => {
  const f = releaseSeedFixture();
  releaseSeedRows(f.db);
  const args = f.requestAtCut(f.prepareEffect());
  const wrongReceipt = signSeed({ ...args, request: { ...args.request, prepareReceiptDigest: "a".repeat(64) } });
  expect(sessionSeed.seedStore(f.db, wrongReceipt, f.guard)).toMatchObject({ status: "held", code: "not-prepared" });
  const wrongPin = signSeed({ ...args, target: { ...args.target, instanceDigest: "b".repeat(64) } });
  expect(sessionSeed.seedStore(f.db, wrongPin, f.guard)).toMatchObject({ status: "held", code: "store-changed" });
  f.db.prepare("UPDATE roam_meta SET stream_id=?").run(BOX_STREAM);
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "store-changed" });
  f.db.prepare("UPDATE roam_meta SET stream_id=?").run(args.target.streamId);
  f.db.exec("DROP INDEX idx_roam_changes_startup_session_rows");
  const before = seedStoreState(f.db);
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(seedStoreState(f.db)).toEqual(before);
});

it("keeps captured winners and tombstones and refuses an advanced initial cut", () => {
  const f = releaseSeedFixture(true);
  const { db, guard } = f;
  releaseSeedRows(db);
  // Put a historical run in the owner store without capturing it. Seed must
  // not resend it, even though ordinary seedSession would find it.
  db.exec("UPDATE roam_meta SET capture_enabled=0");
  db.prepare(`INSERT INTO runs(id,session_id,agent,status,started_at) VALUES ('fixture-run',?,'fixture-agent','running',1)`).run(releaseHome.sessionId);
  db.exec("UPDATE roam_meta SET capture_enabled=1");
  const prepared = f.prepareEffect();
  const stale = f.requestAtCut(prepared);
  db.exec("UPDATE decisions SET revision=3; DELETE FROM status_pull_requests");
  const args = f.requestAtCut(prepared);
  const before = seedStoreState(db);
  expect(sessionSeed.seedStore(db, stale, guard)).toMatchObject({ status: "held", code: "cut-changed" });
  expect(seedStoreState(db)).toEqual(before);
  expect(sessionSeed.seedStore(db, args, guard)).toMatchObject({ status: "complete",
    boundary: { family: "status_reports", through: 2, committedRows: 1 } });
  expect(ledger(db).slice(before.changes.length)).toEqual([{ entity: "status_reports", row_key: `${releaseHome.sessionId}/2`, op: "put" }]);
  expect(db.prepare("SELECT * FROM roam_versions WHERE entity != 'status_reports' ORDER BY entity, row_key").all()).toEqual(before.versions);
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
});

it.each(["uncaptured owner edit", "lost version", "changed emitted body", "lost emitted row"])("holds a retry or continuation after %s", change => {
  const f = releaseSeedFixture();
  releaseSeedRows(f.db, peakSeedText);
  const args = f.requestAtCut(f.prepareEffect());
  const first = sessionSeed.seedStore(f.db, args, f.guard);
  if (first.status !== "progress") throw new Error(`Expected seed progress, got ${first.status}`);
  switch (change) {
    case "uncaptured owner edit": f.db.prepare("UPDATE status_reports SET report_json=replace(report_json,'Build','Other')").run(); break;
    case "lost version": f.db.exec("DELETE FROM roam_versions WHERE entity='decisions'"); break;
    case "changed emitted body": f.db.exec("UPDATE roam_changes SET body_json=replace(body_json,'Pick','Keep') WHERE entity='decisions'"); break;
    case "lost emitted row": f.db.exec("DELETE FROM roam_changes WHERE entity='decisions'"); break;
  }
  const before = seedStoreState(f.db);
  for (const step of [args, seedStep(args, 1, first.receiptDigest)]) {
    expect(sessionSeed.seedStore(f.db, step, f.guard)).toMatchObject({ status: "held", code: "cut-changed" });
    expect(seedStoreState(f.db)).toEqual(before);
  }
});

it("re-emits first-home rows and a proved local deletion with fresh change IDs at the admitted epoch", () => {
  const f = releaseSeedFixture(true);
  const { db, guard } = f;
  const prepared = f.prepareEffect();
  const id = releaseHome.sessionId;
  db.prepare("UPDATE roam_sessions SET epoch=1 WHERE session_id=?").run(id);
  releaseSeedRows(db);
  db.exec("DELETE FROM status_reports");
  db.prepare("UPDATE roam_sessions SET epoch=? WHERE session_id=?").run(releaseHome.homeEpoch, id);
  const args = f.requestAtCut(prepared, "first-home");
  const before = seedStoreState(db);
  expect(sessionSeed.seedStore(db, args, guard)).toMatchObject({ status: "complete",
    boundary: { family: "status_pull_requests", through: pr.key, committedRows: 3 } });
  expect(db.prepare("SELECT entity, row_key, op, writer_epoch, body_json IS NULL AS absent FROM roam_changes WHERE seq>? ORDER BY seq").all(args.request.seedCut.through))
    .toEqual([
      { entity: "decisions", row_key: `${id}/1`, op: "put", writer_epoch: 7, absent: 0 },
      { entity: "status_reports", row_key: `${id}/2`, op: "delete", writer_epoch: 7, absent: 1 },
      { entity: "status_pull_requests", row_key: `${id}/${pr.key}`, op: "put", writer_epoch: 7, absent: 0 },
    ]);
  const after = seedStoreState(db);
  expect(after.changes.slice(0, before.changes.length)).toEqual(before.changes);
  expect(new Set(db.prepare("SELECT change_id FROM roam_changes").pluck().all()).size).toBe(after.changes.length);
  expect(after.rows).toEqual(before.rows);
  expect(after.cursors).toEqual(before.cursors);
  expect(db.prepare("SELECT deleted FROM roam_versions WHERE entity='status_reports'").pluck().get()).toBe(1);
  const sameEpoch = signSeed({ ...args, releaseId: "00000000-0000-4000-8000-000000000005" });
  expect(sessionSeed.seedStore(db, sameEpoch, guard)).toMatchObject({ status: "held", code: "step-conflict" });
  expect(seedStoreState(db)).toEqual(after);
});

it("returns an empty completion without a ledger effect and will not restart it under another work ID", () => {
  const f = releaseSeedFixture();
  const args = f.requestAtCut(f.prepareEffect());
  const before = seedStoreState(f.db);
  const result = sessionSeed.seedStore(f.db, args, f.guard);
  expect(result).toMatchObject({ status: "complete", boundary: null });
  expect(sessionSeed.seedStore(f.db, args, f.guard)).toEqual(result);
  const differentWork = signSeed({ ...args, request: { ...args.request,
    step: { ...args.request.step, workId: "00000000-0000-4000-8000-000000000035" } } });
  expect(sessionSeed.seedStore(f.db, differentWork, f.guard)).toMatchObject({ status: "held", code: "step-conflict" });
  const after = seedStoreState(f.db);
  expect(after.changes).toEqual(before.changes);
  expect(after.versions).toEqual(before.versions);
  expect(after.meta).toEqual(before.meta);
  expect(after.receipts).toHaveLength(2);
});

type FixtureDeactivateInput = Omit<Parameters<typeof sessionLayout.deactivateStore>[1], "requestDigest">;
function signDeactivate(input: FixtureDeactivateInput & { requestDigest?: string }) {
  const { requestDigest: _digest, ...unsigned } = input;
  return { ...unsigned, requestDigest: fixtureDigest("request", unsigned) };
}

// B-P-v1.1's deactivate vector binds a new release to the original activation.
function deactivateArgs(prepare: Parameters<typeof prepareStore>[1], prepareReceiptDigest: string) {
  return signDeactivate({ version: 1, releaseId: "00000000-0000-4000-8000-000000000005",
    target: prepare.target, hubMachineId: prepare.hubMachineId, manifestDigest: prepare.manifestDigest,
    request: { action: "deactivate-store", activationDigest: prepare.request.activationDigest, prepareReceiptDigest,
      step: { workId: "00000000-0000-4000-8000-000000000033", index: 0, previousReceiptDigest: null } } });
}

function preparedForRemoval(f: ReturnType<typeof prepareFixture>) {
  const receipt = prepareStore(f.db, f.request, f.guard);
  if (receipt.status !== "complete") throw new Error(`Expected prepare to complete, got ${receipt.code}`);
  return deactivateArgs(f.request, receipt.receiptDigest);
}

function removalState(db: Db) {
  return { ...seedStoreState(db), sessions: db.prepare("SELECT * FROM roam_sessions ORDER BY session_id").all(),
    applyReceipts: db.prepare("SELECT * FROM roam_receipts ORDER BY peer_machine, batch_id").all() };
}

it.each([false, true])("deactivates exactly the prepared group and replays after reopen (base capture=%s)", capture => {
  const f = releaseSeedFixture(capture);
  const { db, guard } = f;
  releaseSeedRows(db);
  const prepared = f.prepareEffect();
  const seedArgs = f.requestAtCut(prepared);
  expect(sessionSeed.seedStore(db, seedArgs, guard)).toMatchObject({ status: "complete", boundary: { committedRows: 3 } });
  const args = deactivateArgs(f.prepare, prepared);
  const before = removalState(db);
  const removedNames = new Set(optionalTriggerSql(db).map(([name]) => name));
  expect(removedNames.size).toBeGreaterThan(1);
  const digests = { optionalGroupDigest: null, legacyStartupIndexDigest: fixtureDigest("index", legacyIndex),
    sessionRowsStartupIndexDigest: fixtureDigest("index", sessionRowsIndex) };
  const unsigned = { version: 1, action: "deactivate-store", releaseId: args.releaseId, target: args.target,
    requestDigest: args.requestDigest, ...args.request.step, status: "complete",
    proof: { layoutDigest: fixtureDigest("layout", digests), ...digests } };
  const expected = { ...unsigned, receiptDigest: fixtureDigest("receipt", unsigned) };

  sessionLayout.deactivateStore(db, args, guard); // Lose the reply and prove the result from the store.
  const reopened = openDb(db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  onTestFinished(() => reopened.close());
  const result = reopened.prepare(`SELECT request_digest, receipt_digest, receipt_json FROM ${receiptTable} WHERE action='deactivate-store'`).get() as
    { request_digest: string; receipt_digest: string; receipt_json: string } | undefined;
  expect(result?.request_digest).toBe(args.requestDigest);
  expect(result?.receipt_digest).toBe(expected.receiptDigest);
  expect(JSON.parse(result!.receipt_json)).toEqual(expected);
  expect(startupIndexes(reopened)).toEqual([legacyIndex, sessionRowsIndex]);
  expect(validateRoamLayout(reopened, "worktree", "inspect")).toMatchObject({ captureSafe: true, needsWrite: false, triggerDrift: [] });
  const after = removalState(reopened);
  expect(after.schema).toEqual(before.schema.filter(object => {
    const { type, name } = object as { type: string; name: string };
    return type !== "trigger" || !removedNames.has(name);
  }));
  const priorReceipts = reopened.prepare(`SELECT * FROM ${receiptTable} WHERE action != 'deactivate-store' ORDER BY release_id, action, work_id, step_index`).all();
  expect({ ...after, schema: before.schema, receipts: priorReceipts }).toEqual(before);
  expect(after.receipts).toHaveLength(before.receipts.length + 1);
  expect(sessionLayout.deactivateStore(reopened, args, guard)).toEqual(expected);
  expect(prepareStore(reopened, f.prepare, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(sessionSeed.seedStore(reopened, seedArgs, guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(removalState(reopened)).toEqual(after);
});

it("rolls back group removal and the receipt together when authority lapses", () => {
  const f = prepareFixture(true);
  const args = preparedForRemoval(f);
  const before = removalState(f.db);
  const reader = openDbReadOnly(f.db.raw.name)!;
  onTestFinished(() => reader.close());
  let observed: ReturnType<typeof removalState> | undefined;
  const result = sessionLayout.deactivateStore(f.db, args, () => {
    f.guard();
    if (f.db.prepare(`SELECT 1 FROM ${receiptTable} WHERE action='deactivate-store'`).get()) {
      expect(optionalTriggerSql(f.db)).toEqual([]);
      observed = removalState(reader);
      throw new Error("fixture authority expired after removing the group");
    }
  });
  expect(observed).toEqual(before);
  expect(result).toMatchObject({ status: "held", code: "authority-stale" });
  expect(removalState(reader)).toEqual(before);
  expect(removalState(f.db)).toEqual(before);
  expect(sessionLayout.deactivateStore(f.db, args, f.guard)).toMatchObject({ status: "complete" });
  expect(optionalTriggerSql(reader)).toEqual([]);
});

it.each([
  ["a partial group", "DROP TRIGGER roam_decisions_capture_ai"],
  ["an edited group", "DROP TRIGGER roam_decisions_capture_ai; CREATE TRIGGER roam_decisions_capture_ai AFTER INSERT ON decisions BEGIN SELECT 1; END"],
  ["a wrong startup predicate", `DROP INDEX idx_roam_changes_startup_session_rows; ${sessionRowsIndex.replace(", 'status_pull_requests'", "")}`],
] as const)("refuses removal of %s without changing the store", (_condition, sql) => {
  const f = prepareFixture(true);
  const args = preparedForRemoval(f);
  f.db.exec(sql);
  const before = removalState(f.db);
  expect(sessionLayout.deactivateStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(removalState(f.db)).toEqual(before);
});

it.each([false, true])("does not treat an unreceipted group as prepared (present=%s)", installed => {
  const f = prepareFixture();
  if (installed) installGroup(f.db);
  const before = schemaObjects(f.db);
  expect(sessionLayout.deactivateStore(f.db, deactivateArgs(f.request, "a".repeat(64)), f.guard))
    .toMatchObject({ status: "held", code: "not-prepared" });
  expect(schemaObjects(f.db)).toEqual(before);
});

it("binds removal to the original prepare and the absent layout to its own exact receipt", () => {
  const f = prepareFixture(true);
  const args = preparedForRemoval(f);
  const before = removalState(f.db);
  const fork = signDeactivate({ ...args, request: { ...args.request, prepareReceiptDigest: "a".repeat(64) } });
  expect(sessionLayout.deactivateStore(f.db, fork, f.guard)).toMatchObject({ status: "held", code: "not-prepared" });
  const sameRelease = signDeactivate({ ...args, releaseId: f.request.releaseId });
  expect(sessionLayout.deactivateStore(f.db, sameRelease, f.guard)).toMatchObject({ status: "held", code: "step-conflict" });
  expect(removalState(f.db)).toEqual(before);
  expect(sessionLayout.deactivateStore(f.db, args, f.guard)).toMatchObject({ status: "complete" });
  const absent = removalState(f.db);
  expect(sessionLayout.deactivateStore(f.db, fork, f.guard)).toMatchObject({ status: "held", code: "step-conflict" });
  const otherWork = signDeactivate({ ...args, request: { ...args.request, step: { ...args.request.step, workId: BOX_STREAM } } });
  expect(sessionLayout.deactivateStore(f.db, otherWork, f.guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(removalState(f.db)).toEqual(absent);
  f.db.exec("DROP INDEX idx_roam_changes_startup_session");
  const missing = removalState(f.db);
  expect(sessionLayout.deactivateStore(f.db, args, f.guard)).toMatchObject({ status: "held", code: "layout-drift" });
  expect(removalState(f.db)).toEqual(missing);
});

it("serves legacy and prepared startup reads without rebuilding either index", () => {
  const f = prepareFixture(true);
  const { db } = f;
  expect(startupIndexes(db)).toEqual([]);
  const args = preparedForRemoval(f);
  insertRows(db);

  // The pre-O startup query forced this index and predicate. Its row set must
  // stay core-only even when the prepared startup query includes session rows.
  const legacyRead = () => db.prepare(`SELECT entity, row_key FROM roam_changes INDEXED BY idx_roam_changes_startup_session
    WHERE seq > ? AND seq <= ? AND entity IN ('sessions', 'runs', 'todos') AND writer_session = ? ORDER BY seq`)
    .raw().all(0, 4, SESSION);
  const core = [["sessions", SESSION]];
  const preparedSchema = db.pragma("schema_version");
  expect(legacyRead()).toEqual(core);
  expect(completeStartup(f, true)).toEqual([...core, ["decisions", "session-a/1"],
    ["status_reports", "session-a/2"], ["status_pull_requests", "session-a/github:example/repo/42"]]);
  expect(db.pragma("schema_version")).toBe(preparedSchema);

  expect(sessionLayout.deactivateStore(db, args, f.guard)).toMatchObject({ status: "complete" });
  const inactiveSchema = db.pragma("schema_version");
  expect(legacyRead()).toEqual(core);
  expect(completeStartup(f, true)).toEqual(core);
  expect(db.pragma("schema_version")).toBe(inactiveSchema);
});

it("keeps native rows, a tombstone, and an imported answer relayable in both inactive exporters", async () => {
  const f = prepareFixture(true);
  const { db, storeKey } = f;
  insertDecision(db, 2);
  db.prepare("UPDATE decisions SET state='answered', answer_json=?, answer_seq=1, answered_at=3, delivered_at=4").run(answer);
  const displaced = db.prepare("SELECT * FROM decisions").get();
  const args = preparedForRemoval(f);
  db.prepare("INSERT INTO status_reports VALUES (?,2,?,2)").run(SESSION, report.report_json);
  db.exec("DELETE FROM status_reports");

  const hub = replica();
  hub.db.prepare("UPDATE roam_meta SET store_key=?, hlc_ms=?").run(storeKey, NOW);
  insertDecision(hub.db);
  hub.db.prepare("UPDATE decisions SET number=2, state='answered', answer_json=?, answer_seq=1, answered_at=3, delivered_at=5").run(answer);
  installGroup(hub.db);
  expect(seedSession(hub.db, SESSION, 1, storeKey, LIMIT)).toEqual({ complete: true, through: 1 });
  const incoming = await exportBatch(hub.db, { after: 0, targetBytes: LIMIT, batchId: "import-before-removal" }, policy);
  const [imported] = rowsOf(incoming);
  await accept(f, incoming, { ...options, sessionHome: () => ({ ...boxHome, machineId: HUB }) });
  expect(readLocal(db, "decision-answer-collision", imported.changeId)).toEqual(displaced);
  expect(db.prepare("SELECT deleted FROM roam_versions WHERE entity='status_reports'").pluck().get()).toBe(1);
  const retained = await exportBatch(db, { after: 1, targetBytes: LIMIT, batchId: "retained-rows" }, policy);
  const records = rowsOf(retained);
  expect(records.map(row => [row.seq, row.entity, row.op])).toEqual([
    [2, "status_reports", "put"], [3, "status_reports", "delete"], [4, "decisions", "put"],
  ]);
  expect(records[2]).toEqual({ ...imported, seq: 4 });
  const before = removalState(db);
  expect(sessionLayout.deactivateStore(db, args, f.guard)).toMatchObject({ status: "complete" });
  const after = removalState(db);
  expect({ ...after, schema: before.schema, receipts: before.receipts }).toEqual(before);
  expect(readLocal(db, "decision-answer-collision", imported.changeId)).toEqual(displaced);

  db.exec("UPDATE decisions SET revision=revision+1");
  db.prepare("INSERT INTO status_reports VALUES (?,3,?,3)").run(SESSION, report.report_json);
  db.prepare("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES (?,?,?,?)").run(SESSION, pr.key, pr.url, pr.generation);
  expect(db.prepare("SELECT revision FROM decisions").pluck().get()).toBe(Number(imported.body!.revision) + 1);
  expect(db.prepare("SELECT version FROM status_reports").pluck().get()).toBe(3);
  expect(db.prepare("SELECT roam_key FROM status_pull_requests").pluck().get()).toBe(pr.roam_key);
  expect(removalState(db).changes).toEqual(before.changes);
  expect(removalState(db).versions).toEqual(before.versions);

  for (const relayRefs of [false, true] as const) {
    const position = { after: 1, batchId: `inactive-${relayRefs}`, ...(relayRefs ? { relayRefs } : {}) };
    const ordinary = await exportBatch(db, { ...position, targetBytes: LIMIT }, policy);
    const bulk = await exportBulkRows(db, { ...position, cutoffBytes: 1, maxBytes: LIMIT }, policy);
    if (!bulk) throw new Error("Expected retained rows in the inactive bulk export");
    const expected = relayRefs ? [...records.slice(0, 2), { seq: 4, relayedChangeId: imported.changeId }] : records;
    for (const artifact of [ordinary, bulk]) {
      expect(artifact.header).toMatchObject({ after: 1, through: 4, count: 3 });
      expect(rowsOf<BatchRecord>(artifact)).toEqual(expected);
    }
  }
  db.exec("UPDATE sessions SET name='After deactivation'");
  expect(ledger(db).slice(before.changes.length)).toEqual([{ entity: "sessions", row_key: SESSION, op: "put" }]);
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
  if (!activated) expect(rowTriggers(box.db)).toEqual([]);
});

it.each([true, false] as const)("exports a decision imported by an inactive box (relay refs=%s)", async relayRefs => {
  const hub = replica(), box = replica(BOX);
  seed(hub);
  installGroup(hub.db);
  insertDecision(hub.db);
  const outgoing = await exportBatch(hub.db, { after: 0, targetBytes: LIMIT, batchId: "decision" }, policy);
  expect(outgoing.header.count).toBe(1);
  await accept(box, outgoing);
  expect(rowTriggers(box.db)).toEqual([]);

  const request = { after: 0, batchId: "reply", ...(relayRefs ? { relayRefs } : {}) };
  const reply = await exportBatch(box.db, { ...request, targetBytes: LIMIT }, policy);
  const bulk = await exportBulkRows(box.db, { ...request, cutoffBytes: 1, maxBytes: LIMIT, batchId: "bulk-reply" }, policy);
  if (!bulk) throw new Error("Expected a bulk export of the same ledger row");
  const [original] = rowsOf(outgoing);
  const expected = relayRefs ? { seq: 1, relayedChangeId: original.changeId } : original;
  expect(rowsOf<BatchRecord>(reply)).toEqual([expected]);
  expect(rowsOf<BatchRecord>(bulk)).toEqual([expected]);
  await accept(hub, reply);
  expect(readPeerRowSkips(hub.db).get(BOX)).toEqual({ relayed: 1, home: 0, unauthorized: 0 });
});

const answer = '{"kind":"options","labels":["Test"]}';
const boxHome = { sessionId: SESSION, machineId: BOX, epoch: 1, moveId: null, updatedAt: 1 };
const fromBox = { ...options, sessionHome: () => boxHome };
const afterReturn = { ...options, sessionHome: () => ({ ...boxHome, machineId: HUB, epoch: 2 }) };

function boxPut(entity: SessionRow, seq: number, body: JsonObject & { roam_key: string } = bodies[entity]): RecordChange {
  return { ...record(entity), seq, rowKey: body.roam_key, body, changeId: `box-put-${seq}`,
    clock: { ms: NOW, count: seq, machine: BOX, stream: BOX_STREAM } };
}
function boxBatch(hub: ReplicaFixture, row: RecordChange): BatchArtifact {
  const header = { protocol: 1, schema: 14, senderMachine: BOX, senderStream: BOX_STREAM, storeKey: STORE,
    after: row.seq - 1, through: row.seq, count: 1, batchId: `box-batch-${row.seq}` } as const;
  const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(row)}\n`);
  return { header, file: writePrivateBatch(hub.root, bytes), byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

it.each([false, true])("moves aside only untracked answers (tracked=%s)", async tracked => {
  const hub = replica(), { db } = hub;
  // Install capture after the legacy rows to test that an apply emits no local tombstone.
  insertDecision(db, 2);
  db.prepare(`UPDATE decisions SET state='answered', answer_json=?, answer_seq=1, answered_at=3, note='Local evidence'`).run(answer);
  db.prepare(`INSERT INTO decisions(session_id,number,title,why,question,options_json,state,answer_json,answer_seq,answered_at,created_at,updated_at)
    SELECT session_id,2,title,why,question,options_json,'answered',answer_json,2,3,1,1 FROM decisions`).run();
  seed(hub);
  installGroup(db);
  if (tracked) seed(hub);
  const before = db.prepare("SELECT * FROM decisions WHERE number=1").get();
  const priorLedger = ledger(db);
  const owner = boxPut("decisions", 1, { ...decision, number: 2, roam_key: "session-a/2", state: "answered", answer_json: answer,
    answer_seq: 1, answered_at: 3, delivered_at: 4 });
  const batch = boxBatch(hub, owner);
  if (tracked) {
    await expect(accept(hub, batch, fromBox)).rejects.toThrow(/collision/i);
    expect(ledger(db)).toEqual(priorLedger);
    expect(db.prepare("SELECT * FROM decisions WHERE number=1").get()).toEqual(before);
    expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").get(BOX)).toBeUndefined();
    expect(readLocal(db, "decision-answer-collision", owner.changeId)).toBeUndefined();
    return;
  }
  await accept(hub, batch, fromBox);
  expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").pluck().get(BOX)).toBe(1);
  expect(readLocal(db, "decision-answer-collision", owner.changeId)).toEqual(before);
  expect(db.prepare("SELECT number,answer_seq,delivered_at FROM decisions").all()).toEqual([{ number: 2, answer_seq: 1, delivered_at: 4 }]);
  // A transcript receipt can exist without a DB acknowledgement. This answer
  // must not become pending under a new sequence.
  expect(db.prepare("SELECT number FROM decisions WHERE session_id=? AND state='answered' AND delivered_at IS NULL").all(SESSION)).toEqual([]);
  expect(ledger(db)).toEqual([{ entity: "decisions", row_key: "session-a/2", op: "put" }]);
  const exported = await exportBatch(db, { after: 0, targetBytes: LIMIT, batchId: "after-collision" }, policy);
  expect(rowsOf(exported)).toEqual([owner]);
});

function relayedDecision(box: ReplicaFixture): { batch: BatchArtifact; owner: RecordChange; before: unknown } {
  const { db } = box;
  insertDecision(db, 2);
  db.prepare("UPDATE decisions SET state='answered', answer_json=?, answer_seq=1, answered_at=3, note='Local evidence'").run(answer);
  const before = db.prepare("SELECT * FROM decisions WHERE number=1").get();
  installGroup(db);
  const owner = { ...boxPut("decisions", 1, { ...decision, number: 2, roam_key: "session-a/2", state: "answered",
    answer_json: answer, answer_seq: 1, answered_at: 3, delivered_at: 4 }),
    clock: { ms: NOW, count: 1, machine: THIRD, stream: BOX_STREAM } };
  const header = { protocol: 1, schema: 14, senderMachine: HUB, senderStream: HUB_STREAM, storeKey: STORE,
    after: 0, through: 1, count: 1, batchId: "relayed-decision" } as const;
  const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(owner)}\n`);
  const file = join(box.root, "relayed-decision.ndjson");
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  return { owner, before, batch: { header, file, byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") } };
}

it("archives an untracked answer when a box receives a third home's decision via the hub", async () => {
  const box = replica(BOX), { db } = box;
  const { batch, owner, before } = relayedDecision(box);
  await accept(box, batch, { ...options, sessionHome: () => ({ ...boxHome, machineId: THIRD }) });
  expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").pluck().get(HUB)).toBe(1);
  expect(readLocal(db, "decision-answer-collision", owner.changeId)).toEqual(before);
  expect(db.prepare("SELECT number,answer_seq,delivered_at FROM decisions").all()).toEqual([{ number: 2, answer_seq: 1, delivered_at: 4 }]);
  const exported = await exportBatch(db, { after: 0, targetBytes: LIMIT, batchId: "after-relayed-collision" }, policy);
  expect(rowsOf(exported)).toEqual([owner]);
});

it("fails closed when the receiving box is the decision's home", async () => {
  const box = replica(BOX), { db } = box;
  const { batch, owner, before } = relayedDecision(box);
  const priorLedger = ledger(db);
  await expect(accept(box, batch, { ...options, sessionHome: () => boxHome })).rejects.toThrow(/collision/i);
  expect(db.prepare("SELECT * FROM decisions WHERE number=1").get()).toEqual(before);
  expect(db.prepare("SELECT * FROM decisions WHERE number=2").get()).toBeUndefined();
  expect(readLocal(db, "decision-answer-collision", owner.changeId)).toBeUndefined();
  expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").get(HUB)).toBeUndefined();
  expect(ledger(db)).toEqual(priorLedger);
});

it.each(["decisions", "status_reports", "status_pull_requests"] as const)("only the current home can change an existing %s row", async entity => {
  const hub = replica(), { db } = hub;
  const answered = { ...decision, state: "answered", answer_json: answer, answer_seq: 1, answered_at: 3, delivered_at: 4 };
  const initial = boxPut(entity, 1, entity === "decisions" ? answered : bodies[entity]);
  await accept(hub, boxBatch(hub, initial), fromBox);
  const current = boxPut(entity, 2, entity === "decisions" ? { ...answered, delivered_at: 5 } : bodies[entity]);
  await accept(hub, boxBatch(hub, current), fromBox);
  expect(db.prepare("SELECT change_id FROM roam_versions WHERE entity=?").pluck().get(entity)).toBe(current.changeId);
  const before = db.prepare(`SELECT * FROM ${entity}`).get();

  // Use a new batch at the next cursor to exercise change-ID replay, not batch-receipt replay.
  await accept(hub, boxBatch(hub, { ...current, seq: 3 }), afterReturn);
  expect(readPeerRowSkips(db).get(BOX)).toBeUndefined();
  const stale = boxPut(entity, 4, entity === "decisions" ? { ...answered, delivered_at: null } : bodies[entity]);
  await accept(hub, boxBatch(hub, stale), afterReturn);
  expect(readPeerRowSkips(db).get(BOX)?.unauthorized).toBe(1);
  expect(db.prepare(`SELECT * FROM ${entity}`).get()).toEqual(before);
  await accept(hub, boxBatch(hub, { ...stale, seq: 5, changeId: "box-delete", op: "delete", body: null,
    clock: { ...stale.clock, count: 5 } }), afterReturn);
  expect(readPeerRowSkips(db).get(BOX)?.unauthorized).toBe(2);
  expect(db.prepare(`SELECT * FROM ${entity}`).get()).toEqual(before);
});

it.each([
  ["title", { title: "a".repeat(61) }],
  ...["a".repeat(61), "Other", "TYPE SOMETHING.", "Next", "test"].map(label => ["label", {
    options_json: JSON.stringify([{ label, effect: "Use this approach for the build." }, { label: "Test", effect: "Run the tests against the new inputs." }]),
  }] as const),
] as const)("rejects a decision %s that the local writer would reject (%j)", (_field, patch) => {
  const change = record("decisions");
  expect(batchRecord(change, STORE)).toEqual(change);
  expect(() => batchRecord({ ...change, body: { ...decision, ...patch } }, STORE)).toThrow(/decision/i);
});

it("accepts the local writer's 60-code-point boundary for title and label", () => {
  const text = "😀".repeat(60);
  const change = { ...record("decisions"), body: { ...decision, title: text,
    options_json: JSON.stringify([{ label: text, effect: "Run the build against the new inputs." }, { label: "Test", effect: "Run the tests against the new inputs." }]) } };
  expect(batchRecord(change, STORE)).toEqual(change);
});

it("rejects ambiguous session row keys with a slash in the writer session", () => {
  const writerSession = "session-a/alias", rowKey = `${writerSession}/${pr.key}`;
  const change = { ...record("status_pull_requests"), writerSession, rowKey };
  expect(() => batchRecord({ ...change, body: { ...pr, roam_key: rowKey, session_id: writerSession } }, STORE)).toThrow(/session row key/);
  expect(() => batchRecord({ ...change, op: "delete", body: null }, STORE)).toThrow(/session row key/);
});

it.each([
  ["ado:example/mixedproject/mixedrepo/42", "https://dev.azure.com/example/MixedProject/_git/MixedRepo/pullrequest/42"],
  ["ado:example/team%20alpha/mixed%20repo/42", "https://dev.azure.com/example/Team%20Alpha/_git/Mixed%20Repo/pullrequest/42"],
])("accepts canonical ADO URL and tombstone for %s", (key, url) => {
  const rowKey = `${SESSION}/${key}`;
  const change = { ...record("status_pull_requests"), rowKey, body: { ...pr, roam_key: rowKey, key, url } };
  expect(batchRecord(change, STORE)).toEqual(change);
  const removed = { ...change, op: "delete", body: null };
  expect(batchRecord(removed, STORE)).toEqual(removed);
});

it.each([
  "https://example.visualstudio.com/Project/_git/Repo/pullrequest/42",
  "https://dev.azure.com/example/Project/_git/Repo/pullrequest/42/",
  "https://dev.azure.com/example/Project/_git/Repo/pullrequest/42?view=1",
  "https://dev.azure.com/example/%50roject/_git/Repo/pullrequest/42",
  "https://dev.azure.com/example/Project/_git/Re%2Fpo/pullrequest/42",
])("rejects a noncanonical ADO row URL: %s", url => {
  const key = "ado:example/project/repo/42", rowKey = `${SESSION}/${key}`;
  expect(() => batchRecord({ ...record("status_pull_requests"), rowKey, body: { ...pr, roam_key: rowKey, key, url } }, STORE)).toThrow(/identity/);
});

it.each([
  ["unknown recommendation", { recommended_json: '{"label":"Ship","reason":"Review is complete."}' }],
  ["multi-option single-select answer", { state: "answered", answer_seq: 1, answered_at: 3, answer_json: '{"kind":"options","labels":["Build","Test"]}' }],
  ["withdraw reason on answered row", { state: "answered", answer_seq: 1, answered_at: 3, answer_json: answer, withdraw_reason: "Canceled" }],
  ["answer sequence on open row", { answer_seq: 1 }],
] as const)("rejects an invalid decision with %s", (_field, patch) => {
  expect(() => batchRecord({ ...record("decisions"), body: { ...decision, ...patch } }, STORE)).toThrow(/decision/i);
});
