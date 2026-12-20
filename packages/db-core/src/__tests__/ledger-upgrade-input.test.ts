import { createHash } from "node:crypto";
import fs, { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly, type Db } from "../db";
import { assessHistory, classifyHistory, collectChildBindings, inspectLegacy, inspectLegacyFile, resolveRoot, retiredNativeCopy, verifyInputs, type CohortEvidence, type OriginFiles, type RootEvidence, type StoreEvidence } from "../roam/upgrade-input";
import { canonicalScopedJson, readScopedStoreIdentity } from "../roam/scoped-prefix";
import { projectRunEvents } from "../roam/upgrade-event-evidence";
import { assertInventoryTransaction } from "../roam/upgrade-state";
import { createReplica } from "./roam-v14-replica";
import { collectOffline } from "../../../roam/src/ledger-upgrade-inventory";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FORK = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EVENT = "a".repeat(32);
const FORK_EVENT = "b".repeat(32);

function directoryBytes(directory: string) {
  return Object.fromEntries(readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name)).toString("base64")]));
}

it("inventories a closed v14 file without changing its bytes or omitting legacy evidence", () => {
  const f = createReplica("worktree", A);
  const { db } = f;
  const file = db.raw.name;
  const stream = (db.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
  session(db, "owner"); session(db, "empty");
  // Model a row left before the v14 UUID backfill, not the fixture's insert trigger.
  db.exec("DROP TRIGGER roam_todos_uuid_fill");
  db.prepare("INSERT INTO todos(id,session_id,seq,text,done,created_at,updated_at,uuid) VALUES (?,?,?,?,?,?,?,?)")
    .run(41, "owner", 3, "unlogged open", 0, 10, null, null);
  db.prepare("INSERT INTO todos(id,session_id,seq,text,done,created_at,updated_at,uuid) VALUES (?,?,?,?,?,?,?,?)")
    .run(42, "owner", 4, "closed text", 1, 11, 12, "closed-id");
  run(db, RUN, "owner", EVENT, { version: 1, history: { machineId: A } });
  db.prepare("INSERT INTO roam_sessions VALUES ('owner',1,'retired',NULL,NULL)").run();
  db.prepare("INSERT INTO roam_seed_progress VALUES ('owner','todos','4',1)").run();
  db.prepare(`INSERT INTO roam_changes(seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json) VALUES (7,'gone','todos','deleted-key','delete',1,0,?,?,'owner',1,14,NULL,NULL)`)
    .run(A, stream);
  db.prepare("INSERT INTO roam_versions VALUES ('todos','deleted-key','gone',1,0,?,?,1)").run(A, stream);
  db.prepare("INSERT INTO roam_cursors VALUES (?,?,5)").run(B, stream);
  db.prepare("INSERT INTO roam_receipts VALUES (?,?,?,0,5,?,13)").run(B, "batch", stream, "a".repeat(64));
  expect(() => readScopedStoreIdentity(db)).toThrow(/schema 15/);
  db.close();
  const before = directoryBytes(f.root);
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const result = inspectLegacyFile(file, "worktree", options);
  expect(result.kind).toBe("present");
  if (result.kind !== "present") throw new Error("Expected a present file");
  const inventory = result.inventory;
  expect(inventory).toMatchObject({ version: 14, scope: "worktree", machine: A, stream,
    storeKey: f.storeKey, nativeProject: null, head: 7,
    file: { path: file, instance: expect.stringMatching(/^[0-9a-f]{64}$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const physical = statSync(file, { bigint: true });
  const fields = [realpathSync(file), String(physical.dev), String(physical.ino)];
  if (physical.birthtimeNs !== 0n) fields.push(String(physical.birthtimeNs));
  expect(inventory.file.instance).toBe(createHash("sha256").update(JSON.stringify(fields)).digest("hex"));
  expect(inventory.file.sha256).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
  expect(inventory.tables.sessions?.rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: "owner" }), expect.objectContaining({ id: "empty" })]));
  expect(inventory.tables.todos?.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 41, session_id: "owner", seq: 3, text: "unlogged open", done: 0, created_at: 10, updated_at: null, uuid: null }),
    expect.objectContaining({ id: 42, seq: 4, text: "closed text", done: 1, created_at: 11, updated_at: 12, uuid: "closed-id" }),
  ]));
  expect(inventory.tables.runs?.rows).toEqual([expect.objectContaining({ id: RUN, session_id: "owner" })]);
  expect(inventory.tables.run_events?.rows).toEqual([expect.objectContaining({ uuid: EVENT, run_id: RUN, type: "child_transcript" })]);
  expect(inventory.tables.roam_sessions?.rows).toEqual([expect.objectContaining({ session_id: "owner", state: "retired" })]);
  expect(inventory.tables.roam_seed_progress?.rows).toEqual([expect.objectContaining({ session_id: "owner", last_key: "4" })]);
  expect(inventory.tables.roam_changes?.rows).toEqual([expect.objectContaining({ seq: 7, row_key: "deleted-key", op: "delete" })]);
  expect(inventory.tables.roam_versions?.rows).toEqual([expect.objectContaining({ row_key: "deleted-key", deleted: 1 })]);
  expect(inventory.tables.roam_cursors?.rows).toEqual([expect.objectContaining({ peer_machine: B, last_seq: 5 })]);
  expect(inventory.tables.roam_receipts?.rows).toEqual([expect.objectContaining({ peer_machine: B, through_seq: 5 })]);
  expect(inspectLegacyFile(file, "worktree", options)).toEqual(result);
  expect(directoryBytes(f.root)).toEqual(before);
});

it("commits every event while retaining only ordered child locators in compact inventory", () => {
  const f = createReplica("worktree", A);
  const file = f.db.raw.name;
  session(f.db, "owner");
  run(f.db, RUN, "owner", EVENT, { version: 1, history: { machineId: A } });
  f.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,NULL,'owner',2,'message',?)")
    .run("c".repeat(32), "private ordinary payload");
  f.db.close();
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 as const };
  const read = () => {
    const result = inspectLegacyFile(file, "worktree", options);
    if (result.kind !== "present") throw new Error("Missing fixture");
    return result.inventory;
  };
  const compact = read();
  const table = compact.tables.run_events!;
  expect(table.projection).toMatchObject({ kind: "locators-v1", total: 2, owners: [["c".repeat(32), "owner"]],
    allRowsSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(table.rows).toEqual([expect.objectContaining({ uuid: EVENT, type: "child_transcript" })]);
  expect(JSON.stringify(compact)).not.toContain("private ordinary payload");
  expect(read()).toEqual(compact);
  const full = inspectLegacyFile(file, "worktree", { scratchRoot: options.scratchRoot });
  if (full.kind !== "present") throw new Error("Missing fixture");
  expect(full.inventory.tables.run_events!.rows).toHaveLength(2);
  expect(full.inventory.tables.run_events).not.toHaveProperty("projection");
  const db = openDb(file, { fileMustExist: true });
  try { db.prepare("UPDATE run_events SET payload='changed' WHERE type='message'").run(); } finally { db.close(); }
  const changed = read();
  expect(changed.tables.run_events!.rows).toEqual(table.rows);
  expect(changed.tables.run_events!.projection?.allRowsSha256).not.toBe(table.projection?.allRowsSha256);
});

it("commits SQLite storage types as well as equal-looking event values", () => {
  const f = createReplica("worktree", A), path = join(f.root, "types.db"), db = openDb(path);
  try { db.exec(`CREATE TABLE run_events(id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload BLOB);
    INSERT INTO run_events VALUES(1,'event',NULL,'owner','message',1);
    INSERT INTO run_events VALUES(2,'child','run','owner','child_transcript',X'00FF'); PRAGMA user_version=14`); }
  finally { db.close(); }
  const read = () => {
    const result = inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
    if (result.kind !== "present") throw new Error("Missing fixture");
    return result.inventory.tables.run_events!;
  };
  const integer = read();
  expect(integer.rows[0].payload).toEqual({ blobBase64: "AP8=" });
  const changed = openDb(path, { fileMustExist: true });
  try { changed.exec("UPDATE run_events SET payload=1.0 WHERE id=1"); } finally { changed.close(); }
  const real = read();
  expect(real.rows).toEqual(integer.rows);
  expect(real.projection!.owners).toEqual(integer.projection!.owners);
  expect(real.projection!.allRowsSha256).not.toBe(integer.projection!.allRowsSha256);
});

