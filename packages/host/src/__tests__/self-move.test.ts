import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { openDbAt, openForWrite, paths, resolveProject, setGlobalDbPathForTests, writeRoamMachineRole } from "@spider/db-core";
import { DEFAULT_LIMITS } from "@spider/roam/contracts";
import { bindNativeMoveSource, inspectNativeMoveSource } from "@spider/roam/relocate/ordinary-source";
import { createRelocateAdapters } from "@spider/roam/relocate/adapters";
import { inspectSession } from "@spider/roam/session-file";
import { readLocalIdentity } from "@spider/roam/runtime";
import type { RelocateAdapterOptions } from "@spider/roam/relocate/types";
import * as nativePaths from "../../../db-core/src/native-paths";
import * as hc from "@spider/herdr/client/hc";
import * as jobIdentity from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import * as localProcess from "@spider/roam/relocate/local-process";
import { jobJournalRoot } from "@spider/herdr/jobs/store";
import * as hub from "@spider/roam/relocate/service";
import type { RunningHome, SessionId } from "@spider/roam/relocate/types";
import { RunStore } from "@spider/subagents";
import { expect, it, onTestFinished, vi } from "vitest";
import { clearActions } from "../dispatch";
import spiderExtension from "../extension";
import * as admission from "../roam/admission";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

const sessionId = "self-move-session" as SessionId;
const mac = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const alias = "worker-box.invalid";
const paneId = "t1";

function fixture(options: { role?: "hub" | "box"; unhomed?: boolean; headless?: boolean; mode?: "rpc" | "tui"; admissionKind?: admission.Admission["kind"] } = {}) {
  const root = mkdtempSync(join(process.cwd(), ".spider/scratch/self-move-"));
  const previous = paths.globalRoot;
  onTestFinished(() => {
    clearActions();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setGlobalDbPathForTests(null);
    paths.globalRoot = previous;
    rmSync(root, { force: true, recursive: true });
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  vi.stubEnv("HC_SOCKET", join(root, "herdr.sock"));
  vi.stubEnv("HC_TERMINAL_ID", options.unhomed ? paneId : undefined);
  const pane = { address: paneId, state: "live", pid: process.pid, parent: null, labels: {}, status: null,
    exit_code: null, reason: null, signal: null, finished_ms: null };
  const herdr = vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv.join(" ") !== `get ${paneId} --json`) throw new Error("Unexpected terminal query");
    return pane;
  });
  vi.spyOn(nativePaths, "discoverGit").mockImplementation(cwd => ({ root: cwd, checkedAt: 0, fingerprint: "fixture" }));
  const cwd = join(root, "checkout"), file = join(root, "session.jsonl"), dbPath = join(root, "spider.db");
  const role = options.role ?? "hub", machineId = role === "hub" ? mac : box;
  paths.globalRoot = root;
  setGlobalDbPathForTests(dbPath);
  mkdirSync(cwd);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const peer = { machineId: box, alias, node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/state" };
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, role, machineId, hubMachineId: mac,
    peers: role === "hub" ? [peer] : [], coreUnit: "fixture.service", intercom: { machineAlias: role === "hub" ? "mac" : alias } }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const home: RunningHome | null = options.unhomed ? null : {
    sessionId, machineId, epoch: 7, state: "running", destination: null, moveId: null, updatedAt: 1,
  };
  const global = openDbAt(dbPath, "global");
  onTestFinished(() => global.close());
  global.prepare("UPDATE roam_meta SET machine_id=?, store_key='global' WHERE id=1").run(machineId);
  if (home) global.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,updated_at,state) VALUES (?,?,7,1,'running')").run(sessionId, machineId);
  const admitted: admission.Admission & { home: RunningHome | null } = { kind: options.admissionKind ?? "ordinary", home, blockers: [] };
  // Skip admission's Herdr startup. The tool still checks the real local home record.
  vi.spyOn(admission, "registerAdmission").mockReturnValue({ inspect: () => admitted,
    refreshInitialHome: async () => admitted, whenSettled: async () => admitted, async close() {}, async freeze() {}, async unfreeze() {} });
  const relocate = vi.fn<ReturnType<typeof hub.requestV0Services>["relocate"]>(async () => ({ ok: false, step: "check", home, moveId: null,
    refusal: { code: "destination-unreachable", message: "Destination unavailable.", nextStep: "Check the destination." } }));
  vi.spyOn(hub, "requestV0Services").mockReturnValue({ relocate } as unknown as ReturnType<typeof hub.requestV0Services>);
  const notices: string[] = [];
  const host = createHostSessionFixture({ cwd, sessionId, sessionFile: file, hasUI: !options.headless, notify: notice => notices.push(notice) });
  host.ctx.mode = options.mode ?? (options.headless ? "rpc" : "tui");
  const toolContext = Object.assign(host.ctx, { hasPendingMessages: () => false, isIdle: (): boolean => false });
  spiderExtension(host.pi as never, hostUnitPorts);
  const pi = host.pi as unknown as { getAllTools(): ToolDefinition[] };
  const tool = pi.getAllTools().find(tool => tool.name === "spider")!;
  async function emit(type: "agent_start" | "turn_end" | "agent_end" | "agent_settled") {
    if (type === "agent_start" || type === "agent_settled") toolContext.isIdle = () => type === "agent_settled";
    for (const handle of host.hooks.get(type) ?? []) await handle({ type, messages: [], aborted: false }, toolContext);
  }
  return { root, cwd, file, global, admitted, notices, relocate, emit, pane, herdr,
    async request(to = alias, extra = {}) {
      return tool.execute("host-move-self", { action: "control", command: "move-self", to, ...extra }, undefined, undefined,
        toolContext as unknown as ExtensionToolContext);
    },
    async finishTurn() { await emit("agent_end"); await emit("agent_settled"); },
  };
}

