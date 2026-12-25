import { chmodSync, mkdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendRunEvent, migrate, openDb, paths } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { localEntries, writeLocal } from "@spider/db-core/roam/local-state";
import type { MachineId } from "@spider/db-core/roam/types";
import * as hc from "@spider/herdr/client/hc";
import { serveRelocateShutdown } from "../../../host/src/roam/relocate-control";
import { emitStatus } from "../../../subagents/src/run-events";
import { RunStore } from "../../../subagents/src/run-store";
import { DEFAULT_LIMITS, disabledIntercom, type Operation } from "../contracts";
import { createHomeStore } from "../relocate/home";
import { createLocalIO, createLocalRuntime, type LocalIO } from "../relocate/local";
import { queueStopMode } from "../relocate/local-stop";
import * as writers from "../relocate/local-writers";
import { requestSessionControl, sessionControlPath } from "../session-socket";
import type { RelocateAdapterOptions, RelocateHome, RunningHome, SessionId, StoppedHome } from "../relocate/types";

const machine = "11111111-1111-4111-8111-111111111111" as MachineId;
const hub = "22222222-2222-4222-8222-222222222222" as MachineId;
const id = "session-to-stop" as SessionId;
const other = "session-to-keep" as SessionId;
const running: RunningHome = { sessionId: id, machineId: machine, epoch: 7, state: "running", destination: null, moveId: null, updatedAt: 7 };
const stopped: StoppedHome = { ...running, epoch: 8, state: "stopped", updatedAt: 8 };
const pid = 83001, child = 83002, otherSessionPid = 83003, unclassified = 83004;
const bootA = "f22f2604-548d-421d-b5cb-9f31d7b50bd1";
const bootB = "9556da36-1481-49f7-86c6-53bdcb282dd1";
const cleanup: Array<() => void> = [];
vi.mock("@spider/herdr/client/hc", { spy: true });
vi.mock("../relocate/local-writers", { spy: true });
afterEach(() => {
  vi.mocked(writers.scanBackgroundScratch).mockReset();
  vi.mocked(hc.observeCoreIdentity).mockReset();
  vi.mocked(hc.invokeCli).mockReset();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(readyMs = 15_000) {
  const global = createReplica("global", machine), project = createReplica("worktree", machine);
  cleanup.push(global.close, project.close);
  const checkout = join(global.root, "checkout"), file = join(global.root, "session.jsonl"), key = project.storeKey;
  mkdirSync(checkout);
  writeFileSync(file, "", { mode: 0o600 });
  global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(checkout);
  writeLocal(global.db, "mapping-redirect", key, project.db.raw.name);
  recordLocation(global.db, { sessionId: id, stores: ["global", key], home: null, cwd: checkout, file });
  for (const session of [id, other]) {
    project.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(session);
    project.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(session);
  }
  const homes = createHomeStore({ db: global.db, hubMachineId: hub, localMachineId: machine });
  function replicate(home: RelocateHome | null) {
    global.db.prepare("DELETE FROM session_homes WHERE session_id=?").run(id);
    if (home) global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,state,destination,move_id,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run(home.sessionId, home.machineId, home.epoch, home.state, home.destination, home.moveId, home.updatedAt);
  }
  replicate(running);
  let now = 0;
  const timers = new Map<() => void, number>();
  function advance(ms: number) {
    now += ms;
    for (const [fn, at] of timers) if (at <= now) { timers.delete(fn); fn(); }
  }
  const unused = (): never => { throw new Error("Unexpected unrelated effect"); };
  const journal = {} as RelocateAdapterOptions["journal"];
  const limits = { ...DEFAULT_LIMITS, readyMs };
  const git: RelocateAdapterOptions["git"] = { run: unused, journal, limits, scratch: global.root, worktreeCommand: null };
  const options: RelocateAdapterOptions = {
    root: global.root, globalDb: global.db, homes, journal, git, limits,
    config: { enabled: true, role: "box", machineId: machine, hubMachineId: hub, peers: [], discoveryRoots: [], coreUnit: "core", syncMs: 120000, limits, intercom: disabledIntercom() },
    sync: { start: unused, stop: unused, sync: unused, barriers: unused },
    transport: { resolve: unused, bootstrapProbe: unused, exec: unused, run: unused, read: unused, write: unused },
    clock: { now: () => now, later(ms, fn) { timers.set(fn, now + ms); return () => { timers.delete(fn); }; } },
    workspaceImport: { ...git, resolveCommonRepository: unused, lastExportedSnapshot: unused, verifiedArtifactPath: unused },
  };
  const processes = new Map<number, { startIdentity: string; pi: boolean }>([[otherSessionPid, { startIdentity: "other-pi", pi: true }]]);
  const descendants = new Map<number, number[]>();
  const effects: Array<[number, "shutdown" | "SIGTERM" | "SIGKILL", number]> = [];
  let lock: Awaited<ReturnType<LocalIO["inspect"]>> = null;
  let terminals: Awaited<ReturnType<LocalIO["terminals"]>> = [];
  let lease: { pid: number; startIdentity: string; bootId?: string } | null = null;
  let boot = bootA;
  let fullCheckCount = 0;
  const behavior = {
    pause: async (_ms: number) => {},
    signal: async (_pid: number) => {},
    shutdown: async (_operation: Operation, _timeoutMs?: number): Promise<boolean> => true,
    launch: async (): Promise<{ terminal: string }> => { throw new Error("Lost launch reply"); },
  };
  const add = (pid: number, startIdentity: string, pi = true) => processes.set(pid, { startIdentity, pi });
  const label = (ownerPid = pid, epoch = 7, source = machine, terminal = `pi-${ownerPid}`) => {
    terminals = [{ terminal, state: "live", pid: ownerPid, owned: true,
      launch: { sessionId: id, machineId: source, epoch, cwd: checkout, file } }];
  };
  function owner(ownerPid = pid, birth = "pi-birth") {
    add(ownerPid, birth);
    lock = { identity: { pid: ownerPid, startIdentity: birth }, bootId: boot,
      pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null };
    lease = { pid: ownerPid, startIdentity: birth, bootId: boot };
    label(ownerPid);
  }
  function exit(ownerPid = pid) {
    processes.delete(ownerPid);
    if (lock?.identity.pid === ownerPid) lock = null;
    if (lease?.pid === ownerPid) lease = null;
    terminals = terminals.filter(t => t.pid !== ownerPid);
  }
  const io: LocalIO & { bootId(): Promise<string>; fileLease(file: string): Promise<typeof lease> } = {
    bootId: async () => boot,
    fileLease: async checked => { fullCheckCount++; expect(checked).toBe(file); return lease; },
    inspect: async () => lock,
    removeStaleLock: async () => { lock = null; },
    probe: async pid => { const p = processes.get(pid); return p ? { kind: "live", ...p } : { kind: "absent" }; },
    tree: async root => {
      fullCheckCount++;
      return { groups: [], descendants: (descendants.get(root) ?? []).flatMap(pid => {
        const p = processes.get(pid);
        return p ? { pid, startIdentity: p.startIdentity, command: p.pi ? "pi" : "shell" } : [];
      }) };
    },
    groupBlockers: unused,
    writerBlockers: async (_id, _placement, requireCheckout) => {
      if (requireCheckout) unused();
      return [];
    },
    shutdown: async (operation, timeout) => { effects.push([now, "shutdown", Number((operation.args.owner as { pid?: number } | undefined)?.pid)]); return { delivered: await behavior.shutdown(operation, timeout) }; },
    signal: async (pid, signal) => { effects.push([now, signal, pid]); await behavior.signal(pid); },
    pause: async ms => { advance(ms); await behavior.pause(ms); },
    terminals: async () => terminals,
    launch: () => behavior.launch(),
  };
  const runtime = createLocalRuntime(options, io);
  const placement = { sessionId: id, machineId: machine, cwd: checkout, file, stores: ["global", key],
    repoKey: "fixture-repo", workspaceId: "fixture-workspace", repository: checkout, historyMachine: machine } as const;
  const run = (name: string, pid: number, birth: string | null, session = id, hostPid = 83001,
    status = "running", endedAt: number | null = null, origin = machine) => project.db.prepare(`INSERT INTO runs(id,agent,session_id,status,pid,pid_start_time,host_pid,origin_machine,ended_at) VALUES (?,'test',?,?,?,?,?,?,?)`)
    .run(name, session, status, pid, birth, hostPid, origin, endedAt);
  return { runtime, options, io, effects, replicate, owner, exit, add, label, behavior, advance, descendants, placement, run,
    setLease: (value: typeof lease) => { lease = value; }, reboot: () => { boot = bootB; },
    advanceToNextTimer: () => advance(Math.min(...timers.values()) - now),
    fullCheckCount: () => fullCheckCount, clearCwd: () => rmdirSync(checkout),
    membership: (session = id) => project.db.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(session),
    runDb: project.db, runDbPath: project.db.raw.name,
    runStatus: (name: string) => (project.db.prepare("SELECT status FROM runs WHERE id=?").get(name) as { status: string }),
    supervisorEvent: (runId: string, directory: string, sessionId = id) => appendRunEvent(project.db, {
      runId, sessionId, ts: 100, type: "child_supervisor", payload: { version: 1, directory },
    }),
    setRunEnd: (name: string, endedAt: number) => project.db.prepare("UPDATE runs SET ended_at=? WHERE id=?").run(endedAt, name),
  };
}

it("does not signal before the exact stopped replica is durable", async () => {
  const f = fixture(); f.owner();
  f.behavior.signal = async pid => f.exit(pid);
  const beforeReplica = await f.runtime.enforceStopped(stopped);
  expect(f.effects).toEqual([]);
  expect(beforeReplica).toMatchObject({ home: running, evidence: { kind: "pending" } });
  f.replicate(null);
  expect(await f.runtime.observeStopped(stopped)).toMatchObject({ home: null, bootId: bootA, evidence: { kind: "pending" } });
  f.replicate({ ...stopped, updatedAt: 80 });
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
  f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
});

it("a wedged shutdown socket costs at most five seconds", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const root = join(paths.scratch("worktree", process.cwd()), "s5w");
  const path = sessionControlPath(root, id), sockets = new Set<Socket>();
  mkdirSync(root, { mode: 0o700, recursive: true });
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const data = deferred<string>();
  const server = createServer(socket => {
    sockets.add(socket); socket.once("close", () => sockets.delete(socket));
    let input = "";
    socket.on("data", bytes => { input += bytes.toString(); if (input.endsWith("\n")) data.resolve(input); });
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(path, done); });
  try {
    chmodSync(path, 0o600);
    const timeouts: Array<number | undefined> = [];
    f.behavior.shutdown = async (operation, timeoutMs) => {
      timeouts.push(timeoutMs);
      return (await requestSessionControl(root, operation, { timeoutMs })).code === 0;
    };
    f.behavior.pause = async () => { await data.promise; };
    f.behavior.signal = async target => { if (f.effects.at(-1)?.[1] === "SIGKILL") f.exit(target); };
    expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
    expect(timeouts).toEqual([5_000]);
    expect(f.effects).toEqual([[0, "shutdown", pid], [5_000, "SIGTERM", pid], [10_000, "SIGKILL", pid]]);
    expect(JSON.parse(await data.promise)).toMatchObject({ op: "shutdown", operation: { expectedEpoch: 8,
      args: { homeState: "stopped", sessionId: id, homeMachineId: machine, owner: { pid, startIdentity: "pi-birth", bootId: bootA } } } });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("hard stop verifies absence, not signal delivery", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "owned-child"); f.add(unclassified, "tool-shell", false);
  f.run("owned-run", child, "owned-child"); f.run("other-run", otherSessionPid, "other-pi", other, otherSessionPid);
  const jobId = "20261128T000000Z-deadbeef", detachedJobPid = 83007, nestedJobPid = 83008;
  const jobDirectory = join(f.placement.cwd, ".spider", "scratch", "bg", jobId);
  mkdirSync(jobDirectory, { mode: 0o700, recursive: true });
  const manifest = { schema: 1, id: jobId, cwd: f.placement.cwd, ownerSessionId: id, argv: ["node"], windowsHide: true,
    startedAt: "2026-11-28T00:00:00.000Z" };
  writeFileSync(join(jobDirectory, "job.json"), JSON.stringify({ ...manifest, childPid: process.pid, supervisorPid: detachedJobPid }));
  f.add(detachedJobPid, "detached-job", false); f.add(nestedJobPid, "nested-job");
  // Even a matching local run birth is not authority inside a detached tree.
  f.run("detached-child-row", nestedJobPid, "nested-job", id, detachedJobPid);
  f.descendants.set(pid, [child, unclassified, detachedJobPid, nestedJobPid]);
  f.descendants.set(detachedJobPid, [nestedJobPid]);
  f.behavior.signal = async target => { if (target === pid || target === unclassified) f.exit(target); };
  queueStopMode(f.options.globalDb, stopped, "hard");
  queueStopMode(f.options.globalDb, stopped, "graceful");
  const whileChildSurvives = await f.runtime.enforceStopped(stopped);
  expect(whileChildSurvives.evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", child], [0, "SIGKILL", unclassified]]);
  expect(f.runStatus("owned-run")).toEqual({ status: "running" });
  expect(f.membership()).toEqual({ state: "active", epoch: 7 });
  f.add(child, "replacement-not-the-run", false); f.exit(nestedJobPid);
  const restartedRuntime = createLocalRuntime(f.options, f.io);
  const whileJobSurvives = await restartedRuntime.enforceStopped(stopped);
  expect(whileJobSurvives.evidence).toMatchObject({ kind: "pending", blockers: [{ kind: "job", id: jobId }] });
  expect(f.runStatus("owned-run")).toEqual({ status: "cancelled" });
  f.exit(detachedJobPid);
  writeFileSync(join(jobDirectory, "exit.json"), JSON.stringify({ schema: 1, state: "exited", exitCode: 0, signal: null }));
  writeFileSync(join(jobDirectory, "job.json"), JSON.stringify(manifest));
  expect((await restartedRuntime.enforceStopped(stopped)).evidence).toEqual({ kind: "confirmed", owner: { pid, startIdentity: "pi-birth", bootId: bootA } });
  expect(f.membership()).toEqual({ state: "frozen", epoch: 8 });
  expect(f.membership(other)).toEqual({ state: "active", epoch: 7 });
  expect(f.runStatus("other-run")).toEqual({ status: "running" });
  expect(f.effects.map(effect => effect[2])).toEqual([pid, child, unclassified]);
});

const hostedRun = "edc1b087-4543-4ea6-91a6-f68ff71e8380";
const supervisor = 83020, holder = 83021, hostedTool = 83022;
const supervisorBirth = "supervisor-birth", childBirth = "hosted-child-birth";

function hostedFixture({ event = true, stateFile = true, origin = machine } = {}) {
  const f = fixture(); f.owner(); f.label(pid, 7, machine, "t2"); f.replicate(stopped);
  f.add(holder, "holder-birth", false); f.add(supervisor, supervisorBirth, false); f.add(child, childBirth);
  // The holder is the native terminal PID, not the supervisor and not a target.
  f.descendants.set(holder, [supervisor, child]);
  f.descendants.set(supervisor, [child]);
  f.run(hostedRun, child, childBirth, id, supervisor, "running", null, origin);
  const directory = join(f.placement.cwd, ".spider", "scratch", "sa", "edc1b087-454");
  const path = join(directory, "state.json");
  const state = { version: 1, directory, dbPath: f.runDbPath, runId: hostedRun, sessionId: id,
    supervisorPid: supervisor, supervisorStartTime: supervisorBirth, childPid: child, childStartTime: childBirth,
    herdrTerminal: "t3", token: "0".repeat(64), socket: join(directory, "s"), ownerPid: pid };
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const writeState = (changes = {}) => writeFileSync(path, JSON.stringify({ ...state, ...changes }), { mode: 0o600 });
  if (stateFile) writeState();
  if (event) f.supervisorEvent(hostedRun, directory);

  const terminal = { address: "t3", state: "live", pid: holder, created_ms: 90, identity: "terminal-t3", cwd: f.placement.cwd,
    argv: ["/usr/bin/node", "--input-type=module", "-e", "/* hosted launcher */", "/fixture/herdr/subagent-supervisor.mjs",
      join(directory, "request.json"), join(directory, "supervisor.log")] };
  const core = { coreId: "same-core" as Awaited<ReturnType<typeof hc.observeCoreIdentity>>["coreId"],
    socket: join(f.options.root, "hc.sock"), sessionNamespace: "fixture" };
  let afterGet = () => core;
  vi.mocked(hc.observeCoreIdentity).mockResolvedValue(core);
  vi.mocked(hc.invokeCli).mockImplementation(async (_binary, argv) => {
    if (argv[0] !== "get" || argv[1] !== "t3") throw new Error("Unexpected Herdr read");
    vi.mocked(hc.observeCoreIdentity).mockImplementation(async () => afterGet());
    return terminal;
  });
  f.io.durableTerminal = createLocalIO(f.options).durableTerminal;
  return { ...f, directory, path, writeState, terminal, replaceCore: () => { afterGet = () => ({ ...core, coreId: "replaced-core" as typeof core.coreId }); } };
}

function hostedStatuses(f: ReturnType<typeof hostedFixture>): string[] {
  return (f.runDb.prepare("SELECT json_extract(payload,'$.status') AS status FROM run_events WHERE run_id=? AND type='status' ORDER BY id")
    .all(hostedRun) as { status: string }[]).map(event => event.status);
}

it.each(["child", "supervisor"] as const)("Kill now wins against the hosted %s exit writer", async writer => {
  const f = hostedFixture();
  const writerDb = openDb(f.runDbPath, { fileMustExist: true, checkpointOnClose: false });
  cleanup.push(() => writerDb.close());
  f.behavior.signal = async target => {
    if (target === supervisor) {
      if (writer === "child") {
        f.exit(supervisor); // EOF can reach the child before Core reaches its signal.
        writerDb.transaction(() => {
          // Same PID and active-status guard as the child's shutdown reporter.
          const changed = writerDb.prepare(`UPDATE runs SET status='failed', ended_at=100, result='RPC stdin closed'
            WHERE id=? AND pid=? AND status IN ('queued','running','paused')`).run(hostedRun, child).changes;
          if (changed) emitStatus(writerDb, { runId: hostedRun, sessionId: id, status: "failed" });
        })();
      } else {
        // A supervisor can begin handling exit before the hard signal takes effect.
        if (new RunStore(writerDb).finish(hostedRun, { status: "failed", result: "Child exited" }))
          emitStatus(writerDb, { runId: hostedRun, sessionId: id, status: "failed" });
      }
    }
    f.exit(target);
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("restores the hosted run after the first signal is rejected, and can retry", async () => {
  const f = hostedFixture(); f.exit();
  f.runDb.prepare("UPDATE runs SET status='paused', ended_at=42, result='previous result' WHERE id=?").run(hostedRun);
  f.options.globalDb.prepare("INSERT INTO run_routes VALUES (?,?,?)").run(hostedRun, id, f.runDbPath);
  const row = () => f.runDb.prepare("SELECT status, ended_at, result FROM runs WHERE id=?").get(hostedRun);
  const route = () => f.options.globalDb.prepare("SELECT db_path FROM run_routes WHERE run_id=?").get(hostedRun);
  let atSignal: unknown;
  f.behavior.signal = async () => {
    atSignal = row();
    throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", reason: expect.stringContaining("EPERM") });
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(atSignal).toMatchObject({ status: "cancelled" });
  expect(row()).toEqual({ status: "paused", ended_at: 42, result: "previous result" });
  expect(route()).toEqual({ db_path: f.runDbPath });
  expect(hostedStatuses(f)).toEqual(["cancelled", "paused"]);
  f.behavior.signal = async target => f.exit(target);
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(route()).toBeUndefined();
  expect(hostedStatuses(f)).toEqual(["cancelled", "paused", "cancelled"]);
});

it("restores the hosted run if the boot check fails after cancellation and before the first signal", async () => {
  const f = hostedFixture(); f.exit();
  const bootId = f.io.bootId;
  let rebooted = false;
  f.io.bootId = async () => {
    if (f.runStatus(hostedRun).status === "cancelled") { f.reboot(); rebooted = true; }
    return bootId();
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", reason: expect.stringContaining("boot changed") });
  expect(rebooted).toBe(true);
  expect(f.effects).toEqual([]);
  expect(f.runStatus(hostedRun).status).toBe("running");
  expect(hostedStatuses(f)).toEqual(["cancelled", "running"]);
});

it("does not resurrect a hosted run when both processes finish during the last recheck", async () => {
  const f = hostedFixture(); f.exit();
  const writerDb = openDb(f.runDbPath, { fileMustExist: true, checkpointOnClose: false });
  cleanup.push(() => writerDb.close());
  const probe = f.io.probe;
  let finished = false;
  f.io.probe = async target => {
    if (!finished && f.runStatus(hostedRun).status === "cancelled") {
      finished = true;
      writerDb.transaction(() => {
        const changed = writerDb.prepare(`UPDATE runs SET status='done', ended_at=100, result='Natural exit'
          WHERE id=? AND pid=? AND status IN ('queued','running','paused')`).run(hostedRun, child).changes;
        if (changed) emitStatus(writerDb, { runId: hostedRun, sessionId: id, status: "done" });
      })();
      f.exit(supervisor); f.exit(child);
    }
    return probe(target);
  };
  queueStopMode(f.options.globalDb, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(finished).toBe(true);
  expect(f.effects).toEqual([]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("does not scan Herdr ownership between hosted cancellation and the first signal", async () => {
  const f = hostedFixture(); f.exit();
  const terminals = f.io.terminals;
  f.io.terminals = async (...args) => {
    if (f.runStatus(hostedRun).status === "cancelled" && !f.effects.length) throw new Error("Slow ownership read");
    return terminals(...args);
  };
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("uses the hosted discovery locations again for cancellation within the original budget", async () => {
  const f = hostedFixture(); f.exit();
  f.options.globalDb.prepare("UPDATE roam_locations SET cwd=? WHERE session_id=?").run(f.options.root, id);
  f.options.limits = { ...f.options.limits, readyMs: 11_000 };
  f.options.git.run = async (cwd, argv) => {
    if (cwd !== f.options.root || argv.join(" ") !== "git rev-parse --show-toplevel") throw new Error("Unexpected Git call");
    f.advance(3_000);
    return Buffer.from(cwd);
  };
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[9_000, "SIGKILL", supervisor]]);
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("keeps hosted cancellation when the budget expires after calling signal", async () => {
  const f = hostedFixture(); f.exit();
  f.behavior.signal = async target => {
    f.exit(target);
    f.advance(f.options.limits.readyMs);
  };
  queueStopMode(f.options.globalDb, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", reason: expect.stringContaining("ran out of time") });
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("signals freshly verified hosted processes but does not confirm with its own unreadable proof", async () => {
  const f = hostedFixture(); f.exit();
  f.options.globalDb.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('',?,0)")
    .run(`spider-local:relocate-stop-proof:[${JSON.stringify(id)},`);
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("does not undo a changed cancellation after the first signal is rejected", async () => {
  const f = hostedFixture(); f.exit();
  f.behavior.signal = async () => {
    f.runDb.prepare("UPDATE runs SET ended_at=300 WHERE id=?").run(hostedRun);
    throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending",
    reason: expect.stringMatching(/EPERM.*could not be restored/) });
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(f.runDb.prepare("SELECT status, ended_at FROM runs WHERE id=?").get(hostedRun)).toEqual({ status: "cancelled", ended_at: 300 });
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it.each(["delivered", "ESRCH"] as const)("keeps cancellation after %s at the supervisor even if the child signal fails", async outcome => {
  const f = hostedFixture(); f.exit();
  f.behavior.signal = async target => {
    if (target === child) throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    f.exit(target);
    if (outcome === "ESRCH") throw Object.assign(new Error("No such process"), { code: "ESRCH" });
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", reason: expect.stringContaining("EPERM") });
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("rebinds a surviving hosted pair after Core has cancelled its run", async () => {
  const f = hostedFixture(); f.exit();
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(await f.io.probe(child)).toMatchObject({ kind: "live" });
  // The saved capture cannot contain work forked after the first attempt.
  f.add(hostedTool, "new-hosted-tool", false);
  f.descendants.set(supervisor, [child, hostedTool]);
  f.behavior.signal = async target => f.exit(target);
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", supervisor], [0, "SIGKILL", child], [0, "SIGKILL", hostedTool]]);
  expect(hostedStatuses(f)).toEqual(["cancelled"]);
});

it("Kill now stops separately hosted workers before confirming their run and reports a held job", async () => {
  const f = hostedFixture();
  f.add(hostedTool, "hosted-tool", false);
  const jobPid = 83023, jobChild = 83024, foreignChild = 83025, foreignSupervisor = 83026, holderSibling = 83027;
  const jobId = "20261128T000000Z-deadbeef";
  f.add(jobPid, "job-supervisor", false); f.add(jobChild, "job-child", false);
  f.add(foreignChild, "foreign-child"); f.add(foreignSupervisor, "foreign-supervisor", false);
  f.add(holderSibling, "unrelated-holder-child", false);
  f.run("foreign-run", foreignChild, "foreign-child", id, foreignSupervisor, "running", null, hub);
  f.supervisorEvent("foreign-run", f.directory);
  f.descendants.set(supervisor, [hostedTool, jobChild, jobPid, child]);
  f.descendants.set(holder, [supervisor, hostedTool, jobChild, jobPid, child, holderSibling]);
  f.descendants.set(jobPid, [jobChild]);
  let held = true;
  vi.mocked(writers.scanBackgroundScratch).mockImplementation(async () => ({
    complete: true,
    excludedRoots: new Set(held ? [jobPid] : []),
    blockers: held ? [{ id: jobId, description: "held job", excludedRoots: [jobPid] }] : [],
  }));
  const statusAtEffect: string[] = [], statusAtAbsence: string[] = [];
  const probe = f.io.probe;
  f.io.probe = async target => {
    const result = await probe(target);
    if (target === child && result.kind === "absent") statusAtAbsence.push(f.runStatus(hostedRun).status);
    return result;
  };
  f.behavior.signal = async target => { statusAtEffect.push(f.runStatus(hostedRun).status); f.exit(target); };
  queueStopMode(f.options.globalDb, stopped, "hard");
  const result = await f.runtime.enforceStopped(stopped);
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", supervisor], [0, "SIGKILL", child], [0, "SIGKILL", hostedTool]]);
  expect(statusAtEffect).toEqual(["running", "cancelled", "cancelled", "cancelled"]);
  expect(statusAtAbsence[0]).toBe("cancelled");
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(f.runStatus("foreign-run").status).toBe("running");
  expect(result.evidence).toMatchObject({ kind: "pending", blockers: [{ kind: "job", id: jobId }] });
  expect(await f.io.probe(jobPid)).toMatchObject({ kind: "live" });
  expect(await f.io.probe(jobChild)).toMatchObject({ kind: "live" });
  held = false; f.exit(jobPid); f.exit(jobChild);
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toHaveLength(4);
});

it.each(["missing event", "wrong event session", "missing state file", "different state run", "different state store", "public state file",
  "symlinked state file", "finished terminal", "changed core", "different terminal launch", "wrong terminal ancestry",
  "reused supervisor PID", "reused child PID", "pre-terminal run event"] as const)("keeps a hosted run pending without signal authority: %s", async gap => {
  const f = hostedFixture({ event: !["missing event", "wrong event session"].includes(gap), stateFile: gap !== "missing state file" });
  switch (gap) {
    case "wrong event session": f.supervisorEvent(hostedRun, f.directory, other); break;
    case "different state run": f.writeState({ runId: "unrelated-run" }); break;
    case "different state store": f.writeState({ dbPath: join(f.placement.cwd, "foreign.db") }); break;
    case "public state file": chmodSync(f.path, 0o644); break;
    case "symlinked state file": renameSync(f.path, f.path + ".elsewhere"); symlinkSync(f.path + ".elsewhere", f.path); break;
    case "finished terminal": f.terminal.state = "finished"; break;
    case "changed core": f.replaceCore(); break;
    case "different terminal launch": f.terminal.argv[5] = "/another/launch/request.json"; break;
    case "wrong terminal ancestry": f.descendants.set(holder, []); break;
    case "reused supervisor PID": f.add(supervisor, "reused-supervisor", false); break;
    case "reused child PID": f.add(child, "reused-child"); break;
    case "pre-terminal run event": f.terminal.created_ms = 101; break;
  }
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  expect(f.runStatus(hostedRun).status).toBe("running");
});

it("does not signal a foreign-origin run even when its local launcher records match", async () => {
  const f = hostedFixture({ origin: hub });
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  expect(f.runStatus(hostedRun).status).toBe("running");
});

it("retains hosted child authority on the same boot after the supervisor exits", async () => {
  const f = hostedFixture();
  // The fake records the supervisor's SIGKILL but doesn't report exit yet.
  f.behavior.signal = async target => { if (target !== supervisor) f.exit(target); };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", supervisor]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect(await f.io.probe(supervisor)).toMatchObject({ kind: "live" });
  f.exit(supervisor); f.exit(holder); f.terminal.state = "finished";
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
});

it("retains hosted child authority across passes despite a corrupt proof for another session", async () => {
  const f = hostedFixture(); f.exit();
  f.options.globalDb.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('',?,0)")
    .run(`spider-local:relocate-stop-proof:[${JSON.stringify(other)},`);
  f.behavior.signal = async target => { if (target !== supervisor) f.exit(target); };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(await f.io.probe(supervisor)).toMatchObject({ kind: "live" });

  f.exit(supervisor); f.exit(holder); f.terminal.state = "finished";
  const runtime = createLocalRuntime(f.options, f.io);
  expect((await runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
  expect((await runtime.observeStopped(stopped)).evidence.kind).toBe("pending");
});

it("discards hosted signal authority across a boot change", async () => {
  const f = hostedFixture(); f.exit();
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  f.reboot(); f.exit(supervisor); f.exit(holder); f.terminal.state = "finished";
  f.add(child, childBirth); // Linux birth ticks may repeat on another boot.
  const result = await createLocalRuntime(f.options, f.io).enforceStopped(stopped);
  expect(result).toMatchObject({ bootId: bootB, evidence: { kind: "pending" } });
  expect(f.effects).toEqual([[0, "SIGKILL", supervisor]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
});

it("does not signal a different process that reuses the captured child's PID", async () => {
  const f = hostedFixture();
  f.behavior.signal = async target => {
    f.exit(target);
    if (target === supervisor) f.add(child, "replacement-child", false);
  };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", supervisor]]);
  expect(await f.io.probe(child)).toMatchObject({ kind: "live", startIdentity: "replacement-child" });
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
});

it("graceful Stop leaves hosted workers unsignalled and hard upgrade works after pi exits", async () => {
  const f = hostedFixture();
  f.behavior.shutdown = async () => { f.exit(); return true; };
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "shutdown", pid]]);
  expect(f.runStatus(hostedRun).status).toBe("running");
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "shutdown", pid], [0, "SIGKILL", supervisor], [0, "SIGKILL", child]]);
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
});

it("does not signal a hosted worker after an owner appears during the terminal recheck", async () => {
  const f = hostedFixture();
  const get = vi.mocked(hc.invokeCli).getMockImplementation()!;
  vi.mocked(hc.invokeCli).mockImplementation((...args) => {
    if (f.effects.length === 1) f.owner(83030, "replacement-owner");
    return get(...args);
  });
  f.behavior.signal = async target => f.exit(target);
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  expect(f.runStatus(hostedRun).status).toBe("running");
});

it("a hosted supervisor that survives its child keeps graceful Stop pending", async () => {
  const f = hostedFixture();
  f.behavior.shutdown = async () => { f.exit(); f.exit(child); return true; };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "shutdown", pid]]);
  expect(f.runStatus(hostedRun).status).toBe("running");
  f.exit(supervisor);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.runStatus(hostedRun).status).toBe("cancelled");
});

it("signals a tool child left behind by graceful pi shutdown and confirms its exit", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "tool-birth", false); f.descendants.set(pid, [child]);
  f.behavior.shutdown = async () => { f.exit(); return true; };
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "shutdown", pid], [0, "SIGTERM", child]]);
});

it("signals a verified tool child but not one whose identity cannot be rechecked", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "tool-birth", false); f.add(unclassified, "unknown-tool", false);
  f.descendants.set(pid, [child, unclassified]);
  queueStopMode(f.options.globalDb, stopped, "hard");
  const probe = f.io.probe;
  f.behavior.signal = async target => {
    f.exit(target);
    if (target === pid) f.io.probe = pid => pid === unclassified ? Promise.resolve({ kind: "unknown" }) : probe(pid);
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", blockers: [
    { kind: "check", reason: `A captured process is still present or unverified (PID ${unclassified}).` },
  ] });
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", child]]);
});

it.each(["during capture", "before the signal"] as const)("keeps a child pending when ancestry fails %s", async when => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "tool-birth", false); f.add(unclassified, "reused-pid-birth", false);
  f.descendants.set(pid, [child, unclassified]);
  const tree = f.io.tree;
  f.io.tree = async root => {
    const result = await tree(root);
    if (when === "before the signal" && !f.effects.length) return result;
    return { ...result, descendants: result.descendants.map(member => member.pid === unclassified
      ? { ...member, ancestryVerified: false } : member) };
  };
  f.behavior.signal = async target => { if (target !== pid) f.exit(target); };
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", child]]);
  f.exit(pid);
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", blockers: [
    { kind: "check", reason: `A captured process is still present or unverified (PID ${unclassified}).` },
  ] });
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", child]]);
});

it("leaves a tool child untouched until the detached job inventory can be read", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "tool-birth", false); f.descendants.set(pid, [child]);
  queueStopMode(f.options.globalDb, stopped, "hard");
  const directory = join(f.placement.cwd, ".spider", "scratch", "bg", "20261128T000000Z-bad00bad");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const manifest = join(directory, "job.json");
  writeFileSync(manifest, "bad JSON");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  unlinkSync(manifest); rmdirSync(directory);
  f.behavior.signal = async target => f.exit(target);
  const result = await f.runtime.enforceStopped(stopped);
  expect(f.effects).toEqual([[0, "SIGKILL", pid], [0, "SIGKILL", pid], [0, "SIGKILL", child]]);
  expect(result.evidence.kind).toBe("confirmed");
});

it("upgrades while shutdown is waiting without renewing a read-only observation", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.behavior.shutdown = async () => new Promise<boolean>(() => {});
  f.behavior.signal = async target => f.exit(target);
  f.behavior.pause = async () => {
    expect(await f.runtime.observeStopped(stopped)).toMatchObject({ observedAt: 0, evidence: { kind: "checking" } });
    queueStopMode(f.options.globalDb, stopped, "hard");
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects.map(effect => effect[1])).toEqual(["shutdown", "SIGKILL"]);
  expect(f.effects[1][0]).toBeLessThan(5_000);
});

