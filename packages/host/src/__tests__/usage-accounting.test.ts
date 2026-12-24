import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { bindSession, openForWrite, openGlobal, openDbAt, parsePullRequest, paths, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { enqueueSkillReview, runSkillReviewQueue, SkillStore } from "@spider/organism";
import { sweepRepository } from "@spider/context";
import { leaseSnapshot, previous, previousRow, publishReport, requestReport, submitDraft, unresolved, type Owner } from "@spider/ledger";
import { reportNotices } from "../ledger/notices";
import { openDecisionStore } from "../decisions/store";
import { publishDecisionNotification } from "../decisions/notifications";
import { HostOrganismRuntime } from "../organism-runtime";
import { liveStore } from "../session-run-db";
import { recordRunUsage, RunStore, registerShared, releaseShared } from "@spider/subagents";
import { createEventGate } from "../../../subagents/src/rpc-child";
import { teardownAll } from "../../../subagents/src/coordinators";
import { resetSharedRegistryForTests } from "../../../subagents/src/child-registry";
import { UsageAccounting } from "../usage-accounting";
import spiderExtension from "../extension";
import { resolveTarget } from "../conversations/target";
import { controlConfig } from "../control";
import { windowedHistory } from "./fixtures/windowed-session.js";
import { testScratchPath } from "./testutil.js";
import { v0SessionCatalog } from "../../../roam/src/relocate/session-catalog";

const probeFailures = vi.hoisted(() => ({ poll: false, injection: false }));
vi.mock("@spider/subagents", async original => {
  const actual = await original<typeof import("@spider/subagents")>();
  return { ...actual, pollPendingMessages: (...args: Parameters<typeof actual.pollPendingMessages>) => {
    if (probeFailures.poll) throw new Error("probe-poll-failure");
    return actual.pollPendingMessages(...args);
  } };
});
vi.mock("../injection-snapshot", async original => {
  const actual = await original<typeof import("../injection-snapshot")>();
  return { ...actual, readInjectionSnapshot: (...args: Parameters<typeof actual.readInjectionSnapshot>) => {
    if (probeFailures.injection) throw new Error("probe-injection-failure");
    return actual.readInjectionSnapshot(...args);
  } };
});
const projectResolutions = vi.hoisted(() => vi.fn());
vi.mock("@spider/db-core", async original => {
  const actual = await original<typeof import("@spider/db-core")>();
  return { ...actual, resolveProject: (...args: Parameters<typeof actual.resolveProject>) => { projectResolutions(...args); return actual.resolveProject(...args); } };
});
vi.mock("@spider/memory", async original => ({ ...await original<typeof import("@spider/memory")>(), getReadyEmbedder: () => null, resolveEmbedder: async () => null }));
const fixtureSpawner = vi.hoisted(() => vi.fn((): any => { throw Error("no fixture spawner configured"); }));
vi.mock("../../../subagents/src/spawn-default", () => ({ defaultSpawner: fixtureSpawner }));
const scratch = resolve(".spider/scratch/usage-accounting");
const roots: string[] = [];
const dbs: Db[] = [], stops: Array<() => Promise<void>> = [];
const oldRoot = paths.globalRoot;
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); teardownAll(); resetSharedRegistryForTests(); for (const db of dbs.splice(0)) if (db.raw.open) db.close(); paths.globalRoot = oldRoot; setGlobalDbPathForTests(null); vi.restoreAllMocks(); fixtureSpawner.mockReset(); fixtureSpawner.mockImplementation(() => { throw Error("no fixture spawner configured"); }); vi.unstubAllEnvs(); for (const cwd of roots.splice(0)) rmSync(cwd, { recursive: true, force: true }); });
const usage = { input: 10, output: 3, cacheRead: 5, cacheWrite: 2, totalTokens: 20, cost: { input: 0.1, output: 0.2, cacheRead: 0.03, cacheWrite: 0.04, total: 0.37 } };
const remember = { action: "remember", category: "convention", content: "Verify generated metadata before release.", justification: "A durable project rule that future agents can reuse in this repo." };
function root() {
  mkdirSync(scratch, { recursive: true }); const cwd = mkdtempSync(join(scratch, "fixture-"));
  roots.push(cwd); vi.stubEnv("GIT_CEILING_DIRECTORIES", scratch); paths.globalRoot = join(cwd, "global"); setGlobalDbPathForTests(join(cwd, "global", "spider.db"));
  controlConfig("set", cwd, "organism.enabled", false); return cwd;
}
function setup(cwd: string, fallback = false, response?: () => Promise<any>, priorSession?: SessionManager) {
  const session = priorSession ?? SessionManager.inMemory(cwd), handlers = new Map<string, Array<(...a: any[]) => any>>(); let tool: any;
  const ctx: any = { cwd, hasUI: false, sessionManager: fallback ? { getSessionId: () => session.getSessionId(), getSessionFile: () => session.getSessionFile(), getEntries: () => session.getEntries(), getBranch: () => session.getBranch() } : session,
    modelRegistry: { find: () => ({ reasoning: false }), streamSimple: (_model: any, context: any) => ({ result: response ?? (async () => ({ role: "assistant", provider: "fixture", model: "requested", responseModel: "actual", api: "openai-responses", timestamp: 1, stopReason: "stop", usage,
      content: [{ type: "text", text: context.systemPrompt.startsWith("Review a skill candidate.") ? '{"verdict":"new","reason":"reusable"}' : '{"verdict":"new","reason":"durable"}' }] })) }) } };
  spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, registerCommand() {},
    on(name: string, fn: any) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); return () => {}; }, appendEntry() {}, sendMessage() {} } as any), { ...hostUnitPorts, decisions: { fetchPullRequest: async () => ({ kind: "open", title: "Test pull request" }) } });
  const emit = async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
  let stopped = false; const stop = async (reason = "quit") => { if (!stopped) { stopped = true; await emit("session_shutdown", { reason }); } }; stops.push(stop);
  return { session, ctx, emit, stop, execute: (args: any) => tool.execute("fixture", args, undefined, undefined, ctx) };
}
const entries = (session: SessionManager) => session.getEntries().filter(e => e.type === "usage");

function stores(cwd: string) {
  const global = openGlobal();
  try {
    return {
      project: existsSync(join(cwd, ".spider", "project.db")),
      repo: existsSync(join(cwd, ".spider", "repo.db")),
      registrations: global.prepare("SELECT project_key FROM projects ORDER BY project_key").pluck().all(),
    };
  } finally { global.close(); }
}
const empty = { project: false, repo: false, registrations: [] };

it("organism startup leaves an existing unregistered worktree schema unchanged", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root();
  controlConfig("set", cwd, "organism.enabled", true);
  const project = resolveProject(cwd, { mode: "read-only" });
  const db = openDbAt(project.dbPath, "worktree");
  try {
    const schema = () => db.prepare("SELECT name FROM sqlite_schema ORDER BY name").pluck().all();
    const before = schema();
    const f = setup(cwd);
    await f.emit("session_start", { reason: "startup" });
    expect(schema()).toEqual(before);
    expect(stores(cwd)).toEqual({ project: true, repo: false, registrations: [] });
  } finally { db.close(); }
});

it("startup poll failure does not write an unregistered store", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root();
  const project = resolveProject(cwd, { mode: "read-only" });
  const db = openDbAt(project.dbPath, "worktree");
  try {
    const f = setup(cwd);
    probeFailures.poll = true;
    try { await f.emit("session_start", { reason: "startup" }); } finally { probeFailures.poll = false; }
    expect(db.prepare("SELECT description FROM events").all()).toEqual([]);
    expect(stores(cwd)).toEqual({ project: true, repo: false, registrations: [] });
  } finally { db.close(); }
});

it("child injection failure does not write an unregistered store", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const cwd = root();
  const project = resolveProject(cwd, { mode: "read-only", explicitCwd: true });
  const db = openDbAt(project.dbPath, "worktree");
  try {
    const f = setup(cwd);
    probeFailures.injection = true;
    try { await f.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }); } finally { probeFailures.injection = false; }
    expect(db.prepare("SELECT description FROM events").all()).toEqual([]);
    expect(stores(cwd)).toEqual({ project: true, repo: false, registrations: [] });
  } finally { db.close(); }
});

it("a first worktree write creates both native stores and the owning session", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  f.session.appendSessionInfo("First writer");
  await f.emit("session_start", { reason: "startup" });
  expect(stores(cwd)).toEqual(empty);
  await f.execute({ action: "index", source: "first", content: "quartz" });
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try { expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBe("First writer"); }
  finally { db.close(); }
});

