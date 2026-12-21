import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bindSession, getBinding, openDbAt, openGlobal, paths, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { makeRunHandler, teardownCoordinators, type ChildSpawnSpec } from "@spider/subagents";
import spiderExtension, { buildActionCtx, openSessionRunDb } from "../extension";
import { dispatch, registerAction, type SpiderArgs } from "../dispatch";
import { HostOrganismRuntime } from "../organism-runtime";
import { registerDecisionSessions } from "../decisions/session";
import { assertPreflightIsolation } from "./fixture-safety";

const scratch = resolve(".spider/scratch/run-session-db-test");
const handles: Db[] = [];
const roots: string[] = [];
const sessions: string[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) teardownCoordinators(session);
  for (const db of handles.splice(0)) { try { db.close(); } catch {} }
  setGlobalDbPathForTests(null);
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "case-"));
  roots.push(root);
  const repos = ["repoA", "repoB", "repoC"].map(name => {
    const repo = join(root, name);
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    assertPreflightIsolation(repo, root);
    return repo;
  });
  setGlobalDbPathForTests(join(root, "global.db"));
  const [repoA, repoB, repoC] = repos;
  const sessionId = `session-${roots.length}-${Date.now()}`;
  sessions.push(sessionId);
  const hooks: Record<string, Array<Function>> = {};
  const pi = {
    on: (name: string, handler: Function) => {
      (hooks[name] ??= []).push(handler);
      return () => { hooks[name] = hooks[name].filter(fn => fn !== handler); };
    },
    registerTool: () => {}, registerCommand: () => {},
  };
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  const specs: ChildSpawnSpec[] = [];
  const kills: Array<ReturnType<typeof vi.fn>> = [];
  // Only the external process is faked; dispatch, RunStore, Runner, pipeline and DBs are real.
  registerAction("run", makeRunHandler({ spawner: spec => {
    specs.push(spec);
    const kill = vi.fn();
    kills.push(kill);
    return { wait: () => new Promise<never>(() => {}), kill, detach: () => {} };
  } }));
  const invoke = async (args: SpiderArgs, sessionCwd = repoA) => {
    const ctx = buildActionCtx(pi as never, args, sessionId, sessionCwd);
    handles.push(ctx.db, ctx.repoDb, ctx.globalDb);
    return dispatch(args, ctx);
  };
  const sessionRows = (dir: string) => {
    const dbPath = join(dir, ".spider", "project.db");
    if (!existsSync(dbPath)) return [];
    const db = openDbAt(dbPath, "project"); handles.push(db);
    return db.prepare("SELECT id FROM sessions WHERE id = ?").all(sessionId);
  };
  const setupReceipts = (dir: string) => {
    const dbPath = join(dir, ".spider", "project.db");
    if (!existsSync(dbPath)) return [];
    const db = openDbAt(dbPath, "project"); handles.push(db);
    return db.prepare("SELECT summary FROM run_events WHERE session_id = ? AND summary = ?")
      .all(sessionId, "organism drain (shutdown): failed (setup)");
  };
  const rows = (repo: string) => {
    const db = openDbAt(join(paths.projectRoot(repo), "project.db"), "project");
    handles.push(db);
    return db.prepare("SELECT id, status FROM runs WHERE session_id = ?").all(sessionId) as Array<{ id: string; status: string }>;
  };
  return { root, repoA, repoB, repoC, sessionId, pi, hooks, specs, kills, invoke, rows, sessionRows, setupReceipts };
}

const modes: Array<[string, Omit<SpiderArgs, "action" | "cwd">]> = [
  ["single", { agent: "worker", task: "inspect" }],
  ["parallel", { tasks: [{ agent: "worker", task: "inspect" }] }],
  ["chain", { chain: [{ agent: "worker", task: "inspect" }] }],
  ["pipeline", { pipeline: [{ agent: "worker", task: "inspect" }] }],
];