it("an acknowledgement does not clear a surviving owner", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const result = await f.runtime.enforceStopped(stopped);
  expect(result.evidence.kind).toBe("pending");
  expect(f.effects).toEqual([[0, "shutdown", pid], [5_000, "SIGTERM", pid], [10_000, "SIGKILL", pid]]);
  expect(f.membership()).toEqual({ state: "active", epoch: 7 });
  f.exit();
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
});

it.each(["bare shell", "Pi launch"] as const)("checks a restored terminal when renewing Stop proof after reboot: %s", async kind => {
  const f = fixture();
  f.replicate(stopped);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  f.reboot();
  f.add(pid, "shell", false);
  const labels = { "spider.kind": "session", "spider.session": id, "spider.machine": machine, "spider.roam.epoch": "7" };
  vi.mocked(hc.invokeCli).mockImplementation(async (_binary, argv) => argv[0] === "ls"
    ? { terminals: [{ address: "restored", state: "live", pid, labels }] }
    : { address: "restored", identity: "kept-terminal", state: "live", pid, keep: true, foreground: { name: "bash" }, labels,
      cwd: f.placement.cwd, argv: kind === "bare shell" ? ["/bin/bash"] : ["pi", "--session", f.placement.file] });
  f.io.terminals = createLocalIO(f.options).terminals;
  expect(await f.runtime.observeStopped(stopped)).toMatchObject({ bootId: bootB, evidence: { kind: "pending" } });
  const want = kind === "bare shell" ? "confirmed" : "pending";
  expect(await f.runtime.enforceStopped(stopped)).toMatchObject({ bootId: bootB, evidence: { kind: want } });
  expect(await f.runtime.observeStopped(stopped)).toMatchObject({ bootId: bootB, evidence: { kind: want } });
  expect(f.effects).toEqual([]);
});

