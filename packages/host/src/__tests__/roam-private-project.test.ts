import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, renameSync, symlinkSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { createServer, type Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindSession, openDbAt, openGlobal, openGlobalReadOnly, openProject, openProjectByPath, openProjectReadOnly, openRepo, openRepoReadOnly, paths, privateStateAnchor, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { StoreProofError } from "@spider/db-core/roam/store-links";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { addMemory, drainEmbedQueue, enqueueEmbed } from "@spider/memory";
import { embeddingDiagnostic } from "../../../memory/src/embeddings/drain-state";
import { SkillStore, skillAction } from "@spider/organism";
import { PolyglotExecutor } from "../../../context/src/executor";
import { runExec } from "../../../context/src/actions/exec";
import { runFetch } from "../../../context/src/actions/index-fetch";
import { fetchAndConvert } from "../../../context/src/fetch";
import { registerLinkedFolder, worktreeKey, repoKey } from "../../../db-core/src/__tests__/fixtures/store-links";
import { makeConfigReloader } from "../config-reload";
import { mountAgentsUI } from "../agents/mount";
import { registerUsage } from "../usage/mount";
import { UsageRuntime } from "../usage/runtime";
import { controlConfig, controlDoctor } from "../control";
import { controlMigrate } from "../control/migrate-cmd";
import { sessionTranscriptRoot } from "../herdr/run-transcript";
import { getEmbeddingRuntimeErrors, HostEmbeddingRuntime } from "../embedding-runtime";
import { buildActionCtx } from "../extension";
import { createMemoryReviewDbs, openApprovalSnapshot } from "../herdr/memory-review";
import { readInjectionSnapshot } from "../injection-snapshot";
import { registerHooks } from "../hooks";
import { HostOrganismRuntime } from "../organism-runtime";
import { discoverUsageSources } from "../usage/discovery";
import { makeRunHandler, RunStore, teardownCoordinators, type ChildSpawnSpec } from "@spider/subagents";
import { openSessionHistoryDb, openSessionRunDb } from "../session-run-db";
import * as sessionRunDb from "../session-run-db";

const sessionId = "linked";
const staleRepoMemory = "Only the obsolete binding knows this";
const privateMemory = "Only the linked store knows this";
let root: string, launchFolder: string, outside: string;
let project: ReturnType<typeof resolveProject>;
const cleanupTasks: Array<() => Promise<void>> = [];
const receiptWatchers = new Set<FSWatcher>();
const EMBEDDING_INTERVAL_MS = 100;

beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", paths.globalRoot);
  root = realpathSync(mkdtempSync(join(paths.globalRoot, "private-pi-")));
  launchFolder = join(root, "arrival"); outside = join(root, "other");
  mkdirSync(launchFolder); mkdirSync(outside);
  const stale = join(root, "stale"); mkdirSync(stale);
  setGlobalDbPathForTests(join(root, "spider.db"));
  const catalog = openGlobal();
  const { worktree } = registerLinkedFolder(catalog, launchFolder);
  const staleRepo = openRepo(resolveProject(stale));
  try { addMemory(staleRepo, "repo", { category: "insight", content: staleRepoMemory }); }
  finally { staleRepo.close(); }
  catalog.prepare("INSERT INTO session_bindings VALUES (?, ?, ?)").run(sessionId, stale, 1);
  writeLocal(catalog, "relocate-managed", sessionId, {
    version: 1, sessionId, machineId: worktree.machineId, historyMachine: worktree.machineId,
    cwd: launchFolder, file: join(root, "session.jsonl"), logicalPath: ["src", "arrival"],
    stores: [worktreeKey, repoKey], nativeOrigin: null,
  });
  project = resolveProject(launchFolder, { sessionId, explicitCwd: false });
  const repo = openRepo(project);
  try { addMemory(repo, "repo", { category: "insight", content: privateMemory }); }
  finally { repo.close(); }
  catalog.close();
});

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers();
  const results = await Promise.allSettled(cleanupTasks.splice(0).map(cleanup => cleanup()));
  for (const watcher of receiptWatchers) watcher.close();
  receiptWatchers.clear();
  setGlobalDbPathForTests(null);
  rmSync(root, { force: true, recursive: true });
  for (const result of results) if (result.status === "rejected") throw result.reason;
});

function waitForReceipt(receipt: string): Promise<void> {
  return new Promise((resolveReceipt, rejectReceipt) => {
    const check = () => {
      if (!existsSync(receipt)) return;
      watcher.close(); receiptWatchers.delete(watcher); resolveReceipt();
    };
    const watcher = watch(dirname(receipt), check);
    receiptWatchers.add(watcher);
    watcher.on("error", error => { watcher.close(); receiptWatchers.delete(watcher); rejectReceipt(error); });
    check();
  });
}

