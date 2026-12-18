import { applyBatch } from "../roam/apply";
import { validateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { exportBatch } from "../roam/export";
import { readdirSync } from "node:fs";
import { seedSession } from "../roam/seed";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly, type Db } from "../db";
import { migrate } from "../migrate";
import { GENERATED_SESSION_ROW_TRIGGERS, GENERATED_TRIGGERS } from "../roam/generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "../roam/generated-v15";
import { inspectRoamLayoutV15 } from "../roam/ledger-layout";
import type { ExportPolicy, Scope } from "../roam/types";
import { createReplica } from "./roam-v14-replica";
import { V6 } from "./fixtures/historical-schemas";

const machine = "11111111-1111-4111-8111-111111111111";
const first = "a".repeat(32);
const second = "b".repeat(32);

function startup(db: Db, scope: Scope, globalRoot: string) {
  migrate(db, scope, { machineId: machine, globalRoot });
}

function history(db: Db) {
  return ["roam_meta", "roam_changes", "roam_versions", "roam_sessions", "roam_receipts", "roam_cursors"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

it("moves only open todos to their root owner without recapturing history, even after reopen", () => {
  const { db, storeKey, root } = createReplica("worktree", machine);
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
  startup(db, "worktree", root);
  expect(db.pragma("user_version")).toBe(15);
  const upgraded = history(db);
  expect(upgraded[0][0]).toMatchObject({ ...before[0][0] as object, hlc_ms: expect.any(Number), hlc_count: expect.any(Number) });
  expect(upgraded[1].slice(0, before[1].length)).toEqual(before[1]);
  expect(upgraded[2]).toEqual(expect.arrayContaining(before[2]));
  expect(upgraded.slice(3)).toEqual(before.slice(3));
  expect(upgraded[1].slice(2)).toMatchObject(["ledger_owners", "ledger_work", "ledger_work", "ledger_events",
    "ledger_events", "ledger_operations", "ledger_operations"].map(entity => ({ entity, writer_session: "parent", schema_version: 15 })));
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ triggerDrift: [], sessionRowsActive: true });
  expect(db.prepare("SELECT title FROM decisions").pluck().get()).toBe("Plan");
  expect(db.prepare("SELECT session_id, revision, next_number FROM ledger_owners ORDER BY session_id").all()).toEqual([
    { session_id: "other", revision: 1, next_number: 2 }, { session_id: "parent", revision: 2, next_number: 3 },
  ]);
  const operationId = JSON.stringify(["todo", "parent", first]);
  const id = `work:${operationId}`;
  const goal = "Fix café";
  const doneWhen = "Verify the outcome described in the goal.";
  const command = { op: "add", operationId, goal, doneWhen, next: goal };
  const work = db.prepare("SELECT * FROM ledger_work WHERE session_id='parent' ORDER BY display_number").all();
  expect(work).toMatchObject([
    { id, project: storeKey, goal, normalized_goal: "Fix café", done_when: doneWhen, state: "next", next: goal,
      display_number: 1, revision: 1, owner_revision: 1, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:02.000Z" },
    { id: `work:${JSON.stringify(["todo", "worker", second])}`, goal: `Fix   café (${second})`, next: "Fix   café",
      display_number: 2, owner_revision: 2, updated_at: "1970-01-01T00:00:03.000Z" },
  ]);
  expect(db.prepare("SELECT count(*) FROM ledger_work_fts WHERE ledger_work_fts MATCH 'Fix'").pluck().get()).toBe(2);
  expect(db.prepare("SELECT * FROM ledger_events WHERE work_id=?").get(id)).toMatchObject({
    id: `event:${operationId}`, actor: "parent", source_event_id: `parent:${operationId}`, phase: "add", decision: goal,
    result: "next", time: "1970-01-01T00:00:01.000Z", change_json: JSON.stringify({ command }), evidence: "[]",
  });
  expect(db.prepare("SELECT * FROM ledger_operations WHERE operation_id=?").get(operationId)).toMatchObject({
    digest: createHash("sha256").update(JSON.stringify(command, Object.keys(command).sort())).digest("hex"),
    receipt_json: JSON.stringify({ id, displayNumber: 1, revision: 1, ownerRevision: 1 }), review_json: null,
  });
  const file = db.raw.name;
  db.close();
  const reopened = openDb(file, { fileMustExist: true });
  try {
    startup(reopened, "worktree", root);
    expect(history(reopened)).toEqual(upgraded);
    expect(reopened.prepare("SELECT * FROM ledger_work WHERE session_id='parent' ORDER BY display_number").all()).toEqual(work);
    reopened.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
      revision,owner_revision,created_at,updated_at) SELECT 'new',project,session_id,3,'New','New',done_when,state,'New',
      1,3,created_at,updated_at FROM ledger_work WHERE id=?`).run(id);
    expect(reopened.prepare("SELECT entity,row_key,schema_version FROM roam_changes ORDER BY seq DESC LIMIT 1").get())
      .toEqual({ entity: "ledger_work", row_key: "new", schema_version: 15 });
  } finally { reopened.close(); }
});

it("uses a missing todo session as its owner and numbers its open work", () => {
  const { db, storeKey, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO todos(session_id,seq,uuid,text,done,created_at) VALUES
    ('missing',7,'${second}','Later',0,2),('missing',2,'${first}','Earlier',0,1)`);

  startup(db, "worktree", root);

  expect(db.prepare("SELECT project,session_id,revision,next_number FROM ledger_owners").all()).toEqual([
    { project: storeKey, session_id: "missing", revision: 2, next_number: 3 },
  ]);
  expect(db.prepare("SELECT id,session_id,display_number,owner_revision,goal FROM ledger_work ORDER BY display_number").all()).toEqual([
    { id: `work:${JSON.stringify(["todo", "missing", first])}`, session_id: "missing", display_number: 1, owner_revision: 1, goal: "Earlier" },
    { id: `work:${JSON.stringify(["todo", "missing", second])}`, session_id: "missing", display_number: 2, owner_revision: 2, goal: "Later" },
  ]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='todos'").get()).toBeUndefined();
});

it("uses a missing parent as the owner of its descendants' open work", () => {
  const { db, storeKey, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO sessions(id,parent_session_id,started_at) VALUES
    ('child','missing-parent',1),('grandchild','child',2),('sibling','missing-parent',3);
    INSERT INTO todos(session_id,seq,uuid,text,done,created_at) VALUES
    ('sibling',1,'${"c".repeat(32)}','Third',0,3),('grandchild',1,'${second}','Second',0,2),
    ('child',1,'${first}','First',0,1)`);

  startup(db, "worktree", root);

  expect(db.prepare("SELECT project,session_id,revision,next_number FROM ledger_owners").all()).toEqual([
    { project: storeKey, session_id: "missing-parent", revision: 3, next_number: 4 },
  ]);
  expect(db.prepare("SELECT id,session_id,display_number,owner_revision,goal FROM ledger_work ORDER BY display_number").all()).toEqual([
    { id: `work:${JSON.stringify(["todo", "child", first])}`, session_id: "missing-parent", display_number: 1, owner_revision: 1, goal: "First" },
    { id: `work:${JSON.stringify(["todo", "grandchild", second])}`, session_id: "missing-parent", display_number: 2, owner_revision: 2, goal: "Second" },
    { id: `work:${JSON.stringify(["todo", "sibling", "c".repeat(32)])}`, session_id: "missing-parent", display_number: 3, owner_revision: 3, goal: "Third" },
  ]);
});

it.each(["global", "repo", "worktree"] as const)("replaces %s capture without enabling optional rows", scope => {
  const { db, root } = createReplica(scope, machine);
  startup(db, scope, root);
  const backups = () => readdirSync(join(root, "roam", "backups")).filter(name => name.endsWith("-v14.db"));
  expect(backups()).toHaveLength(1);
  startup(db, scope, root);
  expect(backups()).toHaveLength(1);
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

  startup(db, scope, root);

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

  startup(db, "worktree", root);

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

  expect(() => startup(db, "repo", root)).toThrow(/^Roaming trigger layout drift: roam_memory_capture_ai$/);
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
  startup(db, "global", root);
  expect(db.prepare("SELECT * FROM session_homes").get()).toEqual({
    session_id: "session", machine_id: "original", epoch: 7, move_id: null, updated_at: 100, state: null, destination: null,
  });
});

it("gives a fresh worktree the upgraded Ledger layout without a todo table", () => {
  const { db, root } = createReplica("worktree", machine);
  startup(db, "worktree", root);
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

it.each(["cycle", "blank", "blank-session", "blank-parent", "time", "uuid", "nul"])("skips only the invalid todo: %s", problem => {
  const { db, root } = createReplica("worktree", machine);
  db.exec(`INSERT INTO sessions(id,started_at) VALUES ('a',1),('b',1);
    INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,'a',1,'${first}','Valid',1)`);
  if (problem === "cycle") db.exec("UPDATE sessions SET parent_session_id='b' WHERE id='b'");
  if (problem === "blank-parent") db.exec("UPDATE sessions SET parent_session_id='  ' WHERE id='b'");
  db.prepare("INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (42,?,1,?,?,?)")
    .run(problem === "blank-session" ? "  " : "b", problem === "uuid" ? "bad" : second,
      problem === "blank" ? "  " : problem === "nul" ? "a\0b" : "Goal", problem === "time" ? "bad" : 1);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    startup(db, "worktree", root);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/skipped 1 invalid open todo/i));
    expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["Valid"]);
  } finally { warning.mockRestore(); }
});

it.each(["missing", "extra", "modified-todos", "partial", "global"])("opens with capture off after %s v14 trigger drift", problem => {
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
  startup(db, scope, root);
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
    const sql = problem === "extra" ? "CREATE TRIGGER extra AFTER INSERT ON todos BEGIN SELECT 1; END"
      : changedTodoCapture.trim().replace(/;$/, "");
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)).toBeUndefined();
    const directory = join(root, "roam", "backups");
    const backups = readdirSync(directory).filter(name => name.endsWith("-v14.db"));
    expect(backups).toHaveLength(1);
    const backup = openDbReadOnly(join(directory, backups[0]))!;
    try {
      expect(backup.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(name)).toBe(sql);
    } finally { backup.close(); }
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

  expect(() => startup(db, scope, root)).toThrow(/trigger layout drift/i);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").pluck().get(name))
    .toBe(unknown.trim().replace(/;$/, ""));
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
});

it.each([true, false])("backs up stray v14 repo todos before retiring them, FTS present: %s", hasFts => {
  const { db, root } = createReplica("repo", machine);
  db.exec(V6.worktree);
  if (!hasFts) db.exec("DROP TABLE todos_fts");
  db.exec(`INSERT INTO memory(uuid,category,content,created_at) VALUES ('memory','insight','Keep this memory',1);
    INSERT INTO todos(id,session_id,seq,text,done,created_at) VALUES
      (1,'session',1,'Open work',0,1),(2,'session',2,'Done work',1,2)`);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());

  startup(db, "repo", root);

  expect(db.pragma("user_version")).toBe(15);
  expect(db.prepare("SELECT uuid,content FROM memory").all()).toEqual([{ uuid: "memory", content: "Keep this memory" }]);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
  expect(warning).toHaveBeenCalledWith("Spider skipped 2 repo todos; see the pre-upgrade backup.");
  const directory = join(root, "roam", "backups");
  const backups = readdirSync(directory).filter(name => name.endsWith("-v14.db"));
  expect(backups).toHaveLength(1);
  const backup = openDbReadOnly(join(directory, backups[0]))!;
  try {
    expect(backup.prepare("SELECT id,session_id,seq,text,done FROM todos ORDER BY id").all()).toEqual([
      { id: 1, session_id: "session", seq: 1, text: "Open work", done: 0 },
      { id: 2, session_id: "session", seq: 2, text: "Done work", done: 1 },
    ]);
    expect(!!backup.prepare("SELECT 1 FROM sqlite_master WHERE name='todos_fts'").get()).toBe(hasFts);
  } finally { backup.close(); }
});

it("backs up stray v6 repo todos before a direct upgrade to v15", () => {
  const { root } = createReplica("repo", machine);
  const db = openDb(join(root, "v6.db"));
  try {
    db.exec(V6.worktree);
    db.raw.pragma("user_version = 6");
    db.exec(`INSERT INTO memory(uuid,category,content,created_at) VALUES ('memory','insight','Keep memory',1);
      INSERT INTO todos(id,session_id,seq,text,created_at) VALUES (7,'session',1,'Keep todo',1)`);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());

    startup(db, "repo", root);

    expect(db.pragma("user_version")).toBe(15);
    expect(db.prepare("SELECT uuid,content FROM memory").all()).toEqual([{ uuid: "memory", content: "Keep memory" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
    expect(warning).toHaveBeenCalledWith("Spider skipped 1 repo todo; see the pre-upgrade backup.");
    const directory = join(root, "roam", "backups");
    const backups = readdirSync(directory).filter(name => name.endsWith("-v6.db"));
    expect(backups).toHaveLength(1);
    const backup = openDbReadOnly(join(directory, backups[0]))!;
    try { expect(backup.prepare("SELECT id,session_id,seq,text FROM todos").all()).toEqual([
      { id: 7, session_id: "session", seq: 1, text: "Keep todo" },
    ]); } finally { backup.close(); }
  } finally { db.close(); }
});

it("rolls back repo todo retirement if later layout validation fails", () => {
  const { db, root } = createReplica("repo", machine);
  db.exec(V6.worktree);
  db.exec(`INSERT INTO todos(session_id,seq,text,created_at) VALUES ('session',1,'Keep in backup',1);
    CREATE VIEW idx_todos_uuid AS SELECT 1`);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  expect(() => startup(db, "repo", root)).toThrow(/retired todo storage/i);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Keep in backup"]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='todos_fts'").get()).toBeDefined();
  const directory = join(root, "roam", "backups");
  const backups = readdirSync(directory).filter(name => name.endsWith("-v14.db"));
  expect(backups).toHaveLength(1);
  const backup = openDbReadOnly(join(directory, backups[0]))!;
  try { expect(backup.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Keep in backup"]); }
  finally { backup.close(); }
});

function nativeWork() {
  const replica = createReplica("worktree", machine);
  const { db, root } = replica;
  db.exec("UPDATE roam_meta SET store_key=NULL");
  db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,'parent',1,'Calibrate',1)").run(first);
  migrate(db, "worktree", { machineId: machine, globalRoot: root, projectKey: root });
  return replica;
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

it.each([null, "alpha", "zulu"])("syncs converted work from the old cursor with home worker %s", async worker => {
  const source = createReplica("worktree", machine);
  const target = createReplica("worktree", "22222222-2222-4222-8222-222222222222");
  const { db, storeKey } = source;
  const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warning.mockRestore(); });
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
    migrate(side.db, "worktree", { machineId: side.machineId, globalRoot: side.root });
  }
  expect(warning).toHaveBeenCalledTimes(1);
  expect(warning).toHaveBeenCalledWith(expect.stringMatching(/skipped 1 worker todo.*pre-upgrade backup/i));
  target.db.prepare("INSERT INTO roam_cursors VALUES (?,?,1)").run(machine, stream);
  expect(target.db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  const policy: ExportPolicy = { encode: (_entity, body) => body };
  const request = { after: 0, targetBytes: 65536, batchId: "stale" };
  await expect(exportBatch(db, request, policy)).rejects.toThrow(/pre-upgrade sync/);
  const sync = async (after: number) => {
    const batch = await exportBatch(db, { ...request, after, batchId: `page-${after}` }, policy);
    const now = Date.now();
    const valid = await validateBatch(batch, { storeKey, senderMachine: machine, senderStream: stream, now });
    const options = { hubMachine: machine, now, effects: createReplicaEffects(() => {}),
      sessionHome: (sessionId: string) => ({ sessionId, epoch: 1, machineId: machine, moveId: null, updatedAt: 1 }) };
    const receipt = applyBatch(target.db, valid, options);
    expect(applyBatch(target.db, valid, options).applyMs).toBeNull();
    return receipt.through;
  };
  const cursor = await sync(1);
  expect(target.db.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all())
    .toEqual(worker ? ["Measure", worker] : ["Measure"]);
  if (worker) return;
  expect(cursor).toBe(5);
  db.exec(`UPDATE ledger_owners SET revision=2;
    UPDATE ledger_work SET revision=2,owner_revision=2,goal='Measured',normalized_goal='Measured'`);
  await sync(cursor);
  expect(target.db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["Measured"]);
  expect(target.db.prepare("SELECT count(*) FROM ledger_work_fts WHERE ledger_work_fts MATCH 'Measured'").pluck().get()).toBe(1);
  expect(target.db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(1);
});