it.each([
  ["unknown child probe", false, false],
  ["unknown child probe after confirmation", false, true],
  ["unverified child ancestry", true, false],
  ["unverified child ancestry after confirmation", true, true],
] as const)("keeps Stop pending for a restored shell with %s", async (_name, unverified, confirmed) => {
  const f = fixture(); f.replicate(stopped);
  if (confirmed) expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  let gone = false;
  f.io.terminals = async () => [{ terminal: "restored", state: "live", pid, kind: "session", plainShell: true }];
  f.io.tree = async () => ({ groups: [], descendants: [{ pid: child, startIdentity: "child-birth", command: "pi",
    ...(unverified ? { ancestryVerified: false as const } : {}) }] });
  f.io.probe = async target => target === pid ? { kind: "live", startIdentity: "shell", pi: false }
    : gone ? { kind: "absent" } : unverified ? { kind: "live", startIdentity: "child-birth", pi: true } : { kind: "unknown" };
  if (confirmed) expect((await f.runtime.observeStopped(stopped)).evidence.kind).toBe("pending");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
  gone = true;
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([]);
});

it("late terminals invalidate the cheap confirmation after a lost launch reply", async () => {
  const f = fixture();
  expect(await f.runtime.start(running, { ...f.placement, stores: [...f.placement.stores] })).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
  f.replicate(stopped);
  const confirmed = await f.runtime.enforceStopped(stopped);
  expect(confirmed.evidence.kind).toBe("confirmed");
  const count = f.fullCheckCount();
  f.advance(300);
  expect(await f.runtime.enforceStopped(stopped)).toEqual(confirmed);
  expect(await f.runtime.observeStopped(stopped)).toEqual(confirmed);
  expect(f.fullCheckCount()).toBe(count);
  f.add(pid, "late-launch-pi"); f.label();
  expect(await f.runtime.observeStopped(stopped)).toMatchObject({ observedAt: 300, evidence: { kind: "pending" } });
  queueStopMode(f.options.globalDb, stopped, "hard");
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[300, "SIGKILL", pid]]);
  expect(f.fullCheckCount()).toBeGreaterThan(count);
});