async function backgroundGate() {
  const abort = new AbortController(), sockets = new Set<Socket>();
  let receipt: string | undefined, released = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    if (released) socket.end();
  });
  const release = () => { released = true; for (const socket of sockets) socket.end(); };
  cleanupTasks.push(async () => {
    abort.abort();
    release();
    if (receipt) await waitForReceipt(receipt);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolveClose, rejectClose) => server.close(error => error ? rejectClose(error) : resolveClose()));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => { server.off("error", rejectListen); resolveListen(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener address");
  const code = `const socket = require('node:net').connect(${address.port}, '127.0.0.1', () => console.log(process.cwd()));
    socket.on('error', error => { console.error(error); process.exitCode = 1; });`;
  return { code, signal: abort.signal, async finish(path: string) {
    receipt = path;
    release();
    await waitForReceipt(path);
  } };
}

function hooksAt(cwd: string) {
  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  registerHooks({ on: (name, fn) => { hooks.set(name, fn); } });
  const ctx = { cwd, sessionManager: { getSessionId: () => sessionId } };
  return {
    start: () => hooks.get("session_start")!({ reason: "resume" }, ctx),
    discover: () => hooks.get("resources_discover")!({}, { ...ctx, isProjectTrusted: () => true }) as { skillPaths: string[] },
    prompt() {
      const systemPromptOptions = { sections: {} as Record<string, string>, forceSystemPrompt: "fixture" };
      hooks.get("before_agent_start")!({ systemPromptOptions }, ctx);
      return systemPromptOptions.forceSystemPrompt;
    },
  };
}

it("anchors private state at the canonical catalog directory", () => {
  expect(privateStateAnchor(project)).toBe(root);
});

it("runs session producers without writing into the arrival directory", async () => {
  const hooks = hooksAt(launchFolder);
  await hooks.start();
  controlConfig("set", launchFolder, "organism.enabled", false);
  expect(JSON.parse(readFileSync(join(project.stateRoot, "config.json"), "utf8"))["organism.enabled"]).toBe(false);
  const executor = new PolyglotExecutor({ projectRoot: launchFolder, ownerSessionId: sessionId });
  const gate = await backgroundGate();
  const exec = await executor.execute({ language: "javascript", background: true, timeout: 25, code: gate.code, signal: gate.signal });
  expect(exec.backgrounded).toBe(true);
  const job = exec.backgroundJob;
  expect(job).toBeDefined();
  await gate.finish(job!.receipt);
  expect(job!.dir).toContain(join(project.stateRoot, "agent-tmp", "bg"));
  expect(JSON.parse(readFileSync(job!.manifest, "utf8")).cwd).toBe(launchFolder);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("fixture text")));
  const url = `https://example.test/${encodeURIComponent(root)}`;
  expect(await fetchAndConvert(url, undefined, { cwd: launchFolder })).toMatchObject({ cached: false, markdown: "fixture text" });
  expect(await fetchAndConvert(url, undefined, { cwd: launchFolder })).toMatchObject({ cached: true, markdown: "fixture text" });
  const organism = new HostOrganismRuntime(async () => null);
  try {
    const actions = organism.resolve({ cwd: launchFolder, sessionId });
    expect.soft(actions.db.raw.name).toBe(project.repoDbPath);
    await actions.worker.runCurate(Date.now(), { force: true, consolidate: false });
    expect(actions.db.prepare("SELECT last_run_at FROM curator_state WHERE scope='project'").pluck().get()).toBeGreaterThan(0);
    await actions.worker.runDrain(sessionId, "shutdown");
  } catch (error) { expect.soft(error).toBeUndefined(); }
  finally { organism.dispose(); }
  await drainLinkedEmbedding();
  const prompt = hooks.prompt();
  expect.soft(prompt).toContain(join(project.stateRoot, "agent-tmp"));
  expect.soft(prompt).not.toContain(staleRepoMemory);
  expect.soft(readdirSync(launchFolder)).toEqual([]);
  const seed = join(root, "empty-repo");
  execFileSync("git", ["init", "--bare", "-q", seed]);
  execFileSync("git", ["clone", "-q", seed, "."], { cwd: launchFolder });
  const fresh = hooksAt(launchFolder);
  await fresh.start();
  expect.soft(fresh.prompt()).toContain(privateMemory);
  const run = openSessionRunDb(launchFolder, sessionId);
  try { expect(run.db.raw.name).toBe(project.dbPath); }
  finally { run.db.close(); }
  let history: ReturnType<typeof openSessionHistoryDb> | undefined;
  try {
    history = openSessionHistoryDb(outside, sessionId);
    expect(history.dbPath).toBe(project.dbPath);
    expect(history.db.raw.readonly).toBe(true);
    expect(history.db.prepare("SELECT reason FROM sessions WHERE id=?").pluck().get(sessionId)).toBe("resume");
  } finally { history?.db.close(); }
  expect(readdirSync(launchFolder)).toEqual([".git"]);
}, 10000);

it("first prompt follows placement rather than a binding or the cwd's native repo", () => {
  const decoy = openRepo(resolveProject(outside));
  try { addMemory(decoy, "repo", { category: "insight", content: "Native cwd decoy" }); }
  finally { decoy.close(); }
  const prompt = hooksAt(outside).prompt();
  expect(prompt).not.toContain(staleRepoMemory);
  expect(prompt).not.toContain("Native cwd decoy");
  expect(prompt).toContain(privateMemory);
  const snapshot = readInjectionSnapshot(outside, sessionId);
  expect(snapshot.text).toContain(privateMemory);
  expect(snapshot.errors).toEqual({});
});

it("tool dispatch routes an explicit cwd independently of the session placement", () => {
  const check = (args: { action: "todo"; cwd?: string }, expected: string) => {
    const context = buildActionCtx({} as never, args, sessionId, launchFolder);
    try { expect(context.repoDb.raw.name).toBe(expected); }
    finally { for (const db of [context.repoDb, context.db, context.globalDb]) db.close(); }
  };
  check({ action: "todo", cwd: outside }, join(outside, ".spider", "repo.db"));
  check({ action: "todo" }, project.repoDbPath);
});

it("opens a registered linked repo for memory decisions", () => {
  const review = createMemoryReviewDbs();
  let read: Db | null = null, write: Db | null = null;
  try {
    read = review.readRepo("fixture-repo");
    write = review.writeRepo("fixture-repo");
    const snapshot = openApprovalSnapshot({ cwd: outside, sessionId });
    try { expect(snapshot.repo?.db.raw.name).toBe(project.repoDbPath); }
    finally { snapshot.repo?.db.close(); snapshot.global.close(); }
    expect(read?.raw.name).toBe(project.repoDbPath);
    expect(write?.raw.name).toBe(project.repoDbPath);
  } finally { read?.close(); write?.close(); }
});

async function drainLinkedEmbedding() {
  vi.useFakeTimers();
  const runtime = new HostEmbeddingRuntime(() => ({ cwd: launchFolder, sessionManager: { getSessionId: () => sessionId } }),
    async () => ({ model: "fixture", dim: 384, embed: async texts => texts.map(() => new Float32Array(384).fill(1)) }), { intervalMs: 100 });
  const repo = openRepo(project);
  try {
    const memory = addMemory(repo, "repo", { category: "insight", content: "needs embedding" });
    enqueueEmbed(repo, "memory", memory.uuid, memory.content);
    runtime.start();
    await vi.advanceTimersByTimeAsync(150);
    expect(repo.prepare("SELECT 1 FROM embed_queue WHERE owner_id=?").get(memory.uuid)).toBeUndefined();
  } finally { await runtime.stop(); repo.close(); vi.useRealTimers(); }
}

it("drains a linked repo's embedding work", drainLinkedEmbedding);

