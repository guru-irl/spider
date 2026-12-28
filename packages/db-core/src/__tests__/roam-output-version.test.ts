import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { scratchDbPath } from "../testutil";
import {
  enqueueMemoryReplay, enqueueRepoMemoryStart, ensureScopedStartupIndex, exportBatch,
  exportBulkRows, exportScopedExchange,
} from "../roam/export";
import { readLocal, writeLocal } from "../roam/local-state";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import { canonicalScopedJson, readUpgrade } from "../roam/upgrade-store-proof";
import type { ScopedIntent, ScopedPresentReceiver } from "../roam/scoped-types";
import { enableMemoryCapture, seedSession } from "../roam/seed";
import type { ExportPolicy, Scope } from "../roam/types";

const machineId = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const project = "worktree:example:main";
const policy: ExportPolicy = { encode: (_, body) => body };
const limit = 65536;
const request = { after: 0, batchId: "batch", targetBytes: limit };
const bulk = { ...request, cutoffBytes: 1, maxBytes: limit };
const wrongVersion = `schema ${SCHEMA_VERSION}`;

function source(scope: Scope): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("output")), "output-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "source.db"));
migrate(db, scope, { machineId, globalRoot: root });
  expect(db.pragma("user_version")).toBe(SCHEMA_VERSION);
  return db;
}

function unchanged(db: Db) {
  const before = db.raw.serialize();
  return () => {
    expect(db.raw.inTransaction).toBe(false);
    expect(db.raw.serialize().equals(before)).toBe(true);
    expect(existsSync(join(dirname(db.raw.name), ".roam-batches"))).toBe(false);
  };
}

function startup({ store, instance }: ScopedPresentReceiver): ScopedIntent {
  const digest = "a".repeat(64), moveId = `v0-${store.stream}`;
  return {
    phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: "owner", moveId,
    expectedHome: { sessionId: "owner", machineId, epoch: 2, moveId, updatedAt: 1, state: "moving", destination },
    hubMachine: machineId, sourceMachine: machineId, destinationMachine: destination,
    cursor: { sender: store, after: 0, receiver: { kind: "present", store: { ...store, machineId: destination }, instance: digest } },
    startup: { version: 1, through: 1, sourceInstance: instance, capture: digest },
  };
}

const session = `INSERT INTO sessions(id,started_at,origin_machine) VALUES ('owner',1,'${machineId}')`;
const memory = "INSERT INTO memory(uuid,category,content,created_at) VALUES ('m','insight','note',1)";

it("keeps session seed and startup output on the current schema", () => {
  const db = source("worktree");
  db.exec(session);
  expect(seedSession(db, "owner", 1, project, limit)).toEqual({ complete: true, through: 1 });
  ensureScopedStartupIndex(db);
  const intent = startup(readScopedStoreIdentity(db));
  const frame = exportScopedExchange(db, intent, policy, limit);
  expect(validateScopedFrame(frame, intent, limit).records).toMatchObject([{ entity: "sessions", schema: SCHEMA_VERSION }]);
});

it("preserves current memory replay and emits ordinary and bulk rows", async () => {
  const db = source("repo");
  db.exec(memory);
  enableMemoryCapture(db, "repo:example");
  enqueueMemoryReplay(db, 1);
  enqueueMemoryReplay(db, 1);
  const batch = await exportBatch(db, request, policy);
  const spool = await exportBulkRows(db, bulk, policy);
  if (!spool) throw new Error("Missing bulk artifact");
  for (const artifact of [batch, spool]) {
    expect(artifact.header).toMatchObject({ schema: SCHEMA_VERSION, count: 2, through: 2 });
    const rows = readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
    expect(rows).toMatchObject([{ schema: SCHEMA_VERSION, entity: "memory" }, { schema: SCHEMA_VERSION, entity: "memory" }]);
  }
});