it("does not signal a recycled PID even with the same birth value after reboot", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(child, "recycled-birth"); f.run("child-at-stop", child, "recycled-birth"); f.descendants.set(pid, [child]);
  queueStopMode(f.options.globalDb, stopped, "hard");
  f.behavior.signal = async target => { if (target === pid) f.exit(pid); };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects.map(e => e[2])).toContain(child);
  f.effects.length = 0;
  f.reboot(); f.add(child, "recycled-birth", false);
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).bootId).toBe(bootB);
  expect(f.effects.map(e => e[2])).not.toContain(child);
  f.add(child, "independent-new-birth", false);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([]);
});

it("an old shutdown cannot touch a new owner", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const release = deferred<void>(), reply = deferred<number>(), actualShutdowns: number[] = [];
  const runtimeRoot = join(paths.scratch("worktree", process.cwd()), "s5r");
  const newPid = 83005;
  const socket = await serveRelocateShutdown({ sessionId: id, machineId: machine, runtimeRoot, admittedEpoch: 9,
    home: () => f.options.homes.read(id), admittedOwner: async () => ({ pid: newPid, startIdentity: "new-owner", bootId: bootA }),
    shutdown: async () => { actualShutdowns.push(newPid); } });
  try {
    f.behavior.shutdown = async (operation, timeoutMs) => {
      await release.promise;
      const result = await requestSessionControl(runtimeRoot, operation, { timeoutMs });
      reply.resolve(result.code);
      return result.code === 0;
    };
    const newer = { ...running, epoch: 9, updatedAt: 9 };
    f.behavior.pause = async () => {
      f.exit(); f.replicate(newer); f.owner(newPid, "new-owner");
      release.resolve(); await reply.promise;
    };
    expect(await f.runtime.enforceStopped(stopped)).toMatchObject({ home: newer, evidence: { kind: "pending" } });
    expect(await reply.promise).toBe(3);
    expect(actualShutdowns).toEqual([]);
    expect(f.effects).toEqual([[0, "shutdown", pid]]);
  } finally { release.resolve(); await socket.close(); }
});