it.each(["fresh", "legacy", "registered", "binding-change", "file-change", "fence-change"] as const)("keeps the catalog writable while a %s project store is locked", async shape => {
  const cwd = root(), other = join(cwd, "other");
  mkdirSync(other);
  if (shape === "fence-change") {
    openGlobal();
    mkdirSync(join(cwd, "global", "roam"), { recursive: true });
    writeFileSync(join(cwd, "global", "roam", "config.json"), "{}");
  }
  const project = resolveProject(cwd, { mode: "read-only" });
  if (shape === "legacy" || shape === "registered") resolveProject(cwd);
  openDbAt(project.dbPath, "worktree").close();
  if (shape === "registered") openDbAt(project.repoDbPath, "repo").close();
  const holder = spawn(process.execPath, ["-e", `
    const D = require('better-sqlite3');
    const db = new D(process.argv[1]); db.exec('BEGIN IMMEDIATE');
    const finish = () => {
      if (process.argv[2] === 'fence-change') db.prepare('INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?, ?, 0)').run('', 'mapping-fence');
      db.exec('COMMIT'); db.close(); process.exit(0);
    };
    process.on('SIGUSR1', finish);
    setTimeout(() => process.exit(2), 10000); // Fail-safe only, not the synchronization signal.
    process.stdout.write('held\\n');
  `, project.dbPath, shape], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  const holderDone = once(holder, "close");
  let probe: ReturnType<typeof spawn> | undefined, probeDone: Promise<unknown[]> | undefined;
  try {
    await once(holder.stdout!, "data");
    probe = spawn(process.execPath, ["-e", `
      const D = require('better-sqlite3');
      process.once('message', () => {
        let locked = false, written = false, error = '';
        try {
          const project = new D(process.argv[1], { timeout: 0 });
          try { project.exec('BEGIN IMMEDIATE'); project.exec('ROLLBACK'); }
          catch (e) { if (e.code === 'SQLITE_BUSY') locked = true; else throw e; }
          finally { project.close(); }
          const catalog = new D(process.argv[2], { timeout: 0 });
          try { catalog.prepare('INSERT INTO session_bindings(session_id, worktree_root, bound_at) VALUES (?, ?, ?)').run(process.argv[4], process.argv[5], 1); written = true; }
          finally { catalog.close(); }
          if (process.argv[6] === 'file-change') {
            const fs = require('node:fs');
            fs.renameSync(process.argv[1], process.argv[1] + '.old');
            fs.copyFileSync(process.argv[1] + '.old', process.argv[1]);
          }
        } catch (e) { error = String(e); }
        process.stdout.write(JSON.stringify({ locked, written, error }));
        process.kill(Number(process.argv[3]), 'SIGUSR1');
        process.disconnect();
      });
      process.send('ready');
      setTimeout(() => process.exit(2), 10000).unref(); // Fail-safe only, not the synchronization signal.
    `, project.dbPath, openGlobal().raw.name, String(holder.pid), shape === "binding-change" ? "second-session" : "independent",
      shape === "binding-change" ? other : "/independent", shape], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let output = ""; probe.stdout!.on("data", chunk => { output += String(chunk); });
    probeDone = once(probe, "close");
    await once(probe, "message");
    const catalog = openGlobal(), prepare = catalog.prepare.bind(catalog);
    // Swap the file only after its identity was recorded. Any earlier, a slow
    // run records the new file and has no change left to notice.
    const start = shape === "file-change" ? "SELECT machine_id FROM roam_meta WHERE id=1" : "SELECT db_path FROM projects WHERE project_key=?";
    let signaled = false;
    const spy = vi.spyOn(catalog, "prepare").mockImplementation(((sql: string) => {
      if (!signaled && sql === start) { signaled = true; probe!.send!("go"); }
      return prepare(sql);
    }) as typeof catalog.prepare);
    let failure: unknown;
    try { openForWrite(project, "worktree", "second-session", undefined, "Second").close(); }
    catch (error) { failure = error; }
    finally { spy.mockRestore(); }
    expect(signaled).toBe(true);
    expect((await probeDone)[0]).toBe(0);
    expect((await holderDone)[0]).toBe(0);
    expect(JSON.parse(output)).toEqual({ locked: true, written: true, error: "" });
    if (shape === "binding-change") {
      expect(failure).toMatchObject({ message: "Project changed since resolution" });
      expect(openGlobal().prepare("SELECT project_key FROM projects").all()).toEqual([]);
      expect(openGlobal().prepare("SELECT worktree_root FROM session_bindings WHERE session_id='second-session'").pluck().get()).toBe(other);
    } else if (shape === "file-change" || shape === "fence-change") {
      expect(failure).toBeInstanceOf(Error);
      expect(openGlobal().prepare("SELECT project_key FROM projects").all()).toEqual([]);
      if (shape === "fence-change") {
        const db = openDbAt(project.dbPath, "worktree");
        try { expect(db.prepare("SELECT id FROM sessions WHERE id='second-session'").get()).toBeUndefined(); }
        finally { db.close(); }
      }
    } else {
      expect(failure).toBeUndefined();
      expect(openGlobal().prepare("SELECT worktree_root FROM session_bindings WHERE session_id='independent'").pluck().get()).toBe("/independent");
      const db = openDbAt(project.dbPath, "worktree");
      try { expect(db.prepare("SELECT name FROM sessions WHERE id='second-session'").pluck().get()).toBe("Second"); }
      finally { db.close(); }
    }
  } finally {
    if (probe && probe.exitCode === null && probe.signalCode === null) probe.kill();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGUSR1");
    if (probeDone) await probeDone;
    await holderDone;
  }
});

it("retries registration after a failed publication without duplicating the session", () => {
  const cwd = root(), project = resolveProject(cwd, { mode: "read-only" }), catalog = openGlobal();
  catalog.exec("CREATE TRIGGER reject_project BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'registration refused'); END");
  expect(() => openForWrite(project, "worktree", "retry-session", undefined, "Retry")).toThrow("registration refused");
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [] });
  expect(catalog.prepare("SELECT count(*) FROM session_bindings WHERE session_id='retry-session'").pluck().get()).toBe(0);
  catalog.exec("DROP TRIGGER reject_project");
  openForWrite(project, "worktree", "retry-session", undefined, "Retry").close();
  openForWrite(project, "worktree", "retry-session", undefined, "Retry").close();
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(project.dbPath, "worktree");
  try { expect(db.prepare("SELECT id, name FROM sessions WHERE id='retry-session'").all()).toEqual([{ id: "retry-session", name: "Retry" }]); }
  finally { db.close(); }
});

it("does not register a first write when the sibling store is corrupt", () => {
  const cwd = root();
  mkdirSync(join(cwd, ".spider"), { recursive: true });
  writeFileSync(join(cwd, ".spider", "repo.db"), "not sqlite");
  const project = resolveProject(cwd, { mode: "read-only" });
  expect(() => openForWrite(project, "worktree").close()).toThrow();
  expect(openGlobal().prepare("SELECT project_key FROM projects").all()).toEqual([]);
});

it("does not follow a symlinked sibling while registering a first write", () => {
  const cwd = root(), external = join(cwd, "other.db");
  openDbAt(external, "repo").close();
  mkdirSync(join(cwd, ".spider"), { recursive: true });
  symlinkSync(external, join(cwd, ".spider", "repo.db"));
  const project = resolveProject(cwd, { mode: "read-only" });
  expect(() => openForWrite(project, "worktree").close()).toThrow("Native store is not a regular file");
  expect(openGlobal().prepare("SELECT project_key FROM projects").all()).toEqual([]);
});

it.each(["worktree", "repo"] as const)("preserves a registered legacy %s store and creates its sibling on the first write", async scope => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root();
  const project = resolveProject(cwd);
  const existing = scope === "worktree" ? project.dbPath : project.repoDbPath;
  const legacy = openDbAt(existing, scope);
  try { legacy.exec("CREATE TABLE legacy_marker(value TEXT); INSERT INTO legacy_marker VALUES ('keep')"); }
  finally { legacy.close(); }
  const inode = statSync(existing).ino;
  const f = setup(cwd);
  await f.emit("session_start");
  expect(stores(cwd)).toEqual({ project: scope === "worktree", repo: scope === "repo", registrations: [cwd] });
  await f.execute({ action: "index", source: "first", content: "quartz" });
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  expect(statSync(existing).ino).toBe(inode);
  const reopened = openDbAt(existing, scope);
  try { expect(reopened.prepare("SELECT value FROM legacy_marker").pluck().get()).toBe("keep"); }
  finally { reopened.close(); }
});

it("does not follow a symlinked sibling for a registered native project", () => {
  const cwd = root(), external = join(cwd, "other.db");
  const project = resolveProject(cwd);
  openDbAt(project.dbPath, "worktree").close();
  openDbAt(external, "repo").close();
  symlinkSync(external, project.repoDbPath);
  expect(() => openForWrite(project, "worktree", "registered-session")).toThrow("Native store is not a regular file");
});

it.each(["worktree", "repo"] as const)("refuses a registered legacy %s store with a foreign identity", scope => {
  const cwd = root();
  const project = resolveProject(cwd);
  const existing = scope === "worktree" ? project.dbPath : project.repoDbPath;
  const missing = scope === "worktree" ? project.repoDbPath : project.dbPath;
  const db = openDbAt(existing, scope);
  try { db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run("22222222-2222-4222-8222-222222222222"); }
  finally { db.close(); }
  expect(() => openForWrite(project, scope === "worktree" ? "repo" : "worktree")).toThrow("Native store identity does not match");
  expect(existsSync(missing)).toBe(false);
});

it("refuses a legacy store whose registered project path differs", () => {
  const cwd = root();
  const project = resolveProject(cwd);
  openDbAt(project.dbPath, "worktree").close();
  const registered = join(cwd, "different-project.db");
  openGlobal().prepare("UPDATE projects SET db_path=? WHERE project_key=?").run(registered, project.projectKey);
  expect(() => openForWrite(project, "repo")).toThrow("Project registration does not match");
  expect(existsSync(project.repoDbPath)).toBe(false);
  expect(openGlobal().prepare("SELECT db_path FROM projects WHERE project_key=?").pluck().get(project.projectKey)).toBe(registered);
});

it("a first repo write creates both native stores and the owning session", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  f.session.appendSessionInfo("Memory writer");
  await f.emit("session_start", { reason: "startup" });
  expect(stores(cwd)).toEqual(empty);
  await f.execute(remember);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try { expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBe("Memory writer"); }
  finally { db.close(); }
});

it("records a repo-first session after another writer created its stores", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  f.session.appendSessionInfo("Later session");
  await f.emit("session_start");
  openForWrite(resolveProject(cwd, { mode: "read-only" }), "worktree").close();
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try {
    expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBeUndefined();
    await f.execute(remember);
    expect(db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBe("Later session");
  } finally { db.close(); }
});

it("catalogs a first run when the organism is disabled", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  f.session.appendSessionInfo("Run writer");
  await f.emit("session_start", { reason: "startup" });
  expect(stores(cwd)).toEqual(empty);
  let finish!: (result: { exitCode: number; result: string }) => void;
  const child = new Promise<{ exitCode: number; result: string }>(resolve => { finish = resolve; });
  fixtureSpawner.mockImplementationOnce(() => ({ wait: () => child, kill() {}, detach() {} }));
  try {
    const reply = await f.execute({ action: "run", agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(v0SessionCatalog(openGlobal()).sessions).toContainEqual({ id: f.session.getSessionId(), name: "Run writer" });
  } finally { finish({ exitCode: 0, result: "fixture" }); await new Promise<void>(resolve => setImmediate(resolve)); }
});

it("removes an untracked pull request without creating stores", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  const reply = await f.execute({ action: "status", op: "pr", remove: ["https://github.com/example/project/pull/1"] });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(reply.content[0].text).toContain("No pull requests");
  expect(stores(cwd)).toEqual(empty);
});