it("detects a same-count omitted-column mutation in a logical backup", () => {
  const f = createReplica("worktree", A), source = f.db.raw.name, backup = join(f.root, "backup.db");
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary,payload) VALUES (?,'owner',1,'message','before','payload')").run(EVENT);
  f.db.close();
  copyFileSync(source, backup);
  const read = (file: string) => {
    const result = inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
    if (result.kind !== "present") throw new Error("Missing fixture");
    return result.inventory.tables.run_events!;
  };
  const original = read(source);
  expect(read(backup)).toEqual(original);
  const db = openDb(backup, { fileMustExist: true });
  try { db.prepare("UPDATE run_events SET summary='after' WHERE uuid=?").run(EVENT); } finally { db.close(); }
  const changed = read(backup);
  expect(changed.rows).toEqual(original.rows);
  expect(changed.projection!.owners).toEqual(original.projection!.owners);
  expect(changed.projection!.total).toBe(original.projection!.total);
  expect(changed.projection!.allRowsSha256).not.toBe(original.projection!.allRowsSha256);
});

it("discards the whole owner index when encoded UTF-8 pairs exceed its byte limit", () => {
  const f = createReplica("worktree", A), path = join(f.root, "owners.db"), db = openDb(path);
  try {
    db.exec(`CREATE TABLE run_events(id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT);
      PRAGMA user_version=14`);
    const insert = db.prepare("INSERT INTO run_events VALUES(?,printf('%032x',?),NULL,?,'message','x')");
    const owner = "é".repeat(120);
    db.raw.transaction(() => { for (let i = 1; i <= 5000; i++) insert.run(i, i, owner); })();
  } finally { db.close(); }
  const observed = inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
  if (observed.kind !== "present") throw new Error("Missing fixture");
  expect(observed.inventory.tables.run_events).toMatchObject({ rows: [], projection: { total: 5000, owners: null } });
});

it("preserves locator columns even when a column is named __proto__", () => {
  const f = createReplica("worktree", A), path = join(f.root, "columns.db"), db = openDb(path);
  try { db.exec(`CREATE TABLE run_events(id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT,"__proto__" TEXT);
    INSERT INTO run_events VALUES(1,'event','run','owner','child_transcript','{}','extra'); PRAGMA user_version=14`); }
  finally { db.close(); }
  const observed = inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
  if (observed.kind !== "present") throw new Error("Missing fixture");
  const row = observed.inventory.tables.run_events!.rows[0];
  expect(Object.hasOwn(row, "__proto__")).toBe(true);
  expect(row["__proto__"]).toBe("extra");
});

it("refuses a UTF-16 SQLite event table rather than misreading its text", () => {
  const f = createReplica("worktree", A), path = join(f.root, "utf16.db"), db = openDb(path);
  try {
    db.raw.pragma("encoding = 'UTF-16le'");
    db.exec(`CREATE TABLE run_events(id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT);
      INSERT INTO run_events VALUES(1,'event',NULL,'owner','message','payload'); PRAGMA user_version=14`);
  } finally { db.close(); }
  expect(() => inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 })).toThrow(/encoding/i);
});

it("preserves a leading UTF-8 marker in locator text and omitted event commitments", () => {
  const f = createReplica("worktree", A), file = f.db.raw.name;
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',1,'message',?)").run(EVENT, "\ufeffordinary");
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',2,'child_transcript',?)").run(FORK_EVENT, "\ufefflocator");
  f.db.close();
  const read = () => {
    const result = inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
    if (result.kind !== "present") throw new Error("Missing fixture");
    return result.inventory.tables.run_events!;
  };
  const before = read();
  expect(before.rows[0].payload).toBe("\ufefflocator");
  const db = openDb(file, { fileMustExist: true });
  try { db.prepare("UPDATE run_events SET payload='ordinary' WHERE uuid=?").run(EVENT); } finally { db.close(); }
  expect(read().projection!.allRowsSha256).not.toBe(before.projection!.allRowsSha256);
});

it("refuses unsupported explicit evidence formats", () => {
  const f = createReplica("worktree", A), file = f.db.raw.name;
  f.db.close();
  expect(() => inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 3 as unknown as 1 }))
    .toThrow(/format/i);
});

it("applies the SQLite schema budget only when explicitly requested", () => {
  const f = createReplica("worktree", A), path = join(f.root, "schema.db"), db = openDb(path);
  try {
    db.exec(`CREATE TABLE unrelated(value TEXT DEFAULT '${"é".repeat(1500000)}'); PRAGMA user_version=14`);
    db.raw.pragma("wal_checkpoint(TRUNCATE)");
    db.raw.pragma("journal_mode = DELETE");
  } finally { db.close(); }
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const input = inspectLegacyFile(path, "worktree", options);
  expect(input.kind).toBe("present");
  if (input.kind !== "present") throw new Error("Expected a snapshot");
  const snapshot = openDbReadOnly(path)!;
  try {
    expect(inspectLegacy(snapshot, "worktree").version).toBe(14);
    expect(() => inspectLegacy(snapshot, "worktree", { evidenceBudget: true })).toThrow(/schema.*budget/i);
  } finally { snapshot.close(); }
  expect(() => inspectLegacyFile(path, "worktree", { ...options, format: 2, evidenceBudget: true })).toThrow(/schema.*budget/i);
  const writer = openDb(path, { fileMustExist: true });
  try {
    const check = (evidenceBudget: boolean) => writer.raw.transaction(() =>
      assertInventoryTransaction(writer, input.inventory, A, { evidenceBudget }))();
    expect(() => check(false)).not.toThrow();
    expect(() => check(true)).toThrow(/schema.*budget/i);
  } finally { writer.close(); }
});

it("refuses compact locators that cannot fit the remaining part budget", () => {
  const f = createReplica("worktree", A);
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',1,'child_transcript',?)")
    .run(EVENT, "x".repeat(5000));
  expect(() => f.db.raw.transaction(() => projectRunEvents(f.db, 1024 * 1024 + 1024))()).toThrow(/budget/i);
});

it("retains malformed, duplicate and orphan locators in ID order, and distinguishes missing from empty", () => {
  const f = createReplica("worktree", A), path = join(f.root, "events.db");
  const db = openDb(path);
  try {
    db.exec(`CREATE TABLE run_events(id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT);
      INSERT INTO run_events VALUES(9,'dup','orphan','other','child_transcript','bad json');
      INSERT INTO run_events VALUES(3,'dup','orphan','owner','child_transcript',NULL);
      PRAGMA user_version=14`);
  } finally { db.close(); }
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 as const };
  const read = () => {
    const result = inspectLegacyFile(path, "worktree", options);
    if (result.kind !== "present") throw new Error("Missing fixture");
    return result.inventory.tables.run_events;
  };
  expect(read()).toMatchObject({ rows: [{ id: 3, uuid: "dup", payload: null }, { id: 9, uuid: "dup", payload: "bad json" }],
    projection: { total: 2, owners: [] } });
  const reset = openDb(path, { fileMustExist: true });
  try { reset.exec("DELETE FROM run_events"); } finally { reset.close(); }
  expect(read()).toMatchObject({ rows: [], projection: { total: 0, owners: [] } });
  const drop = openDb(path, { fileMustExist: true });
  try { drop.exec("DROP TABLE run_events"); } finally { drop.close(); }
  expect(read()).toBeNull();
});