it("a future or contradictory terminal label and a conflicting lease cannot authorize a signal", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  f.label(pid, 9);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  f.label(pid, 7, hub);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  f.label(); f.setLease({ pid: otherSessionPid, startIdentity: "other-pi", bootId: bootA });
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
});

it("can stop the known displaced owner without a checkout or a live view", async () => {
  const f = fixture(); f.owner(); f.clearCwd();
  const foreign = { ...stopped, machineId: hub };
  f.replicate(foreign);
  f.io.terminals = async () => { throw new Error("Live view unavailable"); };
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(foreign)).evidence.kind).toBe("pending");
  expect(f.effects.map(effect => [effect[1], effect[2]])).toContainEqual(["SIGTERM", pid]);
});

it("bounds stalled I/O without signalling when a late read finishes", async () => {
  const f = fixture(500); f.replicate(stopped); f.owner();
  const entered = deferred<void>(), tree = deferred<Awaited<ReturnType<LocalIO["tree"]>>>();
  f.io.tree = async () => { entered.resolve(); return tree.promise; };
  const enforcing = f.runtime.enforceStopped(stopped);
  // Race the entry marker with an early reply so a missing entry point fails immediately in RED.
  expect(await Promise.race([enforcing.then(() => "settled"), entered.promise.then(() => "reading")])).toBe("reading");
  f.advance(500);
  expect((await enforcing).evidence.kind).toBe("pending");
  f.replicate({ ...running, epoch: 9, updatedAt: 9 });
  tree.resolve({ groups: [], descendants: [] });
  await new Promise<void>(done => setImmediate(done));
  expect(f.effects).toEqual([]);
});