it("decision update registers an existing unlisted worktree", () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), sessionId = "decision-probe", db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  const fields = { title: "A decision", why: "The choice changes how the fixture is processed.", question: "Which option?", options: [{ label: "One", effect: "Choose the first option." }, { label: "Two", effect: "Choose the second option." }], multiSelect: false, waiting: false };
  openDecisionStore(db, sessionId).post(fields); db.close();
  const deferred = liveStore(resolveProject(cwd, { mode: "read-only" }), "worktree", sessionId);
  try { expect(openDecisionStore(deferred, sessionId).update("D1", { question: "Which option now?" }).question).toBe("Which option now?"); }
  finally { deferred.close(); }
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it.each(["withdraw", "answer", "seen", "delivered", "pull-request-result"] as const)(
  "registers an existing unlisted worktree on decision %s", op => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const cwd = root(), sessionId = `decision-${op}`, db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
    const original = openDecisionStore(db, sessionId);
    original.post({ title: "A decision", why: "The choice changes how the fixture is processed.", question: "Which option?", options: [{ label: "One", effect: "Choose the first option." }, { label: "Two", effect: "Choose the second option." }], multiSelect: false, waiting: false });
    if (op === "delivered") original.answer({ id: "D1", revision: 1, answer: { kind: "custom", text: "chosen" } });
    if (op === "pull-request-result") original.editPullRequests([parsePullRequest("https://github.com/example/project/pull/1")!], []);
    db.close();
    const deferred = liveStore(resolveProject(cwd, { mode: "read-only" }), "worktree", sessionId);
    try {
      const store = openDecisionStore(deferred, sessionId);
      if (op === "withdraw") expect(store.withdraw("D1", "No longer needed").state).toBe("withdrawn");
      if (op === "answer") expect(store.answer({ id: "D1", revision: 1, answer: { kind: "custom", text: "chosen" } }).state).toBe("answered");
      if (op === "seen") { store.markSeen("D1", 1); expect(store.list()[0].seenRevision).toBe(1); }
      if (op === "delivered") { store.markDelivered("D1"); expect(store.pendingAnswers()).toEqual([]); }
      if (op === "pull-request-result") {
        expect(store.savePullRequestResult(store.listPullRequests()[0], { kind: "open", title: "Verified PR" }, 123)).toBe(true);
        expect(store.listPullRequests()[0].title).toBe("Verified PR");
      }
    } finally { deferred.close(); }
    expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  },
);

it.each(["upsert", "touch", "state"] as const)(
  "registers an existing unlisted repo on skill %s", op => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const cwd = root(), db = openDbAt(join(cwd, ".spider", "repo.db"), "repo");
    new SkillStore(db).upsert({ name: "example" }); db.close();
    const deferred = liveStore(resolveProject(cwd, { mode: "read-only" }), "repo");
    try {
      const skills = new SkillStore(deferred);
      if (op === "upsert") skills.upsert({ name: "example", category: "fixture" });
      if (op === "touch") skills.touch("example", "use");
      if (op === "state") skills.setState("example", "stale");
      expect(skills.get("example")).toMatchObject(op === "upsert" ? { category: "fixture" } : op === "touch" ? { useCount: 1 } : { state: "stale" });
    } finally { deferred.close(); }
    expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  },
);

it("does not write session bookkeeping on an unregistered store during startup", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), file = join(cwd, ".spider", "project.db");
  openDbAt(file, "worktree").close();
  await f.emit("session_start", { reason: "startup" });
  const db = openDbAt(file, "worktree");
  try { expect(db.prepare("SELECT count(*) FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBe(0); }
  finally { db.close(); }
  expect(stores(cwd)).toEqual({ ...empty, project: true });
});

it("does not write session bookkeeping merely by resolving an organism worker", () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), file = join(cwd, ".spider", "project.db");
  openDbAt(file, "worktree").close();
  const runtime = new HostOrganismRuntime(async () => null);
  try { runtime.resolve({ cwd, sessionId: "resolve-only" }); } finally { runtime.dispose(); }
  const db = openDbAt(file, "worktree");
  try { expect(db.prepare("SELECT count(*) FROM sessions WHERE id='resolve-only'").pluck().get()).toBe(0); }
  finally { db.close(); }
  expect(stores(cwd)).toEqual({ ...empty, project: true });
});

it("registers an existing unlisted worktree before a startup failure receipt", () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), file = join(cwd, ".spider", "project.db");
  openDbAt(file, "worktree").close();
  const runtime = new HostOrganismRuntime(async () => null);
  try { runtime.recordSetupFailure("startup", new Error("fixture failure"), f.ctx); }
  finally { runtime.dispose(); }
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(file, "worktree");
  try { expect(db.prepare("SELECT count(*) FROM run_events WHERE session_id=? AND summary LIKE 'organism drain%'").pluck().get(f.session.getSessionId())).toBe(1); }
  finally { db.close(); }
});

it("registers an existing unlisted worktree before recovering a status notice", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), file = join(cwd, ".spider", "project.db"), sessionId = "notice-parent";
  const db = openDbAt(file, "worktree"), owner: Owner = { project: cwd, sessionId };
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) SELECT ?,1,machine_id FROM roam_meta WHERE id=1").run(sessionId);
  const group = requestReport(db, owner, { eventId: "fixture", ready: true });
  const snapshot = leaseSnapshot(db, owner, group, "reporter", { previous, previousRow, unresolved, isCurrentRun: () => true });
  submitDraft(snapshot, { kind: "overview", text: "Fixture status", unresolvedReviewCount: 0 });
  const publication = publishReport(db, owner, { snapshot });
  db.close();
  const deferred = liveStore(resolveProject(cwd, { mode: "read-only" }), "worktree", sessionId);
  try {
    const notices = reportNotices(deferred, owner, () => true, { historyDbPath: file, noticeAuthor: () => "Planner" });
    expect(await notices.deliverNotice(publication.publicationId)).toBe("acknowledged");
    expect(deferred.prepare("SELECT acknowledged_at FROM ledger_notice_intents WHERE publication_id=?").pluck().get(publication.publicationId)).not.toBeNull();
  } finally { deferred.close(); }
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("registers a bound history store before writing a decision notification", () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), target = join(cwd, "bound"), sessionId = "bound-decision"; mkdirSync(target);
  bindSession(openGlobal(), sessionId, target);
  const history = join(target, ".spider", "project.db"); openDbAt(history, "worktree").close();
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try {
    const store = openDecisionStore(db, sessionId);
    const decision = store.post({ title: "A decision", why: "The choice changes how the fixture is processed.", question: "Which option?", options: [{ label: "One", effect: "Choose the first option." }, { label: "Two", effect: "Choose the second option." }], multiSelect: false, waiting: false });
    expect(publishDecisionNotification({ kind: "posted", decision }, store, { cwd, sessionId, toolCallId: "fixture" })).toBe(true);
    expect(stores(target)).toEqual({ project: true, repo: true, registrations: [target] });
    const saved = openDbAt(history, "worktree");
    try { expect(saved.prepare("SELECT count(*) FROM events WHERE session_id=? AND tool='notify'").pluck().get(sessionId)).toBe(1); }
    finally { saved.close(); }
  } finally { db.close(); }
});

it("registers an existing unlisted worktree when tracking a tool call", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), file = join(cwd, ".spider", "project.db");
  openDbAt(file, "worktree").close();
  await f.emit("session_start", { reason: "startup" });
  await f.emit("tool_call", { toolName: "read", toolCallId: "read-one", input: { path: "example" } });
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(file, "worktree");
  try { expect(db.prepare("SELECT count(*) FROM events WHERE session_id=? AND tool='read'").pluck().get(f.session.getSessionId())).toBe(1); }
  finally { db.close(); }
});

it("registers an existing unlisted repo before processing skill reviews", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), file = join(cwd, ".spider", "repo.db"), db = openDbAt(file, "repo");
  enqueueSkillReview(db, { name: "review-example", body: "---\nname: review-example\ndescription: Use when reviewing an example.\n---\nCheck the example." });
  db.close();
  const deferred = liveStore(resolveProject(cwd, { mode: "read-only" }), "repo");
  try {
    await runSkillReviewQueue(deferred, { reviewer: async () => {
      expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
      return { verdict: "new", reason: "Reusable example." };
    }, loadContext: () => ({ rubric: "A reusable technique has a clear trigger.", skills: [] }) });
    expect(new SkillStore(deferred).get("review-example")?.status).toBe("staged");
  } finally { deferred.close(); }
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it.each(["kill", "steer"] as const)("registers an existing unlisted run store on %s", async action => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), file = join(cwd, ".spider", "project.db"), db = openDbAt(file, "worktree");
  const runs = new RunStore(db), row = runs.create({ sessionId: f.session.getSessionId(), agent: "worker" });
  db.prepare("INSERT INTO run_events(run_id,session_id,ts,type) VALUES (?,?,?,?)")
    .run(row.id, f.session.getSessionId(), 1, "spider_usage_reported");
  if (action === "steer") { runs.start(row.id); runs.setLaunch(row.id, { childMode: "rpc" }); }
  db.close();
  await f.emit("session_start", { reason: "startup" });
  const result = await f.execute(action === "kill" ? { action, id: row.id } : { action: "message", to: row.id, message: "/refused" });
  if (action === "steer") expect(result.isError).toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const saved = openDbAt(file, "worktree");
  try {
    if (action === "kill") expect(new RunStore(saved).get(row.id)?.status).toBe("cancelled");
    else expect(saved.prepare("SELECT count(*) FROM run_events WHERE run_id=? AND type='steer'").pluck().get(row.id)).toBe(1);
  } finally { saved.close(); }
});

it("registers an existing unlisted worktree when restoring run usage", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  const runs = new RunStore(db), row = runs.create({ sessionId: f.session.getSessionId(), agent: "worker" });
  recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage });
  runs.finish(row.id, { status: "done" });
  db.close();
  await f.emit("session_start", { reason: "startup" });
  expect(entries(f.session)).toHaveLength(1);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const saved = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try { expect(saved.prepare("SELECT count(*) FROM run_events WHERE run_id=? AND type='spider_usage_reported'").pluck().get(row.id)).toBe(1); }
  finally { saved.close(); }
});

