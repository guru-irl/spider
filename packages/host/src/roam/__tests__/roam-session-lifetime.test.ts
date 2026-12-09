import { afterEach, expect, it, vi } from "vitest";
import { createExtensionRuntime, ExtensionRunner, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { chmodSync } from "node:fs";
import { createReplica } from "@spider/db-core/testutil";
import { appendRunEvent, paths } from "@spider/db-core";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig } from "@spider/roam/contracts";
import * as runtime from "@spider/roam/runtime";
import * as transport from "@spider/roam/transport";
import { RunStore } from "@spider/subagents";
import { inspectBlockers } from "../blockers.js";
import * as herdrConfig from "@spider/roam/production-hub";
import * as jobs from "../evidence.js";
import * as ownership from "../live-owner.js";
import * as bindings from "../move-runtime.js";
import * as readiness from "../move-readiness.js";
import * as control from "../control.js";
import * as relocate from "../relocate-admission.js";
import * as relocateRuntime from "@spider/roam/relocate/runtime";
import * as relocateLocal from "@spider/roam/relocate/local";
import * as relocateControl from "../relocate-control.js";
import type { RunningHome, SessionId } from "@spider/roam/relocate/types";
import { createHostSessionFixture } from "../../__tests__/fixtures/pi-events.js";
import { createAdmissionPorts, registerAdmission, type AdmissionPorts } from "../admission.js";
import { createLiveFreezePorts } from "../live.js";
import { createMoveActivation } from "../move-activation.js";
import { registerSelfMove } from "../self-move.js";

const sessionId = "session-1", machineId = "00000000-0000-4000-8000-000000000001";
const config: RoamConfig = { enabled: true, role: "hub", machineId, hubMachineId: machineId, peers: [], discoveryRoots: [],
  coreUnit: "fixture", syncMs: 1000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
const inert = { async pause() {}, async resume() {} };
const activity = { busy: () => false, bashRunning: () => false, promptOpen: () => false };
const producers = { usage: inert, embeddings: inert, organism: inert, others: [], activity };
const nonparticipant = { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function session(cleanup: (fn: () => void | Promise<void>) => void, running = false) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const replica = createReplica("global", machineId);
  cleanup(() => replica.close());
  const cwd = replica.root;
  const manager = SessionManager.create(cwd, join(cwd, "sessions"), { id: sessionId });
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const file = manager.getSessionFile()!;
  const host = createHostSessionFixture({ cwd, sessionId, sessionFile: file });
  // Use Pi's own runner so every getter and method has the real invalidation guard and error.
  const runner = new ExtensionRunner([], createExtensionRuntime(), cwd, manager, {} as never);
  runner.setUIContext({ notify() {}, getEditorText: () => "" } as never, "tui");
  if (running) runner.bindCore({} as never, { isIdle: () => false } as never);
  const ctx = runner.createContext(), pi = host.pi as unknown as ExtensionAPI;
  const emit = async (type: string, fields = {}) => {
    for (const handler of host.hooks.get(type) ?? []) await handler({ type, ...fields }, ctx);
  };
  const end = async () => { await emit("session_shutdown", { reason: "resume" }); runner.invalidate(); };
  let current: ExtensionContext | undefined;
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => machineId, knownParticipant: () => false,
    warnOnce() {}, load: async () => nonparticipant, lock: async () => async () => {}, setContext: ctx => { current = ctx; } };
  return { replica, cwd, file, manager, ctx, pi, emit, end, ports, context: () => current };
}

it("ignores a late admission refresh after the session is replaced", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  let version = "before";
  const prepare = vi.fn(async () => "pending-file" as const);
  const gate = registerAdmission(f.pi, { ...f.ports, prepare, captureVersion: () => version });
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  const admitted = gate.inspect();
  await f.end();
  version = "after";
  await expect(gate.refreshInitialHome()).resolves.toEqual(admitted);
  expect(prepare).toHaveBeenCalledOnce();
});

