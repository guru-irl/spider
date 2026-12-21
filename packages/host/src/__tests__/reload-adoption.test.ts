import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RunStore, registerShared, setSink, detachShared, getShared, resetSharedRegistryForTests, type SharedHandle } from "@spider/subagents";
import { bus, openDbAt, openGlobal, resolveProject } from "@spider/db-core";
import { clearActions } from "../dispatch";
import { openSessionRunDb } from "../session-run-db";
import spiderExtension from "../extension";
import { getCoordinators } from "../../../subagents/src/coordinators";

function fakePi() {
  const hooks = new Map<string, ((...args: any[]) => unknown)[]>();
  const sendMessage = vi.fn();
  return {
    hooks, sendMessage, getSessionName: () => undefined,
    registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {},
    registerMessageRenderer: () => {}, registerEntryRenderer: () => {},
    on: (name: string, fn: (...args: any[]) => unknown) => {
      hooks.set(name, [...hooks.get(name) ?? [], fn]);
      return () => hooks.set(name, (hooks.get(name) ?? []).filter((handler) => handler !== fn));
    },
    async emit(name: string, event: unknown, ctx?: unknown) { for (const fn of hooks.get(name) ?? []) await fn(event, ctx); },
  };
}

let scratch: string;
const hosts: ReturnType<typeof fakePi>[] = [];
beforeEach(() => {
  resetSharedRegistryForTests();
  const base = resolve(".spider/scratch/build-id");
  mkdirSync(base, { recursive: true });
  scratch = mkdtempSync(join(base, "reload-adopt-"));
  vi.stubEnv("GIT_CEILING_DIRECTORIES", base);
  vi.stubEnv("PI_SUBAGENT_CHILD", "1"); // build the activation without organism work
});
afterEach(async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  for (const pi of hosts.splice(0)) await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  clearActions(); resetSharedRegistryForTests();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

it("prepares an unregistered store before recording an adopted running child's usage", async () => {
  const sessionId = `${scratch}:unregistered-running`;
  const project = resolveProject(scratch, { mode: "read-only" });
  const db = openDbAt(project.dbPath, "worktree");
  let exit!: (value: { exitCode: number; result?: string }) => void;
  const done = new Promise<{ exitCode: number; result?: string }>(resolve => { exit = resolve; });
  let adopted = false;
  let stopObserving = () => {};
  let completion: Promise<void> | undefined;
  try {
    db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,?)").run(sessionId, Date.now());
    const store = new RunStore(db);
    const { id } = store.create({ sessionId, agent: "worker", name: "bg", task: "t" });
    store.start(id);
    const preparedAtUsage: boolean[] = [];
    completion = new Promise<void>(resolve => {
      stopObserving = bus.on(event => {
        if (event.runId !== id) return;
        if (event.type === "spider_usage") preparedAtUsage.push(existsSync(project.repoDbPath) && !!openGlobal().prepare("SELECT 1 FROM projects WHERE project_key=?").get(project.projectKey));
        if (event.type === "status" && (event.payload as { status?: string })?.status === "done") resolve();
      });
    });
    let bound: ((event: Record<string, any>) => void) | undefined;
    const buffered: Record<string, any>[] = [];
    const handle: SharedHandle = { wait: () => done, kill: () => {}, killAsync: async () => {},
      bindEvents(sink) { adopted = true; bound = sink; for (const event of buffered.splice(0)) sink(event); },
      unbindEvents() { bound = undefined; } } as SharedHandle;
    registerShared({ runId: id, sessionId, dbPath: project.dbPath, mode: "rpc", handle, survivable: true });
    setSink(id, () => { throw new Error("old activation"); });
    await detachShared(sessionId, { ttlMs: 60_000 });
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } };
    buffered.push({ type: "spider_usage", provider: "p", model: "m", purpose: "turn", usage });
    const pi = fakePi(); hosts.push(pi);
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const ctx = { cwd: scratch, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } };
    await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
    expect(bound).toBeDefined();
    expect(db.prepare("SELECT token_count FROM runs WHERE id=?").pluck().get(id)).toBe(2);
    expect(db.prepare("SELECT type FROM run_events WHERE run_id=? AND type='spider_usage'").pluck().all(id)).toEqual(["spider_usage"]);
    expect(existsSync(project.repoDbPath)).toBe(true);
    expect(openGlobal().prepare("SELECT db_path FROM projects WHERE project_key=?").pluck().get(project.projectKey)).toBe(project.dbPath);
    bound!({ type: "spider_usage", provider: "p", model: "m", purpose: "turn", usage });
    expect(db.prepare("SELECT token_count FROM runs WHERE id=?").pluck().get(id)).toBe(4);
    expect(preparedAtUsage).toEqual([true, true]);
  } finally { exit({ exitCode: 0, result: "done" }); if (adopted) await completion; stopObserving(); db.close(); }
});

