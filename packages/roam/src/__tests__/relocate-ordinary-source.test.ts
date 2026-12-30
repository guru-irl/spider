import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import { openDbAt, paths, registerProject, setGlobalDbPathForTests, writeRoamMachineRole } from "@spider/db-core";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { openJournal } from "../journal";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { verifyStoreLink } from "@spider/db-core/roam/store-links";
import { bindNativeMoveSource, inspectNativeMoveSource, prepareNativeMoveSource } from "../relocate/ordinary-source";
import * as nativeSource from "../relocate/ordinary-source";
import { contextMovingHome, inspectContextSource } from "../relocate/context-placement";
import { createHomeStore } from "../relocate/home";
import { createRelocateAdapters } from "../relocate/adapters";
import { createHomeSupervisor } from "../relocate/supervisor";
import { createLocalIO, createLocalRuntime, inspectLocalSource, type LocalRuntime } from "../relocate/local";
import { stopContextSource } from "../relocate/transfer";
import * as sessionFiles from "../session-file";
import { inspectLocalBackgroundJobs } from "../relocate/local-writers";
import { createV0Runtime } from "../relocate/runtime";
import { relocate } from "../relocate/relocate";
import { readAwayHomeFence } from "../relocate/away-home";
import { claimIdLock, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import * as idLocks from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { createTerminalRegistry } from "@spider/herdr/sessions/registry";
import * as identities from "@spider/herdr/jobs/handoff";
import * as hcApi from "@spider/herdr/client/hc";
import type { MovingHome, RelocateAdapterOptions, RelocateId, ContextRelocatePlan, RelocatePorts, RunningHome, SessionId } from "../relocate/types";

const mac = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const sid = "ordinary-session" as SessionId;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); setGlobalDbPathForTests(null); }
});
function fixture() {
  vi.spyOn(hcApi, "invokeCli").mockResolvedValue({ terminals: [] });
  const global = createReplica("global", mac); cleanups.push(() => global.close());
  const cwd = join(global.root, "home", "checkout"); mkdirSync(cwd, { recursive: true });
  vi.stubEnv("HOME", join(global.root, "home"));
  const originalRoot = paths.globalRoot;
  paths.globalRoot = global.root;
  cleanups.push(() => { paths.globalRoot = originalRoot; });
  mkdirSync(join(global.root, "roam"), { mode: 0o700 });
  writeFileSync(join(global.root, "roam", "machine.json"), JSON.stringify({ machineId: mac }), { mode: 0o600 });
  writeRoamMachineRole(global.db, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  enableMemoryCapture(global.db, "global");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (...argv: string[]) => execFileSync("git", argv, { cwd, env });
  git("init", "-b", "main"); writeFileSync(join(cwd, "file.txt"), "base\n"); git("add", "."); git("commit", "-m", "base");
  mkdirSync(join(cwd, ".spider")); writeFileSync(join(cwd, ".gitignore"), ".spider/\n");
  const projectPath = join(cwd, ".spider", "project.db"), project = openDbAt(projectPath, "worktree"); cleanups.push(() => project.close());
  project.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(mac);
  mkdirSync(join(cwd, ".git", "spider"), { mode: 0o700 });
  const repo = openDbAt(join(cwd, ".git", "spider", "repo.db"), "repo");
  repo.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(mac);
  cleanups.push(() => repo.close());
  // These are the normal host's session row and project registration, not roaming capture.
  project.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES (?,?,?,?)").run(sid, "ordinary", 1, mac);
  setGlobalDbPathForTests(global.db.raw.name); registerProject({ projectKey: cwd, realPath: cwd, dbPath: projectPath });
  global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('repo',?,NULL)").run(cwd);
  const agent = join(global.root, "agent"), sessions = join(agent, "sessions", "checkout"); mkdirSync(sessions, { recursive: true });
  const file = join(sessions, `2020-01-01_${sid}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: sid, cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" + JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "ordinary" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const config = { enabled: true, role: "hub" as const, machineId: mac, hubMachineId: mac, peers: [], discoveryRoots: [], coreUnit: "core", syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const journal = openJournal(join(global.root, "journal.db")), homes = createHomeStore({ db: global.db, hubMachineId: mac, localMachineId: mac });
  const gitPorts: RelocateAdapterOptions["git"] = { run: async (root, argv, options) => execFileSync(argv[0], [...argv.slice(1)], { cwd: root, env: { ...env, ...options?.env }, input: options?.stdin }), journal, limits: DEFAULT_LIMITS, scratch: join(global.root, "git"), worktreeCommand: null };
  const unused = async () => { throw new Error("No remote work in source capture"); };
  const options: RelocateAdapterOptions = { root: global.root, config, globalDb: global.db, homes, journal, sync: { start() {}, stop() {}, sync: async () => [], barriers: async () => true }, transport: { resolve: async p => p, bootstrapProbe: unused, exec: unused, run: unused, read: unused, write: unused }, clock: { now: Date.now, later: () => () => {} }, git: gitPorts, workspaceImport: { ...gitPorts, resolveCommonRepository: async () => cwd, lastExportedSnapshot: async () => null, verifiedArtifactPath: async () => null }, limits: DEFAULT_LIMITS };
  const adapters = createRelocateAdapters(options);
  return { global, project, cwd, file, options, adapters, homes, git };
}
function pristine(f: ReturnType<typeof fixture>, linkedKey: string | null = null) {
  expect(f.global.db.prepare("SELECT * FROM roam_workspace_maps").all()).toEqual([]);
  expect(f.global.db.prepare("SELECT * FROM roam_locations").all()).toEqual([]);
  expect(f.project.prepare("SELECT * FROM roam_sessions").all()).toEqual([]);
  expect(f.project.prepare("SELECT store_key,capture_enabled FROM roam_meta WHERE id=1").get()).toEqual({ store_key: linkedKey, capture_enabled: 0 });
}
async function plan(f: ReturnType<typeof fixture>): Promise<{ plan: ContextRelocatePlan; moving: MovingHome }> {
  const ready = await inspectNativeMoveSource(sid, f.options);
  expect(ready.ok).toBe(true); if (!ready.ok) throw new Error(ready.refusal.message);
  const source = await f.homes.initialize(sid, mac);
  const placement = bindNativeMoveSource(ready.value, source, f.options);
  const plan: ContextRelocatePlan = { version: 1, source, sourcePlacement: placement,
    destinationPlacement: { ...placement, machineId: box, nativeOrigin: null, cwd: "/box/src/checkout", file: "/box/agent/sessions/roaming/file.jsonl" },
    moveId: "v0-33333333-3333-4333-8333-333333333333" as RelocateId, startedAt: 1 };
  return { plan, moving: contextMovingHome(plan) };
}
async function registeredSource(f: ReturnType<typeof fixture>, argv: string[] | null,
  identity = { pid: process.pid, startIdentity: identities.processStartIdentity(process.pid)! }) {
  const lockRoot = join(f.global.root, "herdr");
  const lock = await claimIdLock(lockRoot, sid, identity, async () => ({ kind: "live", startIdentity: identity.startIdentity }), { bootId: localBootId });
  cleanups.push(() => lock.release());
  await createProcessPresence(lockRoot).record({ ...identity, sessionId: sid as any, sessionFile: f.file, sessionName: null, kind: "top-level", hcAddress: "terminal" as any });
  if (argv !== null) await createTerminalRegistry(lockRoot).record({
    owner: { sessionId: sid, generation: "generation", sessionFile: f.file, cwd: f.cwd, name: null,
      terminal: { coreId: "core", terminalId: "terminal", address: "terminal", socket: join(f.global.root, "sock"), sessionNamespace: "fixture" } } as any,
    recordedAt: 10, coreStartedAt: 1, activityId: "0123456789abcdef0123456789abcdef",
    environment: { agentDirectory: join(f.global.root, "agent"), extensionArguments: [] },
    launch: { program: "/fixture/pi", cwd: f.cwd, variables: {}, argv },
  }, identity);
  return { lockRoot, identity };
}
describe("ordinary Mac source", () => {
  it.each(["running", "starting"] as const)("restarts the local home with its own %s background job", async state => {
    const f = fixture();
    const ready = await inspectNativeMoveSource(sid, f.options);
    if (!ready.ok) throw new Error(ready.refusal.message);
    const home = await f.homes.initialize(sid, mac);
    const placement = bindNativeMoveSource(ready.value, home, f.options);
    const dir = join(f.cwd, ".spider", "scratch", "bg", "job-z");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "job.json"), JSON.stringify({ schema: 1, id: "job-z", cwd: f.cwd,
      ownerSessionId: sid, ...(state === "running" ? { childPid: process.pid, childStartIdentity: identities.processStartIdentity(process.pid) } : {}), argv: ["node"] }));
    expect((await inspectLocalBackgroundJobs(sid, f.cwd)).map(job => job.id)).toEqual(["job-z"]);
    const launched: string[] = [];
    const ports = { ...f.adapters.supervisor,
      entries: async () => [{ sessionId: sid, home, placement }],
      activate: async () => ({ ok: true as const, value: undefined }),
      start: async () => { launched.push(sid); return { ok: true as const, value: { terminal: "fixture" } }; },
    };
    const supervisor = createHomeSupervisor(ports, () => {});
    await supervisor.tick();
    await supervisor.stop();
    expect(launched).toEqual([sid]);
  });

  it("starts despite damaged, linked and unfinished unrelated job entries", async () => {
    const f = fixture();
    const ready = await inspectNativeMoveSource(sid, f.options);
    if (!ready.ok) throw new Error(ready.refusal.message);
    const home = await f.homes.initialize(sid, mac);
    const placement = bindNativeMoveSource(ready.value, home, f.options);
    const bg = join(f.cwd, ".spider", "scratch", "bg");
    mkdirSync(join(bg, "damaged", "job.json"), { recursive: true });
    mkdirSync(join(bg, "other"));
    writeFileSync(join(bg, "other", "job.json"), JSON.stringify({ schema: 1, id: "other", cwd: f.cwd,
      ownerSessionId: "another-session", argv: ["node"] }));
    symlinkSync("missing", join(bg, "link"));
    const launches: string[] = [];
    const ports = { ...f.adapters.supervisor, entries: async () => [{ sessionId: sid, home, placement }],
      activate: async () => ({ ok: true as const, value: undefined }),
      start: async () => { launches.push(sid); return { ok: true as const, value: { terminal: "fixture" } }; },
    };
    const supervisor = createHomeSupervisor(ports, () => {});
    await supervisor.tick(); await supervisor.stop();
    expect(launches).toEqual([sid]);
  });

  it.each(["pending run", "live run"] as const)("keeps a local restart blocked by %s", async kind => {
    const f = fixture();
    const job = join(f.cwd, ".spider", "scratch", "bg", "job-z");
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, "job.json"), JSON.stringify({ schema: 1, id: "job-z", cwd: f.cwd, ownerSessionId: sid,
      childPid: process.pid, childStartIdentity: identities.processStartIdentity(process.pid), argv: ["node"] }));
    f.project.prepare("INSERT INTO runs (id,session_id,agent,status,pid,pid_start_time,started_at) VALUES ('run-z',?,'worker',?,?,?,?)")
      .run(sid, kind === "pending run" ? "queued" : "running", kind === "pending run" ? null : process.pid,
        kind === "pending run" ? null : identities.processStartIdentity(process.pid), Date.now());
    expect(await f.adapters.supervisor.owner(sid)).toMatchObject({ kind: "unknown" });
    const ready = await inspectNativeMoveSource(sid, f.options);
    if (!ready.ok) throw new Error(ready.refusal.message);
    const home = await f.homes.initialize(sid, mac);
    const placement = bindNativeMoveSource(ready.value, home, f.options);
    const reports: string[] = [], launches: string[] = [];
    const ports = { ...f.adapters.supervisor,
      entries: async () => [{ sessionId: sid, home, placement }],
      report: (_id: SessionId | null, refusal: { message: string }) => { reports.push(refusal.message); },
      start: async () => { launches.push(sid); return { ok: true as const, value: { terminal: "fixture" } }; },
    };
    const supervisor = createHomeSupervisor(ports, () => {});
    await supervisor.tick(); await supervisor.stop();
    expect(launches).toEqual([]);
    expect(reports.join(" ")).toMatch(/run-z|PID/);
  });

  it("keeps a local restart blocked by a live terminal that could own it", async () => {
    const f = fixture();
    vi.mocked(hcApi.invokeCli).mockImplementation(async (_binary, args) => args[0] === "ls"
      ? { terminals: [{ address: "pending-terminal", state: "live", pid: null, labels: { "spider.session": sid } }] }
      : { address: "pending-terminal", state: "live", pid: null, labels: { "spider.session": sid }, argv: ["pi"] });
    expect(await f.adapters.supervisor.owner(sid)).toMatchObject({ kind: "unknown", blockers: [expect.stringContaining("terminal pending-terminal")] });
  });

  it("keeps a local restart blocked by a lockless Pi in its checkout", async () => {
    const f = fixture();
    const child = spawn(process.execPath, ["-e", 'process.title="pi"; process.send("ready"); process.once("message", () => process.exit(0));'],
      { cwd: f.cwd, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit");
    cleanups.push(async () => { if (child.connected) child.send("exit"); await exited; });
    expect((await Promise.race([once(child, "message"), exited]))[0]).toBe("ready");
    expect(await f.adapters.supervisor.owner(sid)).toMatchObject({ kind: "unknown", blockers: [expect.stringContaining(`PID ${child.pid}`)] });
  });

  it("refuses an oversized native transcript before initializing or stopping anything", async () => {
    const f = fixture(), size = 1024 * 1024 * 1024 + 1;
    truncateSync(f.file, size);
    const beforeHomes = f.global.db.prepare("SELECT * FROM session_homes").all();
    const beforeSessions = f.project.prepare("SELECT * FROM sessions").all();
    const result = await prepareNativeMoveSource(sid, f.options);
    expect(result).toMatchObject({ ok: false, refusal: {
      message: expect.stringContaining(String(size)), nextStep: expect.stringMatching(/can't move yet/i),
    } });
    if (result.ok) throw new Error("Expected refusal");
    expect(result.refusal.message).toContain(String(1024 * 1024 * 1024));
    expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(beforeHomes);
    expect(f.project.prepare("SELECT * FROM sessions").all()).toEqual(beforeSessions);
    expect(f.global.db.prepare("SELECT * FROM roam_store_links").all()).toEqual([]);
    pristine(f);
  });
  it("accepts a transcript exactly at the configured size limit", async () => {
    const f = fixture();
    f.options.limits = { ...f.options.limits, sessionBytes: statSync(f.file).size };
    expect(await inspectNativeMoveSource(sid, f.options)).toMatchObject({ ok: true });
    pristine(f);
  });
  it("refuses an oversized already linked transcript during source inspection", async () => {
    const f = fixture(), { plan: p } = await plan(f), size = 1024 * 1024 * 1024 + 1;
    truncateSync(f.file, size);
    const before = f.global.db.prepare("SELECT * FROM session_homes").all();
    await expect(inspectContextSource(p.sourcePlacement, p.source, f.options)).rejects.toThrow(/1073741825.*1073741824.*can't move yet/i);
    expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(before);
    expect(f.project.prepare("SELECT * FROM roam_sessions").all()).toEqual([]);
  });
  it.each([
    { name: "tools", argv: ["--tools", "read"], limited: true },
    { name: "short tools", argv: ["-t", "read"], limited: true },
    { name: "excluded tools", argv: ["--exclude-tools", "write"], limited: true },
    { name: "short excluded tools", argv: ["-xt", "write"], limited: true },
    { name: "no tools", argv: ["--no-tools"], limited: true },
    { name: "short no tools", argv: ["-nt"], limited: true },
    { name: "no builtin tools", argv: ["--no-builtin-tools"], limited: true },
    { name: "short no builtin tools", argv: ["-nbt"], limited: true },
    { name: "no MCP", argv: ["--no-mcp"], limited: true },
    { name: "no extensions", argv: ["--no-extensions"], limited: true },
    { name: "short no extensions", argv: ["-ne"], limited: true },
    { name: "no project approval", argv: ["--no-approve"], limited: true },
    { name: "short no project approval", argv: ["-na"], limited: true },
    { name: "no context files", argv: ["--no-context-files"], limited: true },
    { name: "short no context files", argv: ["-nc"], limited: true },
    { name: "no skills", argv: ["--no-skills"], limited: true },
    { name: "short no skills", argv: ["-ns"], limited: true },
    { name: "no templates", argv: ["--no-prompt-templates"], limited: true },
    { name: "short no templates", argv: ["-np"], limited: true },
    { name: "offline", argv: ["--offline"], limited: true },
    { name: "model allowlist", argv: ["--models", "provider/allowed-*"], limited: true },
    { name: "unknown", argv: null, limited: false },
    { name: "unrestricted", argv: ["--api-key", "--tools", "--name", "--no-tools", "--", "--tools", "read"], limited: false },
  ])("checks the $name source before stopping it", async ({ argv, limited }) => {
    const f = fixture(), { plan: p } = await plan(f);
    f.project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(sid);
    const { lockRoot, identity } = await registeredSource(f, argv);
    const home = await f.homes.read(sid);
    const checking = inspectContextSource(p.sourcePlacement, p.source, f.options);
    if (limited || argv === null) await expect(checking).rejects.toThrow(limited ? /tool limit/i : /launch.*(unavailable|verif)/i);
    else await expect(checking).resolves.toMatchObject({ cwd: f.cwd });
    expect(await f.homes.read(sid)).toEqual(home);
    expect(await inspectIdLock(lockRoot, sid)).toMatchObject({ identity });
  });

  it.each(['--custom-read-only', '--custom-policy=restricted'])("refuses a move with an unpreservable extension option", async flag => {
    const f = fixture(), { plan: p } = await plan(f);
    f.project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(sid);
    const { lockRoot, identity } = await registeredSource(f, [flag]);
    await expect(inspectContextSource(p.sourcePlacement, p.source, f.options)).rejects.toThrow(/custom launch options.*preserv/i);
    expect(await inspectIdLock(lockRoot, sid)).toMatchObject({ identity });
  });

  it.each(['--system-prompt', '--append-system-prompt'])("refuses a move with a private %s", async flag => {
    const f = fixture(), { plan: p } = await plan(f);
    f.project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(sid);
    const { lockRoot, identity } = await registeredSource(f, [flag, "fixture-private-prompt"]);
    let failure: unknown;
    try { await inspectContextSource(p.sourcePlacement, p.source, f.options); } catch (error) { failure = error; }
    expect(String(failure)).toMatch(/prompt.*preserv/i);
    expect(String(failure)).not.toContain('fixture-private-prompt');
    expect(await inspectIdLock(lockRoot, sid)).toMatchObject({ identity });
  });

  it("refuses a stopped source when its original launch cannot be verified", async () => {
    const f = fixture(), { plan: p } = await plan(f);
    f.project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'frozen')").run(sid);
    await expect(inspectContextSource(p.sourcePlacement, { ...p.source, state: "stopped" }, f.options)).rejects.toThrow(/launch.*verif/i);
  });

  it("refuses if the source owner changes while checking its launch", async () => {
    const f = fixture(), { plan: p } = await plan(f);
    f.project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(sid);
    await registeredSource(f, []);
    const inspect = idLocks.inspectIdLock;
    let reads = 0;
    const spy = vi.spyOn(idLocks, "inspectIdLock").mockImplementation(async (...args) => {
      const lock = await inspect(...args);
      return ++reads === 2 && lock ? { ...lock, identity: { ...lock.identity, startIdentity: "replacement" } } : lock;
    });
    await expect(inspectContextSource(p.sourcePlacement, p.source, f.options)).rejects.toThrow(/launch.*verif/i);
    expect(reads).toBe(2);
    spy.mockRestore();
  });

  it("rechecks changed tool limits before signalling the source", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    const identity = { pid: 987651, startIdentity: "fixture-birth" };
    const readIdentity = identities.processStartIdentity;
    vi.spyOn(identities, "processStartIdentity").mockImplementation(pid => pid === identity.pid ? identity.startIdentity : readIdentity(pid));
    const { lockRoot } = await registeredSource(f, ["--no-tools"], identity);
    await f.homes.compareAndSwap(p.source, moving);
    const signal = vi.fn(async () => {}), shutdown = vi.fn(async () => { throw new Error("Unexpected shutdown"); });
    const io = { ...createLocalIO(f.options), probe: async () => ({ kind: "live" as const, pi: true, startIdentity: identity.startIdentity }),
      terminals: async () => [{ terminal: "terminal", state: "live" as const, pid: identity.pid, owned: true as const }],
      tree: async () => ({ descendants: [], groups: [] }), groupBlockers: async () => [], writerBlockers: async () => [], signal, shutdown };
    const result = await stopContextSource(p, f.options, createLocalRuntime(f.options, io));
    expect(shutdown).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, refusal: { message: expect.stringMatching(/tool limit/i) } });
    expect(await inspectIdLock(lockRoot, sid)).toMatchObject({ identity });
  });

  it("refuses an unverifiable first native launch before binding the source", async () => {
    const f = fixture();
    vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
    const source: RunningHome = { sessionId: sid, machineId: mac, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 0 };
    const bind = vi.spyOn(nativeSource, "bindNativeMoveSource");
    const result = await f.adapters.ports.check({ sessionId: sid, destinationMachine: mac }, source, "v0-move" as RelocateId);
    expect(bind).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, refusal: { message: expect.stringMatching(/launch.*verif/i) } });
    expect(f.global.db.prepare("SELECT * FROM roam_store_links").all()).toEqual([]);
    expect(await f.homes.read(sid)).toBeNull();
  });

  it("discovers an ordinary session without enabling capture during check", async () => {
    const f = fixture(); pristine(f);
    const before = readFileSync(f.file), head = f.git("rev-parse", "HEAD");
    expect(await f.adapters.ports.initialSource(sid)).toEqual({ ok: true, value: mac });
    expect(await inspectLocalSource(sid, f.options)).toMatchObject({ ok: true, value: { epoch: 1, state: "active", placement: { sessionId: sid, cwd: f.cwd, file: f.file, repoKey: "repo" } } });
    pristine(f); expect(readFileSync(f.file)).toEqual(before); expect(f.git("rev-parse", "HEAD")).toEqual(head);
  });
  it("discovers an ordinary source past stale and unreadable project registrations", async () => {
    const f = fixture();
    const removed = join(f.global.root, "removed-worktree"), unreadable = join(f.global.root, "unreadable-worktree");
    mkdirSync(unreadable);
    writeFileSync(join(unreadable, "project.db"), "not a SQLite database\n");
    for (const root of [removed, unreadable]) {
      registerProject({ projectKey: root, realPath: root, dbPath: join(root, "project.db") });
    }
    expect(await f.adapters.ports.initialSource(sid)).toEqual({ ok: true, value: mac });
    expect(await inspectLocalSource(sid, f.options)).toMatchObject({ ok: true, value: { placement: { file: f.file, cwd: f.cwd } } });
    expect(await inspectLocalSource("missing-session" as SessionId, f.options)).toMatchObject({ ok: false, refusal: {
      code: "session-not-found", message: expect.stringMatching(/skipped 2 project databases/i),
      nextStep: expect.stringContaining("Restore the session's project database"),
    } });
    pristine(f);
  });
  it.each(["unrelated checkout Pi and stale runs", "subagent run", "background job", "exact file lease", "live ID lock"] as const)("checks a Mac source with %s before forced reassignment", async writer => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    await f.homes.compareAndSwap(p.source, moving);
    const old = await inspectLocalSource(sid, f.options);
    if (!old.ok) throw new Error(old.refusal.message);
    const scanLocks: (number | undefined)[] = [];
    const lockRoot = join(f.global.root, "herdr");
    const peer = { machineId: box, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/spider", core: "/core", globalRoot: "/root" };
    const requests: string[] = [];
    const runtime = createV0Runtime(f.global.root, {
      openCore: () => ({ root: f.global.root, config: { ...f.options.config, peers: [peer] }, db: f.global.db, close() {} }),
      transport: { ...f.options.transport, exec: async (_peer, _argv, options) => {
        const request = JSON.parse(options.stdin!.toString()); requests.push(request.kind);
        if (request.kind === "locate") return Buffer.from(JSON.stringify({ ok: true, value: {
          version: 1, placement: { ...old.value.placement, machineId: box },
        } }));
        if (request.kind === "data") throw new Error("The peer is not ready to sync the stopped home");
        if (request.kind === "home") return Buffer.from(JSON.stringify({ ok: true, value: { home: null } }));
        if (request.kind === "session-observation") return Buffer.from(JSON.stringify({ ok: false, refusal: {
          code: "source-unreachable", message: "No Stop observation is available.", nextStep: "Retry Stop.",
        } }));
        throw new Error("Unexpected remote request");
      } },
      gitRun: async (root, argv, options) => {
        if (argv[2] === "--show-toplevel") scanLocks.push((await inspectIdLock(lockRoot, sid))?.identity.pid);
        return f.options.git.run(root, argv, options);
      },
    });
    cleanups.push(() => runtime.close());
    const child = writer === "unrelated checkout Pi and stale runs" ? spawn(process.execPath, ["-e", `
      process.title = "pi";
      process.once("message", () => process.exit(0));
      process.send("ready");
    `], { cwd: f.cwd, stdio: ["ignore", "ignore", "ignore", "ipc"] }) : null;
    const exited = child ? once(child, "exit") : null;
    cleanups.push(async () => {
      if (child?.connected) child.send("exit");
      await exited;
    });
    let blocker: string | undefined;
    let releaseId: (() => Promise<void>) | undefined;
    if (child) {
      expect((await Promise.race([once(child, "message"), exited!]))[0]).toBe("ready");
      expect(await runtime.adapters.ports.stopSource(p, moving)).toMatchObject({ ok: false, refusal: {
        code: "session-busy", message: expect.stringContaining(`PID ${child.pid} (pi)`),
      } });
      const insert = f.project.prepare("INSERT INTO runs (id,session_id,agent,status,pid,started_at) VALUES (?,?,'worker',?,?,?)");
      const old = Date.now() - 120_000;
      insert.run("stale-queued", sid, "queued", null, old);
      // The Pi's current birth is newer than the legacy run row.
      insert.run("stale-recycled", sid, "running", child.pid, old);
    } else if (writer === "subagent run") {
      f.project.prepare("INSERT INTO runs (id,session_id,agent,status) VALUES ('run-z',?,'worker','queued')").run(sid);
      f.project.prepare("INSERT INTO run_events (run_id,session_id,ts,type) VALUES ('run-z',?,?,'child_supervisor')").run(sid, Date.now());
      blocker = "subagent run run-z (pi; no PID yet)";
    } else if (writer === "background job") {
      const job = join(f.cwd,".spider","scratch","bg","job-z"); mkdirSync(job,{recursive:true});
      writeFileSync(join(job,"job.json"),JSON.stringify({schema:1,id:"job-z",cwd:f.cwd,ownerSessionId:sid,argv:["node","fixture.cjs"]}));
      blocker = "background job job-z (node; PID unavailable)";
    } else {
      const identity = { pid: process.pid, startIdentity: "fixture-birth" };
      vi.spyOn(identities, "processStartIdentity").mockImplementation(pid => pid === process.pid ? identity.startIdentity : null);
      if (writer === "exact file lease") {
        const leases = createSessionLeases(lockRoot);
        await leases.claim(f.file, identity, { leases } as Parameters<typeof leases.claim>[2], { mode: "bookkeeping" });
        blocker = `PID ${process.pid} (pi)`;
      } else {
        const claim = await claimIdLock(lockRoot, sid, identity, async () => ({ kind: "live", startIdentity: identity.startIdentity }), { bootId: localBootId });
        releaseId = () => claim.release();
        cleanups.push(releaseId);
        blocker = "The Mac session ID is not known to be free";
      }
    }
    scanLocks.length = 0;
    const result = await runtime.services.setHome({sessionId:sid,destinationMachine:box,force:true,confirmation:`reassign ${sid} to ${box}; source will not run`});
    if (blocker) {
      expect(result).toMatchObject({ ok: false, refusal: { code: "session-busy", message: expect.stringContaining(blocker) } });
      expect(await runtime.homes.read(sid)).toEqual(moving);
    } else {
      expect(result).toMatchObject({ ok: true, value: { state: "stopped", machineId: box } });
      expect(await runtime.homes.read(sid)).toMatchObject({ state: "stopped", machineId: box });
    }
    expect(scanLocks).toEqual(writer === "live ID lock" ? [] : [process.pid]);
    expect(child?.exitCode ?? null).toBeNull();
    if (blocker) expect(requests).toEqual(["locate"]);
    else expect(requests.filter(kind => !["data", "home", "session-observation"].includes(kind))).toEqual(["locate"]);
    expect(await readAwayHomeFence(f.global.root, sid)).toBeNull();
    await releaseId?.();
    expect(await inspectIdLock(lockRoot, sid)).toBeNull();
  });
  it("recovers an ordinary Mac source by relocating to the Mac after local publication fails", async () => {
    const f = fixture(), { plan: p } = await plan(f), original = f.adapters.ports;
    const ports: RelocatePorts = { ...original, newMoveId: () => p.moveId,
      check: async () => ({ ok:true,value:p }),
      publishHome: async (home,machine) => home.state === "moving"
        ? { ok:false,refusal:{code:"sync-failed",message:"Injected local read failure.",nextStep:"Restore database access."} }
        : original.publishHome(home,machine),
      // Do not launch a real pi. The home, journal, placement, and membership are real.
      start: async (home,placement) => {
        expect(await f.homes.read(sid)).toEqual(home);
        expect(await original.locate(mac, sid)).toEqual({ok:true,value:placement});
        return {ok:true as const,value:{terminal:"fixture:pi"}};
      },
      confirm: async () => ({ok:true as const,value:{terminal:"fixture:pi"}}),
    };
    const nextStep = "Run spider roam relocate ordinary-session mac to finish undoing this move, then retry.";
    const move = {sessionId:sid,destinationMachine:box};
    const failed = await relocate(move,ports);
    expect(failed).toMatchObject({ok:false,step:"mark-moving",
      home:{machineId:mac,state:"running",epoch:3,moveId:p.moveId}});
    expect.soft(failed).toMatchObject({refusal:{code:"sync-failed",message:"Injected local read failure.",nextStep}});
    // A prepared link isn't a launch grant; it has not activated capture.
    expect(f.project.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(sid)).toBeUndefined();
    expect(await relocate(move,ports)).toMatchObject({ok:false,step:"check",moveId:null,refusal:{code:"move-in-progress",nextStep}});
    const resumed = await relocate({sessionId:sid,destinationMachine:mac},ports);
    expect(resumed).toMatchObject({ok:true,value:{disposition:"undone",home:{machineId:mac,state:"running",epoch:3},terminal:"fixture:pi"}});
    expect(f.options.journal.read(p.moveId).find(row => row.action === "done")?.result).toMatchObject({result:{disposition:"undone"}});
    expect(await original.locate(mac,sid)).toEqual({ok:true,value:p.sourcePlacement});
  });
  it("captures the ordinary session after moving and stop, and converges on retry", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    await f.homes.compareAndSwap(p.source, moving);
    expect(await f.adapters.ports.stopSource(p, moving)).toEqual({ ok: true, value: undefined });
    expect(f.global.db.prepare("SELECT session_id,file,cwd FROM roam_locations").all()).toEqual([{ session_id: sid, file: f.file, cwd: f.cwd }]);
    expect(f.global.db.prepare("SELECT path FROM roam_workspace_maps").all()).toEqual([]);
    expect(verifyStoreLink(f.global.db, p.sourcePlacement.stores[0]).file).toBe(f.project.raw.name);
    expect(f.project.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(sid)).toEqual({ epoch: 1, state: "frozen" });
    const changes = f.project.prepare("SELECT * FROM roam_changes").all();
    expect(await f.adapters.ports.stopSource(p, moving)).toEqual({ ok: true, value: undefined });
    expect(f.project.prepare("SELECT * FROM roam_changes").all()).toEqual(changes);
    const captured = await f.adapters.ports.pullSource(p);
    expect(captured, JSON.stringify(captured)).toMatchObject({ ok: true, value: { session: { sessionId: sid } } });
  });
  it("reports retryable seed contention when capturing a stopped ordinary source", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    await f.homes.compareAndSwap(p.source, moving);
    f.project.prepare("INSERT INTO runs (id,session_id,agent,status,task) VALUES ('busy-run',?,'worker','cancelled',?)")
      .run(sid,"x".repeat(16*1024*1024+1));
    const busy = {ok:false,refusal:{code:"session-busy",nextStep:"Close running subagents, then rerun relocate."}};
    expect(await f.adapters.ports.stopSource(p,moving)).toMatchObject(busy);
    expect(await f.homes.read(sid)).toEqual(moving);
    expect(f.global.db.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(sid)).toBeUndefined();
    expect(await f.adapters.ports.stopSource(p,moving)).toMatchObject(busy);
    f.project.prepare("DELETE FROM runs WHERE id='busy-run'").run();
    expect(await f.adapters.ports.stopSource(p,moving)).toEqual({ok:true,value:undefined});
    expect(f.global.db.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(sid)).toEqual({file:f.file,cwd:f.cwd});
    expect(f.project.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(sid)).toEqual({epoch:1,state:"frozen"});
  });
  it("resumes partial ordinary seeding before freezing the source", async () => {
    const f=fixture(), {plan:p,moving}=await plan(f);
    f.options.limits={...f.options.limits,hardBatchBytes:1024};
    const insert=f.project.prepare("INSERT INTO runs (id,session_id,agent,status,task) VALUES (?,?, 'worker','done',?)");
    for(let i=0;i<1026;i++)insert.run(`run-${i}`,sid,"x".repeat(1024));
    await f.homes.compareAndSwap(p.source,moving);
    expect(await f.adapters.ports.stopSource(p,moving)).toMatchObject({ok:false,refusal:{code:"session-busy"}});
    expect(f.project.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(sid)).toEqual({state:"active"});
    expect(await f.adapters.ports.stopSource(p,moving)).toEqual({ok:true,value:undefined});
    expect(f.project.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(sid)).toEqual({state:"frozen"});
    expect(f.project.prepare("SELECT count(*) AS count FROM roam_changes WHERE entity='runs'").get()).toEqual({count:1026});
  });
  it("does not capture while source stop cannot prove terminal exit", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    await f.homes.compareAndSwap(p.source, moving);
    vi.mocked(hcApi.invokeCli).mockResolvedValue({ terminals: [{ address: "pending", state: "live", pid: null }] });
    expect(await f.adapters.ports.stopSource(p, moving)).toMatchObject({ ok: false, refusal: { code: "stop-check-failed" } });
    pristine(f, p.sourcePlacement.stores[0]);
  });
  it("names the placement check when reading the conversation uses up the time", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    await f.homes.compareAndSwap(p.source, moving);
    let left = 1_000;
    const scan = sessionFiles.inspectSession;
    vi.spyOn(sessionFiles, "inspectSession").mockImplementation(async (...args) => { const found = await scan(...args); left = 0; return found; });
    const stop = vi.fn(async () => ({ ok: true as const, value: undefined }));
    expect(await stopContextSource(p, f.options, { stop } as unknown as LocalRuntime, { signal: new AbortController().signal, remaining: () => left, close() {} }))
      .toMatchObject({ ok: false, refusal: { code: "stop-timeout", message: expect.stringContaining("Last step: check-placement.") } });
    expect(stop).not.toHaveBeenCalled();
  });
  it("does not capture or map when the moving home is not authoritative", async () => {
    const f = fixture(), { plan: p, moving } = await plan(f);
    expect(await f.adapters.ports.stopSource(p, moving)).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
    pristine(f, p.sourcePlacement.stores[0]);
  });
});