it("cancels a pending start rather than attempting ownership after shutdown", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  const started = deferred<void>(), loading = deferred<typeof nonparticipant>();
  const warnOnce = vi.fn(), lock = vi.fn(f.ports.lock);
  const gate = registerAdmission(f.pi, { ...f.ports, load: () => { started.resolve(); return loading.promise; },
    lockUntracked: () => true, warnOnce, lock });
  onTestFinished(() => { loading.resolve(nonparticipant); return gate.close(); });
  const pending = f.emit("session_start");
  await started.promise;
  const turn = f.emit("before_agent_start");
  await f.end();
  loading.resolve(nonparticipant);
  await expect(pending).resolves.toBeUndefined();
  await expect(turn).resolves.toBeUndefined();
  expect(warnOnce).not.toHaveBeenCalled();
  expect(lock).not.toHaveBeenCalled();
});

it("does not reopen a frozen admission after session shutdown", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  const ready = vi.fn(async () => {});
  const gate = registerAdmission(f.pi, { ...f.ports, ready, load: async () => ({ ...nonparticipant, participating: true, origin: machineId,
    states: [{ sessionId, epoch: 1, state: "active", moveId: null, freezeSeq: null }] }) });
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  await gate.freeze("move-1", 1);
  await f.end();
  await expect(gate.unfreeze("move-1", 1)).rejects.toThrow(/^Cannot verify this session's home\./);
  expect(gate.inspect().kind).toBe("control-only");
  expect(ready).toHaveBeenCalledOnce();
});

it("refuses an inspection whose live owner check outlasts the session", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  const gate = registerAdmission(f.pi, f.ports);
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  const owner = deferred<{ pid: number; startTime: string; bootId: string }>();
  vi.spyOn(ownership, "inspectLiveOwner").mockReturnValue(owner.promise);
  const live = createLiveFreezePorts({ ...producers, globalRoot: f.cwd, sessionId, machineId, context: f.context, gate,
    stores: [], routeStores: [], expectedStores: [], address: { sessionId, scopeId: null }, jobRoots: [], scratchRoots: [],
    usageRoots: { registryDb: join(f.cwd, "spider.db"), ledgerFile: join(f.cwd, "usage.db"), sessionsDir: join(f.cwd, "sessions"),
      authPath: join(f.cwd, "auth.json"), leaseDir: join(f.cwd, "leases") } });
  const inspected = live.inspect();
  await f.end();
  owner.resolve({ pid: process.pid, startTime: "fixture-start", bootId: "fixture-boot" });
  await expect(inspected).rejects.toThrow(/^Participant context unavailable$/);
});

it("keeps shell evidence if the completion file read outlasts the session", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  const worktree = createReplica("worktree", machineId);
  onTestFinished(() => worktree.close());
  const store = new RunStore(worktree.db);
  const run = store.create({ sessionId, agent: "worker" }).id;
  store.finish(run, { status: "done" });
  appendRunEvent(worktree.db, { runId: run, sessionId, ts: 1, type: "completion_delivered" });
  f.manager.appendCustomMessageEntry("spider.subagent_done", "done", true, { runId: run });
  const empty = { asks: [], pendingDispatch: [], unknownOutcomes: [], unobservedReceipts: [] };
  const evidence = inspectBlockers(f.ctx, [worktree.db], {
    sessionId, address: { sessionId, scopeId: null }, activity: { ...activity, bashRunning: ctx => ctx.sessionManager.getSessionId() === sessionId },
    broker: async () => empty, bridge: () => empty, localRoutes: async () => [], topLevelJobs: async () => [], childJobs: async () => [], localJobs: async () => [],
  });
  await f.end();
  await expect(evidence).resolves.toEqual([{ kind: "direct-shell", id: sessionId, detail: "A direct shell command is running." }]);
});