async function holdEmbeddingWriteLock(file: string): Promise<() => Promise<void>> {
  const child = spawn(process.execPath, ["-e", `
    const Database = require("better-sqlite3");
    const db = new Database(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("locked\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { db.exec("ROLLBACK"); db.close(); });
  `, file], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
  let released: Promise<void> | undefined;
  const unlock = () => released ??= (async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  })();
  cleanupTasks.push(unlock);
  try {
    await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(([code]) => { throw new Error(`lock holder exited early: ${code}`); }),
    ]);
  } catch (error) { await unlock(); throw error; }
  return unlock;
}

it("applies a requested busy timeout to linked and global snapshot handles", () => {
  const options = { busyTimeoutMs: 250 };
  const handles = [openGlobalReadOnly(options), openProject(project.projectKey, options), openProjectReadOnly(project, options),
    openRepo(project, options), openRepoReadOnly(project, options)];
  try {
    for (const handle of handles) {
      expect(handle).toBeDefined();
      expect(handle!.pragma("busy_timeout")).toBe(250);
    }
  } finally { for (const handle of handles) handle?.close(); }
  const defaultRepo = openRepo(project);
  try { expect(defaultRepo.pragma("busy_timeout")).toBe(30_000); }
  finally { defaultRepo.close(); }
});

// SQLite's transaction controller uses Statement.run for BEGIN IMMEDIATE.
// Count busy failures in transaction statements and direct SQL execution.
function countBusyWaits() {
  const probe = openGlobalReadOnly()!;
  const statement = Object.getPrototypeOf(probe.prepare("SELECT 1")) as Record<"run" | "get" | "all", (...args: unknown[]) => unknown>;
  const database = Object.getPrototypeOf(probe.raw) as { exec: (...args: unknown[]) => unknown };
  probe.close();
  const waits: { file: string; timeoutMs: unknown }[] = [];
  const observe = (original: (...args: unknown[]) => unknown) => function(this: Db["raw"] | ReturnType<Db["prepare"]>, ...args: unknown[]) {
    try { return original.apply(this, args); }
    catch (error) {
      if (String((error as { code?: string }).code).startsWith("SQLITE_BUSY")) {
        const connection = "database" in this ? this.database : this;
        waits.push({ file: connection.name, timeoutMs: connection.pragma("busy_timeout", { simple: true }) });
      }
      throw error;
    }
  };
  const spies = (["run", "get", "all"] as const).map(method => {
    const original = statement[method];
    return vi.spyOn(statement, method).mockImplementation(observe(original));
  });
  const originalExec = database.exec;
  spies.push(vi.spyOn(database, "exec").mockImplementation(observe(originalExec)));
  return { waits, count: () => waits.length, restore: () => { for (const spy of spies) spy.mockRestore(); } };
}

it.each(["repo", "catalog"] as const)("gives up after one capped SQLite wait when the %s is write-locked", async locked => {
  const repo = openRepo(project);
  let owner: string;
  try {
    const memory = addMemory(repo, "repo", { category: "insight", content: `locked ${locked} embedding` });
    owner = memory.uuid;
    enqueueEmbed(repo, "memory", memory.uuid, memory.content);
  } finally { repo.close(); }
  vi.useFakeTimers();
  const beforeErrors = getEmbeddingRuntimeErrors().errors;
  const runtime = new HostEmbeddingRuntime(() => ({ cwd: launchFolder, sessionManager: { getSessionId: () => sessionId } }),
    async () => ({ model: "fixture", dim: 384, embed: async texts => texts.map(() => new Float32Array(384).fill(1)) }), { intervalMs: 100 });
  try {
    runtime.start();
    const lockFile = locked === "repo" ? project.repoDbPath : join(root, "spider.db");
    const unlock = await holdEmbeddingWriteLock(lockFile);
    try {
      const waits = countBusyWaits();
      try {
        await vi.advanceTimersByTimeAsync(150);
        await runtime.pause();
        expect(waits.waits).toEqual([{ file: lockFile, timeoutMs: 250 }]);
      } finally { waits.restore(); }
      expect(getEmbeddingRuntimeErrors().errors).toBe(beforeErrors);
    } finally { await unlock(); }
    runtime.resume();
    await vi.advanceTimersByTimeAsync(150);
    const check = openRepo(project);
    try { expect(check.prepare("SELECT 1 FROM embed_queue WHERE owner_id=?").get(owner)).toBeUndefined(); }
    finally { check.close(); }
  } finally { await runtime.stop(); vi.useRealTimers(); }
}, 10000);

it("gives up after one capped SQLite wait writing a diagnostic when the catalog is locked", async () => {
  vi.useFakeTimers();
  const runtime = new HostEmbeddingRuntime(() => ({ cwd: launchFolder, sessionManager: { getSessionId: () => sessionId } }));
  try {
    runtime.start();
    const lockFile = join(root, "spider.db");
    const unlock = await holdEmbeddingWriteLock(lockFile);
    try {
      const waits = countBusyWaits();
      try {
        embeddingDiagnostic("fixture diagnostic");
        expect(waits.waits).toEqual([{ file: lockFile, timeoutMs: 250 }]);
      } finally { waits.restore(); }
    } finally { await unlock(); }
    let snapshot = openProjectReadOnly(project)!;
    try { expect(snapshot.prepare("SELECT 1 FROM run_events WHERE summary = ?").get("fixture diagnostic")).toBeUndefined(); }
    finally { snapshot.close(); }
    embeddingDiagnostic("diagnostic after unlock");
    snapshot = openProjectReadOnly(project)!;
    try { expect(snapshot.prepare("SELECT 1 FROM run_events WHERE summary = ?").get("diagnostic after unlock")).toBeDefined(); }
    finally { snapshot.close(); }
  } finally { await runtime.stop(); vi.useRealTimers(); }
}, 10000);