it("does not extend the socket window for a stalled process probe", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const probe = f.io.probe, entered = deferred<void>();
  f.behavior.shutdown = async () => {
    f.io.probe = pid => { f.io.probe = probe; entered.resolve(); return new Promise(() => {}); };
    return true;
  };
  f.behavior.signal = async target => { if (f.effects.at(-1)?.[1] === "SIGKILL") f.exit(target); };
  const checking = f.runtime.enforceStopped(stopped);
  expect(await Promise.race([checking.then(() => "settled"), entered.promise.then(() => "probing")])).toBe("probing");
  // Advance to the next scheduled event. If the phase did not get its own
  // deadline, this releases the probe only when the overall budget expires.
  f.advanceToNextTimer();
  expect((await checking).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "shutdown", pid], [5_000, "SIGTERM", pid], [10_000, "SIGKILL", pid]]);
});

it("does not publish an old confirmation over a concurrently invalidated proof", async () => {
  const f = fixture(); f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  const terminals = f.io.terminals, entered = deferred<void>();
  const release = deferred<Awaited<ReturnType<LocalIO["terminals"]>>>();
  f.io.terminals = () => { f.io.terminals = terminals; entered.resolve(); return release.promise; };
  const observing = f.runtime.observeStopped(stopped);
  await entered.promise;
  f.advance(500);
  f.owner(); f.add(child, "late-child", false); f.descendants.set(pid, [child]);
  f.behavior.signal = async target => { if (target === pid) f.exit(pid); };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  release.resolve([]);
  expect(await observing).toMatchObject({ observedAt: 500, evidence: { kind: "pending" } });
});