it("registers an existing unlisted repo before a conversation sweep", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), sessions = join(cwd, "sessions"); mkdirSync(sessions);
  openDbAt(join(cwd, ".spider", "repo.db"), "repo").close();
  const target = resolveTarget(cwd, "sweep");
  expect(target).toBeDefined();
  const db = target!.open();
  try {
    const result = await sweepRepository(db, { directories: [cwd], sessions: { cwd, sessionDirectory: sessions } }, { owner: "fixture" });
    expect(result.status).toBe("swept");
  } finally { db.close(); }
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("scheduled curation registers an existing unlisted repo", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), sessionId = "curation-probe";
  controlConfig("set", cwd, "organism.enabled", true);
  openDbAt(join(cwd, ".spider", "repo.db"), "repo").close();
  const runtime = new HostOrganismRuntime(async () => null);
  try {
    const { worker } = runtime.resolve({ cwd, sessionId });
    const result = await worker.runCurate();
    expect(result.skipReason).toBeUndefined();
    expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  } finally { runtime.dispose(); }
});

it("registers an existing unlisted worktree when removing a tracked pull request", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), url = "https://github.com/example/project/pull/1";
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  openDecisionStore(db, f.session.getSessionId()).editPullRequests([parsePullRequest(url)!], []); db.close();
  await f.emit("session_start");
  expect(stores(cwd)).toEqual({ ...empty, project: true });
  const absent = await f.execute({ action: "status", op: "pr", remove: ["https://github.com/example/project/pull/2"] });
  expect(absent.isError, JSON.stringify(absent)).not.toBe(true);
  expect(stores(cwd)).toEqual({ ...empty, project: true });
  const reply = await f.execute({ action: "status", op: "pr", remove: [url] });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  expect((await f.execute({ action: "status", op: "pr" })).content[0].text).toContain("No pull requests");
});

it.each(["approve", "reject"] as const)("registers an existing unlisted repo on skill candidate %s", async op => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), db = openDbAt(join(cwd, ".spider", "repo.db"), "repo");
  new SkillStore(db).stageCandidate({ name: "review-example", body: "Use when reviewing an example." }); db.close();
  await f.emit("session_start");
  expect(stores(cwd)).toEqual({ ...empty, repo: true });
  const reply = await f.execute({ action: "skill", op, name: "review-example" });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const saved = openDbAt(join(cwd, ".spider", "repo.db"), "repo");
  try { expect(new SkillStore(saved).get("review-example")?.status).toBe(op === "approve" ? "active" : "rejected"); }
  finally { saved.close(); }
});

it("registers an existing unlisted worktree before an organism drain writes", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), sessionId = "organism-first-write";
  controlConfig("set", cwd, "organism.enabled", true);
  openDbAt(join(cwd, ".spider", "project.db"), "worktree").close();
  const runtime = new HostOrganismRuntime(async () => null);
  try {
    const { worker } = runtime.resolve({ cwd, sessionId });
    expect(stores(cwd)).toEqual({ ...empty, project: true });
    await worker.runDrain(sessionId, "shutdown", { transcript: [{ role: "user", content: "Remember this fixture." }] });
    expect(worker.getLastDrain()?.inputs.messages).toBe(1);
    expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
    const saved = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
    try { expect(saved.prepare("SELECT count(*) FROM run_events WHERE session_id=? AND summary LIKE 'organism drain%'").pluck().get(sessionId)).toBe(1); }
    finally { saved.close(); }
  } finally { runtime.dispose(); }
});

it("registers an existing unlisted store at the first Ledger mutation", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  openDbAt(join(cwd, ".spider", "project.db"), "project").close();
  await f.emit("session_start");
  await f.execute({ action: "ledger", op: "list" });
  expect(stores(cwd)).toEqual({ ...empty, project: true });
  const reply = await f.execute({ action: "ledger", op: "add", goal: "Ship", doneWhen: "Verified", next: "Check" });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  expect(JSON.stringify((await f.execute({ action: "ledger", op: "list" })).details)).toContain("Ship");
});

it("registers an existing unlisted store at the first status request", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  openDbAt(join(cwd, ".spider", "project.db"), "project").close();
  await f.emit("session_start");
  expect(stores(cwd)).toEqual({ ...empty, project: true });
  const reply = await f.execute({ action: "status", op: "refresh" });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("curates an explicit folder independently of the session binding", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), target = join(cwd, "target"); mkdirSync(target);
  const f = setup(cwd), global = openGlobal();
  bindSession(global, f.session.getSessionId(), cwd);
  await f.emit("session_start");
  const reply = await f.execute({ action: "control", command: "skill", sub: "curate", force: true, cwd: target });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expect(JSON.stringify(reply)).not.toContain("Project changed since resolution");
  expect(stores(target)).toEqual({ project: true, repo: true, registrations: [target] });
});

it.each(["0", "1"])("starts and routes tools without allocating stores (child=%s)", async child => {
  vi.stubEnv("PI_SUBAGENT_CHILD", child);
  const cwd = root(), f = setup(cwd);
  if (child === "0") Object.assign(f.ctx, { hasUI: true, ui: { setWidget: vi.fn(), notify: vi.fn(), custom: vi.fn() } });
  await f.emit("session_start");
  expect.soft(stores(cwd)).toEqual(empty);
  const call = { toolName: "read", toolCallId: "read-one", input: { path: "example" } };
  await f.emit("tool_call", call);
  await f.emit("tool_result", { ...call, content: [{ type: "text", text: "example" }] });
  await f.stop();
  expect(stores(cwd)).toEqual(empty);
});

it("shows the first run in the dock mounted before the project store existed", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd), setWidget = vi.fn();
  Object.assign(f.ctx, { hasUI: true, ui: { setWidget, notify: vi.fn(), custom: vi.fn() } });
  await f.emit("session_start");
  expect(stores(cwd)).toEqual(empty);
  let finish!: (result: { exitCode: number; result: string }) => void;
  const child = new Promise<{ exitCode: number; result: string }>(resolve => { finish = resolve; });
  fixtureSpawner.mockImplementationOnce(() => ({ wait: () => child, kill() {}, detach() {} }));
  try {
    await f.execute({ action: "run", agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
    expect(setWidget).toHaveBeenCalledWith("spider-agents", expect.any(Function), { placement: "aboveEditor" });
    expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  } finally {
    finish({ exitCode: 0, result: "fixture" });
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

it("treats absent stores as empty through search, list, status and fallback accounting", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  expect((await f.execute({ action: "recall" })).details).toEqual([]);
  const target = join(cwd, "other"); mkdirSync(target);
  for (const args of [
    { action: "search", query: "absent", cwd: target },
    { action: "control", command: "memory", sub: "pending" },
    { action: "control", command: "stats" },
    { action: "search", query: "absent", kinds: ["content", "memory"] },
    { action: "search", query: "absent", kinds: ["ledger"] },
    { action: "skill", op: "list" }, { action: "ask", op: "list" },
    { action: "ledger", op: "list" }, { action: "status", op: "view" }, { action: "status", op: "pr" },
    { action: "status", op: "preferences" }, { action: "status", op: "history" },
  ]) {
    const reply = await f.execute(args);
    expect(reply.isError, JSON.stringify({ args, reply })).not.toBe(true);
  }
  expect(stores(cwd)).toEqual(empty);
  expect(stores(target)).toEqual(empty);
});

it("creates both stores on first index and leaves registration unchanged on reads", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  const index = { action: "index", source: "fixture", content: "quartz" };
  await f.execute(index);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const projectDb = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try {
    expect(projectDb.prepare("SELECT id, origin_machine FROM sessions WHERE id=?").get(f.session.getSessionId()))
      .toEqual({ id: f.session.getSessionId(), origin_machine: projectDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get() });
  } finally { projectDb.close(); }
  const global = openGlobal();
  try {
    global.prepare("UPDATE projects SET last_seen_at=1").run();
    await f.emit("session_start", { reason: "reload" });
    const reply = await f.execute({ action: "search", query: "quartz", kinds: ["content"] });
    expect(JSON.stringify(reply.details)).toContain("quartz");
    expect(global.prepare("SELECT last_seen_at FROM projects").pluck().all()).toEqual([1]);
  } finally { global.close(); }
  await f.execute({ ...index, source: "second", content: "cobalt" });
  expect(JSON.stringify((await f.execute({ action: "search", query: "cobalt", kinds: ["content"] })).details)).toContain("cobalt");
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("creates both stores for a first memory and reads it back", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  await f.execute(remember);
  expect(JSON.stringify((await f.execute({ action: "recall" })).details)).toContain(remember.content);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("activates the parent and both stores on the first Ledger write", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  const added = await f.execute({ action: "ledger", op: "add", goal: "Ship", doneWhen: "Verified", next: "Check" });
  expect(added.isError, JSON.stringify(added)).not.toBe(true);
  expect(JSON.stringify((await f.execute({ action: "ledger", op: "list" })).details)).toContain("Ship");
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("registers an existing unlisted store on a write, never on startup or a read", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  openDbAt(join(cwd, ".spider", "project.db"), "project").close();
  await f.emit("session_start");
  await f.execute({ action: "search", query: "absent", kinds: ["content"] });
  expect(stores(cwd)).toEqual({ ...empty, project: true });
  await f.execute({ action: "index", content: "cobalt", source: "example" });
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
});

it("does not allocate project stores for global memory or rejected writes", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  await f.execute({ ...remember, scope: "global" });
  expect(JSON.stringify((await f.execute({ action: "recall", scope: "global" })).details)).toContain(remember.content);
  await f.execute({ ...remember, justification: "" });
  await f.execute({ action: "ledger", op: "add" });
  expect(stores(cwd)).toEqual(empty);
});

it("does not allocate stores for an idle parent with background learning enabled", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root();
  controlConfig("set", cwd, "organism.enabled", true);
  const f = setup(cwd);
  await f.emit("session_start");
  expect(stores(cwd)).toEqual(empty);
  await f.stop();
  expect(stores(cwd)).toEqual(empty);
});

it("skips the startup conversation sweep until a repo store exists", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  const before = resolveTarget(cwd, "sweep")?.open();
  before?.close();
  expect(stores(cwd)).toEqual(empty);
  await f.execute(remember);
  const after = resolveTarget(cwd, "sweep")?.open();
  try { expect(after?.raw.name).toBe(join(cwd, ".spider", "repo.db")); }
  finally { after?.close(); }
});

it("reads a pull request saved after the decision session mounted on an empty project", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = root(), f = setup(cwd);
  await f.emit("session_start");
  const url = "https://github.com/example/project/pull/1";
  const result = await f.execute({ action: "status", op: "pr", add: [url] });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(stores(cwd)).toEqual({ project: true, repo: true, registrations: [cwd] });
  const db = openDbAt(join(cwd, ".spider", "project.db"), "worktree");
  try { expect(db.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(f.session.getSessionId())).toBe(f.session.getSessionId()); }
  finally { db.close(); }
  expect((await f.execute({ action: "status", op: "pr" })).content[0].text).toContain("#1 Test pull request");
});