it("prepares an unregistered run store before adopting a completed child", async () => {
  const sessionId = `${scratch}:unregistered`;
  const project = resolveProject(scratch, { mode: "read-only" });
  const db = openDbAt(project.dbPath, "worktree");
  try {
    db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,?)").run(sessionId, Date.now());
    const store = new RunStore(db);
    const { id } = store.create({ sessionId, agent: "worker", name: "bg", task: "t" });
    store.start(id);
    const handle: SharedHandle = { wait: async () => ({ exitCode: 0, result: "completed" }), kill: () => {}, killAsync: async () => {} };
    registerShared({ runId: id, sessionId, dbPath: project.dbPath, mode: "rpc", handle, survivable: true });
    setSink(id, () => { throw new Error("old activation"); });
    await detachShared(sessionId, { ttlMs: 60_000 });
    await tick();
    expect(existsSync(project.repoDbPath)).toBe(false);
    const writesPrepared: boolean[] = [];
    const off = bus.on(event => {
      if (event.runId === id && event.type === "status" && (event.payload as { status?: string })?.status === "done") {
        writesPrepared.push(existsSync(project.repoDbPath) && !!openGlobal().prepare("SELECT 1 FROM projects WHERE project_key=?").get(project.projectKey));
      }
    });
    try {
      const pi = fakePi(); hosts.push(pi);
      spiderExtension(withPiEvents(pi as never), hostUnitPorts);
      vi.stubEnv("PI_SUBAGENT_CHILD", "0");
      const ctx = { cwd: scratch, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } };
      await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
      await tick();
    } finally { off(); }
    expect(writesPrepared).toEqual([true]);
    expect(existsSync(project.repoDbPath)).toBe(true);
    expect(openGlobal().prepare("SELECT db_path FROM projects WHERE project_key=?").pluck().get(project.projectKey)).toBe(project.dbPath);
    expect(db.prepare("SELECT status FROM runs WHERE id=?").pluck().get(id)).toBe("done");
  } finally { db.close(); }
});

it("session_start adopts a detached child despite invalid childMode config and notifies once", async () => {
  const sessionId = `${scratch}:reload`;
  const ctx = { cwd: scratch, ui: { notify() {} }, sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } };
  const { db, dbPath } = openSessionRunDb(scratch, sessionId, undefined, "write");
  const store = new RunStore(db);
  const { id } = store.create({ sessionId, agent: "worker", name: "bg", task: "t" });
  store.start(id);
  let exit!: (v: { exitCode: number; result?: string }) => void;
  const done = new Promise<{ exitCode: number; result?: string }>(r => { exit = r; });
  const handle: SharedHandle = { wait: () => done, kill: () => {}, killAsync: async () => {} };
  registerShared({ runId: id, sessionId, dbPath, mode: "rpc", handle, survivable: true });
  setSink(id, () => { throw new Error("the old activation must not be called"); });
  await detachShared(sessionId, { ttlMs: 60_000 });
  exit({ exitCode: 0, result: "survived the reload" });
  await tick();

  // Adoption never spawns, so a typo applied by /reload must not lose a running child.
  writeFileSync(join(scratch, ".spider", "config.json"), JSON.stringify({ "subagents.childMode": "typo" }));

  // New activation, built after the old one detached.
  const pi = fakePi(); hosts.push(pi);
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0"); // session_start reads the identity at call time
  await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
  await tick();

  const notices = pi.sendMessage.mock.calls.filter(c => c[0]?.customType === "spider.subagent_done");
  expect(notices).toHaveLength(1);
  expect(notices[0][0].content).toContain("survived the reload");
  expect((db.prepare("SELECT status FROM runs WHERE id=?").get(id) as any).status).toBe("done");
  expect(getShared(id)).toBeUndefined();
});

