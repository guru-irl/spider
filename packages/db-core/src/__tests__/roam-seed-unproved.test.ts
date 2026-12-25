import { chmodSync, copyFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { upgradeLedgerV15 } from "../ledger-v15-upgrade";
import { deployInventory } from "../roam/upgrade-deploy";
import { canonicalScopedJson, scopedFileIdentity } from "../roam/scoped-prefix";
import { confirmNativeReadback, installCheckedProof, isUnprovedSeed, readUpgrade, saveBinding } from "../roam/upgrade-state";
import type { CheckedFile, Sha } from "../roam/upgrade-contracts";
import { createReplica as legacyReplica } from "./roam-v14-replica";
import { createReplica } from "./roam-fixture";
import { seedSession } from "../roam/seed";
import { commitChange } from "../../../ledger/src/store";
import { HUB, nativeInput } from "./fixtures/upgrade-plan";

const KEY = "worktree:fixture-repo:fixture-workspace";
const PAGE_BYTES = 2 * 1024 * 1024;

function converted(seedParent = true) {
  const f = nativeInput(true), source = f.sources[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  chmodSync(join(source.globalRoot, "roam"), 0o700);
  const options = { machineId: HUB, globalRoot: source.globalRoot };
  const global = openDb(join(source.globalRoot, "spider.db"));
  const db = openDb(f.workFiles[0]);
  onTestFinished(() => { if (db.raw.open) db.close(); global.close(); });
  migrate(global, "global", options);
  migrate(db, "worktree", options);
  if (seedParent) expect(seedSession(db, "parent", 1, KEY, 65536).complete).toBe(true);
  return { db, global };
}

function freshPair() {
  const global = createReplica("global", HUB), work = createReplica("worktree", HUB);
  onTestFinished(() => { work.close(); global.close(); });
  return { db: work.db, global: global.db };
}

it("uses a fresh store as the absence proof and seeds the local parent", () => {
  const { db, global } = freshPair();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  expect(readUpgrade(db).kind).toBe("fresh");
  expect(isUnprovedSeed(db, KEY, "new")).toBe(true);
  expect(seedSession(db, "new", 1, KEY, 65536, global).complete).toBe(true);
  expect(db.prepare("SELECT row_key FROM roam_changes WHERE entity='sessions'").pluck().all()).toEqual(["new"]);
});

it("rejects a copied fresh store as proof of absence", () => {
  const { db, global } = freshPair();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  expect(isUnprovedSeed(db, KEY, "new")).toBe(true);
  db.pragma("wal_checkpoint(TRUNCATE)");
  const copiedFile = join(db.raw.name, "..", "copied.db");
  copyFileSync(db.raw.name, copiedFile);
  const copied = openDb(copiedFile, { fileMustExist: true });
  try {
    expect(readUpgrade(copied).kind).toBe("fresh");
    expect(isUnprovedSeed(copied, KEY, "new")).toBe(false);
    expect(() => seedSession(copied, "new", 1, KEY, 65536, global)).toThrow();
    expect(copied.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  } finally { copied.close(); }
});

it.each(["root-key", "root-original", "post-key", "post-original"])("refuses fresh absence when %s exists", kind => {
  const { db, global } = freshPair();
  const proof = readUpgrade(db);
  const tuple = [kind.startsWith("root") ? "root" : "post-cut", kind.endsWith("original") ? proof.key : KEY, "new"];
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?, '{}')").run(JSON.stringify(tuple));
  expect(isUnprovedSeed(db, KEY, "new")).toBe(false);
  expect(() => seedSession(db, "new", 1, KEY, 65536, global)).toThrow();
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
});

it("does not seed a fresh local session with a foreign run", () => {
  const { db, global } = freshPair();
  const foreign = "22222222-2222-4222-8222-222222222222";
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign','new','worker','done',?)").run(foreign);
  expect(() => seedSession(db, "new", 1, KEY, 65536, global)).toThrow("foreign rows");
  expect(() => seedSession(db, "new", 1, KEY, 65536)).toThrow("foreign rows");
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
});

it("does not seed a fresh session with a foreign indirectly owned Ledger row", () => {
  const { db, global } = freshPair();
  const foreign = "22222222-2222-4222-8222-222222222222";
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  commitChange(db, { project: KEY, sessionId: "new" }, { op: "add", operationId: "foreign-step",
    goal: "Keep the source", doneWhen: "Checked", next: "Check", steps: ["Verify the row"] });
  const step = db.prepare("SELECT id FROM ledger_steps").pluck().get();
  db.prepare(`INSERT INTO roam_versions(entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('ledger_steps',?,'foreign-step-version',1,0,?,?,0)`).run(step, foreign, foreign);
  expect(() => seedSession(db, "new", 1, KEY, 65536, global)).toThrow("foreign rows");
  expect(() => seedSession(db, "new", 1, KEY, 65536)).toThrow("foreign rows");
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
});

it("does not treat an initially unversioned store with existing tables as fresh", () => {
  const { db, global } = freshPair();
  const old = openDb(join(global.raw.name, "..", "old.db"));
  onTestFinished(() => old.close());
  old.exec("CREATE TABLE old_marker(value TEXT)");
  migrate(old, "worktree", { machineId: HUB, globalRoot: join(global.raw.name, "..") });
  expect(readUpgrade(old).kind).toBe("noLegacy");
  expect(isUnprovedSeed(old, KEY, "new")).toBe(false);
  expect(readUpgrade(db).kind).toBe("fresh");
});

it("seeds an unproved local sibling in bounded pages while another session writes", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  commitChange(db, { project: KEY, sessionId: "new" }, { op: "add", operationId: "new-work", goal: "Keep moving",
    doneWhen: "The result is checked", next: "Check the result" });
  db.exec("CREATE TABLE ledger_held_todos(id INTEGER,session_id TEXT,text TEXT); INSERT INTO ledger_held_todos VALUES (9,'new','held')");
  const heldHash = () => createHash("sha256").update(JSON.stringify(db.prepare("SELECT * FROM ledger_held_todos").all())).digest("hex");
  const beforeHeld = heldHash();
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('finished','new','worker','done',?)").run(HUB);
  const insert = db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'finished','new',1,'progress',?)");
  db.raw.transaction(() => { for (let i = 0; i < 2500; i++) insert.run(`event-${i}`, "x".repeat(900)); }).immediate();
  let done = false, pages = 0;
  while (!done && pages++ < 100) {
    const before = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
    done = seedSession(db, "new", 1, KEY, 16 * 1024 * 1024, global).complete;
    const stats = db.prepare(`SELECT count(*) AS rows,coalesce(sum(length(CAST(body_json AS BLOB))),0) AS bytes
      FROM roam_changes WHERE seq>?`).get(before) as { rows: number; bytes: number };
    expect(stats.bytes).toBeLessThanOrEqual(PAGE_BYTES);
    expect(stats.rows).toBeLessThanOrEqual(1024);
    db.prepare("UPDATE sessions SET name=? WHERE id='parent'").run(`page ${pages}`);
  }
  expect(done).toBe(true);
  expect(pages).toBeGreaterThan(2);
  expect(db.prepare("SELECT count(*) FROM roam_versions WHERE entity='run_events'").pluck().get()).toBe(2500);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity='run_events' AND writer_session='new'").pluck().get()).toBe(2500);
  expect(db.prepare("SELECT entity FROM roam_changes WHERE entity LIKE 'ledger_%' AND writer_session='new' ORDER BY entity").pluck().all())
    .toEqual(["ledger_events", "ledger_operations", "ledger_owners", "ledger_pending", "ledger_work"]);
  expect(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get(JSON.stringify(["root", KEY, "new"]))).toBeUndefined();
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity IN ('todos','ledger_held_todos')").pluck().get()).toBe(0);
  expect(heldHash()).toBe(beforeHeld);
}, 30000);