it.each([
  ["unsupported ID", "id TEXT PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT", "INSERT INTO run_events VALUES('1','a',NULL,'s','message','ok')", /layout/i],
  ["unsafe ID", "id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT", "INSERT INTO run_events VALUES(9007199254740992,'a',NULL,'s','message','ok')", /unsafe integer/i],
  ["non-binary locator collation", "id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT COLLATE NOCASE,payload TEXT", "INSERT INTO run_events VALUES(1,'a',NULL,'s','CHILD_TRANSCRIPT','ok')", /collation/i],
  ["invalid UTF-8", "id INTEGER PRIMARY KEY,uuid TEXT,run_id TEXT,session_id TEXT,type TEXT,payload TEXT", "INSERT INTO run_events VALUES(1,'a',NULL,'s','message',CAST(X'80' AS TEXT))", /encoded data|encoding/i],
] as const)("refuses %s before publishing compact events", (_label, schema, insert, reason) => {
  const f = createReplica("worktree", A), path = join(f.root, "events.db");
  const db = openDb(path);
  try { db.exec(`CREATE TABLE run_events(${schema}); ${insert}; PRAGMA user_version=14`); } finally { db.close(); }
  expect(() => inspectLegacyFile(path, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 })).toThrow(reason);
});

it("does not reinterpret partial format-1 tables or incomplete format-2 tables as native evidence", () => {
  const evidence = historyFixture();
  expect(classifyHistory(evidence)).toBe("native");
  const work = evidence.part.files.find(file => file.path === evidence.file)!.inventory!;
  const events = work.tables.run_events!;
  events.projection = { kind: "locators-v1", total: 0, allRowsSha256: "a".repeat(64), owners: [] };
  const refresh = () => {
    const { digest: _, ...body } = work;
    work.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
  };
  refresh();
  expect(classifyHistory(evidence)).toBe("unknown");
  evidence.part.version = 2;
  expect(classifyHistory(evidence)).toBe("native");
  events.projection.total = 1;
  refresh();
  expect(classifyHistory(evidence)).toBe("unknown");
  delete events.projection;
  refresh();
  expect(classifyHistory(evidence)).toBe("unknown");
});

it("does not retire a copy whose omitted event payload differs", () => {
  const evidence = historyFixture(work => {
    work.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'local',1,'message','before')").run(EVENT);
  });
  const { part } = evidence, source = part.files.find(file => file.path === evidence.file)!;
  const project = source.project!, options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, nativeProject: project, format: 2 as const };
  const original = inspectLegacyFile(source.path, "worktree", options);
  if (original.kind !== "present") throw new Error("Missing fixture");
  part.version = 2;
  source.inventory = original.inventory;
  const old = source.inventory, key = "worktree:fixture:workspace", stream = old.stream!;
  old.storeKey = key;
  old.tables.roam_meta!.rows[0].store_key = key;
  source.cutoverDigest = "d".repeat(64);
  const targetPath = join(part.sources.globalRoot, "roam", "stores", `${createHash("sha256").update(key).digest("hex")}.db`);
  const current = structuredClone(old), dev = "1", ino = "12345";
  const targetFields = [targetPath, dev, ino];
  current.file = { path: targetPath, dev, ino, birthtimeNs: null,
    instance: createHash("sha256").update(JSON.stringify(targetFields)).digest("hex"), sha256: "e".repeat(64) };
  const cursor = (kind: string, value: unknown) => ({ peer_machine: "", peer_stream: `spider-local:${kind}:${JSON.stringify([key, value])}`, last_seq: 0 });
  old.tables.roam_cursors!.rows.push({ peer_machine: "", peer_stream: "mapping-fence", last_seq: 0 },
    cursor("mapping-fence-target", { file: targetPath, device: dev, inode: ino, clearOnCancel: false }));
  current.tables.roam_cursors!.rows.push(cursor("context-cutover-source", { sha256: "a".repeat(64),
    source: { key, file: source.path, storage: "native", machineId: A, streamId: stream, dev: old.file.dev, ino: old.file.ino } }));
  const refresh = (inventory: typeof old) => {
    const { digest: _, ...body } = inventory;
    inventory.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
  };
  refresh(old); refresh(current);
  part.catalog!.tables.roam_store_links!.rows.push({ store_key: key, storage: "private", file: targetPath,
    machine_id: A, stream_id: stream, dev, ino });
  part.files.push({ ...source, path: targetPath, inventory: current });
  expect(retiredNativeCopy(part, source)).toBe(true);
  const db = openDb(source.path, { fileMustExist: true });
  try { db.prepare("UPDATE run_events SET payload='after' WHERE uuid=?").run(EVENT); } finally { db.close(); }
  const changed = inspectLegacyFile(source.path, "worktree", options);
  if (changed.kind !== "present") throw new Error("Missing fixture");
  expect(changed.inventory.tables.run_events!.rows).toEqual(old.tables.run_events!.rows);
  current.tables.run_events = changed.inventory.tables.run_events;
  refresh(current);
  expect(retiredNativeCopy(part, source)).toBe(false);
});

it("replays the same child ownership and holds from full and compact native evidence", () => {
  const evidence = historyFixture(work => {
    session(work, "child");
    const directory = join(dirname(work.raw.name), "subagent-sessions", RUN);
    run(work, RUN, "local", EVENT, { version: 1, directory });
    work.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'local',1,'message','private')").run("c".repeat(32));
  });
  const project = evidence.part.files.find(file => file.path === evidence.file)!.project!;
  const read = inspectLegacyFile(evidence.file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, nativeProject: project, format: 2 });
  if (read.kind !== "present") throw new Error("Missing fixture");
  const v1 = evidence.part.files.find(file => file.path === evidence.file)!.inventory!;
  expect(read.inventory.tables.run_events!.rows).toEqual(v1.tables.run_events!.rows.filter(row => row.type === "child_transcript"));
  const make = (compact: boolean): CohortEvidence => {
    const part = structuredClone(evidence.part);
    part.version = compact ? 2 : 1;
    if (compact) part.files.find(file => file.path === evidence.file)!.inventory = structuredClone(read.inventory);
    const sha256 = "f".repeat(64), directory = join(project, "subagent-sessions", RUN), childDigest = "c".repeat(64);
    return { cohort: "small", parts: [{ sha256, content: { ...part, cohort: "small",
      sources: { ...part.sources, transcriptRoots: [join(project, "sessions"), project] },
      headers: [
        { id: "local", cwd: project, path: join(project, "sessions", "project", "2026-01-01T00-00-00-000Z_local.jsonl"), version: 3, timestamp: "2026-01-01T00:00:00.000Z", sha256: "b".repeat(64) },
        { id: "child", cwd: project, path: join(directory, `${RUN}.jsonl`), version: 3, timestamp: "2026-01-01T00:00:00.000Z", sha256: childDigest },
      ], childBindings: [{ child: "child", parent: "local", run: RUN, dispatchStore: evidence.file, childStore: evidence.file,
        origin: A, headerDigest: childDigest, eventUuid: EVENT }] } }],
      stores: part.files.map(file => ({ part: sha256, file: file.path })), writers: [{ part: sha256, file: evidence.file }], holders: [] };
  };
  const full = make(false), compact = make(true);
  const outcomes = (cohort: CohortEvidence) => verifyInputs(cohort).filter(verdict => verdict.file === evidence.file)
    .map(({ root, owner, candidate, unresolved }) => ({ root, owner, candidate, unresolved }));
  expect(outcomes(full)).toEqual([{ root: "local", owner: { machine: A, epoch: null }, candidate: true, unresolved: [] }]);
  expect(outcomes(compact)).toEqual(outcomes(full));
  const mixed: CohortEvidence = { ...full, parts: [full.parts[0], compact.parts[0]] };
  expect(outcomes(mixed).every(verdict => !verdict.candidate && verdict.unresolved.includes("Mixed or unsupported evidence formats"))).toBe(true);
  for (const cohort of [full, compact]) {
    const inventory = cohort.parts[0].content.files.find(file => file.path === evidence.file)!.inventory!;
    const table = inventory.tables.run_events!;
    table.rows = table.rows.filter(row => row.type !== "child_transcript");
    if (table.projection) table.projection.total--;
    const { digest: _, ...body } = inventory;
    inventory.digest = createHash("sha256").update(canonicalScopedJson(body)).digest("hex");
  }
  expect(outcomes(full)[0]).toMatchObject({ candidate: false });
  expect(outcomes(compact)).toEqual(outcomes(full));
});