it.each(["repo", "catalog"] as const)("stops a linked embedding tick after a busy %s with work in both stores", async locked => {
  const repo = openRepo(project), worktree = openProject(project.projectKey);
  try {
    const memory = addMemory(repo, "repo", { category: "insight", content: `busy ${locked}` });
    enqueueEmbed(repo, "memory", memory.uuid, memory.content);
    enqueueEmbed(worktree, "run", "fixture", "worktree fixture");
  } finally { repo.close(); worktree.close(); }
  vi.useFakeTimers();
  const runtime = new HostEmbeddingRuntime(() => ({ cwd: launchFolder, sessionManager: { getSessionId: () => sessionId } }),
    async () => ({ model: "fixture", dim: 384, embed: async texts => texts.map(() => new Float32Array(384).fill(1)) }), { intervalMs: EMBEDDING_INTERVAL_MS });
  try {
    runtime.start();
    const unlock = await holdEmbeddingWriteLock(locked === "repo" ? project.repoDbPath : join(root, "spider.db"));
    let unlockWorktree: (() => Promise<void>) | undefined;
    try {
      if (locked === "repo") unlockWorktree = await holdEmbeddingWriteLock(project.dbPath);
      const waits = countBusyWaits();
      let finishTick!: () => void;
      const tickFinished = new Promise<void>(resolve => { finishTick = resolve; });
      const originalTimeout = setTimeout;
      // Let the tick's zero-delay cooperative yield finish without starting a
      // second periodic tick. The busy waits themselves remain real SQLite calls.
      const yields = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const timer = originalTimeout(fn, delay, ...args);
        if (delay === 0) { clearTimeout(timer); void Promise.resolve().then(() => fn(...args)); }
        if (delay === EMBEDDING_INTERVAL_MS) finishTick();
        return timer;
      }) as typeof setTimeout);
      try {
        await vi.advanceTimersByTimeAsync(EMBEDDING_INTERVAL_MS);
        await tickFinished;
        await runtime.pause();
        expect(waits.count()).toBe(1);
      } finally { yields.mockRestore(); waits.restore(); }
      if (locked === "repo") {
        const snapshot = openProjectReadOnly(project)!;
        try { expect(snapshot.prepare("SELECT tries FROM embed_queue WHERE owner_id='fixture'").get()).toEqual({ tries: 0 }); }
        finally { snapshot.close(); }
      }
    } finally { await unlockWorktree?.(); await unlock(); }
  } finally {
    await runtime.stop();
    // afterEach restores the timer spy before uninstalling the fake clock.
  }
}, 10000);

it("stops a linked tick when best-effort index creation is busy", async () => {
  const repo = openRepo(project);
  try {
    const memory = addMemory(repo, "repo", { category: "insight", content: "index busy" });
    enqueueEmbed(repo, "memory", memory.uuid, memory.content);
    repo.exec("DROP INDEX idx_vector_map_owner");
  } finally { repo.close(); }
  vi.useFakeTimers();
  const runtime = new HostEmbeddingRuntime(() => ({ cwd: launchFolder, sessionManager: { getSessionId: () => sessionId } }),
    async () => ({ model: "fixture", dim: 384, embed: async texts => texts.map(() => new Float32Array(384).fill(1)) }), { intervalMs: 100 });
  try {
    runtime.start();
    const unlock = await holdEmbeddingWriteLock(project.repoDbPath);
    try {
      const waits = countBusyWaits();
      try {
        await vi.advanceTimersByTimeAsync(150);
        await runtime.pause();
        expect(waits.count()).toBe(1);
      } finally { waits.restore(); }
    } finally { await unlock(); }
  } finally { await runtime.stop(); vi.useRealTimers(); }
}, 10000);

it("keeps index creation best-effort for ordinary bounded store opens", async () => {
  const repo = openRepo(project);
  try { repo.exec("DROP INDEX idx_vector_map_owner"); } finally { repo.close(); }
  const unlock = await holdEmbeddingWriteLock(project.repoDbPath);
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const opened = openRepo(project, { busyTimeoutMs: 250 });
    opened.close();
    expect(diagnostic).toHaveBeenCalledWith("Could not create embedding owner indexes: SqliteError: database is locked");
  } finally { diagnostic.mockRestore(); await unlock(); }
  const reopened = openRepo(project, { busyTimeoutMs: 250 });
  try { expect(reopened.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_vector_map_owner'").get()).toBeDefined(); }
  finally { reopened.close(); }
}, 10000);

it.each([false, true])("drain reports busy only when requested: %s", async throwOnBusy => {
  const repo = openRepo(project);
  try {
    const memory = addMemory(repo, "repo", { category: "insight", content: "busy drain" });
    enqueueEmbed(repo, "memory", memory.uuid, memory.content);
    const unlock = await holdEmbeddingWriteLock(project.repoDbPath);
    try {
      const drain = drainEmbedQueue(repo, null, 8, throwOnBusy ? { throwOnBusy: true } : undefined);
      if (throwOnBusy) await expect(drain).rejects.toMatchObject({ code: "SQLITE_BUSY" });
      else await expect(drain).resolves.toBe(0);
    } finally { await unlock(); }
  } finally { repo.close(); }
}, 10000);

it("refuses a legacy migration on private stores even after cloning", () => {
  execFileSync("git", ["init", "-q"], { cwd: launchFolder });
  const decoy = openProjectByPath(outside); decoy.close();
  expect(controlMigrate({ cwd: launchFolder, apply: true })).toMatchObject({ applied: false, message: expect.stringMatching(/private/i) });
  expect(readdirSync(launchFolder)).toEqual([".git"]);
});


it("uses the child's cwd for tools and memory, even with parent bookkeeping", () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  vi.stubEnv("PI_SPIDER_DB_PATH", project.dbPath);
  expect(sessionRunDb.resolveSessionRunProject(outside, sessionId).dbPath).toBe(join(outside, ".spider", "project.db"));
  const childRepo = openRepo(resolveProject(outside));
  try { addMemory(childRepo, "repo", { category: "insight", content: "Child's own fact" }); }
  finally { childRepo.close(); }
  const ctx = buildActionCtx({} as never, { action: "todo" }, sessionId, outside);
  try {
    expect.soft(ctx.db.raw.name).toBe(join(outside, ".spider", "project.db"));
    expect.soft(ctx.repoDb.raw.name).toBe(join(outside, ".spider", "repo.db"));
  } finally { for (const db of [ctx.repoDb, ctx.db, ctx.globalDb]) db.close(); }
  expect(hooksAt(outside).prompt()).toContain("Child's own fact");
  expect(hooksAt(outside).prompt()).not.toContain(privateMemory);
});