function startSubagent(f: ReturnType<typeof fixture>) {
  const dbPath = join(f.root, "routed.db");
  const db = openDbAt(dbPath, "worktree");
  try {
    const runs = new RunStore(db), run = runs.create({ sessionId, agent: "worker", name: "Fixture" });
    runs.start(run.id);
    f.global.prepare("INSERT INTO run_routes (run_id,session_id,db_path) VALUES (?,?,?)").run(run.id, sessionId, dbPath);
  } finally { db.close(); }
}

function startLocalJob(f: ReturnType<typeof fixture>, owner: string | undefined = sessionId) {
  // An explicit cwd can put a local job outside the session's own checkout.
  const project = join(f.root, "elsewhere"), state = join(project, ".spider");
  const dir = join(state, "scratch", "bg", "fixture-job");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  f.global.prepare("INSERT INTO projects (project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
    .run(project, project, join(state, "project.db"));
  vi.spyOn(jobIdentity, "processStartIdentity").mockReturnValue(`posix:${new Date(Date.now() - 10_000).toUTCString()}`);
  writeFileSync(join(dir, "job.part"), JSON.stringify({ schema: 1, id: "fixture-job", ownerSessionId: owner,
    cwd: project, argv: ["node", "script.js"], childPid: process.pid }), { mode: 0o600 });
  renameSync(join(dir, "job.part"), join(dir, "job.json"));
}

function startRemoteJob(f: ReturnType<typeof fixture>, phase: "running" | "disconnected" | "unknown" = "running", evidenceConflict = false) {
  const dir = join(jobJournalRoot(f.root), "sessions", sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "jobs.part"), JSON.stringify({ version: 1, sessionId, revision: 1, updatedAt: 1, jobs: [{
    version: 1, id: "remote-job", kind: "exec", machine: alias, owner: { sessionId, generation: "fixture", cwd: f.cwd,
      sessionFile: null, name: null, terminal: { coreId: "core", terminalId: "term", address: "term", socket: "/fixture.sock", sessionNamespace: "fixture" } },
    phase: phase === "disconnected" ? { kind: "disconnected", address: "remote-term", lastSeq: 0 }
      : phase === "unknown" ? { kind: "finished", address: "remote-term", result: { exitCode: null, signal: null, reason: "unknown", finishedAt: 1 } }
      : { kind: "running", address: "remote-term", releasedAt: 1 }, viewer: null, remoteDirectory: "/remote", localDirectory: dir,
    detached: true, noticeMode: "async", notice: "pending", nonce: "fixture", releaseDeadlineAt: 1, originalFinish: null,
    output: null, callerOwned: true, uncertain: false, evidenceConflict, noticeDelivered: false,
    settledMarked: false, terminalExpired: false, updatedAt: 1,
  }] }), { mode: 0o600 });
  renameSync(join(dir, "jobs.part"), join(dir, "jobs.json"));
}