it("records an unnamed native file without inventing a roaming key", () => {
  const f = createReplica("worktree", A);
  const file = f.db.raw.name;
  f.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  session(f.db, "local");
  f.db.close();
  const before = directoryBytes(f.root);
  const result = inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, nativeProject: f.root });
  expect(result.kind).toBe("present");
  if (result.kind !== "present") throw new Error("Expected a present file");
  expect(result.inventory).toMatchObject({ storeKey: null, nativeProject: f.root, machine: A, head: 0 });
  expect(result.inventory.tables.sessions?.rows).toEqual([expect.objectContaining({ id: "local" })]);
  expect(directoryBytes(f.root)).toEqual(before);
});

it("reports a missing file and refuses sidecars without changing either source", () => {
  const f = createReplica("worktree", A);
  const file = f.db.raw.name;
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const openBytes = directoryBytes(f.root);
  expect(() => inspectLegacyFile(file, "worktree", options)).toThrow(/sidecar/i);
  expect(directoryBytes(f.root)).toEqual(openBytes);
  f.db.close();
  const missing = join(f.root, "missing.db");
  const before = directoryBytes(f.root);
  expect(inspectLegacyFile(missing, "worktree", options)).toEqual({ kind: "missing", file: missing });
  expect(directoryBytes(f.root)).toEqual(before);
  for (const suffix of ["-wal", "-shm", "-journal", "-mj0001"]) {
    writeFileSync(`${file}${suffix}`, "unaccounted");
    const withSidecar = directoryBytes(f.root);
    expect(() => inspectLegacyFile(file, "worktree", options)).toThrow(/sidecar/i);
    expect(directoryBytes(f.root)).toEqual(withSidecar);
    unlinkSync(`${file}${suffix}`);
  }
  expect(() => inspectLegacyFile(file, "worktree", { scratchRoot: f.root })).toThrow(/scratch/i);
  expect(directoryBytes(f.root)).toEqual(before);
  const link = join(f.root, "linked.db");
  symlinkSync(missing, link);
  expect(() => inspectLegacyFile(link, "worktree", options)).toThrow(/unsafe/i);
});

it("retains old repo rows and distinguishes absent evidence from empty tables", () => {
  const f = createReplica("repo", A);
  const file = join(f.root, "older.db");
  const old = openDb(file);
  try {
    old.exec(`CREATE TABLE todos (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      text TEXT NOT NULL, done INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER);
      INSERT INTO todos VALUES (9,'older-owner',2,'older text',0,8,NULL);
      PRAGMA user_version=12`);
  } finally { old.close(); }
  const before = directoryBytes(f.root);
  const result = inspectLegacyFile(file, "repo", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect(result.kind).toBe("present");
  if (result.kind !== "present") throw new Error("Expected a present file");
  expect(result.inventory).toMatchObject({ version: 12, machine: null, stream: null, storeKey: null, head: null });
  expect(result.inventory.tables.roam_meta).toBeNull();
  expect(result.inventory.tables.roam_changes).toBeNull();
  expect(result.inventory.tables.todos).toEqual({ columns: ["id", "session_id", "seq", "text", "done", "created_at", "updated_at"],
    rows: [{ id: 9, session_id: "older-owner", seq: 2, text: "older text", done: 0, created_at: 8, updated_at: null }] });
  expect(directoryBytes(f.root)).toEqual(before);
});

it("captures global placements and session bindings", () => {
  const f = createReplica("global", A);
  const file = f.db.raw.name;
  f.db.prepare("INSERT INTO session_bindings VALUES ('owner','/project',10)").run();
  f.db.prepare("INSERT INTO roam_locations VALUES ('owner','[]',NULL,'/original','/project')").run();
  f.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('owner',?,1,10)").run(A);
  f.db.prepare("INSERT INTO run_routes VALUES ('run','owner','/store')").run();
  f.db.close();
  const before = directoryBytes(f.root);
  const result = inspectLegacyFile(file, "global", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect(result.kind).toBe("present");
  if (result.kind !== "present") throw new Error("Expected a present file");
  expect(result.inventory.tables.session_bindings?.rows).toEqual([expect.objectContaining({ session_id: "owner", worktree_root: "/project" })]);
  expect(result.inventory.tables.roam_locations?.rows).toEqual([expect.objectContaining({ session_id: "owner", file: "/original", cwd: "/project" })]);
  expect(result.inventory.tables.session_homes?.rows).toEqual([expect.objectContaining({ session_id: "owner", machine_id: A, epoch: 1 })]);
  expect(result.inventory.tables.run_routes?.rows).toEqual([expect.objectContaining({ run_id: "run", session_id: "owner", db_path: "/store" })]);
  expect(directoryBytes(f.root)).toEqual(before);
});

it("reads an owned read only snapshot and refuses a writable handle", () => {
  const f = createReplica("worktree", A);
  const file = f.db.raw.name;
  session(f.db, "snapshot-owner");
  f.db.raw.pragma("wal_checkpoint(TRUNCATE)");
  f.db.raw.pragma("journal_mode = DELETE");
  expect(() => inspectLegacy(f.db, "worktree")).toThrow(/snapshot/i);
  f.db.close();
  const before = directoryBytes(f.root);
  const snapshot = openDbReadOnly(file);
  if (!snapshot) throw new Error("Expected a snapshot");
  try {
    const result = inspectLegacy(snapshot, "worktree");
    expect(result.tables.sessions?.rows).toEqual([expect.objectContaining({ id: "snapshot-owner" })]);
    expect(result.file.path).toBe(file);
    expect(result.version).toBe(14);
  } finally { snapshot.close(); }
  expect(directoryBytes(f.root)).toEqual(before);
});

it("rejects a source that changes while its private copy is made", () => {
  const f = createReplica("worktree", A);
  const file = f.db.raw.name;
  f.db.close();
  const originalRead = fs.readSync;
  let changed = false;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const count = originalRead(fd, buffer, offset, length, position);
    if (!changed && buffer.length === 128 * 1024 && position === 0) {
      changed = true;
      appendFileSync(file, "changed");
    }
    return count;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! })).toThrow(/changed/i);
  expect(changed).toBe(true);
});

