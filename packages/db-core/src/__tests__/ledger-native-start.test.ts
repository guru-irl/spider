import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import { seedSession } from "../roam/seed";
import { assertOwner, commitChange, readWork } from "../../../ledger/src/store";
import { migrate } from "../migrate";
import { checkedCut, evidenceDigest, inspectNativeStart } from "../roam/upgrade-evidence";
import { collectNativeEvidence } from "../roam/upgrade-native";
import { readAck, assertConvertibleInput, readRoot, readUpgrade } from "../roam/upgrade-state";
import { V6 } from "./fixtures/historical-schemas";
import { HUB, nativeInput } from "./fixtures/upgrade-plan";

function project(hasTodo: boolean) {
  const f = nativeInput(hasTodo), source = f.sources[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { globalRoot } = source;
  chmodSync(join(globalRoot, "roam"), 0o700);
  const options = { machineId: HUB, globalRoot };
  return { agent: f.root, global: join(globalRoot, "spider.db"), work: f.workFiles[0], repo: source.repos[0].path,
    projectKey: source.projects[0].project, options };
}

it.each([true, false])("opens a proved native parent after catalog conversion and restart, work: %s", hasTodo => {
  const { global, work, projectKey, options } = project(hasTodo);
  const catalog = openDb(global), db = openDb(work);
  try {
    migrate(catalog, "global", options);
    migrate(db, "project", { ...options, projectKey });
    expect(readUpgrade(catalog).kind).toBe("native");
    expect(readUpgrade(db).kind).toBe("native");
    expect(readRoot(db, projectKey, "parent")).toMatchObject({ kind: "native", enrollment: null });
  } finally { db.close(); catalog.close(); }
  const current = openDb(work), registry = openDb(global);
  try {
    migrate(current, "worktree", options);
    assertOwner(current, { project: projectKey, sessionId: "parent" });
    expect(current.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(hasTodo ? ["local work"] : []);
    expect(current.prepare("SELECT count(*) FROM ledger_owners").pluck().get()).toBe(hasTodo ? 1 : 0);
    expect(current.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(current.prepare("SELECT count(*) FROM roam_sessions").pluck().get()).toBe(0);
  } finally { current.close(); registry.close(); }
});

it("opens completed native work even if its old proof no longer matches this machine", () => {
  const { work, projectKey, options } = project(true), db = openDb(work);
  try {
    migrate(db, "worktree", options);
    expect(db.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE k=?").get('["native-readback"]')).toBeDefined();
    const stored = JSON.parse(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get('["store"]') as string);
    stored.machine = "22222222-2222-4222-8222-222222222222";
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(JSON.stringify(stored), '["store"]');
    expect(() => migrate(db, "worktree", options)).not.toThrow();
    expect(() => assertOwner(db, { project: projectKey, sessionId: "parent" })).not.toThrow();
    expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["local work"]);
  } finally { db.close(); }
});

it.each([false, true])("rechecks committed native rows after interrupted readback, damaged: %s", damaged => {
  const { work, projectKey, options } = project(true), db = openDb(work);
  const prepare = db.prepare;
  db.prepare = sql => {
    if (db.raw.inTransaction && db.pragma("user_version") === 15 && sql.startsWith("INSERT INTO main.roam_ledger_upgrade")) {
      throw new Error("interrupted readback");
    }
    return prepare(sql);
  };
  try {
    expect(() => migrate(db, "worktree", options)).toThrow("interrupted readback");
    expect(db.pragma("user_version")).toBe(15);
    expect(() => assertOwner(db, { project: projectKey, sessionId: "parent" })).toThrow(/conversion unfinished/i);
    if (damaged) db.exec("UPDATE ledger_work SET goal='changed'");
  } finally { db.close(); }
  const reopened = openDb(work);
  try {
    if (damaged) {
      expect(() => migrate(reopened, "worktree", options)).toThrow();
      expect(() => assertOwner(reopened, { project: projectKey, sessionId: "parent" })).toThrow(/conversion unfinished/i);
    } else {
      migrate(reopened, "worktree", options);
      assertOwner(reopened, { project: projectKey, sessionId: "parent" });
      expect(reopened.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["local work"]);
    }
  } finally { reopened.close(); }
});

it.each(["metadata", "store proof"])("names an unfinished conversion when pending readback finds damaged %s", damage => {
  const { work, projectKey, options } = project(true), db = openDb(work);
  const prepare = db.prepare;
  db.prepare = sql => {
    if (db.raw.inTransaction && db.pragma("user_version") === 15 && sql.startsWith("INSERT INTO main.roam_ledger_upgrade")) {
      throw new Error("interrupted readback");
    }
    return prepare(sql);
  };
  try {
    expect(() => migrate(db, "worktree", options)).toThrow("interrupted readback");
    db.prepare = prepare;
    if (damage === "metadata") db.exec("DELETE FROM roam_meta");
    else db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run('["store"]');
  } finally { db.close(); }
  const reopened = openDb(work);
  try {
    expect(() => migrate(reopened, "worktree", options)).toThrow(`Ledger conversion unfinished in ${work}`);
    expect(() => assertOwner(reopened, { project: projectKey, sessionId: "parent" })).toThrow(/conversion unfinished/i);
  }
  finally { reopened.close(); }
});

it("refuses an edit until interrupted native readback is recovered", () => {
  const { work, projectKey, options } = project(true), db = openDb(work);
  const prepare = db.prepare;
  db.prepare = sql => {
    if (db.raw.inTransaction && db.pragma("user_version") === 15 && sql.startsWith("INSERT INTO main.roam_ledger_upgrade")) {
      throw new Error("interrupted readback");
    }
    return prepare(sql);
  };
  try { expect(() => migrate(db, "worktree", options)).toThrow("interrupted readback"); }
  finally { db.close(); }
  const reopened = openDb(work);
  try {
    const owner = { project: projectKey, sessionId: "parent" };
    const id = reopened.prepare("SELECT id FROM ledger_work WHERE session_id='parent'").pluck().get() as string;
    const edit = { op: "record" as const, id, operationId: "after-interruption", expectedRevision: 1, checkpoint: "Checked" };
    const originalPrepare = reopened.prepare;
    reopened.prepare = sql => {
      if (sql.startsWith("INSERT INTO main.roam_ledger_upgrade")) throw new Error("readback unavailable");
      return originalPrepare(sql);
    };
    expect(() => migrate(reopened, "worktree", options)).toThrow(`Ledger conversion unfinished in ${work}`);
    expect(() => commitChange(reopened, owner, edit)).toThrow(/conversion unfinished/i);
    expect(reopened.prepare("SELECT revision FROM ledger_work WHERE id=?").pluck().get(id)).toBe(1);
    reopened.prepare = originalPrepare;
    migrate(reopened, "worktree", options);
    expect(commitChange(reopened, owner, edit).revision).toBe(2);
    expect(readWork(reopened, owner, id)).toMatchObject({ revision: 2, checkpoint: "Checked" });
  } finally { reopened.close(); }
});

it("converts a finished child without todos only under its verified parent", () => {
  const { work, projectKey, options } = project(false);
  const run = "22222222-2222-4222-8222-222222222222";
  const directory = join(projectKey, ".spider", "scratch", "subagent-sessions", run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${run}.jsonl`), JSON.stringify({ type: "session", version: 3,
    id: "child", timestamp: "2026-01-01T00:00:00.000Z", cwd: projectKey }) + "\n");
  const legacy = openDb(work);
  try {
    legacy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(HUB);
    legacy.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, HUB);
    legacy.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
      .run("e".repeat(32), run, JSON.stringify({ version: 1, directory }));
  } finally { legacy.close(); }
  const db = openDb(work);
  try {
    const checked = inspectNativeStart(db, "worktree", options.globalRoot);
    for (const childRoots of [[], [{ session: "child", root: "unknown" }],
      [{ session: "child", root: "parent" }, { session: "child", root: "unknown" }]]) {
      expect(() => assertConvertibleInput({ ...checked, childRoots })).toThrow(/unproved worktree session/i);
    }
    const { files, facts } = collectNativeEvidence(db, "worktree", options.globalRoot);
    const replayed = checkedCut(files.map(({ inventory, machine, globalRoot }) => ({ inventory, machine, globalRoot })),
      facts, evidenceDigest(facts), []).find(file => file.inventory.scope === "worktree")!;
    expect(() => assertConvertibleInput(replayed)).not.toThrow();
    migrate(db, "worktree", options);
    assertOwner(db, { project: projectKey, sessionId: "parent" });
    expect(() => readRoot(db, projectKey, "child")).toThrow();
    expect(db.prepare("SELECT id FROM sessions ORDER BY id").pluck().all()).toEqual(["child", "parent"]);
  } finally { db.close(); }
});

it("appends a second native session without replacing the first verified entry or cut", () => {
  const { work, agent, projectKey, options } = project(true);
  writeFileSync(join(agent, "sessions", "project", "2026-01-01T00-00-00-000Z_another.jsonl"), JSON.stringify({
    type: "session", version: 3, id: "another", timestamp: "2026-01-01T00:00:00.000Z", cwd: projectKey,
  }) + "\n");
  const legacy = openDb(work);
  try { legacy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('another',1,?)").run(HUB); }
  finally { legacy.close(); }
  const db = openDb(work), key = "worktree:fixture-repo:fixture-workspace";
  try {
    migrate(db, "worktree", options);
    expect(seedSession(db, "parent", 1, key, 65536).complete).toBe(true);
    const first = readAck(db, key, HUB)!;
    expect(first.entries).toMatchObject([{ root: "parent", kind: "verified" }]);
    expect(seedSession(db, "another", 1, key, 65536).complete).toBe(true);
    const both = readAck(db, key, HUB)!;
    expect(both.entries).toEqual([expect.objectContaining({ root: "another", kind: "verified" }), first.entries[0]]);
    expect(both.cuts).toContainEqual(first.cuts[0]);
    expect(both.cuts).toHaveLength(2);
    for (const name of ["another", "parent"]) expect(seedSession(db, name, 1, key, 65536).complete).toBe(true);
    expect(readAck(db, key, HUB)).toEqual(both);
  } finally { db.close(); }
});

it("opens a prelink global catalog and its registered native worktree without creating links", () => {
  const { global, work, repo, projectKey, options } = project(true);
  const legacy = openDb(global);
  try { legacy.exec("DROP TABLE roam_folder_associations; DROP TABLE roam_store_links"); }
  finally { legacy.close(); }
  const catalog = openDb(global);
  try {
    migrate(catalog, "global", options);
    expect(catalog.prepare("SELECT name FROM sqlite_schema WHERE name='roam_store_links'").get()).toBeUndefined();
    for (const [file, scope] of [[work, "worktree"], [repo, "repo"]] as const) {
      const db = openDb(file);
      try {
        migrate(db, scope, options);
        expect(db.pragma("user_version")).toBe(15);
        if (scope === "worktree") {
          assertOwner(db, { project: projectKey, sessionId: "parent" });
          expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["local work"]);
        }
      } finally { db.close(); }
    }
  } finally { catalog.close(); }
});

it.each(["partial", "malformed"])("holds a %s link catalog rather than inferring a prelink store", shape => {
  const { global, work, options } = project(true);
  const catalog = openDb(global);
  try {
    catalog.exec("DROP TABLE roam_folder_associations");
    if (shape === "malformed") catalog.exec("CREATE TABLE roam_folder_associations(path TEXT, worktree_key TEXT, repo_key TEXT)");
  } finally { catalog.close(); }
  const db = openDb(work);
  try {
    expect(() => migrate(db, "worktree", options)).toThrow(/migration required/i);
    expect(db.pragma("user_version")).toBe(14);
    expect(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["local work"]);
  } finally { db.close(); }
});

it("ignores abandoned private backup staging files but not unrelated history", () => {
  const { work, options } = project(true), directory = join(options.globalRoot, "roam", "backups");
  mkdirSync(directory, { mode: 0o700 });
  const base = join(directory, ".backup-22222222-2222-4222-8222-222222222222.tmp");
  for (const name of [base, `${base}.json`]) writeFileSync(name, "unfinished", { mode: 0o600 });
  const db = openDb(work);
  try {
    migrate(db, "worktree", options);
    expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["local work"]);
    expect(readFileSync(base, "utf8")).toBe("unfinished");
  } finally { db.close(); }
  const other = project(true), backups = join(other.options.globalRoot, "roam", "backups");
  mkdirSync(backups, { mode: 0o700 });
  writeFileSync(join(backups, ".backup-unknown.tmp"), "unknown", { mode: 0o600 });
  const held = openDb(other.work);
  try { expect(() => migrate(held, "worktree", other.options)).toThrow(/migration required/i); }
  finally { held.close(); }
});

it("refuses a former native candidate with empty peer configuration before any backup", () => {
  const { work, options } = project(true);
  writeFileSync(join(options.globalRoot, "roam", "config.json"), JSON.stringify({ machineId: HUB, hubMachineId: HUB,
    enabled: false, role: "hub", peers: [], coreUnit: "fixture" }), { mode: 0o600 });
  const before = readFileSync(work), db = openDb(work);
  try { expect(() => migrate(db, "worktree", options)).toThrow(/migration required/i); } finally { db.close(); }
  expect(readFileSync(work).equals(before)).toBe(true);
  expect(existsSync(join(options.globalRoot, "roam", "backups"))).toBe(false);
});

it("rechecks sibling evidence inside the native conversion transaction", () => {
  const { work, repo, options } = project(true), db = openDb(work);
  const retry = db.withRetry;
  let changed = false;
  db.withRetry = fn => {
    if (!changed && existsSync(join(options.globalRoot, "roam", "backups"))) {
      const other = openDb(repo);
      try { other.exec("UPDATE roam_meta SET capture_enabled=1"); } finally { other.close(); }
      changed = true;
    }
    return retry(fn);
  };
  try {
    expect(() => migrate(db, "worktree", options)).toThrow();
    expect(changed).toBe(true);
    expect(db.pragma("user_version")).toBe(14);
    expect(db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["local work"]);
  } finally { db.close(); }
});

it("retains native repo originals until the real committed worktree mapping is read back", () => {
  const { work, repo, options } = project(false);
  const legacy = openDb(repo);
  try {
    legacy.exec(`${V6.worktree}; ALTER TABLE todos ADD COLUMN uuid TEXT`);
    legacy.prepare(`INSERT INTO todos(id,session_id,seq,uuid,text,done,created_at,updated_at)
      VALUES (7,'parent',1,?,'Repo original',0,10,NULL)`).run("b".repeat(32));
    expect(() => migrate(legacy, "repo", options)).toThrow();
    expect(legacy.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Repo original"]);
  } finally { legacy.close(); }
  const home = openDb(work);
  try {
    migrate(home, "worktree", options);
    expect(home.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["Repo original"]);
  } finally { home.close(); }
  const retry = openDb(repo);
  try {
    migrate(retry, "repo", options);
    expect(retry.pragma("user_version")).toBe(15);
    expect(retry.prepare("SELECT 1 FROM sqlite_schema WHERE name='todos'").get()).toBeUndefined();
  } finally { retry.close(); }
});
