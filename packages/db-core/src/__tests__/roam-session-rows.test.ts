import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly, type Db } from "../db";
import { migrate } from "../migrate";
import { applyBatch, readPeerRowSkips } from "../roam/apply";
import { batchRecord, HARD_BATCH_BYTES, parseRoamJson, validateBatch, writePrivateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { ensureScopedStartupIndex, exportBatch, exportBulkRows, exportScopedExchange } from "../roam/export";
import * as generated from "../roam/generated";
import { prepareStore, validateRoamLayout } from "../roam/layout";
import { readLocal } from "../roam/local-state";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedIntent } from "../roam/scoped-types";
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
    planDigest: "1".repeat(64), operationId: "2".repeat(64), hubMachine: HUB, sourceMachine: HUB, destinationMachine: BOX,
    expectedHome: { sessionId: SESSION, moveId, machineId: HUB, epoch: 2, updatedAt: 2, state: "moving", destination: BOX },
    cursor: { sender: store, receiver: { kind: "present", store: { storeKey: STORE, machineId: BOX, stream: BOX_STREAM }, instance: "3".repeat(64) }, after: 0 },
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
  const storeKey = "worktree:fixture:main";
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
  return { ...fixture, request, guard };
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
  const { instanceDigest: _privateDigest, ...publicTarget } = request.target;
  expect(prepareStore(db, request, guard)).toEqual({ version: 1, action: "prepare-store", releaseId: request.releaseId,
    target: publicTarget, requestDigest: request.requestDigest, status: "held", code, lastReceiptDigest: null, feed: null });
  expect(schemaObjects(db)).toEqual(before);
  expect(ledger(db)).toEqual([]);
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