function session(db: Db, id: string, origin = A) {
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, origin);
}
function run(db: Db, id: string, parent: string, uuid: string, payload: unknown, origin = A) {
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?,'worker','done',?)").run(id, parent, origin);
  db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,?,1,'child_transcript',?)")
    .run(uuid, id, parent, JSON.stringify(payload));
}
function historyFixture(prepare?: (work: Db, global: Db) => void, identity: string | null = A): StoreEvidence {
  const work = createReplica("worktree", A);
  const global = createReplica("global", A);
  const project = work.root;
  const state = join(project, ".spider");
  mkdirSync(state);
  const file = join(state, "project.db"), repoFile = join(state, "repo.db");
  const repo = createReplica("repo", A);
  const globalFile = join(global.root, "spider.db");
  work.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  repo.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  session(work.db, "local");
  global.db.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
    VALUES (?,?,NULL,NULL,?,1,1)`).run(project, project, file);
  prepare?.(work.db, global.db);
  const names = ["projects", "session_bindings", "roam_store_links", "roam_folder_associations", "roam_repo_maps",
    "roam_workspace_maps", "roam_locations", "session_homes", "roam_home_actions", "roam_cursors", "run_routes"];
  const catalogTables = Object.fromEntries(names.map(name => {
    const table = global.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    if (!table) return [name, null];
    const columns = (global.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map(row => row.name);
    return [name, { columns, rows: global.db.prepare(`SELECT * FROM ${name}`).all() as Record<string, unknown>[] }];
  }));
  work.db.close();
  repo.db.close();
  global.db.close();
  renameSync(join(work.root, "store.db"), file);
  renameSync(join(repo.root, "store.db"), repoFile);
  renameSync(join(global.root, "store.db"), globalFile);
  const options = { scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const source = inspectLegacyFile(file, "worktree", { ...options, nativeProject: project });
  const repoSource = inspectLegacyFile(repoFile, "repo", { ...options, nativeProject: project });
  const globalSource = inspectLegacyFile(globalFile, "global", options);
  if (source.kind !== "present" || globalSource.kind !== "present" || repoSource.kind !== "present") throw new Error("Missing fixture");
  const projectStat = statSync(project, { bigint: true });
  const machineFile = join(global.root, "roam", "machine.json");
  let machineConfig: StoreEvidence["part"]["configuration"][number] = { path: machineFile, kind: "missing" };
  if (identity !== null) {
    mkdirSync(join(global.root, "roam"), { mode: 0o700 });
    writeFileSync(machineFile, `${JSON.stringify({ machineId: identity })}\n`, { mode: 0o600 });
    machineConfig = { path: machineFile, kind: "present", sha256: createHash("sha256").update(readFileSync(machineFile)).digest("hex"),
      facts: { machineId: identity } };
  }
  return { file, part: { version: 1, machine: A, sources: { machine: A, globalRoot: global.root },
    files: [
      { path: file, scope: "worktree", project, kind: "present", inventory: source.inventory, errors: [],
        projectIdentity: { path: project, dev: String(projectStat.dev), ino: String(projectStat.ino) } },
      { path: globalFile, scope: "global", project: null, kind: "present", inventory: globalSource.inventory, errors: [] },
      { path: repoFile, scope: "repo", project, kind: "present", inventory: repoSource.inventory, errors: [] },
    ],
    catalog: { path: globalFile, sha256: globalSource.inventory.file.sha256, tables: catalogTables }, journal: null,
    machineDirectory: identity === null ? { path: join(global.root, "roam"), kind: "missing" } :
      { path: join(global.root, "roam"), kind: "present", entries: ["machine.json"],
        sha256: createHash("sha256").update(canonicalScopedJson(["machine.json"])).digest("hex") },
    configuration: [
      machineConfig,
      { path: join(global.root, "roam", "config.json"), kind: "missing" },
      { path: join(global.root, "roam", "intercom-v0.json"), kind: "missing" },
    ], errors: identity !== null && identity !== A ? [{ code: "machine-mismatch", path: machineFile }] : [] } };
}

it("accepts the matching original machine file on a never enrolled machine", () => {
  const evidence = historyFixture();
  expect(classifyHistory(evidence)).toBe("native");
});

it("classifies a complete part produced by the offline collector", () => {
  const evidence = historyFixture();
  const project = evidence.part.files[0].project!;
  const part = collectOffline({ version: 1, machine: A, globalRoot: evidence.part.sources.globalRoot,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect(part.errors).toEqual([]);
  expect(part.files.flatMap(file => file.errors)).toEqual([]);
  expect(classifyHistory({ file: evidence.file, part })).toBe("native");
});

it("does not classify a non git project as native while its repository was omitted", () => {
  const evidence = historyFixture(), globalRoot = evidence.part.sources.globalRoot;
  const project = evidence.part.files[0].project!;
  const projectFile = evidence.file, repoFile = join(project, ".spider", "repo.db");
  const repo = openDb(repoFile, { fileMustExist: true });
  repo.prepare("INSERT INTO memory(uuid,category,content,created_at,machine_id) VALUES (?,?,?,?,?)")
    .run("a".repeat(32), "test", "foreign history", 1, B);
  repo.close();

  const part = collectOffline({ version: 1, machine: A, globalRoot,
    projects: [{ path: projectFile, project }], repos: [], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect.soft(part.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: repoFile })]));
  expect.soft(classifyHistory({ file: projectFile, part })).toBe("unknown");
});

it("accepts a declared empty native repo and holds foreign repo history", () => {
  const evidence = historyFixture(), globalRoot = evidence.part.sources.globalRoot;
  const project = evidence.part.files[0].project!, repoFile = join(project, ".spider", "repo.db");
  const sources = { version: 1 as const, machine: A, globalRoot,
    projects: [{ path: evidence.file, project }], repos: [{ path: repoFile, project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const empty = collectOffline(sources, options);
  expect(classifyHistory({ file: evidence.file, part: empty })).toBe("native");
  const repo = openDb(repoFile, { fileMustExist: true });
  repo.prepare("INSERT INTO memory(uuid,category,content,created_at,machine_id) VALUES (?,?,?,?,?)")
    .run("a".repeat(32), "test", "foreign history", 1, B);
  repo.close();
  const changed = collectOffline(sources, options);
  expect(classifyHistory({ file: evidence.file, part: changed })).toBe("unknown");
});

it("holds foreign memory in the global catalog even with a pristine worktree", () => {
  const evidence = historyFixture(), globalRoot = evidence.part.sources.globalRoot;
  const project = evidence.part.files[0].project!, repoFile = join(project, ".spider", "repo.db");
  const sources = { version: 1 as const, machine: A, globalRoot,
    projects: [{ path: evidence.file, project }], repos: [{ path: repoFile, project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("native");
  const global = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
  global.prepare("INSERT INTO global_memory(uuid,category,content,created_at,machine_id) VALUES (?,?,?,?,?)")
    .run("b".repeat(32), "test", "foreign history", 1, B);
  global.close();
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("unknown");
});

it("names an unproved non Git repository location rather than assuming it is absent", () => {
  const evidence = historyFixture(), globalRoot = evidence.part.sources.globalRoot;
  const project = evidence.part.files[0].project!, unusualFile = join(project, "unusual.db");
  renameSync(evidence.file, unusualFile);
  const global = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
  global.prepare("UPDATE projects SET db_path=? WHERE project_key=?").run(unusualFile, project);
  global.close();
  const part = collectOffline({ version: 1, machine: A, globalRoot,
    projects: [{ path: unusualFile, project }], repos: [], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect(part.files.find(file => file.path === unusualFile)?.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "repo-location-unproved" }),
  ]));
  expect(classifyHistory({ file: unusualFile, part })).toBe("unknown");
});

it("accepts the built in global identity on a never enrolled machine", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const part = collectOffline({ version: 1, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! });
  expect(classifyHistory({ file: join(root, "spider.db"), part })).toBe("native");
});

it("holds when a retained peer route contradicts an apparently pristine machine", () => {
  const evidence = historyFixture();
  const root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const pristine = collectOffline(sources, options);
  expect(classifyHistory({ file: evidence.file, part: pristine })).toBe("native");
  const peer = { alias: "peer", machineId: B, node: "/bin/node", pi: "/demo/pi", cli: "/demo/cli.mjs",
    core: "/bin/hc", globalRoot: "/demo/root", agentDir: "/demo/agent" };
  writeFileSync(join(root, "roam", "intercom-v0.json"), JSON.stringify({ version: 1, sendTo: [peer], acceptFrom: [] }), { mode: 0o600 });
  const withRoute = collectOffline(sources, options);
  expect(withRoute).not.toEqual(pristine);
  expect(withRoute).toMatchObject({ machineDirectory: { kind: "present", entries: expect.arrayContaining(["machine.json", "intercom-v0.json"]), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  expect(withRoute.configuration).toEqual(expect.arrayContaining([expect.objectContaining({ path: join(root, "roam", "intercom-v0.json"), kind: "present", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })]));
  expect(assessHistory({ file: evidence.file, part: withRoute })).toEqual({ classification: "unknown", reason: "peer-route-present" });
});

it("holds malformed roaming configuration instead of treating it as empty", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const pristine = collectOffline(sources, options);
  expect(classifyHistory({ file: evidence.file, part: pristine })).toBe("native");
  writeFileSync(join(root, "roam", "config.json"), "{broken", { mode: 0o600 });
  const malformed = collectOffline(sources, options);
  expect(malformed.configuration).toEqual(expect.arrayContaining([expect.objectContaining({ path: join(root, "roam", "config.json"), kind: "refused" })]));
  expect(assessHistory({ file: evidence.file, part: malformed })).toEqual({ classification: "unknown", reason: "roaming-config-unavailable" });
});

it("holds a valid hub configuration even when its peer list is empty", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("native");
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: A,
    hubMachineId: A, coreUnit: "fixture", peers: [] }), { mode: 0o600 });
  expect(assessHistory({ file: evidence.file, part: collectOffline(sources, options) })).toEqual({ classification: "unknown", reason: "roaming-config-present" });
});

it("holds retained enrollment artifacts without opening them", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("native");
  mkdirSync(join(root, "roam", "intents"));
  const part = collectOffline(sources, options);
  expect(part.machineDirectory.entries).toContain("intents");
  expect(classifyHistory({ file: evidence.file, part })).toBe("unknown");
});

it("holds unexpected route data inside the machine identity file", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("native");
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: A, routes: [{ machineId: B }] }), { mode: 0o600 });
  const suspect = collectOffline(sources, options);
  expect(classifyHistory({ file: evidence.file, part: suspect })).toBe("unknown");
});

it("uses the matching identity rule rather than treating a missing config as empty", () => {
  const evidence = historyFixture(), root = evidence.part.sources.globalRoot, project = evidence.part.files[0].project!;
  const sources = { version: 1 as const, machine: A, globalRoot: root,
    projects: [{ path: evidence.file, project }], repos: [{ path: join(project, ".spider", "repo.db"), project }], transcriptRoots: [], additional: [] };
  const options = { cohort: "fixture", scratchRoot: process.env.SPIDER_GLOBAL_ROOT! };
  const part = collectOffline(sources, options);
  expect(part.configuration).toEqual(expect.arrayContaining([expect.objectContaining({ path: join(root, "roam", "config.json"), kind: "missing" })]));
  expect(classifyHistory({ file: evidence.file, part })).toBe("native");
  unlinkSync(join(root, "roam", "machine.json"));
  expect(classifyHistory({ file: evidence.file, part: collectOffline(sources, options) })).toBe("unknown");
});

it("holds and names a machine identity that differs from the global store", () => {
  const evidence = historyFixture(undefined, B);
  expect(classifyHistory(evidence)).toBe("unknown");
  expect(assessHistory(evidence)).toEqual({ classification: "unknown", reason: "machine-identity-mismatch" });
});

it("holds and names a missing original machine identity", () => {
  const evidence = historyFixture(undefined, null);
  expect(classifyHistory(evidence)).toBe("unknown");
  expect(assessHistory(evidence)).toEqual({ classification: "unknown", reason: "machine-identity-missing" });
});

it("does not infer native from an empty roster after a peer was removed", () => {
  const pristine = historyFixture();
  expect(classifyHistory(pristine)).toBe("native");
  const removed = structuredClone(pristine);
  const root = removed.part.sources.globalRoot;
  removed.part.configuration = [
    { path: join(root, "roam", "machine.json"), kind: "present", sha256: "1".repeat(64), facts: { machineId: A } },
    { path: join(root, "roam", "config.json"), kind: "present", sha256: "2".repeat(64),
      facts: { machineId: A, hubMachineId: A, role: "hub", enabled: true, peers: [] } },
  ];
  removed.part.journal = { path: join(root, "roam", "journal.db"), sha256: "3".repeat(64),
    tables: { roam_operations: { columns: ["operation_id", "kind", "machine_id", "result_json"],
      rows: [{ operation_id: "removed", kind: "remove", machine_id: B, result_json: "{}" }] } } };
  expect(classifyHistory(removed)).toBe("unknown");
});

it("holds foreign file history even when it has no live membership", () => {
  const pristine = historyFixture();
  expect(classifyHistory(pristine)).toBe("native");
  const foreign = historyFixture(work => { session(work, "remote", B); });
  expect(foreign.part.files[0].inventory?.tables.roam_sessions?.rows).toEqual([]);
  expect(classifyHistory(foreign)).toBe("unknown");
});

it("holds a seemingly pristine machine when another file has foreign history", () => {
  const evidence = historyFixture();
  expect(classifyHistory(evidence)).toBe("native");
  const other = historyFixture(work => { session(work, "remote", B); });
  evidence.part.files.push(other.part.files[0]);
  expect(classifyHistory(evidence)).toBe("unknown");
});

it("does not call an unrelated enrolled project roamed merely because a peer exists", () => {
  const evidence = historyFixture();
  expect(classifyHistory(evidence)).toBe("native");
  const root = evidence.part.sources.globalRoot;
  evidence.part.configuration[1] = { path: join(root, "roam", "config.json"), kind: "present", sha256: "2".repeat(64),
    facts: { machineId: A, hubMachineId: A, role: "hub", enabled: true, peers: [{ machineId: B, alias: "peer" }] } };
  evidence.part.journal = { path: join(root, "roam", "journal.db"), sha256: "3".repeat(64), tables: {} };
  expect(classifyHistory(evidence)).toBe("unknown");
});

it("holds missing or inconsistent global and project evidence", () => {
  const pristine = historyFixture();
  expect(classifyHistory(pristine)).toBe("native");
  const missingCatalog = structuredClone(pristine); missingCatalog.part.catalog = null;
  const missingGlobal = structuredClone(pristine); missingGlobal.part.files = missingGlobal.part.files.filter(file => file.scope !== "global");
  const missingRepo = structuredClone(pristine); missingRepo.part.files = missingRepo.part.files.filter(file => file.scope !== "repo");
  const partialGlobal = structuredClone(pristine); partialGlobal.part.files[1].inventory!.tables.roam_receipts = null;
  const changedGlobal = structuredClone(pristine); changedGlobal.part.files[1].inventory!.machine = B;
  const missingConfig = structuredClone(pristine); missingConfig.part.configuration.pop();
  const badBinding = structuredClone(pristine); badBinding.part.catalog!.tables.projects!.rows = [];
  const refused = structuredClone(pristine); refused.part.errors.push({ code: "journal-unavailable" });
  for (const evidence of [missingCatalog, missingGlobal, missingRepo, partialGlobal, changedGlobal, missingConfig, badBinding, refused]) {
    expect(classifyHistory(evidence)).toBe("unknown");
  }
});

function fixture(machine = A) {
  const a = createReplica("worktree", machine);
  const b = createReplica("worktree", machine);
  const global = createReplica("global", machine);
  a.db.prepare("UPDATE roam_meta SET store_key='store-A'").run();
  b.db.prepare("UPDATE roam_meta SET store_key='store-B'").run();
  const cwdA = join(a.root, "project");
  const cwdB = join(b.root, "project");
  mkdirSync(cwdA); mkdirSync(cwdB);
  const scratch = join(a.root, "private-scratch");
  mkdirSync(scratch);
  const stores = [{ store: "store-A", cwd: cwdA, db: a.db }, { store: "store-B", cwd: cwdB, db: b.db }];
  const origin: OriginFiles = { machine, dispatchStore: "store-A", transcriptRoots: [scratch], stores, remote: [] };
  return { a, b, global, cwdA, cwdB, scratch, origin };
}
function transcript(scratch: string, runId: string, name: string, id: string, cwd: string) {
  const directory = join(scratch, "subagent-sessions", runId);
  mkdirSync(directory, { recursive: true });
  const header = JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n";
  writeFileSync(join(directory, name), header);
  return { directory, digest: createHash("sha256").update(header).digest("hex") };
}
function wanted(child: string, parent: string, runId: string, childStore: string, digest: string, eventUuid = EVENT) {
  return { child, parent, run: runId, dispatchStore: "store-A", childStore, origin: A, headerDigest: digest, eventUuid };
}

function rootEvidence(f: ReturnType<typeof fixture>): RootEvidence {
  const sessions = join(f.a.root, "pi", "agent", "sessions");
  mkdirSync(sessions, { recursive: true });
  return { origin: f.origin, nativeSessions: [sessions], placements: [] };
}
function rootFile(sessions: string, id: string, cwd: string) {
  const directory = join(sessions, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n");
  return file;
}
function expectRootHold(id: string, e: RootEvidence) {
  let error: unknown;
  try { resolveRoot(id, e); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: expect.any(String), needs: expect.any(String) } });
}

it("finds the child after the temporary route has expired", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: t.directory });
  f.global.db.prepare("INSERT INTO run_routes VALUES (?,?,?)").run(RUN, "parent", f.a.db.raw.name);
  f.global.db.prepare("DELETE FROM run_routes WHERE run_id=?").run(RUN);
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([wanted("child", "parent", RUN, "store-A", t.digest)]);
});

it("reads native child bindings past the collector row limit", () => {
  const f = fixture();
  f.a.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200001)
    INSERT INTO run_events(id,session_id,ts,type) SELECT i,'owner',1,'message' FROM n`);
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([]);
  expect(() => collectChildBindings(f.a.db, f.origin, { evidenceBudget: true })).toThrow(/row count.*limit/i);
});

