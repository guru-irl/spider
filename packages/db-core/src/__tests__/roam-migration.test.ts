import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type Db } from "../db";
import { migrate } from "../migrate";
import { openDbAt, resolveProject, setGlobalDbPathForTests } from "../registry";
import { V13 } from "./fixtures/historical-schemas";
import type { MachineId, Scope } from "../roam/types";
import { inspectNativeStart, routeRepoRows } from "../roam/upgrade-evidence";
import { addRoamSchema } from "../roam/schema";
import { GENERATED_TRIGGERS } from "../roam/generated";
import { assertOwner } from "../../../ledger/src/store";
import { collectNativeEvidence } from "../roam/upgrade-native";
import { inspectLegacyFile } from "../roam/upgrade-input";
import { nativeInput } from "./fixtures/upgrade-plan";

const roots: string[] = [];
const MACHINE = "11111111-1111-4111-8111-111111111111";
const schemas: Record<Scope, string> = V13;

function fixtureRoot(): string {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "roam-migration-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function layout(db: Db): unknown {
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') ORDER BY type, name")
    .all() as Array<{ type: string; name: string }>;
  return objects.map(({ type, name }) => ({
    type,
    name,
    shape: type === "table" ? db.prepare(`PRAGMA table_xinfo('${name}')`).all()
      : type === "index" ? db.prepare(`PRAGMA index_xinfo('${name}')`).all() : null,
  }));
}

function oldDb(root: string, scope: Scope): Db {
  const db = openDb(join(root, `${scope}-old.db`));
  db.exec(schemas[scope]);
  db.raw.pragma("user_version = 13");
  return db;
}