it("seeds sessions from before and after a cold conversion without copying held todos", () => {
  const legacy = legacyReplica("worktree", HUB), global = createReplica("global", HUB);
  onTestFinished(() => global.close());
  legacy.db.exec("UPDATE roam_meta SET store_key=NULL; INSERT INTO sessions(id,started_at) VALUES ('old',1)");
  legacy.db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (9,?,'old',1,'held',1,0)").run("a".repeat(32));
  legacy.db.close();
  const db = openDb(join(legacy.root, "store.db"));
  onTestFinished(() => db.close());
  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex") as Sha;
  const identity = { ...scopedFileIdentity(db.raw.name), sha256: sha(db.raw.name) };
  const inventory = deployInventory(db, "worktree", legacy.root, identity, null, sha);
  const held = inventory.tables.todos!.rows[0];
  const digest = "0".repeat(64) as Sha;
  const checked: CheckedFile = { inventory, globalRoot: legacy.root, release: digest, manifest: digest, machine: HUB,
    generation: digest, roots: [], homes: [], plan: null, dispositions: [{ instance: identity.instance, id: "9", kind: "unresolved",
      digest: createHash("sha256").update(canonicalScopedJson(held)).digest("hex") as Sha, reason: "held" }] };
  db.raw.transaction(() => {
    upgradeLedgerV15(db, "worktree", { from: "v14", upgrade: checked });
    installCheckedProof(db, checked, digest);
    saveBinding(db, { hub: HUB, generation: digest });
    db.raw.pragma("user_version = 15");
  }).immediate();
  confirmNativeReadback(db);
  expect(readUpgrade(db)).toMatchObject({ kind: "native", sessions: ["old"] });
  const heldHash = () => createHash("sha256").update(JSON.stringify(db.prepare("SELECT * FROM ledger_held_todos").all())).digest("hex");
  const before = heldHash();
  expect(seedSession(db, "old", 1, KEY, 65536, global.db).complete).toBe(true);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',2,?)").run(HUB);
  expect(seedSession(db, "new", 1, KEY, 65536, global.db).complete).toBe(true);
  expect(db.prepare("SELECT row_key FROM roam_changes WHERE entity='sessions' ORDER BY row_key").pluck().all()).toEqual(["new", "old"]);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity IN ('todos','ledger_held_todos')").pluck().get()).toBe(0);
  expect(heldHash()).toBe(before);
});