function usageLookupDb() {
  const cwd = mkdtempSync(testScratchPath("usage-lookup-"));
  let db: Db | undefined;
  onTestFinished(() => { db?.close(); rmSync(cwd, { recursive: true, force: true }); });
  db = openDbAt(join(cwd, "accounting.db"), "project");
  return { cwd, db };
}

it("retries a partially appended run without writing an already reported model twice", () => {
  const { cwd, db } = usageLookupDb();
  const session = SessionManager.inMemory(cwd), accounting = new UsageAccounting(); accounting.activate({ sessionManager: session });
  const runs = new RunStore(db), { id } = runs.create({ sessionId: session.getSessionId(), agent: "worker" });
  for (const model of ["one", "two"]) recordRunUsage(db, id, { provider: "fixture", model, usage });
  runs.finish(id, { status: "done" });
  const getEntries = vi.spyOn(session, "getEntries");
  const append = session.appendUsage.bind(session); let reject = true;
  vi.spyOn(session, "appendUsage").mockImplementation((kind, provider, model, data, note) => {
    if (model === "two" && reject) { reject = false; throw Error("fixture append failure"); }
    return append(kind, provider, model, data, note);
  });
  expect(() => accounting.reportRun(db, runs.get(id)!)).toThrow("fixture append failure");
  accounting.reportRun(db, runs.get(id)!);
  expect(getEntries).toHaveBeenCalledTimes(4); // One complete stock read per model, on each attempt.
  expect(entries(session).map(e => e.model)).toEqual(["one", "two"]);
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 1 });
});

it.each(["readable", "cold read fails", "incomplete API"] as const)("dedupes a windowed run's abandoned-branch usage note (%s)", state => {
  const { cwd, db } = usageLookupDb();
  const session = SessionManager.inMemory(cwd), accounting = new UsageAccounting();
  const runs = new RunStore(db), { id } = runs.create({ sessionId: session.getSessionId(), agent: "worker" });
  for (const model of ["one", "two"]) recordRunUsage(db, id, { provider: "fixture", model, usage });
  runs.finish(id, { status: "done" });
  const rootId = session.appendMessage({ role: "user", content: "Start", timestamp: 0 });
  session.appendUsage("subagent", "fixture", "one", usage, `worker (${id})`);
  session.branch(rootId);
  session.appendCustomEntry("fixture", "selected branch");

  const rawRows = session.getEntries.bind(session);
  const history = windowedHistory(rawRows, session.getLeafId.bind(session));
  const getEntries = vi.spyOn(session, "getEntries");
  const getBranch = vi.spyOn(session, "getBranch");
  let unreadable = state === "cold read fails";
  const iterateHistory = vi.fn<typeof history.iterateHistory>(query => unreadable ? {
    // This is a cold-file read error, not a provider transport failure.
    *[Symbol.iterator]() { throw Error("cold usage note unreadable"); },
  } : history.iterateHistory(query));
  const usageModels = () => rawRows().flatMap(entry => entry.type === "usage" ? [entry.model] : []);
  const marker = () => db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get();
  if (state === "incomplete API") Object.assign(session, { iterateHistory });
  else Object.assign(session, history, { iterateHistory });
  accounting.activate({ sessionManager: session });
  accounting.reportRun(db, runs.get(id)!);
  if (state !== "readable") {
    expect(marker()).toEqual({ n: 0 });
    expect(usageModels()).toEqual(["one"]);
    unreadable = false;
    if (state === "incomplete API") {
      // A Pi upgrade opens a new manager; a manager's API does not change in place.
      accounting.activate({ sessionManager: { ...history, iterateHistory,
        getSessionId: session.getSessionId.bind(session), appendUsage: session.appendUsage.bind(session) } });
    }
    accounting.reportRun(db, runs.get(id)!);
  }
  expect(marker()).toEqual({ n: 1 });
  expect(usageModels()).toEqual(["one", "two"]);
  expect(iterateHistory).toHaveBeenCalledWith({ select: [{ type: "usage" }] });
  expect(getEntries).not.toHaveBeenCalled();
  expect(getBranch).not.toHaveBeenCalled();
});

it("does not revive a captured auxiliary sink when the same session reactivates after shutdown", () => {
  const accounting = new UsageAccounting(), session = SessionManager.inMemory(process.cwd());
  accounting.activate({ sessionManager: session });
  const sink = accounting.factory(session.getSessionId())("learner")!;
  accounting.shutdown(); accounting.activate({ sessionManager: session });
  sink({ provider: "fixture", model: "actual", usage });
  expect(entries(session)).toEqual([]);
});

it("defers fallback reporting until an optimistically cancelled child's owned handle is released", () => {
  const cwd = root(), db = openDbAt(join(cwd, "partial.db"), "project"); dbs.push(db);
  const accounting = new UsageAccounting(), session = SessionManager.inMemory(cwd), sessionId = session.getSessionId();
  accounting.activate({ sessionManager: { getSessionId: () => sessionId } });
  const runs = new RunStore(db), { id } = runs.create({ sessionId, agent: "worker" });
  registerShared({ runId: id, sessionId, dbPath: join(cwd, "partial.db"), mode: "rpc", survivable: true,
    handle: { wait: () => new Promise(() => {}), kill() {} } });
  try {
    recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); runs.cancel(id);
    expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
    recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); releaseShared(id);
    expect(accounting.takeFallback(db, sessionId)?.totalTokens).toBe(40);
  } finally { releaseShared(id); }
});

// Break: a reviewer call site forgets the host sink or uses the requested instead of response model.
it("appends parent memory and skill review calls as spider-aux with their purposes", async () => {
  const cwd = root(), f = setup(cwd); await f.emit("session_start");
  await f.execute(remember);
  await f.execute({ action: "skill", op: "add", name: "fixture-skill", text: "---\nname: fixture-skill\ndescription: Use when generated metadata needs validation\n---\nValidate metadata before release." });
  expect(entries(f.session).map(e => ({ kind: e.kind, provider: e.provider, model: e.model, usage: e.usage, note: e.note }))).toEqual([
    { kind: "spider-aux", provider: "fixture", model: "actual", usage, note: "memory-review" },
    { kind: "spider-aux", provider: "fixture", model: "actual", usage, note: "skill-review" },
  ]);
});

it.each(["switch", "shutdown"])("skips an in-flight parent call after a session %s", async boundary => {
  const cwd = root(); let finish!: (answer: any) => void;
  const f = setup(cwd, false, () => new Promise(resolve => { finish = resolve; })); await f.emit("session_start");
  const pending = f.execute(remember);
  expect(finish).toBeTypeOf("function");
  if (boundary === "switch") { f.session.newSession(); await f.emit("session_start"); } else await f.stop();
  finish({ provider: "fixture", model: "actual", stopReason: "stop", usage, content: [{ type: "text", text: '{"verdict":"new","reason":"durable"}' }] });
  await pending;
  expect(entries(f.session)).toEqual([]);
});

it("attaches fallback usage only to the next spider result in its own session and drains it once", async () => {
  const cwd = root(), f = setup(cwd, true); await f.emit("session_start");
  const result = await f.execute(remember);
  expect(result.usage).toEqual(usage); expect(entries(f.session)).toEqual([]);
  expect((await f.execute({ action: "recall" })).usage).toBeUndefined();
});

// Break: restoring a terminal row double reports, reports into a foreign session, or drops partial cancellation.
it("restores terminal run usage once, leaving foreign session runs unreported", async () => {
  const cwd = root(), f = setup(cwd), db = openDbAt(join(cwd, ".spider", "project.db"), "project"); dbs.push(db);
  const store = new RunStore(db);
  for (const sessionId of [f.session.getSessionId(), "foreign"]) {
    const row = store.create({ sessionId, agent: "worker", name: "fixture-run" });
    recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); store.finish(row.id, { status: "cancelled" });
  }
  await f.emit("session_start"); await f.emit("session_start", { reason: "reload" });
  expect(entries(f.session).map(e => ({ kind: e.kind, usage: e.usage, note: e.note }))).toEqual([
    { kind: "subagent", usage, note: expect.stringMatching(/^fixture-run \(.+\)$/) },
  ]);
  expect(db.prepare("SELECT session_id FROM run_events WHERE type='spider_usage_reported'").all()).toEqual([{ session_id: f.session.getSessionId() }]);
});

it("restores subagent usage through the tool-result fallback without duplicate reporting", async () => {
  const cwd = root(), f = setup(cwd, true), db = openDbAt(join(cwd, ".spider", "project.db"), "project"); dbs.push(db);
  const store = new RunStore(db), row = store.create({ sessionId: f.session.getSessionId(), agent: "worker" });
  recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); store.finish(row.id, { status: "done" });
  await f.emit("session_start");
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 0 });
  expect((await f.execute({ action: "recall" })).usage).toEqual(usage);
  expect((await f.execute({ action: "recall" })).usage).toBeUndefined();
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 1 });
});

it("records a child's memory reviewer usage in the dispatcher's DB for the parent total", async () => {
  const cwd = root(), db = openDbAt(join(cwd, "dispatcher.db"), "project"); dbs.push(db);
  const store = new RunStore(db), row = store.create({ sessionId: "parent", agent: "worker" });
  recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); // The child's assistant turn.
  vi.stubEnv("PI_SUBAGENT_CHILD", "1"); vi.stubEnv("PI_SUBAGENT_RUN_ID", row.id); vi.stubEnv("PI_SPIDER_DB_PATH", join(cwd, "dispatcher.db")); vi.stubEnv("PI_SPIDER_SESSION_ID", "parent");
  const f = setup(cwd); await f.emit("session_start"); await f.execute(remember);
  expect(store.get(row.id)?.token_count).toBe(40);
  expect(db.prepare("SELECT session_id, payload FROM run_events WHERE type='spider_usage' ORDER BY id").all()).toEqual([
    { session_id: "parent", payload: JSON.stringify({ type: "spider_usage", provider: "fixture", model: "actual", usage, individual: true }) },
    { session_id: "parent", payload: JSON.stringify({ type: "spider_usage", provider: "fixture", model: "actual", usage, purpose: "memory-review", individual: true }) },
  ]);
  expect(entries(f.session)).toEqual([]); // Never double-account in the child session.
  await f.stop();
  const parent = SessionManager.inMemory(cwd, { id: "parent" }), accounting = new UsageAccounting(); accounting.activate({ sessionManager: parent });
  accounting.reportRun(db, store.get(row.id)!);
  expect(entries(parent)).toContainEqual(expect.objectContaining({ kind: "subagent", model: "actual", usage: expect.objectContaining({ totalTokens: 40, cost: expect.objectContaining({ total: 0.74 }) }) }));
});