it.each([
  ["a homed", false],
  ["an unhomed", true],
] as const)("queues %s self-move until agent_end and submits it once after Pi settles", async (_state, unhomed) => {
  const f = fixture({ unhomed });
  await f.emit("agent_start");
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true, destinationMachine: box } });
  if (unhomed) expect(f.herdr).toHaveBeenCalled();
  await f.emit("turn_end");
  expect(f.relocate).not.toHaveBeenCalled();
  await f.emit("agent_end");
  expect(f.relocate).not.toHaveBeenCalled();
  // An agent_end can precede a retry or compaction. Settlement is the safe boundary.
  await f.emit("agent_settled");
  expect(f.relocate).toHaveBeenCalledExactlyOnceWith({ sessionId, destinationMachine: box });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledTimes(1);
});

it("prepares a fresh native session for the real move source inspection", async () => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  const transcript = join(sessions, `2020-01-01_${sessionId}.jsonl`);
  writeFileSync(transcript, JSON.stringify({
    type: "session", version: 3, id: sessionId, cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z",
  }) + "\n" + JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z",
    message: { role: "user", content: [{ type: "text", text: "move" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  expect(existsSync(join(f.cwd, ".spider", "project.db"))).toBe(false);
  expect(existsSync(join(f.cwd, ".spider", "repo.db"))).toBe(false);
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await inspectSession(transcript, sessionId, undefined, DEFAULT_LIMITS);
  for (const [file, scope] of [["project.db", "worktree"], ["repo.db", "repo"]] as const) {
    expect(existsSync(join(f.cwd, ".spider", file))).toBe(true);
    const db = openDbAt(join(f.cwd, ".spider", file), scope);
    try {
      expect(db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get()).toBe(mac);
      if (scope === "worktree") expect(db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(sessionId)).toBe(mac);
    } finally { db.close(); }
  }
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS } as RelocateAdapterOptions;
  const inspected = await inspectNativeMoveSource(sessionId, options);
  expect(inspected.ok, JSON.stringify(inspected)).toBe(true);
  expect(inspected).toMatchObject({ ok: true, value: { project: { worktreeRoot: f.cwd } } });
});

it.each([
  ["worktree", "move-first"], ["worktree", "write-first"],
  ["repo", "move-first"], ["repo", "write-first"],
] as const)("accepts registered legacy %s source for %s without writing during inspection", async (scope, order) => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `2020-01-01_${sessionId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  const project = resolveProject(f.cwd);
  const existing = scope === "worktree" ? project.dbPath : project.repoDbPath;
  const missing = scope === "worktree" ? project.repoDbPath : project.dbPath;
  const db = openDbAt(existing, scope);
  try {
    db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(mac);
    if (scope === "worktree") db.prepare("INSERT INTO sessions(id,origin_machine,started_at) VALUES (?,?,?)").run(sessionId, mac, 1);
    db.exec("CREATE TABLE legacy_marker(value TEXT); INSERT INTO legacy_marker VALUES ('keep')");
  } finally { db.close(); }
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS, transport: {} } as RelocateAdapterOptions;
  expect(existsSync(missing)).toBe(false);
  const before = await inspectNativeMoveSource(sessionId, options);
  expect(before.ok, JSON.stringify(before)).toBe(true);
  expect(existsSync(missing)).toBe(false);
  const selectMove = () => createRelocateAdapters(options).ports.initialSource!(sessionId);
  if (order === "move-first") expect(await selectMove()).toEqual({ ok: true, value: mac });
  else openForWrite(resolveProject(f.cwd, { mode: "read-only" }), "worktree", sessionId).close();
  expect(existsSync(missing)).toBe(true);
  const after = await inspectNativeMoveSource(sessionId, options);
  expect(after.ok, JSON.stringify(after)).toBe(true);
  expect(await selectMove()).toEqual({ ok: true, value: mac });
  if (!after.ok) throw new Error("Legacy source inspection failed");
  const home: RunningHome = { sessionId, machineId: mac, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 1 };
  const placement = bindNativeMoveSource(after.value, home, options);
  expect(placement).toMatchObject({ sessionId, machineId: mac });
  expect(placement.stores).toHaveLength(2);
  expect((await inspectNativeMoveSource(sessionId, options)).ok).toBe(true);
  const unchanged = openDbAt(existing, scope);
  try { expect(unchanged.prepare("SELECT value FROM legacy_marker").pluck().get()).toBe("keep"); }
  finally { unchanged.close(); }
});

it.each(["worktree", "repo"] as const)("refuses a registered legacy %s source with a foreign store identity", async scope => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `2020-01-01_${sessionId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  const project = resolveProject(f.cwd);
  const existing = scope === "worktree" ? project.dbPath : project.repoDbPath;
  const missing = scope === "worktree" ? project.repoDbPath : project.dbPath;
  const db = openDbAt(existing, scope);
  try { db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(box); }
  finally { db.close(); }
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS, transport: {} } as RelocateAdapterOptions;
  expect(await inspectNativeMoveSource(sessionId, options)).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(await createRelocateAdapters(options).ports.initialSource!(sessionId)).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(existsSync(missing)).toBe(false);
});

it.each([true, false])("hub relocate prepares only a verified fresh native transcript (valid=%s)", async valid => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  const transcript = join(sessions, `2020-01-01_${sessionId}.jsonl`);
  writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: valid ? sessionId : "other-session", cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n" +
    JSON.stringify({ type: "session_info", id: "name-entry", parentId: "entry", timestamp: "2020-01-01T00:00:01Z", name: "Named source" }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS, transport: {} } as RelocateAdapterOptions;
  const result = await createRelocateAdapters(options).ports.initialSource!(sessionId);
  expect(result.ok, JSON.stringify(result)).toBe(valid);
  expect(existsSync(join(f.cwd, ".spider", "project.db"))).toBe(valid);
  expect(existsSync(join(f.cwd, ".spider", "repo.db"))).toBe(valid);
  if (valid) {
    const inspected = await inspectNativeMoveSource(sessionId, options);
    expect(inspected.ok, JSON.stringify(inspected)).toBe(true);
    const db = openDbAt(join(f.cwd, ".spider", "project.db"), "worktree");
    try { expect(db.prepare("SELECT origin_machine,name FROM sessions WHERE id=?").get(sessionId)).toEqual({ origin_machine: mac, name: "Named source" }); }
    finally { db.close(); }
  } else {
    expect(f.global.prepare("SELECT * FROM projects").all()).toEqual([]);
  }
});