it("discovers skills approved in a native Git subfolder", async () => {
  const repo = join(root, "native-repo");
  const sub = join(repo, "sub");
  mkdirSync(sub, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  // Pi only consults the session decision when it finds Pi-owned resources.
  // Pin the fallback policy too, without reading the user's agent settings.
  const agentDir = join(root, "pi-agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const organism = new HostOrganismRuntime(async () => null);
  try {
    const actions = organism.resolve({ cwd: sub, sessionId: "native-skill-session" });
    const skills = new SkillStore(actions.db);
    skills.stageCandidate({ name: "subfolder-skill", body: "A skill for this session" });
    const approved = await skillAction(actions, { op: "approve", name: "subfolder-skill" });
    expect(approved.details).toMatchObject({ ok: true });
    const skillDir = join(sub, ".spider", "skills", "subfolder-skill");
    expect(skills.get("subfolder-skill")?.path).toBe(join(skillDir, "SKILL.md"));
    expect(existsSync(join(skillDir, "SKILL.md"))).toBe(true);
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    registerHooks({ on: (name, fn) => { hooks.set(name, fn); } });
    const discovered = hooks.get("resources_discover")!({}, {
      cwd: sub, sessionManager: { getSessionId: () => "native-skill-session" }, isProjectTrusted: () => true,
    }) as { skillPaths: string[] };
    expect(discovered.skillPaths).toContain(join(sub, ".spider", "skills"));
    const reference = join(root, "default-mode");
    mkdirSync(reference);
    expect(statSync(skillDir).mode & 0o777).toBe(statSync(reference).mode & 0o777);
  } finally { organism.dispose(); }
});

it("archives native skills under the process cwd as before", async () => {
  const repo = join(root, "native-archive-repo");
  const runner = join(root, "native-archive-runner");
  mkdirSync(repo); mkdirSync(runner);
  const organism = new HostOrganismRuntime(async () => null);
  const previous = process.cwd();
  try {
    const actions = organism.resolve({ cwd: repo, sessionId: "native-archive-session" });
    const skills = new SkillStore(actions.db);
    skills.stageCandidate({ name: "archive-skill", body: "An old skill" });
    expect((await skillAction(actions, { op: "approve", name: "archive-skill" })).details).toMatchObject({ ok: true });
    process.chdir(runner);
    await actions.worker.runCurate(Date.now() + 400 * 86_400_000, { force: true, consolidate: false });
    expect(existsSync(join(runner, ".spider", "skills", ".archive", "SKILL.md"))).toBe(true);
    const reference = join(root, "archive-default-mode");
    mkdirSync(reference);
    expect(statSync(join(runner, ".spider", "skills", ".archive")).mode & 0o777).toBe(statSync(reference).mode & 0o777);
  } finally { process.chdir(previous); organism.dispose(); }
});

it("retains the native archived state when an archive move fails", async () => {
  const repo = join(root, "native-collision-repo");
  const runner = join(root, "native-collision-runner");
  mkdirSync(repo); mkdirSync(runner);
  const destination = join(runner, ".spider", "skills", ".archive", "SKILL.md");
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(destination, "occupied"), "existing");
  const misplaced = join(repo, ".spider", "skills", ".archive", "SKILL.md");
  mkdirSync(misplaced, { recursive: true });
  writeFileSync(join(misplaced, "occupied"), "existing");
  const organism = new HostOrganismRuntime(async () => null);
  const previous = process.cwd();
  try {
    const actions = organism.resolve({ cwd: repo, sessionId: "native-collision-session" });
    const skills = new SkillStore(actions.db);
    skills.stageCandidate({ name: "archive-collision", body: "An old skill" });
    expect((await skillAction(actions, { op: "approve", name: "archive-collision" })).details).toMatchObject({ ok: true });
    process.chdir(runner);
    await expect(actions.worker.runCurate(Date.now() + 400 * 86_400_000, { force: true, consolidate: false })).rejects.toThrow();
    expect(skills.get("archive-collision")?.state).toBe("archived");
  } finally { process.chdir(previous); organism.dispose(); }
});

it("puts managed skill files and their archive in resolved state", async () => {
  const organism = new HostOrganismRuntime(async () => null);
  try {
    const actions = organism.resolve({ cwd: launchFolder, sessionId });
    const skills = new SkillStore(actions.db);
    skills.stageCandidate({ name: "fixture-skill", body: "A fixture skill" });
    const approved = await skillAction(actions, { op: "approve", name: "fixture-skill" });
    expect(approved.details).toMatchObject({ ok: true });
    const file = join(project.stateRoot, "skills", "fixture-skill", "SKILL.md");
    expect.soft(skills.get("fixture-skill")?.path).toBe(file);
    const future = Date.now() + 400 * 86_400_000;
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(outside);
    try { await actions.worker.runCurate(future, { force: true, consolidate: false }); }
    finally { cwd.mockRestore(); }
    expect.soft(existsSync(join(project.stateRoot, "skills", ".archive", "SKILL.md"))).toBe(true);
    expect(readdirSync(launchFolder)).toEqual([]);
  } finally { organism.dispose(); }
});

it("names the private temporary directory when exec output is truncated", async () => {
  const partials: string[] = [];
  const result = await runExec({ language: "javascript", code: "process.stdout.write('x'.repeat(12000))" },
    { cwd: outside, project, onPartial: text => partials.push(text) });
  const expected = join(project.stateRoot, "agent-tmp");
  expect(result.text.includes(expected)).toBe(true);
  expect(partials.some(text => text.includes(expected))).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(10_000);
});

it("keeps config and exec bookkeeping in the placement but executes in the actual cwd", async () => {
  controlConfig("set", launchFolder, "ui.footer", false);
  const apply = vi.fn();
  const ctx = buildActionCtx({} as never, { action: "exec" }, sessionId, outside);
  try {
    // The placement is distinct from the caller's actual cwd.
    makeConfigReloader(ctx.project, apply).reload();
    expect.soft(apply).toHaveBeenCalledWith(expect.objectContaining({ "ui.footer": false }));
    const gate = await backgroundGate();
    const result = await runExec({ language: "javascript", code: gate.code, background: true, timeout: 25 }, { ...ctx, signal: gate.signal });
    const job = result.details.backgroundJob;
    expect(job).toBeDefined();
    await gate.finish(job!.receipt);
    expect(job!.dir).toContain(join(project.stateRoot, "agent-tmp", "bg"));
    expect(readFileSync(job!.logs.stdout, "utf8").trim()).toBe(outside);
    expect(readdirSync(outside)).toEqual([]);
  } finally { for (const db of [ctx.repoDb, ctx.db, ctx.globalDb]) db.close(); }
});

it("reuses a placement's fetch cache from a different cwd", async () => {
  const transport = vi.fn(async () => new Response("fixture text"));
  vi.stubGlobal("fetch", transport);
  const url = `https://example.test/${encodeURIComponent(root)}`;
  await fetchAndConvert(url, undefined, { cwd: launchFolder });
  const ctx = buildActionCtx({} as never, { action: "fetch" }, sessionId, outside);
  try {
    await runFetch({ url }, ctx);
    expect(transport).toHaveBeenCalledOnce();
  } finally { for (const db of [ctx.repoDb, ctx.db, ctx.globalDb]) db.close(); }
});

it("discovers a linked run transcript through the private state directory", async () => {
  const projectDb = openSessionRunDb(launchFolder, sessionId).db;
  const run = new RunStore(projectDb).create({ sessionId, agent: "worker" });
  projectDb.close();
  const file = join(project.stateRoot, "agent-tmp", "subagent-sessions", run.id, `${run.id}.jsonl`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "session", id: run.id, cwd: launchFolder }) + "\n");
  const sessionsDir = join(root, "sessions"); mkdirSync(sessionsDir);
  const result = await discoverUsageSources({ registryDb: join(root, "spider.db"), sessionsDir,
    ledgerFile: join(root, "ledger.db"), authPath: join(root, "auth.json"), leaseDir: join(root, "leases") });
  expect(result.sources.map(source => source.path)).toContain(file);
});