it("refuses a delayed stop for a shut down V0 session", async ({ onTestFinished }) => {
  const f = session(onTestFinished);
  const requestStop = vi.fn((context: Pick<ExtensionContext, "shutdown"> | null | undefined) => context?.shutdown());
  const ports = createAdmissionPorts({}, requestStop);
  const gate = registerAdmission(f.pi, { ...f.ports, setContext: ports.setContext });
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  const id = sessionId as SessionId;
  const home: RunningHome = { state: "running", sessionId: id, machineId, epoch: 1, moveId: null, updatedAt: 1, destination: null };
  vi.spyOn(relocateRuntime, "createV0Runtime").mockReturnValue({ options: { config }, homes: { read: async () => home }, async close() {} } as never);
  vi.spyOn(relocateLocal, "createLocalSessionMachinePorts").mockReturnValue({} as never);
  vi.spyOn(relocate, "prepareRelocateAdmission").mockResolvedValue();
  const serve = vi.spyOn(relocateControl, "serveRelocateShutdown").mockResolvedValue({ async close() {} });
  const mounted = await ports.v0Ready!(id, f.file, home, async () => null);
  onTestFinished(() => mounted?.close());
  const [{ shutdown }] = serve.mock.calls[0];
  await f.end();
  await expect(shutdown()).rejects.toThrow(/^Session context unavailable$/);
  expect(requestStop).not.toHaveBeenCalled();
});

it.for(["before lookup", "during unmanaged lookup", "during virgin-local lookup"] as const)("refuses move activation when context is lost %s", async (when, { onTestFinished }) => {
  const f = session(onTestFinished);
  const gate = registerAdmission(f.pi, f.ports);
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue(config);
  const started = deferred<void>(), lookup = deferred<Awaited<ReturnType<typeof relocate.loadRelocateAdmission>>>();
  vi.spyOn(relocate, "loadRelocateAdmission").mockImplementation(() => { started.resolve(); return lookup.promise; });
  onTestFinished(() => lookup.resolve({ kind: "unmanaged" }));
  const activate = () => createMoveActivation({ ...producers, root: f.cwd, sessionId, file: f.file, context: f.context, gate });
  if (when === "before lookup") {
    await f.end();
    await expect(activate()).rejects.toThrow("participant-context-unavailable");
  } else {
    const pending = activate();
    await started.promise;
    await f.end();
    lookup.resolve({ kind: when === "during virgin-local lookup" ? "virgin-local" : "unmanaged" });
    await expect(pending).rejects.toThrow("participant-context-unavailable");
  }
});