it("assigns a key when the first local sibling has no conversion root", () => {
  const { db, global } = converted(false);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  expect(seedSession(db, "new", 1, KEY, 65536, global).complete).toBe(true);
  expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBe(KEY);
  expect(db.prepare("SELECT row_key FROM roam_changes WHERE entity='sessions'").pluck().all()).toEqual(["new"]);
});

it("keeps a local legacy row without an epoch and does not seed it twice", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.exec("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('legacy','new',1,'progress')");
  db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json) VALUES ('legacy-id','run_events','legacy','put',1,0,?,
    'legacy-stream','new',NULL,14,?)`).run(HUB, JSON.stringify({ uuid: "legacy", session_id: "new", ts: 1, type: "progress" }));
  db.prepare(`INSERT INTO roam_versions(entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('run_events','legacy','legacy-id',1,0,?,'legacy-stream',0)`).run(HUB);
  expect(seedSession(db, "new", 1, KEY, 65536, global).complete).toBe(true);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity='run_events' AND row_key='legacy'").pluck().get()).toBe(1);
});

it("rechecks the frozen root digest under the unproved seed transaction", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  const proof = readUpgrade(db);
  const transaction = db.raw.transaction.bind(db.raw);
  const spy = vi.spyOn(db.raw, "transaction").mockImplementationOnce(callback => {
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k='[\"store\"]'")
      .run(canonicalScopedJson({ ...proof, roots: "0".repeat(64) }));
    return transaction(callback);
  });
  onTestFinished(() => spy.mockRestore());
  expect(() => seedSession(db, "new", 1, KEY, 65536, global)).toThrow("Seed authority changed");
  expect(db.prepare("SELECT 1 FROM roam_sessions WHERE session_id='new'").get()).toBeUndefined();
});

it("resumes an unproved seed after reopening the store", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('finished','new','worker','done',?)").run(HUB);
  for (let i = 0; i < 4; i++) db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'finished','new',1,'progress')").run(`e${i}`);
  expect(seedSession(db, "new", 1, KEY, 1, global).complete).toBe(false);
  expect(seedSession(db, "new", 1, KEY, 1, global).complete).toBe(false);
  const file = db.raw.name;
  db.close();
  const reopened = openDb(file, { fileMustExist: true });
  try {
    let done = false;
    for (let i = 0; i < 10 && !done; i++) done = seedSession(reopened, "new", 1, KEY, 1, global).complete;
    expect(done).toBe(true);
    expect(reopened.prepare("SELECT row_key FROM roam_changes WHERE entity='run_events' AND writer_session='new' ORDER BY row_key").pluck().all())
      .toEqual(["e0", "e1", "e2", "e3"]);
  } finally { reopened.close(); }
});

it("rolls a failed page back and resumes without doubling", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('finished','new','worker','done',?)").run(HUB);
  for (let i = 0; i < 4; i++) db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'finished','new',1,'progress')").run(`e${i}`);
  expect(seedSession(db, "new", 1, KEY, 1, global).complete).toBe(false);
  expect(seedSession(db, "new", 1, KEY, 1, global).complete).toBe(false);
  const before = db.prepare("SELECT seq,entity,row_key FROM roam_changes ORDER BY seq").all();
  db.exec(`CREATE TEMP TRIGGER fail_seed_page BEFORE INSERT ON main.roam_changes
    WHEN NEW.entity='run_events' AND NEW.writer_session='new' BEGIN SELECT RAISE(ABORT,'page crash'); END`);
  expect(() => seedSession(db, "new", 1, KEY, 1, global)).toThrow("page crash");
  expect(db.prepare("SELECT seq,entity,row_key FROM roam_changes ORDER BY seq").all()).toEqual(before);
  db.exec("DROP TRIGGER temp.fail_seed_page");
  let done = false;
  for (let i = 0; i < 10 && !done; i++) done = seedSession(db, "new", 1, KEY, 1, global).complete;
  expect(done).toBe(true);
  expect(db.prepare("SELECT row_key FROM roam_changes WHERE entity='run_events' AND writer_session='new' ORDER BY row_key").pluck().all())
    .toEqual(["e0", "e1", "e2", "e3"]);
});

it("still seeds a row that appears before the last seeded one", () => {
  const { db, global } = converted();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('finished','new','worker','done',?)").run(HUB);
  const insert = db.prepare("INSERT INTO run_events(rowid,uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'finished','new',1,'progress','x')");
  db.raw.transaction(() => { for (let i = 0; i < 4000; i++) insert.run(i + 10_000, `event-${i}`); }).immediate();
  for (let page = 0; page < 2; page++) expect(seedSession(db, "new", 1, KEY, 16 * 1024 * 1024, global).complete).toBe(false);
  insert.run(5, "early");
  db.exec("DELETE FROM roam_versions WHERE entity='run_events' AND row_key='early'");
  let done = false;
  for (let page = 0; page < 20 && !done; page++) done = seedSession(db, "new", 1, KEY, 16 * 1024 * 1024, global).complete;
  expect(done).toBe(true);
  expect(db.prepare("SELECT count(*) FROM roam_versions WHERE entity='run_events'").pluck().get()).toBe(4001);
});

it.each(["this session", "another session"])("checks a foreign row for %s that arrives between two pages", owner => {
  const { db, global } = converted();
  const other = "22222222-2222-4222-8222-222222222222";
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(HUB);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('finished','new','worker','done',?)").run(HUB);
  const insert = db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'finished',?,1,'progress',?)");
  db.raw.transaction(() => { for (let i = 0; i < 2500; i++) insert.run(`event-${i}`, "new", "x"); insert.run("other-event", "parent", "x"); }).immediate();
  expect(seedSession(db, "new", 1, KEY, 65536, global).complete).toBe(false);
  const row = owner === "this session" ? "event-2499" : "other-event";
  db.prepare(`INSERT INTO roam_changes
    (change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version,body_json)
    VALUES ('late','run_events',?,'put',1,0,?,'foreign-stream',NULL,NULL,14,'{}')`).run(row, other);
  db.prepare(`INSERT OR REPLACE INTO roam_versions(entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('run_events',?,'late',1,0,?,'foreign-stream',0)`).run(row, other);
  const finish = () => { for (let i = 0; i < 100; i++) if (seedSession(db, "new", 1, KEY, 65536, global).complete) return true; return false; };
  if (owner === "this session") expect(finish).toThrow("Unproved seed has foreign rows");
  else expect(finish()).toBe(true);
});

it.each(["foreign session", "foreign run", "foreign history", "child", "foreign home", "past move", "past action", "damaged root", "damaged post-cut"])(
  "refuses unproved sessions with %s", damage => {
    const { db, global } = converted();
    const other = "22222222-2222-4222-8222-222222222222";
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',1,?)").run(damage === "foreign session" ? other : HUB);
    if (damage === "foreign run") db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign','new','worker','done',?)").run(other);
    if (damage === "child") db.exec("UPDATE sessions SET parent_session_id='parent' WHERE id='new'");
    if (damage === "foreign history") db.prepare(`INSERT INTO roam_changes
      (change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version,body_json)
      VALUES ('foreign-change','run_events','old-event','put',1,0,?,'foreign-stream',NULL,NULL,14,?)`)
      .run(other, JSON.stringify({ uuid: "old-event", session_id: "new", type: "progress", ts: 1 }));
    if (damage === "past action") global.exec("INSERT INTO roam_home_actions(move_id,session_id,expected_epoch,args_digest) VALUES ('old','new',1,'digest')");
    if (damage === "foreign home") global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('new',?,1,1)").run(other);
    if (damage === "past move") db.exec("INSERT INTO roam_sessions(session_id,epoch,state,move_id) VALUES ('new',2,'retired','move')");
    if (damage === "damaged root") {
      const proof = JSON.parse(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k='[\"store\"]'").pluck().get() as string);
      expect(db.prepare("UPDATE roam_ledger_upgrade SET proof='{}' WHERE k=?").run(JSON.stringify(["root", proof.key, "parent"])).changes).toBe(1);
    }
    if (damage === "damaged post-cut") {
      const proof = JSON.parse(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k='[\"store\"]'").pluck().get() as string);
      db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?, '{}')").run(JSON.stringify(["post-cut", proof.key, "new"]));
    }
    const before = db.prepare("SELECT count(*) FROM roam_changes").pluck().get();
    expect(() => seedSession(db, "new", 1, KEY, 65536, global)).toThrow();
    expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(before);
    expect(db.prepare("SELECT 1 FROM roam_sessions WHERE session_id='new' AND state='active'").get()).toBeUndefined();
  });