describe("roaming schema migration", () => {
  it("resolves read-only on a pre-roaming registry without migrating or registering", () => {
    const root = fixtureRoot(), db = oldDb(root, "global");
    const cwd = join(root, "standalone"); mkdirSync(cwd);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
    setGlobalDbPathForTests(db.raw.name);
    try {
      expect(resolveProject(cwd, { sessionId: "fixture", explicitCwd: false, mode: "read-only" }).dbPath)
        .toBe(join(cwd, ".spider", "project.db"));
      expect(db.pragma("user_version")).toBe(13);
      expect(db.prepare("SELECT * FROM projects").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM session_bindings").all()).toEqual([]);
      expect(readdirSync(cwd)).toEqual([]);
      expect(existsSync(join(root, "roam"))).toBe(false);
    } finally { setGlobalDbPathForTests(null); vi.unstubAllEnvs(); db.close(); }
  });

  it("fresh and v13 layouts match in every scope", () => {
    const root = fixtureRoot();
    for (const scope of ["global", "repo", "worktree"] as const) {
      const fresh = openDb(join(root, `${scope}-fresh.db`));
      const old = oldDb(root, scope);
      try {
        migrate(fresh, scope, { machineId: MACHINE, globalRoot: root });
        migrate(old, scope, { machineId: MACHINE, globalRoot: root });
        expect(fresh.pragma("user_version")).toBe(15);
        expect(old.pragma("user_version")).toBe(15);
        expect(layout(old)).toEqual(layout(fresh));
        const tables = (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
        for (const name of ["roam_meta", "roam_changes", "roam_versions", "roam_cursors", "roam_receipts"]) expect(tables).toContain(name);
        if (scope === "global") {
          for (const name of ["session_homes", "roam_repo_maps", "roam_workspace_maps", "roam_locations", "roam_home_actions",
            "roam_store_links", "roam_folder_associations"]) expect(tables).toContain(name);
          expect(tables).not.toContain("roam_sessions");
        } else {
          expect(tables).not.toContain("roam_store_links");
          expect(tables).not.toContain("roam_folder_associations");
        }
        if (scope === "worktree") {
          expect(tables).toContain("roam_sessions");
          expect(tables).toContain("roam_seed_progress");
          expect(tables).not.toContain("session_homes");
        }
        if (scope === "repo") {
          expect(tables).not.toContain("session_homes");
          expect(tables).not.toContain("roam_sessions");
        }
        const freshMeta = fresh.prepare("SELECT machine_id, stream_id, store_key, capture_enabled, roamable FROM roam_meta").get();
        const oldMeta = old.prepare("SELECT machine_id, stream_id, store_key, capture_enabled, roamable FROM roam_meta").get();
        expect(freshMeta).toMatchObject({ machine_id: MACHINE, store_key: null, capture_enabled: 0, roamable: 1 });
        expect(oldMeta).toMatchObject({ machine_id: MACHINE, store_key: null, capture_enabled: 0, roamable: 1 });
        expect((freshMeta as { stream_id: string }).stream_id).not.toBe((oldMeta as { stream_id: string }).stream_id);
      } finally {
        old.close();
        fresh.close();
      }
    }
  });

  it.each([false, true])("indexes session and change lookups after schema migration (existing=%s)", existing => {
    const root = fixtureRoot();
    for (const scope of ["global", "repo", "worktree"] as const) {
      const db = existing ? oldDb(root, scope) : openDb(join(root, `${scope}-fresh.db`));
      try {
        migrate(db, scope, { machineId: MACHINE, globalRoot: root });
        const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(row => row.detail).join(" ");
        expect(plan("SELECT 1 FROM roam_changes WHERE entity = 'ledger_work' AND row_key = 'key'"))
          .toContain("idx_roam_changes_entity_row_key");
        if (scope === "worktree") {
          expect(plan("SELECT id FROM runs WHERE session_id = 'session' ORDER BY rowid"))
            .toContain("idx_runs_session_id");
          expect(plan("SELECT id FROM run_events WHERE session_id = 'session' ORDER BY rowid"))
            .toContain("idx_run_events_session_id");
        }
      } finally { db.close(); }
    }
  });

  it("replica fixtures use separate roots and deterministic store keys", async () => {
    const testutil = await import("../testutil");
    expect(typeof testutil.createReplica).toBe("function");
    const first = testutil.createReplica("global", MACHINE);
    const second = testutil.createReplica("global", "22222222-2222-4222-8222-222222222222");
    const repo = testutil.createReplica("repo", MACHINE);
    const worktree = testutil.createReplica("worktree", MACHINE);
    const root = first.root;
    try {
      expect(first.root).not.toBe(second.root);
      expect(first.storeKey).toBe("global");
      expect(second.storeKey).toBe("global");
      expect(repo.storeKey).toBe("repo:fixture-repo");
      expect(worktree.storeKey).toBe("worktree:fixture-repo:fixture-workspace");
      expect(first.db.pragma("user_version")).toBe(15);
      expect(first.db.prepare("SELECT machine_id, store_key, capture_enabled FROM roam_meta").get()).toEqual({ machine_id: MACHINE, store_key: "global", capture_enabled: 0 });
      expect(second.db.prepare("SELECT machine_id FROM roam_meta").get()).toEqual({ machine_id: "22222222-2222-4222-8222-222222222222" });
      expect(first.db.prepare("SELECT stream_id FROM roam_meta").get()).not.toEqual(second.db.prepare("SELECT stream_id FROM roam_meta").get());
    } finally {
      first.close(); second.close(); repo.close(); worktree.close();
    }
    expect(existsSync(root)).toBe(false);
  });

  function duplicateTodos(root: string, version: 13 | 14) {
    const source = oldDb(root, "worktree");
    try {
      source.exec("INSERT INTO sessions(id,started_at) VALUES ('session-a',1)");
      source.exec(`INSERT INTO todos (id, session_id, seq, text, created_at) VALUES
        (17, 'session-a', 1, 'first', 1), (29, 'session-a', 1, 'second', 1)`);
      if (version === 14) {
        addRoamSchema(source, "worktree", MACHINE);
        for (const trigger of GENERATED_TRIGGERS.worktree) source.exec(trigger.sql);
        source.raw.pragma("user_version = 14");
      }
    } finally { source.close(); }
    return join(root, "worktree-old.db");
  }

  it("holds the same v13 duplicate sequences without original UUIDs before backfill", () => {
    const root = fixtureRoot(), path = duplicateTodos(root, 13), before = readFileSync(path);
    const observed = inspectLegacyFile(path, "worktree", { nativeProject: root });
    if (observed.kind !== "present") throw new Error("Missing legacy fixture");
    expect(routeRepoRows([observed.inventory], []).impacts.filter(item => item.reason === "missing original UUID")
      .map(item => item.id).sort()).toEqual(["17", "29"]);
    const db = openDb(path);
    try { expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/migration required/i); }
    finally { db.close(); }
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  function nativeProject() {
    const { root: agent, sources: [source] } = nativeInput(false);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    const { project: root, path } = source.projects[0];
    return { agent, root, path, options: { machineId: MACHINE, globalRoot: source.globalRoot } };
  }

  function finishedChild(outside: boolean, withTodo: boolean) {
    const fixture = nativeProject();
    const { agent, root, path } = fixture;
    const run = "22222222-2222-4222-8222-222222222222";
    const directory = join(outside ? agent : root, ".spider", "scratch", "subagent-sessions", run);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${run}.jsonl`), JSON.stringify({ type: "session", version: 3,
      id: "child", timestamp: "2026-01-01T00:00:00.000Z", cwd: root }) + "\n");
    const legacy = openDb(path);
    try {
      legacy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,?)").run(MACHINE);
      legacy.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,'parent','worker','done',?)").run(run, MACHINE);
      legacy.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,'parent',1,'child_transcript',?)")
        .run("e".repeat(32), run, JSON.stringify({ version: 1, directory }));
      if (withTodo) legacy.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (1,?,'child',1,'child work',1,0)")
        .run("a".repeat(32));
    } finally { legacy.close(); }
    return fixture;
  }

  it("converts a finished native child's work under the dispatching root", () => {
    const { path, root, options } = finishedChild(false, true);
    const db = openDb(path);
    try {
      expect(inspectNativeStart(db, "worktree", options.globalRoot).roots).toMatchObject([{ root: "parent", rows: [{ session: "child" }] }]);
      migrate(db, "worktree", options);
      assertOwner(db, { project: root, sessionId: "parent" });
      expect(db.prepare("SELECT session_id,goal FROM ledger_work").all()).toEqual([{ session_id: "parent", goal: "child work" }]);
    } finally { db.close(); }
  });

  it("keeps a finished child's resolved root in the native cut even without todos or a SQL parent", () => {
    const { path, options } = finishedChild(false, false);
    const db = openDb(path);
    try {
      expect(db.prepare("SELECT parent_session_id FROM sessions WHERE id='child'").pluck().get()).toBeNull();
      const { facts } = collectNativeEvidence(db, "worktree", options.globalRoot);
      expect(facts.owners).toContainEqual(expect.objectContaining({ session: "child", parent: "parent", root: "parent" }));
      const checked = inspectNativeStart(db, "worktree", options.globalRoot);
      expect(checked.roots).toMatchObject([{ root: "parent", rows: [] }]);
      expect(checked).toMatchObject({ childRoots: [{ session: "child", root: "parent" }] });
    } finally { db.close(); }
  });

  it("holds a native child transcript outside every registered project", () => {
    const { path, options } = finishedChild(true, true);
    const db = openDb(path);
    try {
      expect(() => inspectNativeStart(db, "worktree", options.globalRoot)).toThrow(/unlisted transcript root/);
      expect(() => migrate(db, "worktree", options)).toThrow(/migration required/i);
      expect(db.pragma("user_version")).toBe(14);
      expect(existsSync(join(options.globalRoot, "roam", "backups"))).toBe(false);
    } finally { db.close(); }
  });

  function nativeDuplicates() {
    const fixture = nativeProject();
    const { agent, root, path } = fixture;
    renameSync(path, join(agent, "unused.db"));
    renameSync(duplicateTodos(agent, 14), path);
    writeFileSync(join(agent, "sessions", "project", "2026-01-01T00-00-00-000Z_session-a.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "session-a", timestamp: "2026-01-01T00:00:00.000Z", cwd: root }) + "\n");
    return fixture;
  }

  it("converts duplicate historical sequences into distinct open work", () => {
    const { root, path, options } = nativeDuplicates();
    const result = openDb(path, { fileMustExist: true });
    try {
      expect(result.prepare("SELECT roamable,problem FROM roam_meta").get()).toEqual({
        roamable: 0, problem: "Duplicate todo sequence for row IDs 17,29",
      });
      const ids = result.prepare("SELECT uuid FROM todos").pluck().all().map(uuid => `work:${JSON.stringify(["todo", "session-a", uuid])}`);
      migrate(result, "worktree", options);
      assertOwner(result, { project: root, sessionId: "session-a" });
      expect(result.prepare("SELECT goal FROM ledger_work ORDER BY goal").pluck().all()).toEqual(["first", "second"]);
      expect(result.prepare("SELECT id FROM ledger_work ORDER BY id").pluck().all()).toEqual(ids.sort());
      expect(result.prepare("SELECT roamable,problem FROM roam_meta").get()).toEqual({ roamable: 1, problem: null });
    } finally { result.close(); }
  });

  it.each(["problem='Other quarantine'", "problem=NULL", "roamable=1", "problem='Duplicate todo sequence for row IDs 17,30'",
    "store_key='worktree:fixture-repo:fixture-workspace'"])("holds other native quarantine states: %s", change => {
    const { path, options } = nativeDuplicates();
    const legacy = openDb(path);
    try { legacy.exec(`UPDATE roam_meta SET ${change}`); } finally { legacy.close(); }
    const db = openDb(path);
    try {
      expect(() => migrate(db, "worktree", options)).toThrow(/migration required/i);
      expect(db.pragma("user_version")).toBe(14);
      expect(existsSync(join(options.globalRoot, "roam", "backups"))).toBe(false);
    } finally { db.close(); }
  });

  it("opens a current store without a write while another connection holds the writer", () => {
    const root = fixtureRoot();
    const path = join(root, "current.db");
    const initial = openDb(path);
    migrate(initial, "worktree", { machineId: MACHINE, globalRoot: root });
    initial.close();

    const writer = new Database(path);
    writer.exec("BEGIN IMMEDIATE");
    let opened: Db | undefined;
    try {
      opened = openDb(path, { busyTimeoutMs: 25, checkpointOnClose: false });
      const noRetry = new Proxy(opened, {
        get(target, key) { return key === "withRetry" ? (fn: () => unknown) => fn() : Reflect.get(target, key); },
      });
      expect(() => migrate(noRetry, "worktree", { machineId: MACHINE, globalRoot: root })).not.toThrow();
      expect(opened.prepare("SELECT total_changes() AS n").get()).toEqual({ n: 0 });
      expect(opened.pragma("user_version")).toBe(15);
    } finally {
      opened?.close();
      writer.exec("ROLLBACK");
      writer.close();
    }
  });

  it("concurrent writable opens reread version under IMMEDIATE", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    const path = join(root, "worktree-old.db");
    const script = `
      import { registerHooks } from 'node:module';
      import { readSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      registerHooks({ resolve(specifier, context, next) {
        try { return next(specifier, context); }
        catch (error) {
          if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context);
          throw error;
        }
      }});
      const { openDb } = await import(pathToFileURL(process.argv[1] + '/packages/db-core/src/db.ts').href);
      const { migrate } = await import(pathToFileURL(process.argv[1] + '/packages/db-core/src/migrate.ts').href);
      const db = openDb(process.argv[2]);
      const wrapped = new Proxy(db, { get(target, key) {
        if (key !== 'pragma') return Reflect.get(target, key);
        return source => {
          const value = target.pragma(source);
          if (source === 'user_version') {
            process.stdout.write('read:' + value + '\\n');
            readSync(0, Buffer.alloc(1), 0, 1, null);
          }
          return value;
        };
      }});
      try { migrate(wrapped, 'worktree', { machineId: process.argv[4], globalRoot: process.argv[3] }); }
      finally { db.close(); }
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, process.cwd(), path, root, MACHINE], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "", errors = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { errors += String(chunk); });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`child did not read version: ${errors}`)), 3000);
        child.stdout.on("data", () => {
          if (output.includes("read:13\n")) { clearTimeout(timeout); resolve(); }
        });
        child.on("error", error => { clearTimeout(timeout); reject(error); });
      });
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec("INSERT INTO run_events (session_id, ts, type, tool) VALUES ('ordinary', 1, 'after migration', 1)");
      child.stdin.end("x");
      expect(await closed, errors).toEqual({ code: 0, signal: null });
      expect(db.prepare("SELECT uuid FROM run_events WHERE session_id = 'ordinary'").get()).toEqual({ uuid: expect.stringMatching(/^[0-9a-f]{32}$/) });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      db.close();
    }
  });

  it("simultaneous migrations keep only complete backups of the same old data", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    const path = join(root, "global-old.db");
    const script = `
      import { registerHooks } from 'node:module';
      import { readSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      registerHooks({ resolve(specifier, context, next) {
        try { return next(specifier, context); }
        catch (error) {
          if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context);
          throw error;
        }
      }});
      const { openDb } = await import(pathToFileURL(process.argv[1] + '/packages/db-core/src/db.ts').href);
      const { migrate } = await import(pathToFileURL(process.argv[1] + '/packages/db-core/src/migrate.ts').href);
      const db = openDb(process.argv[2]);
      const wrapped = new Proxy(db, { get(target, key) {
        if (key !== 'pragma') return Reflect.get(target, key);
        return source => {
          const value = target.pragma(source);
          if (source === 'user_version') {
            process.stdout.write('read:' + value + '\\n');
            readSync(0, Buffer.alloc(1), 0, 1, null);
          }
          return value;
        };
      }});
      try {
        migrate(wrapped, 'global', { machineId: process.argv[4], globalRoot: process.argv[3] });
        console.log(JSON.stringify(db.prepare('SELECT machine_id, stream_id FROM roam_meta').get()));
      } finally { db.close(); }
    `;
    const children = Array.from({ length: 2 }, () => spawn(process.execPath,
      ["--input-type=module", "-e", script, process.cwd(), path, root, MACHINE], { stdio: ["pipe", "pipe", "pipe"] }));
    try {
      const ready = children.map(child => new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("migration did not read its starting version")), 3000);
        child.stdout.on("data", chunk => {
          if (String(chunk).includes("read:13\n")) { clearTimeout(timeout); resolve(); }
        });
        child.on("error", error => { clearTimeout(timeout); reject(error); });
      }));
      const finished = children.map(child => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
        let out = "", err = "";
        child.stdout.on("data", chunk => { out += String(chunk); });
        child.stderr.on("data", chunk => { err += String(chunk); });
        child.on("error", reject);
        child.on("close", code => resolve({ code, out, err }));
      }));
      await Promise.all(ready);
      for (const child of children) child.stdin.end("x");
      const results = await Promise.all(finished);
      expect(results.map(result => result.code), results.map(result => result.err).join("\n")).toEqual([0, 0]);
      expect(JSON.parse(results[0].out.trim().split("\n").at(-1)!)).toEqual(JSON.parse(results[1].out.trim().split("\n").at(-1)!));
      expect(db.pragma("user_version")).toBe(15);
      expect(db.prepare("SELECT count(*) AS n FROM roam_meta").get()).toEqual({ n: 1 });
      const directory = join(root, "roam", "backups");
      const backups = readdirSync(directory).filter(name => name.endsWith(".db"));
      // The second process makes its own copy if the first has started writing
      // without committing. Both copies then hold the same version 13 data.
      expect([1, 2]).toContain(backups.length);
      const digests = backups.map(name => {
        const file = join(directory, name), digest = createHash("sha256").update(readFileSync(file)).digest("hex");
        expect(JSON.parse(readFileSync(`${file}.json`, "utf8"))).toMatchObject({ version: 13, sha256: digest });
        const backup = new Database(file, { readonly: true });
        try {
          expect(backup.pragma("user_version", { simple: true })).toBe(13);
          expect(backup.pragma("integrity_check", { simple: true })).toBe("ok");
        } finally { backup.close(); }
        return digest;
      });
      expect(new Set(digests).size).toBe(1);
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      db.close();
    }
  });

  it("trigger drift disables capture but open succeeds", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec(`
        UPDATE roam_meta SET capture_enabled = 1;
        CREATE TRIGGER roam_unexpected AFTER INSERT ON run_events BEGIN SELECT 1; END;
      `);
    } finally { db.close(); }
    let reopened: Db | undefined;
    try {
      expect(() => { reopened = openDbAt(join(root, "worktree-old.db"), "worktree"); }).not.toThrow();
      const store = reopened!;
      const meta = store.prepare("SELECT capture_enabled, problem FROM roam_meta").get() as { capture_enabled: number; problem: string };
      expect(meta.capture_enabled).toBe(0);
      expect(meta.problem).toMatch(/trigger/i);
      const { validateRoamLayout } = await import("../roam/layout");
      expect(validateRoamLayout(store, "worktree")).toEqual({ captureSafe: false, diagnostic: expect.stringMatching(/trigger/i) });
      expect(store.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'roam_unexpected'").get()).toEqual({ name: "roam_unexpected" });
      expect(() => store.prepare("INSERT INTO run_events (session_id, ts, type, tool) VALUES ('ordinary', 1, 'usable', 1)").run()).not.toThrow();
    } finally { reopened?.close(); }
  });

  it.each(["clean", "extra diagnostic", "real drift"] as const)("recovers old home-trigger drift only on a matching global store (%s)", async scenario => {
    const root = fixtureRoot(), file = join(root, "spider.db"), db = openDb(file);
    const problem = "Roaming trigger layout drift: roam_session_homes_capture_ai, roam_session_homes_capture_au";
    const stored = scenario === "extra diagnostic" ? `Keep this unrelated diagnostic; ${problem}` : problem;
    try {
      migrate(db, "global", { machineId: MACHINE, globalRoot: root });
      db.prepare("UPDATE roam_meta SET store_key='global', capture_enabled=0, problem=?").run(stored);
      if (scenario === "real drift") db.exec("DROP TRIGGER roam_session_homes_capture_au");
    } finally { db.close(); }
    const reopened = openDbAt(file, "global");
    const meta = () => reopened.prepare("SELECT capture_enabled,problem FROM roam_meta").get();
    const { enableMemoryCapture } = await import("../roam/seed");
    try {
      if (scenario === "clean") {
        expect(meta()).toEqual({ capture_enabled: 0, problem: null });
        enableMemoryCapture(reopened, "global");
        reopened.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state) VALUES ('fixture',?,1,NULL,1,'running')").run(MACHINE);
        const row = reopened.prepare("SELECT entity,json_extract(body_json,'$.state') AS state FROM roam_changes").get();
        expect(row).toEqual({ entity: "session_homes", state: "running" });
      } else {
        expect(meta()).toEqual({ capture_enabled: 0, problem: expect.stringContaining(stored) });
        expect(() => enableMemoryCapture(reopened, "global")).toThrow(/unsafe/i);
      }
    } finally { reopened.close(); }
  });

  it("missing data column refuses open", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec("DROP TRIGGER roam_sessions_capture_ai; DROP TRIGGER roam_sessions_capture_au; ALTER TABLE sessions DROP COLUMN name");
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/sessions.*name|name.*sessions/i);
      expect(db.pragma("user_version")).toBe(15);
    } finally { db.close(); }
    expect(() => openDbAt(join(root, "worktree-old.db"), "worktree")).toThrow(/sessions.*name|name.*sessions/i);
  });

  it("missing roaming primary keys refuse open", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec(`
        ALTER TABLE roam_versions RENAME TO old_versions;
        CREATE TABLE roam_versions AS SELECT * FROM old_versions;
        DROP TABLE old_versions;
      `);
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/primary.*roam_versions|roam_versions.*primary/i);
    } finally { db.close(); }
    expect(() => openDbAt(join(root, "worktree-old.db"), "worktree")).toThrow(/primary.*roam_versions|roam_versions.*primary/i);
  });

  it("missing roaming uniqueness constraints refuse open", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec(`
        ALTER TABLE roam_meta RENAME TO old_meta;
        CREATE TABLE roam_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1), machine_id TEXT NOT NULL, stream_id TEXT NOT NULL,
          store_key TEXT, hlc_ms INTEGER NOT NULL DEFAULT 0, hlc_count INTEGER NOT NULL DEFAULT 0,
          capture_enabled INTEGER NOT NULL DEFAULT 0, importing INTEGER NOT NULL DEFAULT 0,
          roamable INTEGER NOT NULL DEFAULT 1, problem TEXT
        );
        INSERT INTO roam_meta SELECT * FROM old_meta;
        DROP TABLE old_meta;
      `);
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/unique.*roam_meta|roam_meta.*unique/i);
    } finally { db.close(); }
  });

  it("wrong UUID index collation refuses open", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      db.exec("DROP INDEX idx_run_events_uuid; CREATE UNIQUE INDEX idx_run_events_uuid ON run_events(uuid COLLATE NOCASE)");
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/idx_run_events_uuid/);
    } finally { db.close(); }
  });

  it.each([
    "capture_enabled = 2", "importing = -1", "roamable = 2", "hlc_ms = -1", "hlc_count = -1",
    "hlc_ms = 9007199254740992", "machine_id = ''", "stream_id = ''",
  ])("invalid roaming metadata %s refuses open", assignment => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    try {
      migrate(db, "worktree", { machineId: MACHINE, globalRoot: root });
      // Simulate corrupted on-disk metadata even when the clock guard is installed.
      db.exec("DROP TRIGGER roam_meta_clock_bu");
      db.exec(`UPDATE roam_meta SET ${assignment}`);
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow(/invalid.*roam|roam.*invalid/i);
    } finally { db.close(); }
  });

  it("backup failure refuses migration before mutation", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('m1', 'insight', 'retained', 1)");
      const before = db.prepare("SELECT * FROM global_memory").all();
      mkdirSync(join(root, "roam"), { mode: 0o700 });
      writeFileSync(join(root, "roam", "backups"), "not a directory", { mode: 0o600 });
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot: root })).toThrow();
      expect(db.pragma("user_version")).toBe(13);
      expect(db.prepare("SELECT * FROM global_memory").all()).toEqual(before);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'roam_meta'").get()).toBeUndefined();
      expect((db.prepare("PRAGMA table_info(global_memory)").all() as Array<{ name: string }>).map(column => column.name)).not.toContain("machine_id");
    } finally { db.close(); }
  });

  it("creates a private backup tree for a new explicit global root", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    const globalRoot = join(root, "new-root");
    try {
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot })).not.toThrow();
      expect(db.pragma("user_version")).toBe(15);
      expect(lstatSync(globalRoot).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(globalRoot, "roam", "backups")).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(globalRoot, "roam", "backups")).filter(name => name.endsWith(".db"))).toHaveLength(1);
    } finally { db.close(); }
  });

  it("requires space for the main database, WAL, and reserve before migration", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      db.raw.pragma("wal_autocheckpoint = 0");
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('m1', 'insight', 'retained', 1)");
      const file = join(root, "global-old.db");
      const required = statSync(file, { bigint: true }).size + statSync(`${file}-wal`, { bigint: true }).size + 16n * 1024n * 1024n;
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.doMock("node:fs", () => ({ ...actual, statfsSync: () => ({ bavail: required - 1n, bsize: 1n }) }));
      vi.resetModules();
      const first = await import("../migrate");
      expect(() => first.migrate(db, "global", { machineId: MACHINE, globalRoot: root })).toThrow(/space/i);
      expect(db.pragma("user_version")).toBe(13);
      expect(db.prepare("SELECT uuid, content FROM global_memory").all()).toEqual([{ uuid: "m1", content: "retained" }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'roam_meta'").get()).toBeUndefined();
      vi.doMock("node:fs", () => ({ ...actual, statfsSync: () => ({ bavail: required, bsize: 1n }) }));
      vi.resetModules();
      const second = await import("../migrate");
      expect(() => second.migrate(db, "global", { machineId: MACHINE, globalRoot: root })).not.toThrow();
      expect(db.pragma("user_version")).toBe(15);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
      db.close();
    }
  });

  it("compares backup space without rounding large filesystem sizes", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      const file = join(root, "global-old.db");
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      const source = actual.realpathSync(file);
      const size = 9007199254740993n;
      const required = size + 16n * 1024n * 1024n;
      vi.doMock("node:fs", () => ({
        ...actual,
        statSync: (path: string, options?: { bigint?: boolean }) => {
          const stat = options?.bigint ? actual.statSync(path, { bigint: true }) : actual.statSync(path);
          if (path === source) return Object.assign(Object.create(stat), { size: options?.bigint ? size : Number(size) });
          if (path === `${source}-wal`) return Object.assign(Object.create(stat), { size: options?.bigint ? 0n : 0 });
          return stat;
        },
        statfsSync: () => ({ bavail: required - 1n, bsize: 1n }),
      }));
      vi.resetModules();
      const { migrate: isolatedMigrate } = await import("../migrate");
      expect(() => isolatedMigrate(db, "global", { machineId: MACHINE, globalRoot: root })).toThrow(/space/i);
      expect(db.pragma("user_version")).toBe(13);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
      db.close();
    }
  });

  it("migrates through a symlinked global root without following inner symlinks", () => {
    const root = fixtureRoot();
    const actualRoot = join(root, "actual-global");
    mkdirSync(actualRoot);
    const alias = join(root, "global-alias");
    symlinkSync(actualRoot, alias, "dir");
    const db = oldDb(root, "global");
    try {
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot: alias })).not.toThrow();
      expect(db.pragma("user_version")).toBe(15);
      expect(readdirSync(join(actualRoot, "roam", "backups")).filter(name => name.endsWith(".db"))).toHaveLength(1);
    } finally { db.close(); }
  });

  it("allows owner-controlled backup directories with broader permissions", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    const roam = join(root, "roam");
    mkdirSync(roam, { mode: 0o755 });
    chmodSync(roam, 0o755);
    try {
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot: root })).not.toThrow();
      expect(lstatSync(roam).mode & 0o777).toBe(0o700);
      expect(db.pragma("user_version")).toBe(15);
    } finally { db.close(); }
  });

  it("creates a backup without POSIX directory or owner checks on Windows", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    const roam = join(root, "roam");
    mkdirSync(roam, { mode: 0o755 });
    chmodSync(roam, 0o755);
    try {
      const { backupBeforeMigration } = await import("../db");
      const backup = backupBeforeMigration(db, "global", root, 13, { platform: "win32", uid: -1 });
      expect(existsSync(backup)).toBe(true);
      expect(lstatSync(roam).mode & 0o777).toBe(0o755);
      const copy = new Database(backup, { readonly: true });
      try { expect(copy.pragma("user_version", { simple: true })).toBe(13); }
      finally { copy.close(); }
    } finally { db.close(); }
  });

  it("refuses a symlinked backup directory without changing the source", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('m1', 'insight', 'retained', 1)");
      mkdirSync(join(root, "roam"), { mode: 0o700 });
      mkdirSync(join(root, "target"), { mode: 0o700 });
      symlinkSync(join(root, "target"), join(root, "roam", "backups"), "dir");
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot: root })).toThrow(/unsafe/i);
      expect(db.pragma("user_version")).toBe(13);
      expect(db.prepare("SELECT uuid, content FROM global_memory").all()).toEqual([{ uuid: "m1", content: "retained" }]);
      expect(readdirSync(join(root, "target"))).toEqual([]);
    } finally { db.close(); }
  });

  it("migration rollback preserves original and backup", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "worktree");
    let closed = false;
    try {
      db.exec(`
        INSERT INTO sessions (id, started_at) VALUES ('session-a', 1);
        CREATE TRIGGER reject_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
      `);
      expect(() => migrate(db, "worktree", { machineId: MACHINE, globalRoot: root })).toThrow("fixture failure");
      expect(db.pragma("user_version")).toBe(13);
      expect(db.prepare("SELECT id, started_at FROM sessions").all()).toEqual([{ id: "session-a", started_at: 1 }]);
      expect((db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map(column => column.name)).not.toContain("origin_machine");
      const directory = join(root, "roam", "backups");
      expect(existsSync(directory)).toBe(true);
      const files = readdirSync(directory).filter(name => name.endsWith(".db"));
      expect(files).toHaveLength(1);
      const backup = new Database(join(directory, files[0]), { readonly: true });
      try {
        expect(backup.pragma("user_version", { simple: true })).toBe(13);
        expect(backup.prepare("SELECT id, started_at FROM sessions").all()).toEqual([{ id: "session-a", started_at: 1 }]);
      } finally { backup.close(); }
      db.close();
      closed = true;
      const reopened = new Database(join(root, "worktree-old.db"), { readonly: true });
      try {
        expect(reopened.pragma("user_version", { simple: true })).toBe(13);
        expect(reopened.prepare("SELECT id, started_at FROM sessions").all()).toEqual([{ id: "session-a", started_at: 1 }]);
      } finally { reopened.close(); }
    } finally { if (!closed) db.close(); }
  });

  it("VACUUM backup includes committed WAL data", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      db.raw.pragma("wal_autocheckpoint = 0");
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('wal-row', 'insight', 'committed', 1)");
      migrate(db, "global", { machineId: MACHINE, globalRoot: root });
      const directory = join(root, "roam", "backups");
      expect(existsSync(directory)).toBe(true);
      const files = readdirSync(directory).filter(name => name.endsWith(".db"));
      expect(files).toHaveLength(1);
      const backupPath = join(directory, files[0]);
      expect(lstatSync(directory).mode & 0o777).toBe(0o700);
      expect(lstatSync(backupPath).mode & 0o777).toBe(0o600);
      const backup = new Database(backupPath, { readonly: true });
      try {
        expect(backup.pragma("user_version", { simple: true })).toBe(13);
        expect(backup.prepare("SELECT uuid, content FROM global_memory").all()).toEqual([{ uuid: "wal-row", content: "committed" }]);
        expect(backup.pragma("integrity_check", { simple: true })).toBe("ok");
      } finally { backup.close(); }
    } finally { db.close(); }
  });

  it("reuses only a verified backup for the same store and version", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    const core = await import("../db");
    expect(typeof core.backupBeforeMigration).toBe("function");
    let backupPath: string;
    try {
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('first', 'insight', 'original', 1)");
      backupPath = core.backupBeforeMigration(db, "global", root);
      const digest = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('second', 'insight', 'later', 2)");
      const newer = core.backupBeforeMigration(db, "global", root);
      expect(newer).not.toBe(backupPath);
      expect(core.backupBeforeMigration(db, "global", root)).toBe(newer);
      const latest = new Database(newer, { readonly: true });
      try { expect(latest.prepare("SELECT uuid FROM global_memory ORDER BY uuid").pluck().all()).toEqual(["first", "second"]); }
      finally { latest.close(); }
      expect(createHash("sha256").update(readFileSync(backupPath)).digest("hex")).toBe(digest);
      const backup = new Database(backupPath, { readonly: true });
      try { expect(backup.prepare("SELECT uuid FROM global_memory ORDER BY uuid").all()).toEqual([{ uuid: "first" }]); }
      finally { backup.close(); }
    } finally { db.close(); }
    const original = join(root, "global-old.db");
    renameSync(original, join(root, "global-replaced.db"));
    const replacement = oldDb(root, "global");
    try {
      const replacementBackup = core.backupBeforeMigration(replacement, "global", root);
      expect(replacementBackup).not.toBe(backupPath);
      expect(existsSync(backupPath!)).toBe(true);
      expect(existsSync(replacementBackup)).toBe(true);
      expect(core.backupBeforeMigration(replacement, "global", root)).toBe(replacementBackup);
      migrate(replacement, "global", { machineId: MACHINE, globalRoot: root });
      expect(replacement.pragma("user_version")).toBe(15);
    } finally { replacement.close(); }
  });

  it("restores a pre-migration backup and keeps a second verified backup", () => {
    const root = fixtureRoot();
    const path = join(root, "global-old.db");
    const original = oldDb(root, "global");
    original.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('restored', 'insight', 'retained', 1)");
    migrate(original, "global", { machineId: MACHINE, globalRoot: root });
    original.close();
    const directory = join(root, "roam", "backups");
    const [backupName] = readdirSync(directory).filter(name => name.endsWith(".db"));
    const backupPath = join(directory, backupName);
    // Replace the inode as a normal restore does, retaining the original backup.
    renameSync(path, join(root, "migrated.db"));
    copyFileSync(backupPath, path);
    const restored = openDb(path);
    try {
      expect(() => migrate(restored, "global", { machineId: MACHINE, globalRoot: root })).not.toThrow();
      expect(restored.pragma("user_version")).toBe(15);
      expect(restored.prepare("SELECT uuid, content FROM global_memory").all()).toEqual([{ uuid: "restored", content: "retained" }]);
      const backups = readdirSync(directory).filter(name => name.endsWith(".db"));
      expect(backups).toHaveLength(2);
      expect(backups).toContain(backupName);
      for (const name of backups) {
        const backup = new Database(join(directory, name), { readonly: true });
        try {
          expect(backup.pragma("user_version", { simple: true })).toBe(13);
          expect(backup.pragma("quick_check", { simple: true })).toBe("ok");
        } finally { backup.close(); }
      }
    } finally { restored.close(); }
  });

  it("keeps a version-mismatched backup and creates a verified replacement", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      const { backupBeforeMigration } = await import("../db");
      const oldBackup = backupBeforeMigration(db, "global", root);
      const manifestPath = `${oldBackup}.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: number };
      manifest.version = 12;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const replacement = backupBeforeMigration(db, "global", root);
      expect(replacement).not.toBe(oldBackup);
      expect(existsSync(oldBackup)).toBe(true);
      expect(JSON.parse(readFileSync(manifestPath, "utf8")).version).toBe(12);
      const backup = new Database(replacement, { readonly: true });
      try {
        expect(backup.pragma("user_version", { simple: true })).toBe(13);
        expect(backup.pragma("quick_check", { simple: true })).toBe("ok");
      } finally { backup.close(); }
    } finally { db.close(); }
  });

  it("refuses a corrupted existing backup", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      const core = await import("../db");
      expect(typeof core.backupBeforeMigration).toBe("function");
      const backupPath = core.backupBeforeMigration(db, "global", root);
      const backup = new Database(backupPath);
      backup.pragma("user_version = 12");
      backup.close();
      expect(() => core.backupBeforeMigration(db, "global", root)).toThrow(/backup|version/i);
      const manifestPath = `${backupPath}.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { sha256: string };
      manifest.sha256 = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const replacement = core.backupBeforeMigration(db, "global", root);
      expect(replacement).not.toBe(backupPath);
      const valid = new Database(replacement, { readonly: true });
      try { expect(valid.pragma("user_version", { simple: true })).toBe(13); }
      finally { valid.close(); }
      expect(db.pragma("user_version")).toBe(13);
    } finally { db.close(); }
  });

  it("snapshotCoreDb exports committed WAL data independently", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      const core = await import("../db");
      expect(typeof core.snapshotCoreDb).toBe("function");
      db.raw.pragma("wal_autocheckpoint = 0");
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('snapshot', 'insight', 'committed', 1)");
      const destination = join(root, "snapshot.db");
      await core.snapshotCoreDb(db, destination);
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('later', 'insight', 'later', 2)");
      const snapshot = new Database(destination, { readonly: true });
      try { expect(snapshot.prepare("SELECT uuid FROM global_memory ORDER BY uuid").all()).toEqual([{ uuid: "snapshot" }]); }
      finally { snapshot.close(); }
      expect(lstatSync(destination).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it("snapshotCoreDb does not overwrite an existing destination", async () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      const { snapshotCoreDb } = await import("../db");
      const destination = join(root, "existing.db");
      writeFileSync(destination, "retained", { mode: 0o600 });
      await expect(snapshotCoreDb(db, destination)).rejects.toThrow();
      expect(readFileSync(destination, "utf8")).toBe("retained");
    } finally { db.close(); }
  });

  it("future schema open leaves the database file unchanged", () => {
    const root = fixtureRoot();
    const path = join(root, "future.db");
    const raw = new Database(path);
    raw.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('unchanged')");
    raw.pragma("user_version = 16");
    raw.close();
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(() => openDbAt(path, "global")).toThrow(/future/i);
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(before);
  });

  it("the generic database opener has no core schema ceiling", () => {
    const root = fixtureRoot();
    const path = join(root, "other.db");
    const raw = new Database(path);
    raw.pragma("user_version = 16");
    raw.close();
    const db = openDb(path);
    try { expect(db.pragma("user_version")).toBe(16); }
    finally { db.close(); }
  });

  it("future schema in a committed WAL is refused", () => {
    const root = fixtureRoot();
    const path = join(root, "future-wal.db");
    const writer = new Database(path);
    try {
      writer.pragma("user_version = 13");
      writer.pragma("journal_mode = WAL");
      writer.pragma("wal_autocheckpoint = 0");
      writer.pragma("user_version = 16");
      expect(existsSync(`${path}-wal`)).toBe(true);
      expect(existsSync(`${path}-shm`)).toBe(true);
      const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
      const before = [digest(path), digest(`${path}-wal`)];
      expect(() => openDbAt(path, "global")).toThrow(/future/i);
      expect([digest(path), digest(`${path}-wal`)]).toEqual(before);
    } finally { writer.close(); }
  });

  it("future schema refuses before application queries", () => {
    const root = fixtureRoot();
    const db = oldDb(root, "global");
    try {
      db.exec("INSERT INTO global_memory (uuid, category, content, created_at) VALUES ('m1', 'insight', 'retained', 1)");
      db.raw.pragma("user_version = 16");
      const before = db.prepare("SELECT * FROM global_memory").all();
      expect(() => migrate(db, "global", { machineId: MACHINE, globalRoot: root })).toThrow(/future/i);
      expect(db.pragma("user_version")).toBe(16);
      expect(db.prepare("SELECT * FROM global_memory").all()).toEqual(before);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'roam_meta'").get()).toBeUndefined();
    } finally { db.close(); }
  });
});