it("keeps frozen memory after a transient resolution error only for the same session key", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerHooks({ on: (name, fn) => { handlers.set(name, fn); } });
  const prompt = (id: string) => {
    const systemPromptOptions = { sections: {} as Record<string, string>, forceSystemPrompt: "fixture" };
    handlers.get("before_agent_start")!({ systemPromptOptions }, {
      cwd: launchFolder, sessionManager: { getSessionId: () => id },
    });
    return systemPromptOptions.forceSystemPrompt;
  };
  const initial = prompt(sessionId);
  expect(initial).toContain(privateMemory);
  const failure = vi.spyOn(sessionRunDb, "resolveSessionRunProject").mockImplementation(() => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  });
  try {
    expect(prompt(sessionId)).toContain(privateMemory);
    expect(prompt("different-session")).not.toContain(privateMemory);
  } finally { failure.mockRestore(); }
});

it("reports a missing private store without reading the stale binding", () => {
  const hooks = hooksAt(launchFolder);
  expect(hooks.prompt()).toContain(privateMemory);
  rmSync(project.repoDbPath);
  const prompt = hooks.prompt();
  expect(prompt).not.toContain(privateMemory);
  expect(prompt).not.toContain(staleRepoMemory);
  const transient = vi.spyOn(sessionRunDb, "resolveSessionRunProject").mockImplementation(() => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  });
  try { expect(hooks.prompt()).not.toContain(privateMemory); }
  finally { transient.mockRestore(); }
  expect(() => openSessionHistoryDb(launchFolder, sessionId)).toThrow(/store/i);
  expect(readdirSync(launchFolder)).toEqual([]);
});

it("inspecting an unused cwd does not register it or create its database", () => {
  const catalog = openGlobal();
  const registrations = catalog.prepare("SELECT * FROM projects").all();
  const context = buildActionCtx({} as never, { action: "control", command: "doctor", cwd: outside }, sessionId, launchFolder,
    undefined, undefined, undefined, undefined, true);
  try {
    expect(context.repoDb).toBeUndefined();
    expect(context.db).toBeUndefined();
    expect(readdirSync(outside)).toEqual([]);
    expect(catalog.prepare("SELECT * FROM projects").all()).toEqual(registrations);
  } finally { context.repoDb?.close(); context.db?.close(); context.globalDb?.close(); catalog.close(); }
});

it("enforces exec settings from the native cwd instead of a binding", () => {
  const cwd = join(root, "native-exec-cwd"), bound = join(root, "native-exec-bound");
  mkdirSync(cwd); mkdirSync(bound);
  controlConfig("set", cwd, "exec.enforce", false);
  controlConfig("set", bound, "exec.enforce", true);
  const catalog = openGlobal();
  bindSession(catalog, "native-exec-session", bound);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerHooks({ on: (name, fn) => { handlers.set(name, fn); } });
  const check = () => handlers.get("tool_call")!({ toolName: "bash", cwd, input: { command: "echo ok" } },
    { cwd, sessionManager: { getSessionId: () => "native-exec-session" } });
  expect(check()).toBeUndefined();
  controlConfig("set", cwd, "exec.enforce", true);
  controlConfig("set", bound, "exec.enforce", false);
  expect(check()).toMatchObject({ block: true });
  bindSession(catalog, "native-exec-session", launchFolder);
  controlConfig("set", cwd, "exec.enforce", false);
  controlConfig("set", project, "exec.enforce", true);
  expect(check()).toBeUndefined();
  controlConfig("set", project, "exec.enforce", false);
  controlConfig("set", outside, "exec.enforce", true);
  expect(handlers.get("tool_call")!({ toolName: "bash", cwd: outside, input: { command: "echo ok" } },
    { cwd: outside, sessionManager: { getSessionId: () => sessionId } })).toBeUndefined();
});

it.skipIf(process.platform === "win32")("does not read the bound native project's config during usage startup", async () => {
  const cwd = join(root, "native-usage-cwd"), bound = join(root, "native-usage-bound");
  mkdirSync(cwd); mkdirSync(bound);
  mkdirSync(join(bound, ".spider"));
  const fifo = join(bound, ".spider", "config.json");
  execFileSync("mkfifo", [fifo]);
  bindSession(openGlobal(), "native-usage-session", bound);
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const pi = { on: (name: string, fn: (...args: any[]) => unknown) => { handlers.set(name, fn); return () => {}; } };
  const ctx = { cwd, mode: "print", hasUI: false, ui: { notify: vi.fn() },
    sessionManager: { getSessionId: () => "native-usage-session" } };
  vi.spyOn(UsageRuntime.prototype, "start").mockImplementation(() => {});
  const writer = spawn(process.execPath, ["-e", 'require("fs").writeFileSync(process.argv[1], "{}")', fifo], { stdio: "ignore" });
  const writerClosed = once(writer, "close");
  void writerClosed.catch(() => {});
  let reader: number | undefined;
  cleanupTasks.push(async () => {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill();
    await writerClosed;
    if (reader !== undefined) { closeSync(reader); reader = undefined; }
  });
  registerUsage(pi as never, "file:///fixture-worker.js");
  try {
    await handlers.get("session_start")!({}, ctx);
    // Nonblocking open also returns if startup already consumed the FIFO.
    reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const [exitCode] = await writerClosed;
    expect(exitCode).toBe(0);
    expect(readFileSync(reader, "utf8")).toBe("{}");
  } finally {
    await handlers.get("session_shutdown")!({}, ctx);
    if (reader !== undefined) { closeSync(reader); reader = undefined; }
  }
}, 10000);