it.each(["local", "foreign", "linked"] as const)("refuses an unregistered native store with the right reason (%s)", async kind => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `2020-01-01_${sessionId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  const file = join(f.cwd, ".spider", "project.db"), db = openDbAt(file, "worktree");
  if (kind === "foreign") db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(box);
  if (kind === "linked") db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("worktree:other:workspace");
  db.close();
  expect(f.global.prepare("SELECT * FROM projects").all()).toEqual([]);
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS, transport: {} } as RelocateAdapterOptions;
  const result = await createRelocateAdapters(options).ports.initialSource!(sessionId);
  expect(result).toMatchObject({ ok: false, refusal: kind === "local" ? {
    code: "source-binding-unproved", message: "The source project database is not registered.",
    nextStep: expect.stringContaining("indexing content"),
  } : { code: "source-binding-unproved", message: "The source transcript does not resolve to one verified project and repo store." } });
  expect(existsSync(join(f.cwd, ".spider", "repo.db"))).toBe(false);
  expect(f.global.prepare("SELECT * FROM projects").all()).toEqual([]);
});

it("does not replace or register a corrupt source store when preparing a relocation", async () => {
  const f = fixture({ unhomed: true });
  const agent = join(f.root, "agent"), sessions = join(agent, "sessions", "checkout");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `2020-01-01_${sessionId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: f.cwd, timestamp: "2020-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: "2020-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: mac, hubMachineId: mac });
  mkdirSync(join(f.cwd, ".spider"));
  const broken = join(f.cwd, ".spider", "project.db");
  writeFileSync(broken, "not a database");
  const options = { root: f.root, globalDb: f.global, config: readLocalIdentity(f.root), limits: DEFAULT_LIMITS, transport: {} } as RelocateAdapterOptions;
  expect(await createRelocateAdapters(options).ports.initialSource!(sessionId)).toMatchObject({ ok: false, refusal: { code: "source-binding-unproved" } });
  expect(existsSync(join(f.cwd, ".spider", "repo.db"))).toBe(false);
  expect(f.global.prepare("SELECT * FROM projects").all()).toEqual([]);
  expect(readFileSync(broken, "utf8")).toBe("not a database");
});