it("uses bounded compact locator reads for child bindings", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin, { format: 2 })).toEqual(collectChildBindings(f.a.db, f.origin));
  f.a.db.prepare("UPDATE run_events SET payload=? WHERE uuid=?").run("é".repeat(1500000), EVENT);
  expect(() => collectChildBindings(f.a.db, f.origin, { format: 2 })).toThrow(/byte budget/i);
});

it.each(["missing", "orphan", "duplicate", "parent", "malformed"] as const)("keeps the %s child locator hold in compact mode", kind => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  if (kind === "missing") f.a.db.exec("DELETE FROM run_events");
  else if (kind === "orphan") f.a.db.prepare("UPDATE run_events SET run_id=? WHERE uuid=?").run(FORK, EVENT);
  else if (kind === "duplicate") f.a.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,?,1,'child_transcript','{}')")
    .run(FORK_EVENT, RUN, "owner");
  else if (kind === "parent") {
    f.a.db.prepare("DELETE FROM run_events WHERE uuid=?").run(EVENT);
    f.a.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'other',1,'child_transcript','{}')").run(EVENT, RUN);
  }
  else f.a.db.prepare("UPDATE run_events SET payload='invalid' WHERE uuid=?").run(EVENT);
  const reason = (format: 1 | 2) => {
    try { collectChildBindings(f.a.db, f.origin, { format }); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    return "not held";
  };
  const full = reason(1);
  expect(full).not.toBe("not held");
  expect(reason(2)).toBe(full);
});