it.each(["tui", "rpc"] as const)("adopted notices use the session's %s delivery mode", async (mode) => {
  const sessionId = `${scratch}:${mode}`;
  const notify = vi.fn();
  const ctx = { cwd: scratch, mode, ui: { notify, setFooter: () => {} }, getContextUsage: () => null,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => [] } };
  const { db, dbPath } = openSessionRunDb(scratch, sessionId, undefined, "write");
  const store = new RunStore(db);
  const { id } = store.create({ sessionId, agent: "worker", name: "bg", task: "t" });
  store.start(id);
  let exit!: (value: { exitCode: number; result: string }) => void;
  const done = new Promise<{ exitCode: number; result: string }>((resolve) => { exit = resolve; });
  const handle: SharedHandle = { wait: () => done, kill: () => {}, killAsync: async () => {} };
  registerShared({ runId: id, sessionId, dbPath, mode: "rpc", handle, survivable: true });
  setSink(id, () => { throw new Error("old activation"); });
  await detachShared(sessionId, { ttlMs: 60_000 });
  writeFileSync(join(scratch, ".spider", "config.json"), JSON.stringify({ "usage.footer": false, "usage.counter.poll": false, "usage.calibration": "off" }));

  const pi = fakePi(); hosts.push(pi);
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
  db.prepare("INSERT INTO run_events (run_id,session_id,ts,type,summary,payload) VALUES (?,?,?,?,?,?)")
    .run(id, sessionId, Date.now(), "escalation", "Needs attention", JSON.stringify({ severity: "warning" }));
  getCoordinators(sessionId, () => { throw new Error("missing tailer"); }).tailer!.poll();
  exit({ exitCode: 0, result: "finished" });
  await tick();

  expect(pi.sendMessage.mock.calls.filter((call) => call[0]?.customType === "spider.escalation")).toHaveLength(1);
  expect(pi.sendMessage.mock.calls.filter((call) => call[0]?.customType === "spider.subagent_done")).toHaveLength(1);
  if (mode === "tui") expect(notify).not.toHaveBeenCalled();
  else {
    expect(notify).toHaveBeenCalledWith("Needs attention", "warning");
    expect(notify).toHaveBeenCalledWith('subagent "bg" done', "info");
  }
});

it("session_start does nothing when no child is waiting", async () => {
  const pi = fakePi(); hosts.push(pi);
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, { cwd: scratch, ui: { notify() {} }, sessionManager: { getSessionId: () => "none", getEntries: () => [] } });
  expect(pi.sendMessage).not.toHaveBeenCalled();
});

it("an adoption that fails is reported to the user instead of failing silently, and the child keeps a TTL", async () => {
  const sessionId = `${scratch}:refused`;
  const notify = vi.fn();
  const ctx = { cwd: scratch, ui: { notify }, sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } };
  openSessionRunDb(scratch, sessionId, undefined, "write"); // the session's DB exists, but holds no row for this run
  const handle: SharedHandle = { wait: () => new Promise(() => {}), kill: () => {}, killAsync: async () => {} };
  registerShared({ runId: "ghost-run", sessionId, dbPath: "/nowhere/project.db", mode: "rpc", handle, survivable: true });
  setSink("ghost-run", () => {});
  await detachShared(sessionId, { ttlMs: 60_000 });

  const pi = fakePi(); hosts.push(pi);
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);

  expect(notify).toHaveBeenCalledTimes(1);
  expect(String(notify.mock.calls[0][0])).toMatch(/ghost-run.*could not be re-adopted/);
  expect(getShared("ghost-run")?.state).toBe("detached");
  expect(getShared("ghost-run")?.timer).toBeDefined();
});