it("publishes all sealed winners once", () => {
  const db = source("repo"), key = "repo:example";
  enableMemoryCapture(db, key);
  const insert = db.prepare("INSERT INTO memory(uuid,category,content,status,link,created_at) VALUES (?,'insight',?,?,?,1)");
  for (const status of ["active", "archived", "staged", "rejected"]) insert.run(status, `${status} content`, status, "https://example.invalid");
  insert.run("deleted", "deleted content", "active", null);
  db.exec("DELETE FROM memory WHERE uuid='deleted'");
  insert.run("updated", "old content", "active", null);
  insert.run("alias", "alias content", "active", null);
  insert.run("occupied", "occupied content", "active", null);
  const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const change = db.prepare("SELECT change_id FROM roam_versions WHERE entity='memory' AND row_key=?");
  const alias = (change.get("alias") as { change_id: string }).change_id;
  const occupied = (change.get("occupied") as { change_id: string }).change_id;
  db.prepare("UPDATE roam_changes SET change_id=? WHERE change_id=?").run(`memory-replay-v1:${alias}`, alias);
  db.prepare("UPDATE roam_versions SET change_id=? WHERE change_id=?").run(`memory-replay-v1:${alias}`, alias);
  db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json)
    SELECT ? || change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
      writer_session,writer_epoch,schema_version,body_json,wire_json FROM roam_changes WHERE change_id=?`)
    .run("memory-replay-v1:", occupied);
  db.prepare("UPDATE roam_changes SET origin_machine=? WHERE row_key='archived'").run(destination);
  db.prepare("UPDATE roam_versions SET origin_machine=? WHERE row_key='archived'").run(destination);
  const cut = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const initial = readUpgrade(db), digest = "a".repeat(64);
  const proof = { ...initial, kind: "upgrade", key, release: digest, manifest: digest, backup: digest, inventory: digest,
    roots: digest, dispositions: [], cut: { machine: machineId, key, instance: initial.instance, stream, through: cut, digest } };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  db.prepare("UPDATE memory SET content='new content' WHERE uuid='updated'").run();
  const before = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const versionsBefore = db.prepare("SELECT * FROM roam_versions ORDER BY entity,row_key").all();
  const eligible = db.prepare(`SELECT v.row_key FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
    WHERE v.entity='memory' AND c.seq<=? ORDER BY c.seq`).all(cut);
  db.raw.transaction(() => writeLocal(db, "memory-replay-v1", stream, true)).immediate();
  expect(() => enqueueRepoMemoryStart(db, destination, key, stream, cut)).toThrow();
  expect(() => enqueueRepoMemoryStart(db, machineId, key, stream, cut + 1)).toThrow();
  db.prepare("INSERT INTO roam_cursors VALUES ('','mapping-fence',0)").run();
  expect(() => enqueueRepoMemoryStart(db, machineId, key, stream, cut)).toThrow();
  db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run();
  db.prepare("UPDATE roam_versions SET hlc_count=hlc_count+1 WHERE row_key='active'").run();
  expect(() => enqueueRepoMemoryStart(db, machineId, key, stream, cut)).toThrow(/Unproved/);
  db.prepare("UPDATE roam_versions SET hlc_count=hlc_count-1 WHERE row_key='active'").run();
  db.prepare("UPDATE roam_changes SET change_id=? WHERE change_id=?")
    .run(`memory-replay-v1:repo-cut-v1:${alias}`, `memory-replay-v1:${occupied}`);
  expect(() => enqueueRepoMemoryStart(db, machineId, key, stream, cut)).toThrow();
  expect(db.prepare("SELECT max(seq) FROM roam_changes").pluck().get()).toBe(before);
  expect(readLocal(db, "repo-memory-start-v1", JSON.stringify([stream, cut]))).toBeUndefined();
  db.prepare("UPDATE roam_changes SET change_id=? WHERE change_id=?")
    .run(`memory-replay-v1:${occupied}`, `memory-replay-v1:repo-cut-v1:${alias}`);
  db.exec(`CREATE TEMP TRIGGER fail_repo_start BEFORE INSERT ON roam_cursors
    WHEN NEW.peer_stream LIKE 'spider-local:repo-memory-start-v1:%' BEGIN SELECT RAISE(ABORT,'marker fault'); END`);
  expect(() => enqueueRepoMemoryStart(db, machineId, key, stream, cut)).toThrow("marker fault");
  expect(db.prepare("SELECT max(seq) FROM roam_changes").pluck().get()).toBe(before);
  expect(readLocal(db, "repo-memory-start-v1", JSON.stringify([stream, cut]))).toBeUndefined();
  db.exec("DROP TRIGGER fail_repo_start");
  const after = enqueueRepoMemoryStart(db, machineId, key, stream, cut);
  const second = enqueueRepoMemoryStart(db, machineId, key, stream, cut);
  expect(after - before).toBe(eligible.length);
  expect(second).toBe(after);
  expect(db.prepare("SELECT * FROM roam_versions ORDER BY entity,row_key").all()).toEqual(versionsBefore);
  const copies = db.prepare("SELECT change_id,row_key,op,origin_machine FROM roam_changes WHERE seq>? ORDER BY seq").all(before) as
    Array<{ change_id: string; row_key: string; op: string; origin_machine: string }>;
  expect(copies.map(row => row.row_key)).toEqual(eligible.map(row => (row as { row_key: string }).row_key));
  expect(copies.find(row => row.row_key === "alias")?.change_id).toBe(`memory-replay-v1:repo-cut-v1:${alias}`);
  expect(copies.find(row => row.row_key === "occupied")?.change_id).toBe(`memory-replay-v1:repo-cut-v1:${occupied}`);
  expect(copies.find(row => row.row_key === "deleted")?.op).toBe("delete");
  expect(copies.find(row => row.row_key === "archived")?.origin_machine).toBe(destination);
  expect(copies.some(row => row.row_key === "updated")).toBe(false);
});

it("reads the repository start marker and head from one snapshot", () => {
  const db = source("repo"), key = "repo:example";
  enableMemoryCapture(db, key);
  db.exec(memory);
  const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const cut = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const initial = readUpgrade(db), digest = "a".repeat(64);
  const proof = { ...initial, kind: "upgrade", key, release: digest, manifest: digest, backup: digest, inventory: digest,
    roots: digest, dispositions: [], cut: { machine: machineId, key, instance: initial.instance, stream, through: cut, digest } };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  const writer = openDb(db.raw.name);
  db.pragma("busy_timeout = 100");
  let published = 0;
  const interleaved: Db = { ...db, prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith("SELECT coalesce(max(seq), 0) AS seq FROM roam_changes")) return statement;
    return new Proxy(statement, { get(target, property, receiver) {
      if (property !== "get") return Reflect.get(target, property, receiver);
      return (...args: unknown[]) => {
        const row = target.get(...args);
        if (!published) published = enqueueRepoMemoryStart(writer, machineId, key, stream, cut);
        return row;
      };
    } });
  } };
  try {
    expect(enqueueRepoMemoryStart(interleaved, machineId, key, stream, cut)).toBe(published);
    expect(published).toBeGreaterThan(cut);
    expect(db.prepare("SELECT count(*) FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:repo-cut-v1:%'").pluck().get()).toBe(1);
    writer.raw.transaction(() => {
      expect(enqueueRepoMemoryStart(db, machineId, key, stream, cut)).toBe(published);
    }).immediate();
  } finally { writer.close(); }
});

it("rejects an unbound future source by version even before choosing a bulk transfer", async () => {
  const db = source("repo");
  db.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`);
  const check = unchanged(db);
  await expect.soft(exportBatch(db, request, policy)).rejects.toThrow(wrongVersion);
  await expect.soft(exportBulkRows(db, { ...bulk, cutoffBytes: limit }, policy)).rejects.toThrow(wrongVersion);
  check();
});