it("writes a queued move refusal to stderr in a headless session", async () => {
  const f = fixture({ headless: true });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await f.finishTurn();
  expect(stderr).toHaveBeenCalledWith("Destination unavailable. Check the destination.\n");
  expect(f.notices).toEqual([]);
});

it("ignores an ownerless job in another registered project", async () => {
  const f = fixture();
  startLocalJob(f, "");
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledOnce();
});

it.each(["disconnected", "unknown"] as const)("queues a move with a warning for a remote job that is %s", async phase => {
  const f = fixture();
  startRemoteJob(f, phase);
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  expect(f.notices).toEqual([expect.stringMatching(/remote.*job/i)]);
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledOnce();
});

it("refuses a move when a disconnected remote job has conflicting exit evidence", async () => {
  const f = fixture();
  startRemoteJob(f, "disconnected", true);
  expect(await f.request()).toMatchObject({ isError: true, details: { code: "background-jobs-running" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it.each([
  ...(["queued", "running", "paused"] as const).flatMap(status => [
    { status, startedAge: 60_000, eventAges: [1_000], blocked: false },
    { status, startedAge: null, eventAges: [60_000], blocked: false },
    { status, startedAge: null, eventAges: [60_000, 1_000], blocked: true },
    { status, startedAge: 29_999, eventAges: [], blocked: true },
    { status, startedAge: 30_000, eventAges: [], blocked: false },
    { status, startedAge: null, eventAges: [], blocked: false },
  ]),
  { status: "waiting", startedAge: 60_000, eventAges: [60_000], blocked: true },
  { status: "waiting", startedAge: null, eventAges: [], blocked: true },
])("checks a PID-less $status run with start age $startedAge and events $eventAges", async ({ status, startedAge, eventAges, blocked }) => {
  const f = fixture();
  startSubagent(f);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const db = openDbAt(join(f.root, "routed.db"), "worktree");
  try {
    const { id } = db.prepare("SELECT id FROM runs WHERE session_id=?").get(sessionId) as { id: string };
    db.prepare("UPDATE runs SET status=?, pid=NULL, started_at=? WHERE id=?").run(status, startedAge === null ? null : now - startedAge, id);
    db.prepare("DELETE FROM run_events WHERE run_id=?").run(id);
    for (const age of eventAges) db.prepare("INSERT INTO run_events (run_id,session_id,ts,type) VALUES (?,?,?,'status')").run(id, sessionId, now - age);
  } finally { db.close(); }
  const result = await f.request();
  expect(result).toMatchObject(blocked ? { isError: true, details: { code: "subagents-running" } }
    : { isError: false, details: { queued: true } });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledTimes(blocked ? 0 : 1);
});

it("queues a move when the routed child PID has been reused", async () => {
  const f = fixture();
  startSubagent(f);
  const db = openDbAt(join(f.root, "routed.db"), "worktree");
  try { db.prepare("UPDATE runs SET pid=?, pid_start_time='old-birth'").run(process.pid); }
  finally { db.close(); }
  vi.spyOn(jobIdentity, "processStartIdentity").mockReturnValue("new-birth");
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledOnce();
});

it("queues a move when a recorded run database no longer exists", async () => {
  const f = fixture();
  startSubagent(f);
  rmSync(join(f.root, "routed.db"));
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledOnce();
});

it.each([
  ["a running subagent", startSubagent, "subagents-running"],
  ["a local background job", startLocalJob, "background-jobs-running"],
  ["a remote background job", startRemoteJob, "background-jobs-running"],
] as const)("refuses and leaves nothing queued with %s", async (_name, start, code) => {
  const f = fixture();
  start(f);
  expect(await f.request()).toMatchObject({ isError: true, details: { code } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it.each(["pending", "control-only", "blocked"] as const)("refuses an unhomed session with %s admission", async admissionKind => {
  const f = fixture({ unhomed: true, admissionKind });
  expect(await f.request()).toMatchObject({ isError: true, details: { code: "not-local-home" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it.each([
  ["in RPC mode", { mode: "rpc" }, () => {}],
  ["without a UI", { headless: true, mode: "tui" }, () => {}],
  ["outside a Herdr pane", {}, () => vi.stubEnv("HC_TERMINAL_ID", undefined)],
  ["in a finished Herdr pane", {}, f => { f.pane.state = "finished"; }],
  ["when Herdr cannot answer", {}, f => f.herdr.mockRejectedValue(new Error("Herdr is unavailable"))],
] satisfies [string, Parameters<typeof fixture>[0], (f: ReturnType<typeof fixture>) => unknown][])("refuses an unhomed session %s without queueing a move", async (_scenario, options, arrange) => {
  const f = fixture({ unhomed: true, ...options });
  arrange(f);
  const result = await f.request();
  expect(result).toMatchObject({ isError: true, details: { code: "herdr-pane-required" } });
  expect(result.details).not.toHaveProperty("queued");
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it.each(["matched", "reused lock", "reparented", "missing descendant"] as const)("checks a shell-started self-move with %s", async mode => {
  const f = fixture({ unhomed: true });
  f.pane.pid = process.pid + 1;
  vi.spyOn(jobIdentity, "processStartIdentity").mockReturnValue("current-birth");
  vi.spyOn(idLock, "localBootId").mockResolvedValue("boot");
  vi.spyOn(idLock, "inspectIdLock").mockResolvedValue({ identity: { pid: process.pid, startIdentity: mode === "reused lock" ? "old-birth" : "current-birth" },
    bootId: "boot", pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null });
  vi.spyOn(localProcess, "localProcessTree").mockResolvedValue({ descendants: mode === "missing descendant" ? [] :
    [{ pid: process.pid, startIdentity: "current-birth", command: "pi", ...(mode === "reparented" ? { ancestryVerified: false as const } : {}) }], groups: [] });
  const result = await f.request();
  if (mode === "matched") expect(result).toMatchObject({ isError: false, details: { queued: true } });
  else expect(result).toMatchObject({ isError: true, details: { code: "herdr-pane-required" } });
  await f.finishTurn();
  expect(f.relocate).toHaveBeenCalledTimes(mode === "matched" ? 1 : 0);
});

it("refuses an unhomed admission with a legacy home row", async () => {
  const f = fixture({ unhomed: true });
  f.global.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,updated_at) VALUES (?,?,7,1)").run(sessionId, mac);
  expect(await f.request()).toMatchObject({ isError: true, details: { code: "not-local-home" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("refuses a session whose admitted home row is missing", async () => {
  const f = fixture({ unhomed: true });
  f.admitted.home = { sessionId, machineId: mac, epoch: 7, state: "running", destination: null, moveId: null, updatedAt: 1 };
  const result = await f.request();
  expect(result).toMatchObject({ isError: true, details: { code: "not-local-home" } });
  expect(result.content).toContainEqual({ type: "text", text: expect.stringMatching(/spider roam status.*spider roam relocate.*Mac/) });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("refuses a subagent child even with a matching Herdr pane", async () => {
  const f = fixture({ unhomed: true });
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(await f.request()).toMatchObject({ isError: true, details: { code: "not-active-session" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("drops a queued unhomed request if a home appears before settlement", async () => {
  const f = fixture({ unhomed: true });
  expect(await f.request()).toMatchObject({ isError: false, details: { queued: true } });
  await f.emit("agent_end");
  f.global.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(sessionId, mac);
  f.admitted.home = { sessionId, machineId: mac, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 1 };
  await f.emit("agent_settled");
  expect(f.notices).toEqual([expect.stringMatching(/home changed/i)]);
  expect(f.relocate).not.toHaveBeenCalled();
});

it.each([
  ["a running subagent", startSubagent, "subagents-running"],
  ["a local background job", startLocalJob, "background-jobs-running"],
] as const)("refuses an unhomed session with %s", async (_name, start, code) => {
  const f = fixture({ unhomed: true });
  start(f);
  expect(await f.request()).toMatchObject({ isError: true, details: { code } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("tells a box-homed session to move from the Mac and queues nothing", async () => {
  const f = fixture({ role: "box" });
  const result = await f.request("mac");
  expect(result).toMatchObject({ isError: true, details: { code: "mac-hub-required" } });
  expect(result.content).toContainEqual({ type: "text",
    text: expect.stringContaining(`This session is on ${alias}. Move it from the Mac: spider roam relocate ${sessionId} mac.`) });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("drops a queued request if the authoritative home changes before settlement", async () => {
  const f = fixture();
  expect(await f.request()).toMatchObject({ isError: false });
  f.global.prepare("UPDATE session_homes SET machine_id=?, epoch=8 WHERE session_id=?").run(box, sessionId);
  await f.finishTurn();
  expect(f.notices).toEqual([expect.stringMatching(/home changed/i)]);
  expect(f.relocate).not.toHaveBeenCalled();
});

it("drops a queued request if background work starts later in the same turn", async () => {
  const f = fixture();
  expect(await f.request()).toMatchObject({ isError: false });
  startLocalJob(f);
  await f.finishTurn();
  expect(f.notices).toEqual([expect.stringMatching(/background job/i)]);
  expect(f.relocate).not.toHaveBeenCalled();
});

it("does not treat --check as a self-move destination", async () => {
  const f = fixture();
  expect(await f.request("--check")).toMatchObject({ isError: true, details: { code: "invalid-arguments" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});

it("does not accept a session override", async () => {
  const f = fixture();
  expect(await f.request(alias, { session: "other-session" })).toMatchObject({ isError: true, details: { code: "invalid-arguments" } });
  await f.finishTurn();
  expect(f.relocate).not.toHaveBeenCalled();
});