it("does not scan post-result run usage inside a child", async () => {
  const cwd = root(); vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const f = setup(cwd); await f.emit("session_start");
  const scan = vi.spyOn(UsageAccounting.prototype, "takeFallback");
  const result = await f.execute({ action: "recall" });
  expect(result.details).toEqual([]);
  expect(scan).not.toHaveBeenCalled();
});

// P5: accounting must not replace doctor's completed result or break session startup.
it.each(["tool", "start"])("keeps accounting best effort with a corrupt project DB at %s", async boundary => {
  const cwd = root(), f = setup(cwd);
  writeFileSync(join(cwd, ".spider", "project.db"), "not a database");
  if (boundary === "start") await expect(f.emit("session_start")).resolves.toBeUndefined();
  else {
    const result = await f.execute({ action: "control", command: "doctor" });
    expect(result.details).toMatchObject({ ok: false });
    expect(JSON.stringify(result.content)).toContain("database");
  }
});

// P4/M1: querying/reporting another owner's row must neither append nor mark it.
it.each([false, true])("defers A's finished run while B is active, then reports A exactly once (fallback=%s)", fallback => {
  const cwd = root(), db = openDbAt(join(cwd, "guard.db"), "project"); dbs.push(db);
  const a = SessionManager.inMemory(cwd, { id: "owner-a" }), b = SessionManager.inMemory(cwd, { id: "owner-b" });
  const accounting = new UsageAccounting(), store = new RunStore(db), row = store.create({ sessionId: "owner-a", agent: "worker" });
  recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); store.finish(row.id, { status: "done" });
  const manager = (s: SessionManager) => fallback ? { getSessionId: () => s.getSessionId() } : s;
  accounting.activate({ sessionManager: manager(b) });
  accounting.reportRun(db, store.get(row.id)!);
  expect(accounting.takeFallback(db, "owner-a")).toBeUndefined();
  expect(accounting.takeFallback(db, "owner-b")).toBeUndefined();
  expect(entries(b)).toEqual([]);
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 0 });
  accounting.activate({ sessionManager: manager(a) });
  accounting.reportRun(db, store.get(row.id)!);
  expect(accounting.takeFallback(db, "owner-a")?.totalTokens).toBe(fallback ? 20 : undefined);
  accounting.reportRun(db, store.get(row.id)!);
  expect(accounting.takeFallback(db, "owner-a")).toBeUndefined();
  expect(entries(a)).toHaveLength(fallback ? 0 : 1);
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 1 });
});

// M8: restore must not mark an optimistic cancellation before late pipe usage arrives.
it("waits for the live shared handle before restoring terminal usage", () => {
  const cwd = root(), dbPath = join(cwd, "live.db"), db = openDbAt(dbPath, "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: session });
  const store = new RunStore(db), row = store.create({ sessionId, agent: "worker" });
  registerShared({ runId: row.id, sessionId, dbPath, mode: "rpc", survivable: true, handle: { wait: () => new Promise(() => {}), kill() {} } });
  try {
    recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); store.cancel(row.id);
    accounting.restore(db, sessionId);
    expect(entries(session)).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 0 });
    recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); releaseShared(row.id);
    accounting.restore(db, sessionId);
    expect(entries(session)).toContainEqual(expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 40 }) }));
  } finally { releaseShared(row.id); }
});

// M12/M13: an inherited child identity cannot write another process/owner's run.
it.each(["pid", "owner"])("rejects child auxiliary usage with a mismatched %s", mismatch => {
  const cwd = root(), dbPath = join(cwd, "child-guard.db"), db = openDbAt(dbPath, "project"); dbs.push(db);
  const store = new RunStore(db), row = store.create({ sessionId: "parent", agent: "worker" });
  store.setPid(row.id, mismatch === "pid" ? process.pid + 100000 : process.pid, process.pid);
  vi.stubEnv("PI_SUBAGENT_CHILD", "1"); vi.stubEnv("PI_SUBAGENT_RUN_ID", row.id); vi.stubEnv("PI_SPIDER_DB_PATH", dbPath); vi.stubEnv("PI_SPIDER_SESSION_ID", mismatch === "owner" ? "foreign" : "parent");
  const session = SessionManager.inMemory(cwd), accounting = new UsageAccounting(); accounting.activate({ sessionManager: session });
  accounting.factory(session.getSessionId())("memory-review")!({ provider: "fixture", model: "actual", usage });
  expect(store.get(row.id)?.token_count).toBe(0);
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage'").get()).toEqual({ n: 0 });
  expect(entries(session)).toEqual([]);
});

it("keeps earlier fallback usage when a later run's marker insert fails", () => {
  const cwd = root(), db = openDbAt(join(cwd, "two-run.db"), "project"); dbs.push(db);
  const accounting = new UsageAccounting(), sessionId = "two-run-owner";
  accounting.activate({ sessionManager: { getSessionId: () => sessionId } });
  const store = new RunStore(db);
  for (let i = 0; i < 2; i++) {
    const row = store.create({ sessionId, agent: "worker" });
    recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage: { ...usage, totalTokens: 13 } });
    store.finish(row.id, { status: "done" });
  }
  const prepare = db.prepare.bind(db); let inserts = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
    if (sql.includes("INSERT INTO run_events (run_id, session_id, ts, type)") && ++inserts === 2) throw Error("SQLITE_IOERR fixture");
    return prepare(sql);
  });
  let first = 0;
  try { first = accounting.takeFallback(db, sessionId)?.totalTokens ?? 0; } catch { /* emulate the extension's best-effort boundary */ }
  spy.mockRestore();
  const second = accounting.takeFallback(db, sessionId)?.totalTokens ?? 0;
  expect(first + second).toBe(26);
  expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 2 });
  expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
});

// Break: legacy-only backlogs enter a full-scan reporting transaction for every run.
it.each(["restore", "fallback"] as const)("bulk marks legacy terminal runs in at most one %s reporting transaction", mode => {
  const cwd = root(), db = openDbAt(join(cwd, "legacy.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: mode === "restore" ? session : { getSessionId: () => sessionId } });
  const store = new RunStore(db), ids: string[] = [];
  for (let i = 0; i < 7; i++) {
    const { id } = store.create({ sessionId, agent: "worker" }); ids.push(id);
    store.finish(id, { status: ["done", "failed", "cancelled"][i % 3] as "done" | "failed" | "cancelled" });
  }
  // Neither running nor foreign-session runs may be bulk marked.
  const running = store.create({ sessionId, agent: "worker" }); store.start(running.id);
  const foreign = store.create({ sessionId: "foreign", agent: "worker" }); store.finish(foreign.id, { status: "done" });
  const transactions = vi.spyOn(db, "transaction");
  if (mode === "restore") accounting.restore(db, sessionId);
  else expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported' ORDER BY run_id").all()).toEqual(ids.sort().map(run_id => ({ run_id })));
  expect(entries(session)).toEqual([]);
  expect(transactions.mock.calls.length).toBeLessThanOrEqual(1);
  transactions.mockClear();
  if (mode === "restore") accounting.restore(db, sessionId);
  else expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
  expect(transactions).not.toHaveBeenCalled();
});

// Break: a legacy classification goes stale when another connection writes usage before the bulk transaction.
it.each(["restore", "fallback"] as const)("reports usage arriving before the bulk %s transaction exactly once", mode => {
  const cwd = root(), dbPath = join(cwd, "bulk-usage-race.db"), db = openDbAt(dbPath, "project"), writer = openDbAt(dbPath, "project"); dbs.push(db, writer);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: mode === "restore" ? session : { getSessionId: () => sessionId } });
  const store = new RunStore(db), { id } = store.create({ sessionId, agent: "worker" }); store.finish(id, { status: "done" });
  const transaction = db.transaction.bind(db); let first = true;
  vi.spyOn(db, "transaction").mockImplementation(fn => {
    if (first) { first = false; recordRunUsage(writer, id, { provider: "fixture", model: "actual", usage }); }
    return transaction(fn);
  });
  if (mode === "restore") { accounting.restore(db, sessionId); expect(entries(session)).toEqual([]); }
  else expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported'").all()).toEqual([]);
  if (mode === "restore") {
    accounting.restore(db, sessionId);
    expect(entries(session)).toEqual([expect.objectContaining({ kind: "subagent", model: "actual", usage })]);
    accounting.restore(db, sessionId);
    expect(entries(session)).toHaveLength(1);
  } else {
    expect(accounting.takeFallback(db, sessionId)).toEqual(usage);
    expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
    expect(entries(session)).toEqual([]);
  }
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported'").all()).toEqual([{ run_id: id }]);
});

// Break: two hosts classify the same legacy rows before either host's bulk marking commits.
it.each(["restore", "fallback"] as const)("writes one marker per legacy run across competing bulk %s passes", mode => {
  const cwd = root(), dbPath = join(cwd, "bulk-host-race.db"), db = openDbAt(dbPath, "project"), otherDb = openDbAt(dbPath, "project"); dbs.push(db, otherDb);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting(), other = new UsageAccounting();
  const manager = mode === "restore" ? session : { getSessionId: () => sessionId };
  accounting.activate({ sessionManager: manager }); other.activate({ sessionManager: manager });
  const store = new RunStore(db), ids: string[] = [];
  for (let i = 0; i < 3; i++) { const { id } = store.create({ sessionId, agent: "worker" }); ids.push(id); store.finish(id, { status: "done" }); }
  db.prepare("INSERT INTO run_events (run_id, session_id, ts, type) VALUES (NULL, ?, ?, 'spider_usage_reported')").run(sessionId, Date.now());
  const pass = (host: UsageAccounting, connection: Db) => {
    if (mode === "restore") host.restore(connection, sessionId);
    else expect(host.takeFallback(connection, sessionId)).toBeUndefined();
  };
  const transaction = db.transaction.bind(db); let first = true;
  vi.spyOn(db, "transaction").mockImplementation(fn => {
    if (first) { first = false; pass(other, otherDb); }
    return transaction(fn);
  });
  pass(accounting, db); pass(other, otherDb); pass(accounting, db);
  expect(db.prepare("SELECT run_id, COUNT(*) n FROM run_events WHERE type='spider_usage_reported' AND run_id IS NOT NULL GROUP BY run_id ORDER BY run_id").all()).toEqual(ids.sort().map(run_id => ({ run_id, n: 1 })));
  expect(entries(session)).toEqual([]);
});