it("still records a trigger diagnosis on a current store", () => {
  const db = source("repo");
  enableMemoryCapture(db, "repo:example");
  db.exec("DROP TRIGGER roam_meta_clock_bu");
  expect(() => enableMemoryCapture(db, "repo:example")).toThrow(/drift/i);
  expect(db.prepare("SELECT capture_enabled, problem FROM roam_meta").get()).toEqual({
    capture_enabled: 0, problem: expect.stringContaining("roam_meta_clock_bu"),
  });
});

// Keep the entire layout and stream compatible. Only the version pin differs.
it("does not export even an empty compatible store under an unknown version", async () => {
  const db = source("repo");
  enableMemoryCapture(db, "repo:example");
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  await expect.soft(exportBatch(db, request, policy)).rejects.toThrow(wrongVersion);
  await expect.soft(exportBulkRows(db, bulk, policy)).rejects.toThrow(wrongVersion);
  check();
});

it("does not seed compatible memory under an unknown version", () => {
  const db = source("repo");
  db.exec(memory);
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  expect.soft(() => enableMemoryCapture(db, "repo:example")).toThrow(wrongVersion);
  check();
});

it("does not install a startup index or seed a compatible session under an unknown version", () => {
  const db = source("worktree");
  db.exec(session);
  db.exec("PRAGMA user_version=16");
  const check = unchanged(db);
  expect.soft(() => ensureScopedStartupIndex(db)).toThrow(wrongVersion);
  expect.soft(() => seedSession(db, "owner", 1, project, limit)).toThrow(wrongVersion);
  check();
});