it("proves absence by PID reuse only beyond a birthless terminal row's end-time resolution", async () => {
  const f = fixture(); f.replicate(stopped);
  const birth = 1_800_000_002_000;
  const rows = [
    ["reused", child, "done", birth - 2_000],
    ["equal", 83010, "done", birth],
    ["within-resolution", 83011, "done", birth - 500],
    ["active", 83012, "running", birth - 2_000],
    ["undated", 83013, "done", null],
  ] as const;
  for (const [name, pid, status, endedAt] of rows) {
    f.add(pid, "replacement-birth", false);
    f.run(name, pid, null, id, 83001, status, endedAt);
  }
  const probe = f.io.probe;
  f.io.probe = async pid => {
    const result = await probe(pid);
    return result.kind === "live" ? { ...result, startedAt: birth } : result;
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", blockers: [
    { kind: "check", reason: "Subagent run active has no verified absence." },
    { kind: "check", reason: "Subagent run equal has no verified absence." },
    { kind: "check", reason: "Subagent run undated has no verified absence." },
    { kind: "check", reason: "Subagent run within-resolution has no verified absence." },
  ] });
  for (const [, pid] of rows.slice(1)) f.exit(pid);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.runStatus("reused")).toEqual({ status: "done" });
  expect(f.effects).toEqual([]);
});

it("uses the local OS start time to clear a reused PID in a birthless terminal run", async () => {
  const f = fixture(); f.replicate(stopped);
  // The current worker PID is outside the stopped session and is newer than
  // the terminal row by far more than ps's whole-second resolution.
  const endedAt = Date.now() - (process.uptime() + 60) * 1_000;
  f.run("old-run", process.pid, null, id, 83001, "done", Math.floor(endedAt));
  const probe = f.io.probe, local = createLocalIO(f.options);
  f.io.probe = (pid, ...args) => pid === process.pid ? local.probe(pid, ...args) : probe(pid, ...args);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([]);
});

it("does not reuse a birthless absence proof when the terminal row's end time changes during the probe", async () => {
  const f = fixture(); f.replicate(stopped);
  const birth = 1_800_000_002_000;
  f.add(child, "replacement-birth", false);
  f.run("changing-end", child, null, id, 83001, "done", birth - 2_000);
  const probe = f.io.probe;
  f.io.probe = async pid => {
    const result = await probe(pid);
    if (pid !== child || result.kind !== "live") return result;
    f.setRunEnd("changing-end", birth);
    return { ...result, startedAt: birth };
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", blockers: [
    { kind: "check", reason: "Subagent run changing-end has no verified absence." },
  ] });
  expect(f.effects).toEqual([]);
});

it("a replacement appearing during a run probe prevents cancellation", async () => {
  const f = fixture(); f.replicate(stopped);
  f.run("unsettled-run", child, "old-child");
  const probe = f.io.probe;
  f.io.probe = target => {
    if (target === child) f.owner(83005, "replacement");
    return probe(target);
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.runStatus("unsettled-run")).toEqual({ status: "running" });
  expect(f.effects).toEqual([]);
});

it("rechecks the new boot after it invalidates a shutdown in progress", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.behavior.pause = async () => { f.exit(); f.reboot(); };
  expect(await f.runtime.enforceStopped(stopped)).toMatchObject({ bootId: bootB, evidence: { kind: "pending" } });
  expect(await f.runtime.enforceStopped(stopped)).toMatchObject({ bootId: bootB, evidence: { kind: "confirmed", owner: null } });
  expect(f.effects).toEqual([[0, "shutdown", pid]]);
});