it("uses native cwd for unrecorded child transcripts despite a binding", () => {
  const cwd = join(root, "native-transcript-cwd"), bound = join(root, "native-transcript-bound");
  mkdirSync(cwd); mkdirSync(bound);
  const catalog = openGlobal();
  bindSession(catalog, "native-transcript-session", bound);
  expect(sessionTranscriptRoot({ cwd, sessionId: "native-transcript-session" })).toBe(join(cwd, ".spider", "scratch"));
  bindSession(catalog, "native-transcript-session", launchFolder);
  expect(sessionTranscriptRoot({ cwd, sessionId: "native-transcript-session" })).toBe(join(cwd, ".spider", "scratch"));
});

it("uses native cwd config for an agents footer bound to another project", () => {
  const cwd = join(root, "native-ui-cwd"), bound = join(root, "native-ui-bound");
  mkdirSync(cwd); mkdirSync(bound);
  controlConfig("set", cwd, "ui.footer", false);
  controlConfig("set", bound, "ui.footer", true);
  const boundProject = resolveProject(bound, { mode: "read-only" });
  const db = openDbAt(join(root, "native-ui.db"), "worktree");
  db.prepare("INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at) VALUES ('native-ui', 'ui-session', 'worker', 'running', 1, 0, 0)").run();
  const ui = () => {
    const widgets = new Map<string, unknown>();
    return { widgets, setWidget: (key: string, value: unknown) => value === undefined ? widgets.delete(key) : widgets.set(key, value),
      custom: vi.fn(), requestRender: vi.fn(), notify: vi.fn(),
      theme: { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text } };
  };
  const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn() };
  try {
    for (const project of [boundProject, { ...boundProject, storage: "private" as const }]) {
      const target = ui();
      const dispose = mountAgentsUI(pi, { ui: target }, { db, sessionId: "ui-session", cwd, project });
      try { expect(target.widgets.has("spider-agents")).toBe(false); }
      finally { dispose(); }
    }
  } finally { db.close(); }
});

it("uses placed private config for the agents footer", () => {
  controlConfig("set", outside, "ui.footer", false);
  controlConfig("set", project, "ui.footer", true);
  const db = openSessionRunDb(launchFolder, sessionId).db;
  db.prepare("INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at) VALUES ('private-ui', ?, 'worker', 'running', 1, 0, 0)").run(sessionId);
  const widgets = new Map<string, unknown>();
  const ui = { widgets, setWidget: (key: string, value: unknown) => value === undefined ? widgets.delete(key) : widgets.set(key, value),
    custom: vi.fn(), requestRender: vi.fn(), notify: vi.fn(),
    theme: { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text } };
  const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn() };
  try {
    const dispose = mountAgentsUI(pi, { ui }, { db, sessionId, cwd: outside, project });
    try { expect(widgets.has("spider-agents")).toBe(true); }
    finally { dispose(); }
  } finally { db.close(); }
});

it("finds the parent transcript state even when the owner cwd differs", () => {
  expect(sessionTranscriptRoot({ cwd: outside, sessionId })).toBe(join(project.stateRoot, "agent-tmp"));
});

it("shows the placement's config and DB in doctor without updating registration", () => {
  controlConfig("set", launchFolder, "embeddings.drain", false);
  const catalog = openGlobal();
  try {
    catalog.prepare("UPDATE projects SET last_seen_at=1").run();
    const before = catalog.prepare("SELECT * FROM projects").all();
    const lines = controlDoctor(outside, sessionId).lines.join("\n");
    expect.soft(lines).toContain("embeddings: drain disabled");
    expect.soft(lines).toContain(project.dbPath);
    expect(catalog.prepare("SELECT * FROM projects").all()).toEqual(before);
  } finally { catalog.close(); }
});


it("stores a private parent's child transcript outside the explicit child cwd", async () => {
  const args = { action: "run" as const, cwd: outside, agent: "worker", task: "fixture task" };
  const context = buildActionCtx({} as never, args, sessionId, launchFolder);
  const specs: ChildSpawnSpec[] = [];
  const run = makeRunHandler({ spawner: spec => {
    specs.push(spec);
    return { wait: () => new Promise<never>(() => {}), kill() {}, detach() {} };
  } });
  try {
    expect(existsSync(project.stateRoot)).toBe(false);
    await run(args, context);
    expect(statSync(project.stateRoot).mode & 0o777).toBe(0o700);
    expect(statSync(join(project.stateRoot, "agent-tmp")).mode & 0o777).toBe(0o700);
    expect(specs).toHaveLength(1);
    expect(specs[0].cwd).toBe(outside);
    expect(specs[0].sessionFile).toContain(join(project.stateRoot, "agent-tmp", "subagent-sessions"));
    expect(specs[0].env.PI_SPIDER_DB_PATH).toBe(project.dbPath);
  } finally {
    teardownCoordinators(sessionId);
    for (const db of [context.repoDb, context.db, context.globalDb]) db.close();
  }
});

it("keeps child transcripts in the native cwd when bound to a private project", async () => {
  const nativeSession = "native-private-binding";
  bindSession(openGlobal(), nativeSession, launchFolder);
  const args = { action: "run" as const, agent: "worker", task: "fixture task" };
  const context = buildActionCtx({} as never, args, nativeSession, outside);
  const specs: ChildSpawnSpec[] = [];
  const run = makeRunHandler({ spawner: spec => {
    specs.push(spec);
    return { wait: () => new Promise<never>(() => {}), kill() {}, detach() {} };
  } });
  try {
    await run(args, context);
    const scratch = join(outside, ".spider", "scratch");
    expect(specs).toHaveLength(1);
    expect(specs[0].sessionFile).toContain(join(scratch, "subagent-sessions"));
    expect(sessionTranscriptRoot({ cwd: outside, sessionId: nativeSession })).toBe(scratch);
  } finally {
    teardownCoordinators(nativeSession);
    for (const db of [context.repoDb, context.db, context.globalDb]) db.close();
  }
});