it.for(["readiness", "initial inspection", "shutdown"] as const)("keeps late %s bound to the outgoing move session", async (action, { onTestFinished }) => {
  const f = session(onTestFinished);
  const previous = paths.globalRoot;
  paths.globalRoot = f.cwd;
  onTestFinished(() => { paths.globalRoot = previous; });
  vi.spyOn(transport, "createTransport").mockReturnValue({} as never);
  const gate = registerAdmission(f.pi, f.ports);
  onTestFinished(() => gate.close());
  await f.emit("session_start");
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue(config);
  vi.spyOn(runtime, "openLocalCore").mockReturnValue({ root: f.cwd, db: f.replica.db, config, close() {} });
  vi.spyOn(relocate, "loadRelocateAdmission").mockResolvedValue({ kind: "unmanaged" });
  vi.spyOn(herdrConfig, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(paths, "scratch").mockReturnValue(join(f.cwd, "warnings"));
  const worktree = createReplica("worktree", machineId);
  onTestFinished(() => worktree.close());
  worktree.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES(?,1,?)").run(sessionId, machineId);
  vi.spyOn(bindings, "createHostMoveBindings").mockResolvedValue({ bindings: {
    participant: { stores: [{ key: worktree.storeKey, db: worktree.db }], runtimeRoot: f.cwd }, intercom: { address: { sessionId, scopeId: null }, rollback: {} }, evidence: {},
  }, async close() {} } as never);
  const serve = vi.spyOn(control, "serveSessionControl").mockResolvedValue({ async close() {} });
  const publish = vi.spyOn(readiness, "publishOwnedMoveReadiness").mockResolvedValue(null);
  const requestStop = vi.fn((context: Pick<ExtensionContext, "shutdown"> | null | undefined) => context?.shutdown());
  const mounted = await createMoveActivation({ ...producers, root: f.cwd, sessionId, file: f.file, context: f.context, gate, requestStop });
  expect(mounted).not.toBeNull();
  onTestFinished(() => mounted!.close());
  await mounted!.ready(f.file, 1, null);
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ cwd: f.cwd, file: f.file }));
  const [{ ports }] = serve.mock.calls[0];
  if (action === "initial inspection") {
    vi.spyOn(ownership, "inspectLiveOwner").mockRejectedValue(new Error("owner-probe-reached"));
    await expect(ports.initialInspect!({ machineId, expectedEpoch: 1 } as never)).rejects.toThrow("owner-probe-reached");
  }
  await f.end();
  if (action === "readiness") {
    await expect(mounted!.ready(f.file, 1, null)).resolves.toBeUndefined();
    expect(publish).toHaveBeenCalledOnce();
  } else if (action === "initial inspection") {
    await expect(ports.initialInspect!({ machineId, expectedEpoch: 1 } as never)).rejects.toThrow(/^initial-source-unavailable$/);
  } else {
    await expect(ports.shutdown()).rejects.toThrow(/^Participant context unavailable$/);
    expect(requestStop).not.toHaveBeenCalled();
  }
});

it.for(["work check", "pane probe"] as const)("cancels a first self-move if shutdown wins the %s", async (phase, { onTestFinished }) => {
  const f = session(onTestFinished, true);
  const previous = paths.globalRoot;
  paths.globalRoot = f.cwd;
  onTestFinished(() => { paths.globalRoot = previous; });
  const catalog = join(f.cwd, "spider.db");
  await f.replica.db.raw.backup(catalog);
  chmodSync(catalog, 0o600);
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue({ ...config, peers: [{ machineId: "00000000-0000-4000-8000-000000000002",
    alias: "box.invalid", node: "node", pi: "pi", cli: "spider", core: "test", globalRoot: "/fixture/state" }] });
  const checking = deferred<void>(), inventory = deferred<{ top: []; children: [] }>();
  vi.spyOn(jobs, "readHostJobJournals").mockImplementation(() => { checking.resolve(); return inventory.promise; });
  const probing = deferred<void>(), pane = deferred<{ address: string; state: string; pid: number }>();
  vi.stubEnv("HC_TERMINAL_ID", "fixture-pane");
  vi.spyOn(relocateLocal, "localHerdrConnection").mockReturnValue({ binary: "fixture", env: {} } as never);
  const invoke = vi.fn(() => { probing.resolve(); return pane.promise; });
  onTestFinished(() => { inventory.resolve({ top: [], children: [] }); pane.resolve({ address: "fixture-pane", state: "live", pid: process.pid }); });
  const request = registerSelfMove(f.pi, () => ({ kind: "ordinary", home: null, blockers: [] }), invoke as never);
  await f.emit("session_start");
  const pending = request({ action: "control", command: "move-self", to: "box.invalid" }, f.ctx);
  await Promise.race([checking.promise, pending.then(result => { throw new Error(JSON.stringify(result)); })]);
  if (phase === "pane probe") {
    inventory.resolve({ top: [], children: [] });
    await Promise.race([probing.promise, pending.then(result => { throw new Error(JSON.stringify(result)); })]);
  }
  await f.end();
  inventory.resolve({ top: [], children: [] });
  pane.resolve({ address: "fixture-pane", state: "live", pid: process.pid });
  await expect(pending).resolves.toMatchObject({ code: "session-changed" });
  expect(invoke).toHaveBeenCalledTimes(phase === "pane probe" ? 1 : 0);
});