it("uses the fresh file header ID instead of the run ID", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, "different-pi-id");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "different-pi-id", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([wanted("different-pi-id", "owner", RUN, "store-A", t.digest)]);
});

it("identifies a timestamped fork only when its header selects the run ID", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, FORK); session(f.a.db, "other");
  const t = transcript(f.scratch, FORK, `2026-01-01T00-00-00-000Z_${FORK}.jsonl`, FORK, f.cwdA);
  run(f.a.db, FORK, "owner", FORK_EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([wanted(FORK, "owner", FORK, "store-A", t.digest, FORK_EVENT)]);
  const file = join(t.directory, `2026-01-01T00-00-00-000Z_${FORK}.jsonl`);
  const wrongName = join(t.directory, `2026-01-01T00-00-00-000Z_extra_${FORK}.jsonl`);
  renameSync(file, wrongName);
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
  renameSync(wrongName, file);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "other", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
});

it("uses origin-collected evidence for a relayed locator, never a remote path", () => {
  const source = fixture();
  session(source.a.db, "owner"); session(source.a.db, "child");
  const t = transcript(source.scratch, RUN, `${RUN}.jsonl`, "child", source.cwdA);
  run(source.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  const evidence = collectChildBindings(source.a.db, source.origin);
  expect(evidence).toEqual([wanted("child", "owner", RUN, "store-A", t.digest)]);
  const relay = fixture(B);
  session(relay.a.db, "owner", A);
  run(relay.a.db, RUN, "owner", EVENT, { version: 1, history: { machineId: A } }, A);
  expect(() => collectChildBindings(relay.a.db, relay.origin)).toThrow();
  relay.origin.remote = evidence;
  expect(collectChildBindings(relay.a.db, relay.origin)).toEqual(evidence);
  relay.a.db.prepare("UPDATE run_events SET payload=? WHERE uuid=?")
    .run(JSON.stringify({ version: 1, directory: t.directory, history: { machineId: A } }), EVENT);
  expect(() => collectChildBindings(relay.a.db, relay.origin)).toThrow();
  relay.a.db.prepare("DELETE FROM run_events WHERE uuid=?").run(EVENT);
  relay.a.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'different-owner',1,'child_transcript',?)")
    .run(EVENT, RUN, JSON.stringify({ version: 1, history: { machineId: A } }));
  expect(() => collectChildBindings(relay.a.db, relay.origin)).toThrow();
});

it("keeps dispatch and child stores distinct across a fresh child and fork, and holds missing or colliding stores", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.b.db, "child"); session(f.b.db, FORK);
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdB);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: t.directory });
  const g = transcript(f.scratch, FORK, `2026-01-01T00-00-00-000Z_${FORK}.jsonl`, FORK, f.cwdB);
  run(f.b.db, FORK, "child", FORK_EVENT, { version: 1, directory: g.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([wanted("child", "parent", RUN, "store-B", t.digest)]);
  expect(collectChildBindings(f.b.db, { ...f.origin, dispatchStore: "store-B" })).toEqual([
    { ...wanted(FORK, "child", FORK, "store-B", g.digest, FORK_EVENT), dispatchStore: "store-B" },
  ]);
  expect(() => collectChildBindings(f.a.db, { ...f.origin, stores: [f.origin.stores[0]] })).toThrow();
  session(f.a.db, "child");
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
});

it("accepts distinct explicit working directories in the same store", () => {
  const f = fixture();
  const nested = join(f.cwdA, "nested");
  mkdirSync(nested);
  f.origin.stores.push({ store: "store-A", cwd: nested, db: f.a.db });
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", nested);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([wanted("child", "owner", RUN, "store-A", t.digest)]);
  f.origin.stores.push({ store: "store-A", cwd: nested, db: f.a.db });
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
});

it("accepts a native store without a roaming key", () => {
  const f = fixture();
  f.a.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  const store = f.a.db.raw.name;
  f.origin.dispatchStore = store;
  f.origin.stores[0].store = store;
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toEqual([
    { ...wanted("child", "owner", RUN, store, t.digest), dispatchStore: store },
  ]);
});