it("protects private transcript storage for an explicit private child target", async () => {
  const nativeSession = "native-explicit-private";
  const args = { action: "run" as const, cwd: launchFolder, agent: "worker", task: "fixture task" };
  const context = buildActionCtx({} as never, args, nativeSession, outside);
  const specs: ChildSpawnSpec[] = [];
  const run = makeRunHandler({ spawner: spec => {
    specs.push(spec);
    return { wait: () => new Promise<never>(() => {}), kill() {}, detach() {} };
  } });
  try {
    await run(args, context);
    expect(specs).toHaveLength(1);
    expect(specs[0].sessionFile).toContain(join(project.stateRoot, "agent-tmp", "subagent-sessions"));
    expect(statSync(join(project.stateRoot, "agent-tmp")).mode & 0o777).toBe(0o700);
  } finally {
    teardownCoordinators(nativeSession);
    for (const db of [context.repoDb, context.db, context.globalDb]) db.close();
  }
});

it("refuses a first child when a private state component is a symlink", async () => {
  const args = { action: "run" as const, cwd: outside, agent: "worker", task: "fixture task" };
  const context = buildActionCtx({} as never, args, sessionId, launchFolder);
  const spawned = vi.fn(() => ({ wait: () => new Promise<never>(() => {}), kill() {}, detach() {} }));
  const before = readdirSync(outside);
  symlinkSync(outside, join(project.stateRoot, ".."), "dir");
  try {
    await expect(makeRunHandler({ spawner: spawned })(args, context)).rejects.toThrow(/owned directory/);
    expect(spawned).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual(before);
  } finally {
    teardownCoordinators(sessionId);
    for (const db of [context.repoDb, context.db, context.globalDb]) db.close();
  }
});

it("re-proves the identity of a worktree file before opening a read-only snapshot", () => {
  const saved = join(root, "original.db");
  renameSync(project.dbPath, saved);
  copyFileSync(saved, project.dbPath);
  expect(() => openProjectReadOnly(project)).toThrow(StoreProofError);
});

it("fails closed when a config cwd below a private folder is missing", () => {
  const missing = join(launchFolder, "not-created-yet");
  expect(() => controlConfig("set", missing, "ui.footer", false)).toThrow();
  expect(existsSync(missing)).toBe(false);
  expect(existsSync(join(project.stateRoot, "config.json"))).toBe(false);
});

it("fails closed when a missing config cwd aliases a private folder", () => {
  const alias = join(root, "private-alias");
  symlinkSync(launchFolder, alias, "dir");
  const missing = join(alias, "not-created-yet");
  expect(() => controlConfig("set", missing, "ui.footer", false)).toThrow();
  expect(existsSync(missing)).toBe(false);
  expect(existsSync(join(project.stateRoot, "config.json"))).toBe(false);
});

it("does not write private config through a redirected state directory", () => {
  const stateParent = join(project.stateRoot, "..");
  symlinkSync(outside, stateParent, "dir");
  expect(() => controlConfig("set", project, "ui.footer", false)).toThrow(/owned directory/);
  expect(readdirSync(outside)).toEqual([]);
});

it("opens new organism handles when a project's database path changes", async () => {
  const cwd = join(root, "native-organism");
  mkdirSync(cwd);
  const native = resolveProject(cwd);
  const runtime = new HostOrganismRuntime(async () => null);
  try {
    const first = runtime.resolve({ cwd, sessionId: "organism-relink", project: native });
    controlConfig("set", cwd, "organism.enabled", false);
    await first.worker.runDrain("organism-relink", "shutdown");
    expect(runtime.peekLastDrain("organism-relink", native)).toMatchObject({ status: "skipped", skipReason: "disabled" });
    const replacement = join(root, "replacement-project.db");
    openDbAt(replacement, "worktree").close();
    openGlobal().prepare("UPDATE projects SET db_path=? WHERE project_key=?").run(replacement, native.projectKey);
    const updated = { ...native, dbPath: replacement };
    const second = runtime.resolve({ cwd, sessionId: "organism-relink", project: updated });
    expect(second).not.toBe(first);
    expect(second.db.raw).not.toBe(first.db.raw);
    expect(runtime.peekLastDrain("organism-relink", updated)).toBeUndefined();
    const check = openDbAt(replacement, "worktree");
    try { expect(check.prepare("SELECT id FROM sessions WHERE id=?").get("organism-relink")).toEqual({ id: "organism-relink" }); }
    finally { check.close(); }
    expect(() => runtime.resolve({ cwd, sessionId: "organism-relink", project: { ...updated, repoDbPath: join(root, "wrong-repo.db") } })).toThrow(/link changed/i);
  } finally { runtime.dispose(); }
});

it("refuses an organism project DB that differs from the resolved path", () => {
  const runtime = new HostOrganismRuntime(async () => null);
  try {
    expect(() => runtime.resolve({ cwd: launchFolder, sessionId: "organism-wrong-path", project: { ...project, dbPath: join(outside, "wrong.db") } }))
      .toThrow(/project database changed/i);
    const actual = openProject(project.projectKey);
    try { expect(actual.prepare("SELECT id FROM sessions WHERE id=?").get("organism-wrong-path")).toBeUndefined(); }
    finally { actual.close(); }
  } finally { runtime.dispose(); }
});

it("refuses an organism repo path that no longer matches the resolved project", () => {
  const organism = new HostOrganismRuntime(async () => null);
  try {
    expect(() => organism.resolve({ cwd: launchFolder, sessionId, project: { ...project, repoDbPath: join(outside, "obsolete.db") } })).toThrow(/link changed/i);
    expect(readdirSync(outside)).toEqual([]);
  } finally { organism.dispose(); }
});


it("discovers trusted skills in the placement's state, not the native cwd", () => {
  const skills = join(project.stateRoot, "skills");
  mkdirSync(skills, { recursive: true });
  const argv = process.argv;
  try {
    process.argv = [...argv.slice(0, 2), "--approve"];
    expect(hooksAt(outside).discover().skillPaths).toContain(skills);
  } finally { process.argv = argv; }
});


it("uses the session placement for decisions even when the native cwd differs", () => {
  const context = buildActionCtx({} as never, { action: "status", cwd: outside }, sessionId, outside);
  try { expect(context.db.raw.name).toBe(project.dbPath); }
  finally { for (const db of [context.repoDb, context.db, context.globalDb]) db.close(); }
  expect(readdirSync(outside)).toEqual([]);
});