// Break: a mixed backlog still sends legacy rows through per-run reporting or loses real usage.
it.each(["restore", "fallback"] as const)("bulk marks legacy rows and reports usage rows once during %s", mode => {
  const cwd = root(), db = openDbAt(join(cwd, "mixed.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: mode === "restore" ? session : { getSessionId: () => sessionId } });
  const store = new RunStore(db), ids: string[] = [], usageIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const { id } = store.create({ sessionId, agent: "worker" }); ids.push(id);
    if (i % 3 === 0) { usageIds.push(id); recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); }
    store.finish(id, { status: "done" });
  }
  const transactions = vi.spyOn(db, "transaction");
  if (mode === "restore") {
    accounting.restore(db, sessionId);
    expect(entries(session).map(e => ({ usage: e.usage, note: e.note }))).toEqual(usageIds.map(id => ({ usage, note: `worker (${id})` })));
  } else expect(accounting.takeFallback(db, sessionId)?.totalTokens).toBe(40);
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported' ORDER BY run_id").all()).toEqual(ids.sort().map(run_id => ({ run_id })));
  expect(transactions).toHaveBeenCalledTimes(3); // one bulk transaction plus two priced runs
  transactions.mockClear();
  if (mode === "restore") { accounting.restore(db, sessionId); expect(entries(session)).toHaveLength(2); }
  else expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
  expect(transactions).not.toHaveBeenCalled();
});

// Break: bulk marking races an optimistically cancelled live child before its first usage arrives.
it.each(["restore", "fallback"] as const)("does not bulk mark a live-handle legacy terminal run during %s", mode => {
  const cwd = root(), dbPath = join(cwd, "live-legacy.db"), db = openDbAt(dbPath, "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: mode === "restore" ? session : { getSessionId: () => sessionId } });
  const store = new RunStore(db), { id } = store.create({ sessionId, agent: "worker" });
  registerShared({ runId: id, sessionId, dbPath, mode: "rpc", survivable: true, handle: { wait: () => new Promise(() => {}), kill() {} } });
  try {
    store.cancel(id);
    if (mode === "restore") accounting.restore(db, sessionId);
    else expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 0 });
    recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); releaseShared(id);
    if (mode === "restore") { accounting.restore(db, sessionId); expect(entries(session)).toEqual([expect.objectContaining({ usage })]); }
    else expect(accounting.takeFallback(db, sessionId)).toEqual(usage);
    expect(db.prepare("SELECT COUNT(*) n FROM run_events WHERE type='spider_usage_reported'").get()).toEqual({ n: 1 });
  } finally { releaseShared(id); }
});

// Break: restore retries every marked row, taking write locks on every session activation.
it("does not enter reporting transactions on a second restore with all rows marked", () => {
  const cwd = root(), db = openDbAt(join(cwd, "restore-once.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: session });
  const store = new RunStore(db);
  for (let i = 0; i < 5; i++) {
    const { id } = store.create({ sessionId, agent: "worker" });
    recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); store.finish(id, { status: "done" });
  }
  accounting.restore(db, sessionId);
  const prepares = vi.spyOn(db, "prepare");
  accounting.restore(db, sessionId);
  expect(prepares.mock.calls.filter(([sql]) => sql.includes("INSERT INTO run_events"))).toHaveLength(0);
  expect(entries(session)).toHaveLength(5);
});

// Break: hosts without appendUsage retry refused reporting transactions at each start.
it("returns from restore without querying when appendUsage is absent", () => {
  const cwd = root(), db = openDbAt(join(cwd, "restore-fallback.db"), "project"); dbs.push(db);
  const sessionId = "restore-fallback", accounting = new UsageAccounting();
  accounting.activate({ sessionManager: { getSessionId: () => sessionId } });
  const store = new RunStore(db), { id } = store.create({ sessionId, agent: "worker" });
  recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); store.finish(id, { status: "done" });
  const prepares = vi.spyOn(db, "prepare");
  accounting.restore(db, sessionId);
  expect(prepares).not.toHaveBeenCalled();
  expect(accounting.takeFallback(db, sessionId)).toEqual(usage);
  expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
});

// Break: NOT IN becomes unknown for every run if a NULL marker is not filtered out.
it.each(["fallback", "restore"] as const)("ignores a NULL run_id marker during %s reporting", mode => {
  const cwd = root(), db = openDbAt(join(cwd, "null-marker.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: mode === "restore" ? session : { getSessionId: () => sessionId } });
  const store = new RunStore(db), { id } = store.create({ sessionId, agent: "worker" });
  recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); store.finish(id, { status: "done" });
  db.prepare("INSERT INTO run_events (run_id, session_id, ts, type) VALUES (NULL, ?, ?, 'spider_usage_reported')").run(sessionId, Date.now());
  if (mode === "restore") {
    accounting.restore(db, sessionId);
    expect(entries(session)).toEqual([expect.objectContaining({ kind: "subagent", usage })]);
    accounting.restore(db, sessionId);
    expect(entries(session)).toHaveLength(1);
  } else {
    expect(accounting.takeFallback(db, sessionId)).toEqual(usage);
    expect(accounting.takeFallback(db, sessionId)).toBeUndefined();
  }
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported' AND run_id IS NOT NULL").all()).toEqual([{ run_id: id }]);
});

it("classifies mixed terminal runs and marks only eligible legacy rows", () => {
  const cwd = root(), db = openDbAt(join(cwd, "mixed-classification.db"), "project"); dbs.push(db);
  const accounting = new UsageAccounting();
  const run = db.prepare("INSERT INTO runs (id, session_id, status, name, agent, origin_machine) VALUES (?, ?, ?, ?, 'worker', ?)");
  for (const [id, session, status, origin] of [
    ["priced", "owner", "done", ""], ["malformed", "owner", "failed", ""],
    ["legacy", "owner", "cancelled", ""], ["marked", "owner", "done", ""],
    ["running", "owner", "running", ""], ["foreign-session", "other", "done", ""],
    ["foreign-origin", "owner", "done", "00000000-0000-4000-8000-00000000000b"],
  ]) run.run(id, session, status, id, origin);
  const event = db.prepare("INSERT INTO run_events (run_id, session_id, ts, type, payload) VALUES (?, ?, 1, ?, ?)");
  event.run("priced", "other", "spider_usage", JSON.stringify({ provider: "fixture", model: "priced", usage }));
  event.run("malformed", "owner", "spider_usage", "not json");
  event.run("legacy", "owner", "warning", null);
  event.run("marked", "owner", "spider_usage", "not json");
  event.run("marked", "owner", "spider_usage_reported", null);
  event.run("running", "owner", "spider_usage", "not json");
  event.run("foreign-session", "other", "spider_usage", "not json");
  event.run(null, "owner", "spider_usage_reported", null);
  const classify = (accounting as unknown as { unreportedRuns(db: Db, sessionId: string): Array<{ id: string; session_id: string; status: string; name: string; agent: string; has_usage: number }> }).unreportedRuns.bind(accounting);
  const markers = () => db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported' ORDER BY run_id").all();
  expect(markers()).toEqual([{ run_id: null }, { run_id: "marked" }]);
  expect(classify(db, "owner").sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: "malformed", session_id: "owner", status: "failed", name: "malformed", agent: "worker", has_usage: 1 },
    { id: "priced", session_id: "owner", status: "done", name: "priced", agent: "worker", has_usage: 1 },
  ]);
  expect(markers()).toEqual([{ run_id: null }, { run_id: "legacy" }, { run_id: "marked" }]);
  expect(classify(db, "owner").map(row => row.id).sort()).toEqual(["malformed", "priced"]);
  expect(markers()).toEqual([{ run_id: null }, { run_id: "legacy" }, { run_id: "marked" }]);
});