it("holds incomplete or ambiguous header records", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toHaveLength(1);
  const file = join(t.directory, `${RUN}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "child", cwd: f.cwdA }) + "\n");
  expect.soft(() => collectChildBindings(f.a.db, f.origin)).toThrow();
  writeFileSync(file, `{"type":"session","version":3,"id":"other","id":"child","timestamp":"2026-01-01T00:00:00.000Z","cwd":${JSON.stringify(f.cwdA)}}\n`);
  expect.soft(() => collectChildBindings(f.a.db, f.origin)).toThrow();
});

it("names the hold when a listed child store cannot be read", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.b.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdB);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toHaveLength(1);
  f.b.db.exec("DROP TABLE sessions");
  let error: unknown;
  try { collectChildBindings(f.a.db, f.origin); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "child-evidence", store: "store-A", needs: expect.stringContaining("store-B") } });
});

it("holds unsafe, ambiguous, missing and conflicting child evidence", () => {
  const f = fixture();
  session(f.a.db, "owner"); session(f.a.db, "child");
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "owner", EVENT, { version: 1, directory: t.directory });
  expect(collectChildBindings(f.a.db, f.origin)).toHaveLength(1);
  const file = join(t.directory, `${RUN}.jsonl`);
  writeFileSync(join(t.directory, "second.jsonl"), '{}\n');
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
  rmSync(join(t.directory, "second.jsonl"));
  rmSync(file); symlinkSync(join(f.cwdA, "absent"), file);
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
  rmSync(file);
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  f.a.db.prepare("DELETE FROM run_events WHERE uuid=?").run(EVENT);
  f.a.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'other',1,'child_transcript',?)")
    .run(EVENT, RUN, JSON.stringify({ version: 1, directory: t.directory }));
  expect(() => collectChildBindings(f.a.db, f.origin)).toThrow();
});


it("resolves a null-parent child and fork across the actual dispatch and child stores", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.b.db, "child"); session(f.b.db, FORK);
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdB);
  const fork = transcript(f.scratch, FORK, `2026-01-01T00-00-00-000Z_${FORK}.jsonl`, FORK, f.cwdB);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: t.directory });
  run(f.b.db, FORK, "child", FORK_EVENT, { version: 1, directory: fork.directory });
  expect(resolveRoot("parent", e)).toBe("parent");
  expect(resolveRoot("child", e)).toBe("parent");
  expect(resolveRoot(FORK, e)).toBe("parent");
  const missing = { ...e, origin: { ...e.origin, stores: [e.origin.stores[0]] } };
  expectRootHold(FORK, missing);
  session(f.a.db, "child");
  expectRootHold(FORK, e);
});

it("resolves a relayed child only when its session origin matches the collected link", () => {
  const source = fixture();
  session(source.a.db, "parent", B); session(source.a.db, "child", A);
  const transcriptFile = transcript(source.scratch, RUN, `${RUN}.jsonl`, "child", source.cwdA);
  run(source.a.db, RUN, "parent", EVENT, { version: 1, directory: transcriptFile.directory });
  const collected = collectChildBindings(source.a.db, source.origin);

  const relay = fixture(B);
  session(relay.a.db, "parent", B); session(relay.a.db, "child", A);
  run(relay.a.db, RUN, "parent", EVENT, { version: 1, history: { machineId: A } }, A);
  relay.origin.remote = collected;
  const e = rootEvidence(relay);
  rootFile(e.nativeSessions[0], "parent", relay.cwdA);
  expect(resolveRoot("child", e)).toBe("parent");
  relay.a.db.prepare("DELETE FROM sessions WHERE id='child'").run();
  session(relay.a.db, "child", B);
  expectRootHold("child", e);
});

it("holds an unknown null parent rather than promoting it to a root", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "unknown");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  expect(resolveRoot("parent", e)).toBe("parent");
  // A file outside the Pi sessions tree is not a native root.
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "unknown", f.cwdA);
  expectRootHold("unknown", e);
  e.placements.push({ session: "unknown", store: "store-A", file: join(t.directory, `${RUN}.jsonl`), cwd: f.cwdA, historyMachine: A });
  expectRootHold("unknown", e);
});

it("holds a missing SQL session link instead of treating it as the root", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "child");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  f.a.db.prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='child'").run();
  expect(resolveRoot("child", e)).toBe("parent");
  session(f.a.db, "foreign-child", B);
  f.a.db.prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='foreign-child'").run();
  expectRootHold("foreign-child", e);
  f.a.db.prepare("DELETE FROM sessions WHERE id='parent'").run();
  expectRootHold("child", e);
});

it("holds an ancestry cycle even when one member has a native file", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "child");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  f.a.db.prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='child'").run();
  expect(resolveRoot("child", e)).toBe("parent");
  f.a.db.prepare("UPDATE sessions SET parent_session_id='child' WHERE id='parent'").run();
  expectRootHold("child", e);
});

it("holds when SQL and the verified child file name different parents", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "other"); session(f.a.db, "child");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  rootFile(e.nativeSessions[0], "other", f.cwdA);
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: t.directory });
  f.a.db.prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='child'").run();
  expect(resolveRoot("child", e)).toBe("parent");
  f.a.db.prepare("UPDATE sessions SET parent_session_id='other' WHERE id='child'").run();
  expectRootHold("child", e);
});

it("requires a unique, local native header in the registered store", () => {
  const f = fixture();
  session(f.a.db, "parent");
  const e = rootEvidence(f);
  const file = rootFile(e.nativeSessions[0], "parent", f.cwdA);
  expect(resolveRoot("parent", e)).toBe("parent");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdB }) + "\n");
  // A second candidate in another directory is a different file too.
  const duplicate = join(e.nativeSessions[0], "--second--");
  mkdirSync(duplicate);
  writeFileSync(join(duplicate, "2026-01-01T00-00-00-000Z_parent.jsonl"), JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  expectRootHold("parent", e);
  rmSync(duplicate, { recursive: true });
  expectRootHold("parent", e); // header cwd now selects store B, not store A
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "wrong", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  expectRootHold("parent", e);
  writeFileSync(file, JSON.stringify({ type: "session", version: 0, id: "parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  expectRootHold("parent", e);
  rmSync(file); symlinkSync(join(f.cwdA, "absent"), file);
  let error: unknown;
  try { resolveRoot("parent", e); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "root-evidence", needs: expect.stringContaining("parent") } });
});

it("holds a child identity that also names a different native transcript", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "child");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  const t = transcript(f.scratch, RUN, `${RUN}.jsonl`, "child", f.cwdA);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: t.directory });
  expect(resolveRoot("child", e)).toBe("parent");
  rootFile(e.nativeSessions[0], "child", f.cwdA);
  expectRootHold("child", e);
});

it("holds competing child runs recorded in different stores", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.b.db, "other"); session(f.a.db, FORK);
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  rootFile(e.nativeSessions[0], "other", f.cwdB);
  const fresh = transcript(f.scratch, RUN, `${RUN}.jsonl`, FORK, f.cwdA);
  run(f.a.db, RUN, "parent", EVENT, { version: 1, directory: fresh.directory });
  expect(resolveRoot(FORK, e)).toBe("parent");
  const fork = transcript(f.scratch, FORK, `2026-01-01T00-00-00-000Z_${FORK}.jsonl`, FORK, f.cwdA);
  run(f.b.db, FORK, "other", FORK_EVENT, { version: 1, directory: fork.directory });
  expectRootHold(FORK, e);
});

it("holds an unaccounted child locator even when a native file exists", () => {
  const f = fixture();
  session(f.a.db, "parent"); session(f.a.db, "child");
  const e = rootEvidence(f);
  rootFile(e.nativeSessions[0], "parent", f.cwdA);
  rootFile(e.nativeSessions[0], "child", f.cwdA);
  expect(resolveRoot("child", e)).toBe("child");
  f.a.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,?,1,'child_transcript',?)")
    .run(EVENT, RUN, "parent", JSON.stringify({ version: 1, directory: join(f.scratch, "subagent-sessions", RUN) }));
  expectRootHold("child", e);
});

it("accepts the saved original placement only with its matching history origin", () => {
  const f = fixture();
  session(f.a.db, "parent");
  const e = rootEvidence(f);
  const outside = join(f.a.root, "original");
  mkdirSync(outside);
  const file = join(outside, "original.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: f.cwdA }) + "\n");
  expectRootHold("parent", e);
  e.placements.push({ session: "parent", store: "store-A", file, cwd: f.cwdA, historyMachine: A });
  expect(resolveRoot("parent", e)).toBe("parent");
  e.placements[0].historyMachine = B;
  expectRootHold("parent", e);
});