it("retains unclassified survivors when the owner exits during the tree check", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(unclassified, "still-running", false); f.descendants.set(pid, [unclassified]);
  const tree = f.io.tree;
  f.io.tree = async target => { const snapshot = await tree(target); f.exit(pid); return snapshot; };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
  f.exit(unclassified);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
});

it("captures a local run started before the first signal", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.behavior.pause = async () => {
    f.behavior.pause = async () => {};
    f.add(child, "new-run"); f.run("new-run", child, "new-run"); f.descendants.set(pid, [child]);
  };
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "shutdown", pid], [5_000, "SIGTERM", pid], [5_000, "SIGTERM", child]]);
});

it("looks for conflicting terminal labels on the admitted PID as well as by session", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  f.io.terminals = async (_id, admittedPid) => admittedPid === pid ? [{ terminal: "other-pi", state: "live", pid,
    launch: { sessionId: other, machineId: machine, epoch: 7, file: f.placement.file, cwd: f.placement.cwd } }] : [];
  f.behavior.signal = async target => f.exit(target);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
});

it("freezes existing membership in both the checkout and its recorded store", async () => {
  const f = fixture(); f.replicate(stopped);
  const project = openDb(join(f.placement.cwd, ".spider", "project.db"));
  cleanup.push(() => project.close());
  migrate(project, "worktree", { machineId: machine, globalRoot: f.options.root });
  project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(id);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.membership()).toEqual({ epoch: 8, state: "frozen" });
  expect(project.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ epoch: 8, state: "frozen" });
});


it("a Herdr viewer labelled for the session is not mistaken for pi", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  const viewer = { address: "viewer", state: "live", pid: 83008,
    labels: { "spider.kind": "subagent-viewer", "spider.session": id, "spider.run": "viewed-run" } };
  const owner = { address: "pi", state: "live", pid, cwd: f.placement.cwd, argv: ["pi", "--session", f.placement.file],
    labels: { "spider.kind": "session", "spider.session": id, "spider.machine": machine, "spider.roam.epoch": "7" } };
  let ownerLive = true;
  vi.mocked(hc.invokeCli).mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: ownerLive ? [viewer, owner] : [viewer] };
    if (argv[0] === "get" && argv[1] === "pi") return owner;
    if (argv[0] === "get" && argv[1] === "viewer") return viewer;
    throw new Error("Unexpected Herdr read");
  });
  f.io.terminals = createLocalIO(f.options).terminals;
  f.behavior.signal = async target => { f.exit(target); ownerLive = false; };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  expect((await f.runtime.observeStopped(stopped)).evidence.kind).toBe("confirmed");
});


it.each(["invalid capture", "malformed storage"] as const)("stops a verified owner without confirming when its proof has %s", async corruption => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const db = f.options.globalDb, scope = "relocate-stop-proof";
  if (corruption === "invalid capture") {
    writeLocal(db, scope, id, { home: stopped, bootId: bootA, observedAt: 0, evidence: { kind: "checking" }, capture: { broken: true } });
  } else {
    db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('',?,0)")
      .run(`spider-local:${scope}:[${JSON.stringify(id)},`);
  }
  queueStopMode(db, stopped, "hard");
  f.behavior.signal = async target => f.exit(target);
  const result = await f.runtime.enforceStopped(stopped);
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
  expect(result.evidence).toMatchObject({ kind: "pending", blockers: [{ kind: "record", record: scope, sessionId: id }] });
  expect(f.membership()).toEqual({ epoch: 7, state: "active" });
  const [replaced] = localEntries<{ capture: { owner: { pid: number } } }>(db, scope);
  expect(replaced.value.capture.owner.pid).toBe(pid);
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("confirmed");
});

it.each(["invalid capture", "malformed storage"] as const)("keeps unreadable survivor evidence byte for byte without a fresh owner: %s", async corruption => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  f.add(unclassified, "still-running", false); f.descendants.set(pid, [unclassified]);
  f.behavior.signal = async target => { if (target === pid) f.exit(pid); };
  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  const db = f.options.globalDb, scope = "relocate-stop-proof";
  const [record] = localEntries<{ capture: unknown }>(db, scope);
  expect(record.key).toBe(id);
  const badStream = `spider-local:${scope}:` + (corruption === "invalid capture"
    ? JSON.stringify([id, { ...record.value, capture: { broken: true } }]) : `[${JSON.stringify(id)},`);
  db.prepare("UPDATE roam_cursors SET peer_stream=? WHERE peer_machine='' AND peer_stream=?").run(badStream, record.stream);
  for (let pass = 0; pass < 2; pass++) {
    expect((await createLocalRuntime(f.options, f.io).enforceStopped(stopped)).evidence.kind).toBe("pending");
    const streams = db.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' AND peer_stream LIKE ?")
      .all(`spider-local:${scope}:%`);
    expect(streams).toEqual([{ peer_stream: badStream }]);
  }
  expect(f.membership()).toEqual({ epoch: 7, state: "active" });
});


it("keeps an unreadable proof when the owner vanishes before its fresh capture is verified", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  const db = f.options.globalDb, scope = "relocate-stop-proof";
  writeLocal(db, scope, id, { home: stopped, bootId: bootA, observedAt: 0, evidence: { kind: "checking" }, capture: { broken: true } });
  const [unreadable] = localEntries(db, scope);
  const tree = f.io.tree;
  f.io.tree = async (...args) => { const captured = await tree(...args); f.exit(); return captured; };
  queueStopMode(db, stopped, "hard");

  expect((await f.runtime.enforceStopped(stopped)).evidence.kind).toBe("pending");
  expect(f.effects).toEqual([]);
  expect(localEntries(db, scope).map(row => row.stream)).toEqual([unreadable.stream]);
});

it("rechecks detached job journals after checking the captured children", async () => {
  const f = fixture(); f.owner(); f.replicate(stopped);
  queueStopMode(f.options.globalDb, stopped, "hard");
  f.add(unclassified, "short-lived", false); f.descendants.set(pid, [unclassified]);
  const jobId = "20261128T000000Z-cafef00d", directory = join(f.placement.cwd, ".spider", "scratch", "bg", jobId);
  const probe = f.io.probe;
  f.behavior.signal = async target => {
    f.exit(target);
    f.exit(unclassified);
    f.io.probe = async target => {
      if (target === unclassified) {
        f.io.probe = probe;
        mkdirSync(directory, { mode: 0o700, recursive: true });
        writeFileSync(join(directory, "job.json"), JSON.stringify({ schema: 1, id: jobId, cwd: f.placement.cwd,
          ownerSessionId: id, argv: ["node"], windowsHide: true, startedAt: "2026-11-28T00:00:00.000Z", childPid: process.pid }));
      }
      return probe(target);
    };
  };
  expect((await f.runtime.enforceStopped(stopped)).evidence).toMatchObject({ kind: "pending", blockers: [{ kind: "job", id: jobId }] });
  expect(f.membership()).toEqual({ epoch: 7, state: "active" });
  expect(f.effects).toEqual([[0, "SIGKILL", pid]]);
});