describe("session-owned run records with an explicit child cwd", () => {
  for (const [mode, options] of modes) {
    it(`${mode} records in the session DB while spawning in repoB`, async () => {
      const f = fixture();
      await f.invoke({ action: "run", cwd: f.repoB, ...options });
      expect(f.rows(f.repoA)).toHaveLength(1);
      expect(existsSync(join(f.repoB, ".spider", "project.db"))).toBe(false);
      expect(existsSync(join(f.repoB, ".git", "spider", "repo.db"))).toBe(false);
      expect(openGlobal().prepare("SELECT project_key FROM projects").pluck().all()).toEqual([f.repoA]);
      expect(f.specs).toHaveLength(1);
      expect(f.specs[0].cwd).toBe(f.repoB);
      expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(join(f.repoA, ".spider", "project.db"));
      // Scratch and child transcripts continue to follow the child cwd, not the run DB.
      expect(f.specs[0].sessionFile).toContain(join(f.repoB, ".spider", "scratch"));
    });
  }

  it("kill by id and message to a run find the session-owned record without cwd", async () => {
    const f = fixture();
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" });
    const id = f.specs[0].env.PI_SUBAGENT_RUN_ID!;
    const msg = await f.invoke({ action: "message", to: id, message: "hello" }) as { details: { runId?: string; delivered?: boolean } };
    expect(msg.details).toMatchObject({ runId: id, delivered: false });
    const killed = await f.invoke({ action: "kill", id }) as { details: { killed: Array<{ runId: string; outcome: string }> } };
    expect(killed.details.killed).toMatchObject([{ runId: id, outcome: "killed" }]);
    expect(f.kills[0]).toHaveBeenCalledOnce();
    expect(f.rows(f.repoA)[0].status).toBe("cancelled");
  });

  it("message and kill with an explicit repoB cwd still find the session-owned run", async () => {
    const f = fixture();
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" });
    const id = f.specs[0].env.PI_SUBAGENT_RUN_ID!;
    const msg = await f.invoke({ action: "message", to: id, message: "hello", cwd: f.repoB }) as { details: { runId?: string; delivered?: boolean } };
    expect(msg.details).toMatchObject({ runId: id, delivered: false });
    const killed = await f.invoke({ action: "kill", id, cwd: f.repoB }) as { details: { killed: Array<{ runId: string; outcome: string }> } };
    expect(killed.details.killed).toMatchObject([{ runId: id, outcome: "killed" }]);
    expect(f.kills[0]).toHaveBeenCalledOnce();
    expect(f.rows(f.repoA)[0].status).toBe("cancelled");
    expect(f.rows(f.repoB)).toHaveLength(0);
  });

  it("a nested session cwd passes the repo root DB to its child", async () => {
    const f = fixture();
    const sub = join(f.repoA, "sub"); mkdirSync(sub);
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" }, sub);
    const mount = openSessionRunDb(sub, f.sessionId, undefined, "write"); handles.push(mount.db);
    const dbFile = (db: Db) => (db.raw.pragma("database_list") as Array<{ file: string }>)[0].file;
    expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(join(f.repoA, ".spider", "project.db"));
    expect(dbFile(mount.db)).toBe(join(f.repoA, ".spider", "project.db"));
    expect(f.rows(f.repoA)).toHaveLength(1);
    expect(f.rows(f.repoB)).toHaveLength(0);
  });

  it("falls back to process cwd, not the child's cwd, when host cwd is absent", async () => {
    const f = fixture();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(f.repoA);
    try {
      const args: SpiderArgs = { action: "run", cwd: f.repoB, agent: "worker", task: "inspect" };
      const ctx = buildActionCtx(f.pi as never, args, f.sessionId);
      handles.push(ctx.db, ctx.repoDb, ctx.globalDb);
      await dispatch(args, ctx);
    } finally { cwd.mockRestore(); }
    expect(f.rows(f.repoA)).toHaveLength(1);
    expect(f.rows(f.repoB)).toHaveLength(0);
    expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(join(f.repoA, ".spider", "project.db"));
  });

  it.each(["run", "kill", "message"] as const)("%s names the session run DB path when it cannot be opened", action => {
    const f = fixture();
    const dbPath = join(f.repoA, ".spider", "project.db");
    mkdirSync(join(f.repoA, ".spider"));
    writeFileSync(dbPath, "not a sqlite database");
    const args: SpiderArgs = { action, cwd: f.repoB, agent: "worker", task: "inspect", id: "missing", to: "missing", message: "hello" };
    expect(() => buildActionCtx(f.pi as never, args, f.sessionId, f.repoA))
      .toThrow(`session run DB (${dbPath})`);
  });

  it("names the missing session directory when no DB path can be resolved", () => {
    const f = fixture();
    const gone = join(f.root, "gone");
    expect(() => buildActionCtx(f.pi as never, { action: "run", cwd: f.repoB }, f.sessionId, gone))
      .toThrow(`session run DB (${gone})`);
  });

  it("binds the session run DB to repoC without changing an explicit repoB child cwd", async () => {
    const f = fixture();
    const globalDb = openGlobal(); handles.push(globalDb);
    bindSession(globalDb, f.sessionId, f.repoC);
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" });
    expect(f.rows(f.repoC)).toHaveLength(1);
    expect(f.rows(f.repoA)).toHaveLength(0);
    expect(f.rows(f.repoB)).toHaveLength(0);
    expect(f.specs[0].cwd).toBe(f.repoB);
    expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(join(f.repoC, ".spider", "project.db"));
  });

  it.each(["0", "1"])("agents UI mounts only in parent mode (PI_SUBAGENT_CHILD=%s)", async child => {
    // Disable organism wiring for this UI-only fixture, then exercise the real UI hook.
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const f = fixture();
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    await f.invoke({ action: "run", agent: "worker", task: "inspect" });
    vi.stubEnv("PI_SUBAGENT_CHILD", child);
    const setWidget = vi.fn();
    const ctx = { cwd: f.repoA, sessionManager: { getSessionFile: () => undefined, getSessionId: () => f.sessionId, getEntries: () => [] }, hasUI: true, mode: "rpc",
      ui: { setWidget, custom: vi.fn(), notify: vi.fn() } };
    try {
      // Hook order varies with organism wiring. Always invoke every registered hook.
      for (const hook of f.hooks.session_start) await hook({}, ctx);
      if (child === "1") expect(setWidget).not.toHaveBeenCalled();
      else expect(setWidget).toHaveBeenCalledWith("spider-agents", expect.any(Function), { placement: "aboveEditor" });
    } finally {
      vi.stubEnv("PI_SUBAGENT_CHILD", "0");
      for (const hook of f.hooks.session_shutdown ?? []) await hook({ reason: 'quit' });
    }
  });

  it("the mounted view and dispatch use the same session run DB file after a bind", async () => {
    const f = fixture();
    const globalDb = openGlobal(); handles.push(globalDb);
    bindSession(globalDb, f.sessionId, f.repoC);
    const mountDb = openSessionRunDb(f.repoA, f.sessionId, undefined, "write"); handles.push(mountDb.db);
    const args: SpiderArgs = { action: "run", cwd: f.repoB, agent: "worker", task: "inspect" };
    const actionCtx = buildActionCtx(f.pi as never, args, f.sessionId, f.repoA);
    handles.push(actionCtx.db, actionCtx.repoDb, actionCtx.globalDb);
    const dbFile = (db: Db) => (db.raw.pragma("database_list") as Array<{ file: string }>)[0].file;
    expect(dbFile(mountDb.db)).toBe(join(f.repoC, ".spider", "project.db"));
    expect(dbFile(actionCtx.db)).toBe(dbFile(mountDb.db));
    await dispatch(args, actionCtx);
    const setWidget = vi.fn();
    const ctx = { cwd: f.repoA, sessionManager: { getSessionFile: () => undefined, getSessionId: () => f.sessionId, getEntries: () => [] }, hasUI: true,
      ui: { setWidget, custom: vi.fn(), notify: vi.fn() } };
    // The agents session_start handler mounts the production view, which reads
    // existing runs immediately and creates a widget only when it sees one.
    for (const fn of f.hooks.session_start) await fn({}, ctx);
    expect(setWidget).toHaveBeenCalledWith("spider-agents", expect.any(Function), { placement: "aboveEditor" });
    for (const fn of f.hooks.session_shutdown ?? []) await fn({ reason: 'quit' });
  });

  it("keeps explicit-cwd content in repoB while a run from the same session lives in repoA", async () => {
    const f = fixture();
    await f.invoke({ action: "index", cwd: f.repoB, source: "fixture", content: "fixture task" });
    const dbB = openDbAt(join(f.repoB, ".spider", "project.db"), "project"); handles.push(dbB);
    const dbA = openDbAt(join(f.repoA, ".spider", "project.db"), "project"); handles.push(dbA);
    expect(dbB.prepare("SELECT chunk FROM content WHERE source = ?").all("fixture")).toEqual([{ chunk: "fixture task" }]);
    expect(dbA.prepare("SELECT chunk FROM content WHERE source = ?").all("fixture")).toHaveLength(0);
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" });
    expect(f.rows(f.repoA)).toHaveLength(1);
    expect(f.rows(f.repoB)).toHaveLength(0);
  });

  it("listing skills in an explicit cwd does not write a session or change the binding", async () => {
    const f = fixture();
    const globalDb = openGlobal(); handles.push(globalDb);
    bindSession(globalDb, f.sessionId, f.repoC);
    const before = getBinding(globalDb, f.sessionId);
    await f.invoke({ action: "skill", op: "list", cwd: f.repoB });
    expect(existsSync(join(f.repoB, ".spider", "project.db"))).toBe(false);
    expect(f.sessionRows(f.repoC)).toEqual([]);
    expect(getBinding(globalDb, f.sessionId)).toEqual(before);
    for (const fn of f.hooks.session_shutdown ?? []) await fn({ reason: 'quit' });
  });

  it("an unbound session's explicit non-git skill cwd does not bind later runs", async () => {
    const f = fixture();
    const loose = join(f.root, "loose"); mkdirSync(loose);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", f.root);
    const globalDb = openGlobal(); handles.push(globalDb);
    expect(getBinding(globalDb, f.sessionId)).toBeUndefined();
    await f.invoke({ action: "skill", op: "list", cwd: loose });
    expect(existsSync(join(loose, ".spider", "project.db"))).toBe(false);
    expect(f.sessionRows(f.repoA)).toEqual([]);
    expect(getBinding(globalDb, f.sessionId)).toBeUndefined();
    await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" });
    expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(join(f.repoA, ".spider", "project.db"));
    expect(f.rows(f.repoA)).toHaveLength(1);
    for (const fn of f.hooks.session_shutdown ?? []) await fn({ reason: 'quit' });
  });

  it.each(["nested", "bound"] as const)("%s session writes setup-failure receipts to its session run DB", mode => {
    const f = fixture();
    const sessionCwd = join(f.repoA, "nested"); mkdirSync(sessionCwd);
    let owner = f.repoA;
    if (mode === "bound") {
      const globalDb = openGlobal(); handles.push(globalDb);
      bindSession(globalDb, f.sessionId, f.repoC);
      owner = f.repoC;
    }
    const organism = new HostOrganismRuntime(async () => null);
    organism.recordSetupFailure("resolve", new Error("fixture failure"), {
      cwd: sessionCwd, sessionManager: { getSessionFile: () => undefined, getSessionId: () => f.sessionId },
    } as never);
    expect(f.setupReceipts(owner)).toEqual([{ summary: "organism drain (shutdown): failed (setup)" }]);
    expect(f.setupReceipts(sessionCwd)).toEqual([]);
    if (mode === "bound") expect(f.setupReceipts(f.repoA)).toEqual([]);
    organism.dispose();
  });

  it("uses the current session name on the first organism drain and setup failure", async () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const f = fixture();
    let name = "Before";
    const ctx = { cwd: f.repoA, sessionManager: { getSessionId: () => f.sessionId, getSessionName: () => name } } as never;
    const organism = new HostOrganismRuntime(async () => null);
    try {
      const worker = organism.fromContext(ctx).worker;
      expect(existsSync(join(f.repoA, ".spider", "project.db"))).toBe(false);
      name = "At drain";
      await worker.runDrain(f.sessionId, "before_compact", { transcript: [{ role: "user", content: "A first conversation" }] });
      const db = openDbAt(join(f.repoA, ".spider", "project.db"), "worktree");
      try { expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.sessionId)).toBe("At drain"); }
      finally { db.close(); }
    } finally { organism.dispose(); }
    const other = new HostOrganismRuntime(async () => null);
    try {
      other.recordSetupFailure("resolve", new Error("fixture failure"), {
        cwd: f.repoB, sessionManager: { getSessionId: () => "failure-session", getSessionName: () => "Failure name" },
      } as never);
      const db = openDbAt(join(f.repoB, ".spider", "project.db"), "worktree");
      try { expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get("failure-session")).toBe("Failure name"); }
      finally { db.close(); }
    } finally { other.dispose(); }
  });

  it("uses the current session name on the first decision write", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const f = fixture(), hooks: Record<string, Function> = {};
    let name = "Before";
    const ctx = { cwd: f.repoA, sessionManager: { getSessionId: () => f.sessionId, getSessionName: () => name, getCwd: () => f.repoA } };
    const sessions = registerDecisionSessions({ on: (event: string, handler: Function) => { hooks[event] = handler; }, sendMessage() {} } as never, () => true);
    hooks.session_start({}, ctx);
    expect(existsSync(join(f.repoA, ".spider", "project.db"))).toBe(false);
    name = "At decision";
    sessions.active()!.store.post({ title: "Choose", why: "The result depends on the choice.", question: "Which?", options: [{ label: "One", effect: "Choose the first option." }, { label: "Two", effect: "Choose the second option." }], multiSelect: false, waiting: false });
    const db = openDbAt(join(f.repoA, ".spider", "project.db"), "worktree");
    try { expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.sessionId)).toBe("At decision"); }
    finally { db.close(); hooks.session_shutdown(); }
  });

  it("does not repeat the cause's error type when reporting a session run DB open failure", () => {
    const f = fixture();
    const dbPath = join(f.repoA, ".spider", "project.db");
    mkdirSync(join(f.repoA, ".spider"));
    writeFileSync(dbPath, "not a sqlite database");
    let message = "";
    try { openSessionRunDb(f.repoA, f.sessionId, undefined, "write"); }
    catch (error) { message = (error as Error).message; }
    expect(message).toBe(`cannot open session run DB (${dbPath}): file is not a database`);
  });

  it.each(["nested", "bound", "non-git"] as const)(
    "%s session: mount, dispatch, reaper and shutdown drain share the session run DB",
    async mode => {
      const f = fixture();
      let sessionCwd = f.repoA;
      let owner = f.repoA;
      if (mode === "nested") {
        sessionCwd = join(f.repoA, "nested");
        mkdirSync(sessionCwd);
      } else if (mode === "bound") {
        sessionCwd = join(f.repoA, "nested");
        mkdirSync(sessionCwd);
        const globalDb = openGlobal(); handles.push(globalDb);
        bindSession(globalDb, f.sessionId, f.repoC);
        owner = f.repoC;
      } else {
        // Stop git's parent walk at the scratch fixture, which is not itself a repo.
        sessionCwd = join(f.root, "loose");
        mkdirSync(sessionCwd);
        vi.stubEnv("GIT_CEILING_DIRECTORIES", f.root);
        owner = sessionCwd;
      }
      const dbPath = join(owner, ".spider", "project.db");
      const ctx = {
        cwd: sessionCwd, hasUI: true,
        sessionManager: { getSessionFile: () => undefined, getSessionId: () => f.sessionId, getBranch: () => [], getEntries: () => [] },
        ui: { setWidget: vi.fn(), custom: vi.fn(), notify: vi.fn() },
      };
      await f.invoke({ action: "run", cwd: f.repoB, agent: "worker", task: "inspect" }, sessionCwd);
      expect(f.specs[0].env.PI_SPIDER_DB_PATH).toBe(dbPath);
      expect(f.rows(owner)).toHaveLength(1);
      for (const fn of f.hooks.session_start) await fn({}, ctx);
      expect(ctx.ui.setWidget).toHaveBeenCalledWith("spider-agents", expect.any(Function), { placement: "aboveEditor" });

      // A dead host's row can only be reconciled if the reaper opened the same file.
      const ownerDb = openDbAt(dbPath, "project"); handles.push(ownerDb);
      ownerDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, host_pid) VALUES (?, ?, ?, ?, ?, ?)")
        .run("orphan-row", f.sessionId, "worker", "orphan", "running", 2147483647);
      // Emit every session_start handler in registration order, as pi does.
      for (const fn of f.hooks.session_start) await fn({ reason: "startup" }, ctx);
      expect(ownerDb.prepare("SELECT status FROM runs WHERE id = ?").get("orphan-row"))
        .toEqual({ status: "cancelled" });

      // Run production shutdown order; hook positions change as integrations register.
      // The organism drain must persist its receipt in the same session run DB.
      for (const fn of f.hooks.session_shutdown ?? []) await fn({ reason: "quit" }, ctx);
      const receipt = ownerDb.prepare(
        "SELECT payload FROM run_events WHERE session_id = ? AND summary LIKE 'organism drain%' ORDER BY id DESC LIMIT 1",
      ).get(f.sessionId) as { payload: string } | undefined;
      expect(receipt).toBeDefined();
      expect(JSON.parse(receipt!.payload).inputs.runs).toBeGreaterThan(0);
    },
  );
});