it("uses per-run index lookups for classification and legacy marking", () => {
  const cwd = root(), db = openDbAt(join(cwd, "plan.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), sessionId = session.getSessionId(), accounting = new UsageAccounting();
  accounting.activate({ sessionManager: session });
  const store = new RunStore(db), row = store.create({ sessionId, agent: "worker" });
  store.finish(row.id, { status: "done" });
  const prepare = db.prepare.bind(db); let query = "", insert = "";
  vi.spyOn(db, "prepare").mockImplementation(sql => {
    if (sql.includes("SELECT id, session_id, status, name, agent")) query = sql;
    if (sql.includes("json_each(?)")) insert = sql;
    return prepare(sql);
  });
  accounting.takeFallback(db, sessionId);
  expect(query).not.toBe(""); expect(insert).not.toBe("");
  const plan = (sql: string, ...bindings: unknown[]) =>
    (db.raw.prepare("EXPLAIN QUERY PLAN " + sql).all(...bindings) as Array<{ detail: string }>).map(row => row.detail).join(" | ");
  const plans = [plan(query, sessionId), plan(insert, Date.now(), JSON.stringify([row.id]))];
  expect(plans.map(detail => ({ scan: /SCAN run_events\b/.test(detail), lookups: (detail.match(/SEARCH run_events USING (?:COVERING )?INDEX idx_run_events_run_id \(run_id=\?\)/g) ?? []).length })))
    .toEqual([{ scan: false, lookups: 2 }, { scan: false, lookups: 1 }]);
  expect(plans[0]).toContain("SEARCH r USING INDEX idx_runs_session_id");
  db.exec("DROP INDEX idx_run_events_run_id");
  expect(plan(query, sessionId)).not.toContain("idx_run_events_run_id");
  expect(plan(insert, Date.now(), JSON.stringify([row.id]))).not.toContain("idx_run_events_run_id");
});

it.each(["recall", "run"])("resolves the project only once per %s call after session activation", async action => {
  const cwd = root(), f = setup(cwd); await f.emit("session_start");
  let finish!: (result: { exitCode: number; result: string }) => void;
  if (action === "run") fixtureSpawner.mockImplementationOnce(() => ({ wait: () => new Promise(resolve => { finish = resolve; }), kill() {}, detach() {} }));
  projectResolutions.mockClear();
  await f.execute(action === "recall" ? { action } : { action, agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
  expect(projectResolutions).toHaveBeenCalledTimes(1);
  if (finish) { finish({ exitCode: 0, result: "fixture" }); await new Promise<void>(resolve => setImmediate(resolve)); }
});

// Break: a prior call's project overrides a new session binding for explicit-cwd runs.
it.each(["recall", "run"])("records an explicit-cwd run in the newly bound project after warming with %s", async warm => {
  const cwd = root(), f = setup(cwd); await f.emit("session_start");
  if (warm === "run") {
    fixtureSpawner.mockImplementationOnce(() => ({ wait: async () => ({ exitCode: 0, result: "fixture" }), kill() {}, detach() {} }));
    await f.execute({ action: "run", agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
    await new Promise<void>(resolve => setImmediate(resolve));
  } else await f.execute({ action: "recall" });
  const target = join(cwd, "target"), bound = join(cwd, "bound"); mkdirSync(target); mkdirSync(bound);
  const global = openGlobal();
  try { bindSession(global, f.session.getSessionId(), bound); } finally { global.close(); }
  fixtureSpawner.mockImplementationOnce(() => ({ wait: async () => ({ exitCode: 0, result: "fixture" }), kill() {}, detach() {} }));
  const result = await f.execute({ action: "run", cwd: target, agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
  await new Promise<void>(resolve => setImmediate(resolve));
  const db = openDbAt(join(bound, ".spider", "project.db"), "project"); dbs.push(db);
  expect(new RunStore(db).get(result.details.run.id)?.session_id).toBe(f.session.getSessionId());
  const old = openDbAt(join(cwd, ".spider", "project.db"), "project"); dbs.push(old);
  expect(new RunStore(old).get(result.details.run.id)).toBeUndefined();
});

// Neither dispatch nor fallback accounting should open stores for a command's target folder.
it.each(["exec", "exec_file", "batch"])("runs %s in the requested folder but accounts only in the session", async action => {
  const cwd = root(), target = join(cwd, "target"); mkdirSync(target);
  writeFileSync(join(target, "marker.txt"), "target fixture", { flag: "wx" });
  const f = setup(cwd, true); await f.emit("session_start");
  const db = openDbAt(join(cwd, ".spider", "project.db"), "project"); dbs.push(db);
  const store = new RunStore(db), { id } = store.create({ sessionId: f.session.getSessionId(), agent: "worker" });
  recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); store.finish(id, { status: "done" });
  const command = { language: "javascript", code: 'console.log(require("node:fs").readFileSync("marker.txt", "utf8"))' };
  const input = action === "exec_file" ? { language: "javascript", path: "marker.txt", code: "console.log(FILE_CONTENT)" }
    : action === "batch" ? { commands: [command] } : command;
  const result = await f.execute({ action, cwd: target, ...input });
  expect(result.content[0].text).toContain("target fixture");
  expect(result.usage).toEqual(usage);
  expect.soft(existsSync(join(target, ".spider", "project.db"))).toBe(false);
  expect.soft(existsSync(join(target, ".spider", "repo.db"))).toBe(false);
  const global = openGlobal();
  try { expect(global.prepare("SELECT project_key FROM projects WHERE project_key=?").all(target)).toEqual([]); }
  finally { global.close(); }
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported'").all()).toEqual([{ run_id: id }]);
  expect((await f.execute({ action: "recall" })).usage).toBeUndefined();
});

it("refuses an unavailable remote command without registering its folder, then indexes there on request", async () => {
  const cwd = root(), target = join(cwd, "target"); mkdirSync(target);
  const f = setup(cwd); await f.emit("session_start");
  await expect(f.execute({ action: "exec", cwd: target, on: "unavailable.invalid", language: "javascript", code: "process.exit(1)" }))
    .rejects.toMatchObject({ code: "herdr-unavailable" });
  const file = join(target, ".spider", "project.db");
  expect(existsSync(file)).toBe(false);
  const global = openGlobal();
  try {
    const registration = global.prepare("SELECT db_path FROM projects WHERE project_key=?").pluck();
    expect(registration.get(target)).toBeUndefined();
    await f.execute({ action: "index", cwd: target, source: "fixture", content: "stored on request" });
    expect(registration.get(target)).toBe(file);
  } finally { global.close(); }
  expect(existsSync(file)).toBe(true);
  const db = openDbAt(file, "project"); dbs.push(db);
  expect(db.prepare("SELECT chunk FROM content WHERE source='fixture'").pluck().all()).toEqual(["stored on request"]);
});

// Break H5/H5b: session_start uses an earlier call's project instead of a fresh binding.
it("restores from the bound DB on session_start after a non-explicit call", async () => {
  const cwd = root(), bound = join(cwd, "bound"); mkdirSync(bound);
  const f = setup(cwd); await f.emit("session_start"); await f.execute({ action: "recall" });
  const global = openGlobal();
  try { bindSession(global, f.session.getSessionId(), bound); } finally { global.close(); }
  const db = openDbAt(join(bound, ".spider", "project.db"), "project"); dbs.push(db);
  const store = new RunStore(db), { id } = store.create({ sessionId: f.session.getSessionId(), agent: "worker", name: "bound-run" });
  recordRunUsage(db, id, { provider: "fixture", model: "actual", usage }); store.finish(id, { status: "done" });
  await f.emit("session_start", { reason: "reload" });
  expect(entries(f.session)).toEqual([expect.objectContaining({ kind: "subagent", usage, note: `bound-run (${id})` })]);
  await f.emit("session_start", { reason: "reload" });
  expect(entries(f.session)).toHaveLength(1);
  expect(db.prepare("SELECT run_id FROM run_events WHERE type='spider_usage_reported'").all()).toEqual([{ run_id: id }]);
});

// Break: a warmed project bypasses fresh resolution and recreates a removed session cwd.
it("rejects an explicit-cwd run after the warmed session cwd is deleted", async () => {
  const cwd = root(), gone = join(cwd, "gone"), target = join(cwd, "target"); mkdirSync(gone); mkdirSync(target);
  controlConfig("set", gone, "organism.enabled", false);
  const f = setup(gone); await f.emit("session_start"); await f.execute({ action: "recall" });
  rmSync(gone, { recursive: true, force: true });
  // No real process can escape teardown even on the buggy dispatch path.
  fixtureSpawner.mockImplementationOnce(() => ({ wait: async () => ({ exitCode: 0, result: "fixture" }), kill() {}, detach() {} }));
  await expect(f.execute({ action: "run", cwd: target, agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" }))
    .rejects.toThrow(`cannot open session run DB (${gone}): ENOENT`);
  expect(existsSync(join(gone, ".spider"))).toBe(false);
});

it("does not recreate the deleted session cwd during an explicit-cwd post-result scan", async () => {
  const cwd = root(), gone = join(cwd, "gone"), target = join(cwd, "target"); mkdirSync(gone); mkdirSync(target);
  controlConfig("set", gone, "organism.enabled", false);
  const f = setup(gone); await f.emit("session_start"); await f.execute({ action: "recall" });
  rmSync(gone, { recursive: true, force: true });
  const result = await f.execute({ action: "recall", cwd: target });
  expect(result.details).toEqual([]);
  expect(existsSync(join(gone, ".spider"))).toBe(false);
});

// Break: the call-local handoff opens a removed project and recreates the action's cwd.
it("does not recreate its session cwd after a non-explicit exec removes it", async () => {
  const cwd = root(), gone = join(cwd, "gone"); mkdirSync(gone);
  controlConfig("set", gone, "organism.enabled", false);
  const f = setup(gone); await f.emit("session_start");
  const result = await f.execute({ action: "exec", language: "shell", code: `rm -rf '${gone}'; echo removed` });
  expect(result.content[0].text).toContain("removed");
  expect(existsSync(gone)).toBe(false);
});

it("does not enter reporting transactions when all terminal runs are already reported", () => {
  const cwd = root(), db = openDbAt(join(cwd, "scan.db"), "project"); dbs.push(db);
  const session = SessionManager.inMemory(cwd), accounting = new UsageAccounting(); accounting.activate({ sessionManager: session });
  const store = new RunStore(db);
  for (let i = 0; i < 5; i++) {
    const row = store.create({ sessionId: session.getSessionId(), agent: "worker" });
    recordRunUsage(db, row.id, { provider: "fixture", model: "actual", usage }); store.finish(row.id, { status: "done", result: "r".repeat(4000) });
  }
  accounting.takeFallback(db, session.getSessionId());
  const transactions = vi.spyOn(db, "transaction");
  expect(accounting.takeFallback(db, session.getSessionId())).toBeUndefined();
  expect(transactions).not.toHaveBeenCalled();
});

// M31/M32: run dispatch/adoption must wire the real accounting callback, not just Runner unit tests.
it.each([false, true])("reports child usage through spider run after exit (reload=%s)", async reload => {
  const cwd = root(), f = setup(cwd); await f.emit("session_start");
  let finish!: (v: { exitCode: number; result: string }) => void, gate!: ReturnType<typeof createEventGate>;
  const exit = new Promise<{ exitCode: number; result: string }>(resolve => { finish = resolve; });
  fixtureSpawner.mockImplementationOnce((...args: any[]) => {
    const spec = args[0]; gate = createEventGate(spec.onRpcEvent);
    return { wait: () => exit, kill: () => finish({ exitCode: 137, result: "fixture killed" }), detach() {}, bindEvents: gate.bind, unbindEvents: gate.unbind };
  });
  const result = await f.execute({ action: "run", agent: "worker", model: "fixture/requested", task: "fixture", context: "fresh" });
  const row = result.details.run;
  expect(row.status).toBe("running");
  const message = { type: "message_end", message: { role: "assistant", provider: "fixture", model: "requested", responseModel: "actual", usage } };
  gate.report(message);
  if (reload) {
    await f.stop("reload"); gate.report(message);
    const next = setup(cwd, false, undefined, f.session); await next.emit("session_start", { reason: "reload" });
  }
  finish({ exitCode: 0, result: "fixture report" }); await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.session)).toEqual([expect.objectContaining({ kind: "subagent", provider: "fixture", model: "actual", note: expect.stringContaining(row.id), usage: expect.objectContaining({ totalTokens: reload ? 40 : 20 }) })]);
});
