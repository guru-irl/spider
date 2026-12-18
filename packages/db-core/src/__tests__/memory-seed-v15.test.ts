import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { scratchDbPath } from "../testutil";
import { applyMappingBatch } from "../roam/apply";
import { HARD_BATCH_BYTES, validateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch } from "../roam/export";
import { GENERATED_TRIGGERS } from "../roam/generated";
import { enableMemoryCapture } from "../roam/seed";
import type { StoreKey } from "../roam/types";

const sourceMachine = "00000000-0000-4000-8000-000000000001";
const targetMachine = "00000000-0000-4000-8000-000000000002";
const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));
const options = { hubMachine: sourceMachine, now: Number.MAX_SAFE_INTEGER,
  sessionHome: () => null, effects: createReplicaEffects(() => {}) };
const cases = [
  { scope: "global", key: "global", table: "global_memory" },
  { scope: "repo", key: "repo:example", table: "memory" },
] as const;

function stores(scope: "global" | "repo") {
  const root = mkdtempSync(join(dirname(scratchDbPath("memory-seed-v15")), "memory-seed-v15-"));
  const handles: Db[] = [];
  onTestFinished(() => {
    try { for (const db of handles) db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  function create(machineId: string): Db {
    const db = openDb(join(root, `${handles.length}.db`));
    handles.push(db);
    migrate(db, scope, { machineId, globalRoot: root });
    return db;
  }
  return { create };
}

function addRows(db: Db, table: string) {
  db.exec(`INSERT INTO ${table} (uuid,category,content,status,created_at)
    VALUES ('a','insight','first','active',1), ('b','preference','second','archived',2)`);
}

function rows(db: Db, table: string) {
  return db.prepare(`SELECT uuid,category,content,status,created_at FROM ${table} ORDER BY uuid`).all();
}

function meta(db: Db) {
  return db.prepare("SELECT store_key,capture_enabled,importing FROM roam_meta").get();
}

async function transfer(db: Db, key: StoreKey, after: number, batchId: string) {
  const artifact = await exportBatch(db, { after, batchId, targetBytes: HARD_BATCH_BYTES }, policy);
  const senderStream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const checked = await validateBatch(artifact, { storeKey: key, senderMachine: sourceMachine,
    senderStream, now: options.now });
  const records = readFileSync(checked.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  return { checked, records };
}

for (const { scope, key, table } of cases) {
  it(`seeds and transfers ${scope} memory once, then transfers captured changes`, async () => {
    const { create } = stores(scope);
    const source = create(sourceMachine), target = create(targetMachine);
    addRows(source, table);
    source.prepare(`UPDATE ${table} SET link='ref',source='user',confidence=0.75,updated_at=4,
      justification='reason',evidence='proof',machine_id=? WHERE uuid='a'`).run(sourceMachine);
    if (scope === "repo") source.exec("UPDATE memory SET session_id='session' WHERE uuid='a'");
    expect(meta(source)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    expect(source.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    enableMemoryCapture(source, key);
    expect(meta(source)).toEqual({ store_key: key, capture_enabled: 1, importing: 0 });
    const seed = await transfer(source, key, 0, "seed");
    expect(seed.checked.header).toMatchObject({ schema: SCHEMA_VERSION, after: 0, through: 2, count: 2 });
    expect(seed.records.map(record => [record.entity, record.rowKey, record.op, record.schema,
      record.writerSession, record.writerEpoch, record.body.content])).toEqual([
      [table, "a", "put", SCHEMA_VERSION, null, null, "first"],
      [table, "b", "put", SCHEMA_VERSION, null, null, "second"],
    ]);
    enableMemoryCapture(source, key);
    expect(source.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(2);
    expect(applyMappingBatch(target, seed.checked, options).through).toBe(2);
    expect(applyMappingBatch(target, seed.checked, options).applyMs).toBeNull();
    expect(rows(target, table)).toEqual([
      { uuid: "a", category: "insight", content: "first", status: "active", created_at: 1 },
      { uuid: "b", category: "preference", content: "second", status: "archived", created_at: 2 },
    ]);
    expect(target.prepare(`SELECT link,source,confidence,updated_at,justification,evidence,machine_id,
      ${scope === "global" ? "scope" : "session_id"} AS memory_scope FROM ${table} WHERE uuid='a'`).get()).toEqual({
      link: "ref", source: "user", confidence: 0.75, updated_at: 4, justification: "reason", evidence: "proof",
      machine_id: sourceMachine, memory_scope: scope === "global" ? "global" : "session",
    });
    expect(meta(target)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    source.exec(`UPDATE ${table} SET content='changed' WHERE uuid='a';
      DELETE FROM ${table} WHERE uuid='b';
      INSERT INTO ${table} (uuid,category,content,status,created_at) VALUES ('c','insight','third','staged',3)`);
    const delta = await transfer(source, key, 2, "delta");
    expect(delta.checked.header).toMatchObject({ schema: SCHEMA_VERSION, after: 2, through: 5, count: 3 });
    expect(delta.records.map(record => [record.rowKey, record.op, record.schema, record.body?.content ?? null])).toEqual([
      ["a", "put", SCHEMA_VERSION, "changed"], ["b", "delete", SCHEMA_VERSION, null], ["c", "put", SCHEMA_VERSION, "third"],
    ]);
    applyMappingBatch(target, delta.checked, options);
    applyMappingBatch(target, delta.checked, options);
    enableMemoryCapture(source, key);
    expect(source.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(5);
    expect(rows(target, table)).toEqual([
      { uuid: "a", category: "insight", content: "changed", status: "active", created_at: 1 },
      { uuid: "c", category: "insight", content: "third", status: "staged", created_at: 3 },
    ]);
    expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(5);
    expect(meta(target)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    if (scope === "repo") {
      expect(target.prepare("SELECT uuid,content FROM memory_fts ORDER BY uuid").all()).toEqual([{ uuid: "a", content: "changed" }]);
    }
  });

  it(`rejects invalid keys without enabling ${scope} capture`, () => {
    const db = stores(scope).create(sourceMachine);
    addRows(db, table);
    for (const invalid of ["worktree:example:main", "repo:"] as StoreKey[]) {
      expect(() => enableMemoryCapture(db, invalid)).toThrow(/invalid/i);
    }
    expect(meta(db)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(rows(db, table)).toHaveLength(2);
  });

  it(`refuses ${scope} capture during import or under a different store key`, () => {
    const { create } = stores(scope);
    const importing = create(sourceMachine);
    addRows(importing, table);
    importing.exec("UPDATE roam_meta SET importing=1");
    expect(() => enableMemoryCapture(importing, key)).toThrow(/import/i);
    expect(meta(importing)).toEqual({ store_key: null, capture_enabled: 0, importing: 1 });
    expect(importing.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);

    const bound = create(sourceMachine);
    addRows(bound, table);
    const other = "repo:other";
    bound.prepare("UPDATE roam_meta SET store_key=?").run(other);
    expect(() => enableMemoryCapture(bound, key)).toThrow(/store key/i);
    expect(meta(bound)).toEqual({ store_key: other, capture_enabled: 0, importing: 0 });
    expect(bound.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  });

  it(`rejects an incomplete ${scope} layout and wrong schema without enabling capture`, () => {
    const { create } = stores(scope);
    const wrong = create(sourceMachine);
    addRows(wrong, table);
    wrong.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`);
    expect(() => enableMemoryCapture(wrong, key)).toThrow();
    expect(meta(wrong)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    expect(wrong.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);

    const incomplete = create(sourceMachine);
    addRows(incomplete, table);
    incomplete.exec(`DROP TRIGGER ${GENERATED_TRIGGERS[scope][0].name}`);
    expect(() => enableMemoryCapture(incomplete, key)).toThrow();
    expect(meta(incomplete)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    expect(incomplete.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  });

  it(`rolls back a partial ${scope} seed and converges after retry`, () => {
    const db = stores(scope).create(sourceMachine);
    addRows(db, table);
    db.exec(`CREATE TEMP TRIGGER fail_seed BEFORE INSERT ON main.roam_changes
      WHEN NEW.row_key='b' BEGIN SELECT RAISE(ABORT,'seed failure'); END`);
    expect(() => enableMemoryCapture(db, key)).toThrow(/seed failure/);
    expect(meta(db)).toEqual({ store_key: null, capture_enabled: 0, importing: 0 });
    expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM roam_versions").pluck().get()).toBe(0);
    db.exec("DROP TRIGGER temp.fail_seed");
    enableMemoryCapture(db, key);
    enableMemoryCapture(db, key);
    expect(db.prepare("SELECT row_key,schema_version FROM roam_changes ORDER BY seq").all()).toEqual([
      { row_key: "a", schema_version: SCHEMA_VERSION }, { row_key: "b", schema_version: SCHEMA_VERSION },
    ]);
  });
}
