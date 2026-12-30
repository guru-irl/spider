import { arrivalNotes, contextRelocateFixture, destination as arrivalBox, id as arrivalSession } from "./fixtures/stopped-relocate";
import * as processApi from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { createExportPolicy } from "@spider/db-core/roam/event-policy";
import { exportBatch } from "@spider/db-core/roam/export";
import { mapLegacyRepositoryCheckout, mapWorkspace } from "@spider/db-core/roam/repo-map";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import * as hc from "@spider/herdr/client/hc";
import type { CoreIdentity } from "@spider/herdr/contracts";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { testTmpDir } from "@spider/intercom/test-support";
import { serveRelocateShutdown } from "../../../host/src/roam/relocate-control";
import { DEFAULT_LIMITS, disabledIntercom, type Clock, type Peer, type RoamConfig, type Transport } from "../contracts";
import { readAwayHomeFence } from "../relocate/away-home";
import { runV0Control } from "../relocate/cli";
import { recordInstalledSession } from "../relocate/journal";
import * as processes from "../relocate/local-process";
import * as local from "../relocate/local";
import { handleRelocateAgent, type RelocateAgentRequest } from "../relocate/remote";
import { createV0Runtime } from "../relocate/runtime";
import { requestV0Services, serveV0Control } from "../relocate/service";
import { createSessionStopStore } from "../relocate/session-stop-store";
import type { StartRequest, StopObservation } from "../relocate/session-stop-types";
import { createHomeSupervisor } from "../relocate/supervisor";
import { beginLocalMove, stagingRoot } from "../relocate/transfer";
import type { RelocateHome, RelocateId, SessionId, LegacySessionPlacement, StoppedHome, V0Result } from "../relocate/types";
import { inspectSession, installSession, stageSession } from "../session-file";
import * as sessionFile from "../session-file";
import * as sessionSocket from "../session-socket";
import { createStorePort } from "../stores";
import { deferred } from "./relocate-fakes";

const mac = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const id = "explicit-start" as SessionId;
const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
const bootId = "test-boot";
const identity = { pid: 83008, startIdentity: "test-owner" };
const generation = { ...identity, bootId };
const terminal = "test-terminal";
const cleanups: (() => void | Promise<void>)[] = [];
const { inventory } = vi.hoisted(() => ({ inventory: vi.fn() }));
vi.mock("node:child_process", async (original) => {
  const child = await original<typeof processApi>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(child.execFile.bind(null), { [promisify.custom]: inventory });
  inventory.mockImplementation(promisify(child.execFile));
  return { ...child, execFile, execFileSync: vi.fn(child.execFileSync) };
});
const realExecFileSync = (await vi.importActual<typeof processApi>("node:child_process")).execFileSync;

afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

async function fixture({ at = box, adopted = false }: { at?: string; adopted?: boolean } = {}) {
  const hub = createReplica("global", mac), replica = createReplica("global", box);
  const target = at === box ? replica : hub;
  const source = createReplica("worktree", mac), key = source.storeKey;
  cleanups.push(hub.close, replica.close, source.close);
  let now = 100_000, launched = false, admitted = false;
  const timers = new Map<() => void, number>();
  const clock: Clock = { now: () => now, later(ms, fn) { timers.set(fn, now + ms); return () => { timers.delete(fn); }; } };
  function advance(ms: number) {
    now += ms;
    for (const [run, when] of [...timers]) if (when <= now && timers.delete(run)) run();
  }
  const cwd = join(target.root, "checkout"), file = join(target.root, "exact.jsonl");
  const sourceFile = adopted ? file : join(source.root, "original.jsonl");
  const stamp = "2020-01-01T00:00:00Z";
  const transcript = [
    { type: "session", version: 3, id, cwd: adopted ? cwd : source.root, timestamp: stamp },
    { type: "message", id: "entry", parentId: null, timestamp: stamp, message: { role: "user", content: [{ type: "text", text: "same session" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  // Stand in for the Pi source file read by packages/roam/src/relocate/transfer.ts:49-55.
  writeFileSync(sourceFile, transcript, { mode: 0o600 });
  mkdirSync(cwd);
  realExecFileSync("git", ["init", "-q"], { cwd });
  const placement: LegacySessionPlacement = { sessionId: id, machineId: at, file, cwd, repository: cwd, historyMachine: mac,
    repoKey: "fixture-repo", workspaceId: "fixture-workspace", stores: ["global", key] };
  for (const node of [hub, replica]) enableMemoryCapture(node.db, "global");
  // Seed the already-published epoch 7 home; the production writer is packages/roam/src/relocate/home.ts:113-162.
  hub.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state,move_id) VALUES (?,?,7,7,?,?)")
    .run(id, at, adopted ? null : "running", adopted ? null : moveId);
  const launches: { argv: readonly string[]; membership: ReturnType<typeof member>; replica: RelocateHome | null }[] = [];
  let verifiedReplica: RelocateHome | null = null;
  const activations: { home: RelocateHome; replica: RelocateHome | null; verifiedReplica: RelocateHome | null }[] = [];
  const calls: RelocateAgentRequest[] = [];
  let beforeRpc: ((request: RelocateAgentRequest, reply: () => Promise<V0Result<unknown>>) => Promise<V0Result<unknown>>) | undefined;
  let beforeSpawnCheck: (() => void | Promise<void>) | undefined;
  const unused = async () => { throw new Error("Unexpected transport method"); };
  const transport: Transport = {
    bootstrapProbe: unused, run: unused, write: unused,
    async read(_peer, path) { return readFileSync(path); },
    async resolve(peer) { return peer; },
    async exec(peer, argv, options) {
      expect(peer.machineId).toBe(box);
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const request = JSON.parse(options.stdin!.toString()) as RelocateAgentRequest;
      calls.push(request);
      if (request.kind === "activate") activations.push({ home: request.home, replica: await agent.homes.read(id), verifiedReplica });
      const handle = () => handleRelocateAgent(request, agent.options);
      const reply = await (beforeRpc ? beforeRpc(request, handle) : handle());
      if (request.kind === "home" && reply.ok) verifiedReplica = (reply.value as { home: RelocateHome | null }).home;
      return Buffer.from(JSON.stringify(reply));
    },
  };

  const peer: Peer = { machineId: box, alias: "peer.invalid", node: "peer", pi: "pi", cli: "spider", core: "core", globalRoot: replica.root };
  const hubConfig: RoamConfig = { enabled: true, role: "hub", machineId: mac, hubMachineId: mac, peers: [peer], discoveryRoots: [],
    coreUnit: "fixture", syncMs: 120_000, limits: { ...DEFAULT_LIMITS, retryDelaysMs: [] }, intercom: disabledIntercom() };
  const boxConfig: RoamConfig = { ...hubConfig, machineId: box, role: "box", peers: [] };
  const projectFile = join(cwd, ".spider", "project.db");
  if (at === mac) {
    // Stand in for Pi's startup upsert. Local activation seeds the mapped checkout below.
    mkdirSync(dirname(projectFile), { mode: 0o700 });
    const project = openDb(projectFile);
    try {
      migrate(project, "worktree", { machineId: mac, globalRoot: hub.root });
      project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
    } finally { project.close(); }
  } else {
    source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
    seedSession(source.db, id, 7, key, DEFAULT_LIMITS.hardBatchBytes);
    const batch = await exportBatch(source.db, { after: 0, targetBytes: DEFAULT_LIMITS.targetBatchBytes, batchId: "session-start-source" },
      createExportPolicy((_file, machineId) => ({ machineId, reference: "unavailable" })));
    try {
      const incoming = createStorePort(boxConfig, target.db, { unmappedWorktree: key });
      try { await incoming.accept(key, batch); } finally { incoming.close(); }
    } finally { unlinkSync(batch.file); }
  }
  await mapLegacyRepositoryCheckout(target.db, { repoKey: placement.repoKey, path: cwd });
  await mapWorkspace(target.db, { repoKey: placement.repoKey, workspaceId: placement.workspaceId, path: cwd });
  const checkout = openDb(projectFile, { fileMustExist: true });
  cleanups.push(() => checkout.close());
  const member = () => checkout.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(id);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", hub.root);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath); // The fake Core observes argv; it never runs the executable.
  vi.stubEnv("HC_SOCKET", join(target.root, "fixture-hc.sock"));
  vi.stubEnv("HC_SESSION", "explicit-start-fixture");
  vi.spyOn(idLock, "localBootId").mockResolvedValue(bootId);
  vi.spyOn(idLock, "inspectIdLock").mockImplementation(async (root, session) =>
    launched && root === join(target.root, "herdr") && session === id ? {
      identity, bootId, pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null,
    } : null);
  const birth = handoff.processStartIdentity;
  let foreignLease = false;
  vi.spyOn(handoff, "processStartIdentity").mockImplementation(pid => pid === identity.pid
    ? (launched || foreignLease ? identity.startIdentity : null) : birth(pid));
  vi.spyOn(processApi, "execFileSync").mockImplementation((cmd, ...args) =>
    cmd === "ps" && Array.isArray(args[0]) && args[0][1] === String(identity.pid) ? "pi\n" : Reflect.apply(realExecFileSync, processApi, [cmd, ...args]));
  vi.spyOn(processes, "locklessPiInCheckout").mockResolvedValue([]);
  const leaseRoot = join(target.root, "herdr"), leases = createSessionLeases(leaseRoot);
  async function claimFixtureLease() {
    await leases.claim(file, identity, { leases, presence: createProcessPresence(leaseRoot), processes: async () => [], probe: async () => ({ kind: "absent" }) }, { mode: "bookkeeping" });
  }
  const terminalRecord = { address: terminal, state: "live", pid: identity.pid, labels: {
    "spider.kind": "session", "spider.session": id, "spider.machine": at, "spider.roam.epoch": "9",
  }, cwd, argv: ["pi", "--session", file] };
  vi.spyOn(hc, "observeCoreIdentity").mockImplementation(async () => {
    await beforeSpawnCheck?.();
    return { coreId: "fixture", socket: join(target.root, "fixture-hc.sock"), sessionNamespace: "explicit-start-fixture" } as CoreIdentity;
  });
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: launched ? [terminalRecord] : [] };
    if (argv[0] === "get" && argv[1] === terminal) return terminalRecord;
    if (argv[0] !== "run") throw new Error("Unexpected Core command");
    launches.push({ argv, membership: member(), replica: await targetRuntime.homes.read(id) });
    launched = true;
    await claimFixtureLease();
    return { address: terminal };
  });
  const requestControl = sessionSocket.requestSessionControl;
  const ownerSocketRoot = mkdtempSync(join(testTmpDir(), "s8-"));
  cleanups.push(() => rmSync(ownerSocketRoot, { recursive: true, force: true }));
  const inspections: string[] = [];
  vi.spyOn(sessionSocket, "requestSessionControl").mockImplementation(async (root, operation, limits) => {
    if (root !== join(target.root, "roam", "s")) throw new Error("Wrong owner socket root");
    const reply = await requestControl(ownerSocketRoot, operation, limits);
    inspections.push(reply.reason);
    return reply;
  });
  const gitRun = async (_cwd: string, argv: readonly string[]) => {
    if (argv.join(" ") !== "git rev-parse --show-toplevel") throw new Error("Unexpected git command");
    return Buffer.from(cwd);
  };
  const agent = createV0Runtime(replica.root, { clock, transport, gitRun, openCore: () => ({ config: boxConfig, root: replica.root, db: replica.db, close() {} }) });
  const runtime = createV0Runtime(hub.root, { clock, transport, gitRun, liveHub: true, openCore: () => ({ config: hubConfig, root: hub.root, db: hub.db, close() {} }) });
  const targetRuntime = at === box ? agent : runtime;
  cleanups.push(() => agent.close(), () => runtime.close());
  async function installFixtureSession() {
    if (adopted) return null;
    beginLocalMove({ moveId, startedAt: now,
      source: { sessionId: id, machineId: mac, state: "running", destination: null, moveId: null, epoch: 5, updatedAt: 5 },
      sourcePlacement: { ...placement, machineId: mac, repository: source.root, cwd: source.root, file: sourceFile },
      destinationPlacement: placement, destinationPrerequisites: [],
    }, targetRuntime.options);
    const staged = await stageSession({ source: await inspectSession(sourceFile, id), destinationCwd: cwd,
      destinationParent: null, preserveBody: true, segment: { version: 1, moveId, epoch: 7, previousMachine: mac,
        nextMachine: at, historyMachine: mac, parentRef: null } }, stagingRoot(targetRuntime.options));
    // The setup has no competing owners. The tests exercise Start's actual leases after installation.
    await installSession(staged, file, { journal: targetRuntime.options.journal, preserveBody: true,
      ownership: async () => ({ kind: "absent" }), withBothLocks: (_id, run) => run() });
    return { placement, session: { ...staged, file } };
  }
  const installed = await installFixtureSession();
  const socket = await serveRelocateShutdown({ sessionId: id, machineId: at, runtimeRoot: ownerSocketRoot, admittedEpoch: 9,
    home: () => targetRuntime.homes.read(id), admittedOwner: async () => admitted && launched && await leases.get(file) ? generation : null,
    shutdown: async () => { throw new Error("Start inspection cannot shut down pi"); } });
  cleanups.push(() => socket.close());

  const cache = createSessionStopStore(hub.db);
  const running = adopted ? await runtime.homes.initialize(id, at) : await runtime.homes.read(id);
  if (running?.state !== "running") throw new Error("Expected initial running home");
  if (at === box) await runtime.sync.sync(box);
  const activated = await targetRuntime.adapters.ports.activate(running, placement);
  if (!activated.ok) throw new Error(activated.refusal.message);
  if (installed) recordInstalledSession(targetRuntime.options.journal, moveId, installed);
  const stopped: StoppedHome = { ...running, state: "stopped", epoch: 8, updatedAt: now };
  expect(await runtime.homes.compareAndSwap(running, stopped)).toEqual({ kind: "applied", home: stopped });
  if (at === box) await runtime.sync.sync(box);
  const proof = await targetRuntime.adapters.stop.enforceLocal(stopped);
  expect(proof.evidence).toEqual({ kind: "confirmed", owner: null });
  const saveStop = (observations: readonly StopObservation[], displaced: readonly string[] = []) => cache.write({ action: "stop", operationId: "stop-8",
    expected: running, committed: stopped, mode: "hard", displaced, observations, contactReason: null });
  saveStop([proof]);
  calls.length = 0;
  advance(0); // Drain the setup sync's contact snapshot (which had no pending operation).
  const request: StartRequest = { operationId: "start-8", sessionId: id, machineId: at, homeEpoch: 8 };
  return { runtime, targetRuntime, hub, hubConfig, cache, stopped, request, clock, advance, member, calls, activations, launches, inspections, proof, saveStop, placement, terminalRecord,
    localImportReceipts: () => checkout.prepare("SELECT batch_id FROM roam_receipts WHERE peer_machine=?").all(mac),
    rpc(fn: typeof beforeRpc) { beforeRpc = fn; },
    beforeSpawn(fn: typeof beforeSpawnCheck) { beforeSpawnCheck = fn; },
    admit() { admitted = true; },
    async leaseFromAnotherOwner() { foreignLease = true; await claimFixtureLease(); },
    async exit() {
      launched = false;
      const lease = await leases.get(file);
      if (lease) await leases.release(file, lease.token, { mode: "bookkeeping" });
    },
    async tick() {
      const supervisor = createHomeSupervisor(targetRuntime.adapters.supervisor, () => {});
      try { await supervisor.tick(); } finally { await supervisor.stop(); }
    },
  };
}

const neighbor = { pid: 83009, startIdentity: "checkout-neighbor" };
const neighborSession = "neighbor-session";
const supervisorPid = 83010;
const supervisorBirth = "subagent-supervisor-birth";

function showNeighborPi(f: Awaited<ReturnType<typeof fixture>>, platform: "linux" | "darwin", onTestFinished: (fn: () => void) => void,
  supervised?: { sessionId: string; state?: "unreadable" | "stale child"; reuse?: boolean }) {
  const directory = join(f.placement.cwd, "agent scratch", "sa", "fixture-run");
  let parentBirth = supervisorBirth;
  if (supervised) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // The supervisor has already unlinked request.json after publishing state.json.
    writeFileSync(join(directory, "state.json"), JSON.stringify({ version: 1, directory, runId: "fixture-run",
      sessionId: supervised.sessionId, supervisorPid, supervisorStartTime: supervisorBirth,
      childPid: neighbor.pid, childStartTime: supervised.state === "stale child" ? "previous-child-birth" : neighbor.startIdentity,
    }), { mode: supervised.state === "unreadable" ? 0o644 : 0o600 });
  }
  vi.mocked(processes.locklessPiInCheckout).mockRestore();
  const lockless = processes.locklessPiInCheckout;
  vi.spyOn(processes, "locklessPiInCheckout").mockImplementation((checkout, scope) => lockless(checkout, scope, {
    platform,
    readCwd: async pid => {
      if (platform !== "linux" || pid !== neighbor.pid) throw new Error("Unexpected process cwd lookup");
      return f.placement.cwd;
    },
  }));
  const birth = vi.mocked(handoff.processStartIdentity).getMockImplementation()!;
  vi.mocked(handoff.processStartIdentity).mockImplementation(pid => pid === neighbor.pid ? neighbor.startIdentity
    : supervised && pid === supervisorPid ? parentBirth : birth(pid));
  const list = inventory.getMockImplementation()!;
  inventory.mockImplementation(async (binary, argv, options) => {
    const uid = process.getuid!();
    if (binary === "/bin/ps" && argv.includes("-A")) return {
      stdout: ` ${neighbor.pid} ${supervised ? supervisorPid : 1} ${neighbor.pid} ${uid} S pi\n` +
        (supervised ? ` ${supervisorPid} 1 ${supervisorPid} ${uid} S ${platform === "darwin" ? "/fixture/bin/node" : "node"}\n` : ""), stderr: "",
    };
    if (binary === "/bin/ps" && supervised && argv.includes(String(supervisorPid)) && argv.includes("command=")) {
      if (supervised.reuse) parentBirth = "reused-supervisor-birth";
      const launcherPid = platform === "linux" ? " 83011" : "";
      return { stdout: `/fixture/bin/node /fixture/bin/subagent-supervisor.mjs ${directory}/request.json${launcherPid}\n`, stderr: "" };
    }
    if (binary === "/usr/sbin/lsof" && argv.includes(String(neighbor.pid))) {
      if (platform !== "darwin") throw new Error("Linux must not use lsof for cwd");
      return { stdout: `p${neighbor.pid}\0fcwd\0n${f.placement.cwd}\0\n`, stderr: "" };
    }
    return list(binary, argv, options);
  });
  onTestFinished(() => { inventory.mockImplementation(list); });
  return join(f.targetRuntime.options.root, "herdr");
}

for (const platform of ["linux", "darwin"] as const) {
it(`leaves and starts on ${platform} beside another session's supervised subagent`, async ({ onTestFinished }) => {
  const f = await fixture();
  showNeighborPi(f, platform, onTestFinished, { sessionId: neighborSession });
  const io = local.createLocalIO(f.targetRuntime.options);
  const leaving = await local.stopLocalSession(id, { ...f.stopped, state: "moving", destination: mac, moveId }, io, f.clock, DEFAULT_LIMITS.readyMs);
  f.admit();
  const arrival = await f.runtime.startSession(f.request);
  expect({ leaving, arrival, launches: f.launches.length }).toMatchObject({
    leaving: { ok: true }, arrival: { outcome: "complete", status: "running" }, launches: 1,
  });
});

it.for(["own subagent", "unreadable state", "stale child", "reused supervisor", "own lock", "no supervisor"] as const)(
  `blocks departure and arrival on ${platform} with %s`, async (kind, { onTestFinished }) => {
    const f = await fixture({ at: mac, adopted: true });
    const root = showNeighborPi(f, platform, onTestFinished, kind === "no supervisor" ? undefined : {
      sessionId: kind === "own subagent" ? id : neighborSession,
      state: kind === "unreadable state" ? "unreadable" : kind === "stale child" ? kind : undefined, reuse: kind === "reused supervisor",
    });
    if (kind === "own lock") {
      await idLock.claimIdLock(root, id, neighbor, async () => ({ kind: "absent" }), { bootId: async () => bootId });
    }
    const io = local.createLocalIO(f.targetRuntime.options);
    const pause = vi.spyOn(io, "pause").mockImplementation(async ms => { f.advance(ms); });
    const leaving = await local.stopLocalSession(id, { ...f.stopped, state: "moving", destination: box, moveId }, io, f.clock, DEFAULT_LIMITS.readyMs);
    const description = kind === "own lock" || kind === "own subagent" ? "pi; this session" : "pi";
    const busy = { ok: false, refusal: { code: "session-busy", message: expect.stringContaining(`PID ${neighbor.pid} (${description})`) } };
    expect(leaving).toMatchObject(busy);
    const waited = pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(waited).toBe(description === "pi" ? 10_000 : 0);
    expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "pending", status: "starting" });
    const home = await f.targetRuntime.homes.read(id);
    if (!home || home.state !== "running") throw new Error("Expected a running home for Start");
    expect(await f.targetRuntime.adapters.ports.start(home, f.placement)).toMatchObject(busy);
    expect(f.launches).toHaveLength(0);
  },
);

it(`starts on ${platform} while another session's live pi holds its own ID lock in the checkout`, async ({ onTestFinished }) => {
  const f = await fixture();
  const root = showNeighborPi(f, platform, onTestFinished);
  await idLock.claimIdLock(root, neighborSession, neighbor, async () => ({ kind: "live", startIdentity: neighbor.startIdentity }), { bootId: async () => bootId });
  f.admit();
  expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "complete", status: "running" });
  expect(f.launches).toHaveLength(1);
});

it.for(["no lock", "this session's lock", "this session's lock and another session's lock", "a different PID", "a different process start", "a different boot", "an unreadable lock"] as const)(
  `keeps a pi with %s as a checkout blocker on ${platform}`, async (kind, { onTestFinished }) => {
    const f = await fixture();
    const root = showNeighborPi(f, platform, onTestFinished);
    if (kind !== "no lock") {
      const owner = { pid: kind === "a different PID" ? neighbor.pid + 1 : neighbor.pid,
        startIdentity: kind === "a different process start" ? "previous-process" : neighbor.startIdentity };
      await idLock.claimIdLock(root, kind === "this session's lock" ? id : neighborSession, owner,
        async () => ({ kind: "absent" }), { bootId: async () => kind === "a different boot" ? "previous-boot" : bootId });
      if (kind === "this session's lock and another session's lock") {
        await idLock.claimIdLock(root, id, owner, async () => ({ kind: "absent" }), { bootId: async () => bootId });
      }
      if (kind === "an unreadable lock") fs.chmodSync(join(root, "id-locks"), 0o755);
    }
    const known = kind === "this session's lock" || kind === "this session's lock and another session's lock";
    await expect(local.createLocalIO(f.targetRuntime.options).writerBlockers(id, f.placement)).resolves.toEqual([`PID ${neighbor.pid} (${known ? "pi; this session" : "pi"})`]);
    if (kind === "this session's lock") {
      expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "pending", status: "starting" });
      const home = await f.targetRuntime.homes.read(id);
      if (!home || home.state !== "running") throw new Error("Expected a running home for Start");
      expect(await f.targetRuntime.adapters.ports.start(home, f.placement)).toMatchObject({ ok: false, refusal: {
        code: "session-busy", message: expect.stringContaining(`PID ${neighbor.pid} (pi; this session)`),
      } });
      expect(f.launches).toHaveLength(0);
    }
  },
);
}

it("blocks departure and launch while the linked store has a live subagent run", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  const moved = await f.relocate();
  if (!moved.ok || !("placement" in moved.value) || moved.value.placement.version !== 1 || moved.value.home.state !== "running") {
    throw new Error(`Expected a running linked placement: ${JSON.stringify(moved)}`);
  }
  const { home, placement } = moved.value;
  f.exitOwner(arrivalBox);
  f.boxStore(placement.stores[0], db => db.prepare(`INSERT INTO runs (id,session_id,agent,status,pid,pid_start_time,origin_machine)
    VALUES ('local-run',?,'worker','running',?,?,?)`).run(arrivalSession, neighbor.pid, neighbor.startIdentity, arrivalBox));
  const birth = handoff.processStartIdentity;
  vi.spyOn(handoff, "processStartIdentity").mockImplementation(pid => pid === neighbor.pid ? neighbor.startIdentity : birth(pid));
  const busy = { ok: false, refusal: { code: "session-busy", message: expect.stringContaining(`PID ${neighbor.pid} (pi; this session)`) } };
  await f.onBox(async () => {
    const io = local.createLocalIO(f.target.options);
    const moving = { ...home, state: "moving" as const, destination: mac, moveId };
    expect(await local.stopLocalSession(arrivalSession, moving, io, f.target.options.clock, DEFAULT_LIMITS.readyMs, undefined, undefined, placement)).toMatchObject(busy);
    expect(await f.target.adapters.ports.start(home, placement)).toMatchObject(busy);
  });
  expect(f.launches).toEqual([arrivalBox]);
});

it.each([false, true])("public Start finishes a pending arrival without changing its note epoch (stopped=%s)", async stopped => {
  const f = await contextRelocateFixture({ stopped });
  const finish = sessionFile.finalizeArrivalNote;
  let deny = true, attempts = 0;
  vi.spyOn(sessionFile, "finalizeArrivalNote").mockImplementation(async (input, ports) => {
    if (!deny) return finish(input, ports);
    attempts++;
    throw new sessionFile.SessionNoteError("transcript-conflict", "Edited before note publish");
  });
  const moved = await f.relocate();
  const epoch = stopped ? 4 : 3, state = stopped ? "stopped" : "running";
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, home: { machineId: arrivalBox, state, epoch } });
  expect(f.launches).toEqual([]);
  expect(arrivalNotes(f.boxTranscript)).toEqual([]);
  expect(attempts).toBe(1);
  const request = { sessionId: arrivalSession, machineId: arrivalBox, homeEpoch: epoch };
  expect(await f.runtime.services.start({ ...request, operationId: "pending-note" })).toMatchObject({ outcome: "pending", homeState: state, homeEpoch: epoch });
  expect(f.launches).toEqual([]);
  expect(attempts).toBe(2);
  deny = false;
  const started = await f.runtime.services.start({ ...request, operationId: "finish-note" });
  const launchEpoch = stopped ? epoch + 1 : epoch;
  expect(started).toMatchObject({ outcome: "complete", homeEpoch: launchEpoch, homeState: "running" });
  expect(f.launches).toEqual([arrivalBox]);
  expect(arrivalNotes(f.boxTranscript)).toMatchObject([{ parentId: "entry", details: { sessionId: arrivalSession, epoch } }]);
  const before = readFileSync(f.boxTranscript);
  expect(await f.runtime.stopSession({ ...request, operationId: "later-stop", homeEpoch: launchEpoch, mode: "graceful" }))
    .toMatchObject({ outcome: "complete", homeEpoch: launchEpoch + 1 });
  expect(await f.runtime.services.start({ ...request, operationId: "ordinary-start", homeEpoch: launchEpoch + 1 }))
    .toMatchObject({ outcome: "complete", homeEpoch: launchEpoch + 2 });
  expect(readFileSync(f.boxTranscript)).toEqual(before);
  expect(f.launches).toEqual([arrivalBox, arrivalBox]);
});

it.each(["its own", "another"] as const)("waits without launching until the linked project session row arrives with %s origin", async origin => {
  const createRuntime = local.createLocalRuntime;
  const f = await contextRelocateFixture();
  await f.runtime.homes.initialize(arrivalSession, mac);
  const moved = await f.relocate();
  if (!moved.ok || !("placement" in moved.value) || moved.value.placement.version !== 1)
    throw new Error(`Expected a linked placement: ${JSON.stringify(moved)}`);
  const { home, placement } = moved.value;
  if (home.state !== "running") throw new Error("Expected a running home");
  const row = f.boxStore(placement.stores[0], db => {
    const found = db.prepare("SELECT started_at,origin_machine FROM sessions WHERE id=?").get(arrivalSession) as
      { started_at: number; origin_machine: string } | undefined;
    if (!found) throw new Error("Expected an imported session row");
    db.prepare("DELETE FROM sessions WHERE id=?").run(arrivalSession);
    return found;
  });
  const launches: string[] = [], watching = deferred();
  const watch = fs.watch;
  vi.spyOn(fs, "watch").mockImplementation((...args) => {
    const result = Reflect.apply(watch, fs, args) as ReturnType<typeof fs.watch>;
    watching.resolve();
    return result;
  });
  let expire: (() => void) | undefined;
  const options = { ...f.target.options, clock: { now: Date.now, later(ms: number, fn: () => void) {
    expire = fn;
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  } } };
  const io: local.LocalIO = {
    inspect: async () => null, probe: async () => ({ kind: "absent" }), removeStaleLock: async () => {},
    tree: async () => ({ descendants: [], groups: [] }), groupBlockers: async () => [], writerBlockers: async () => [],
    signal: async () => {}, shutdown: async () => ({ delivered: false }), pause: async () => {},
    terminals: async () => [], fileLease: async () => null,
    launch: async (_request, guard) => { await guard?.(); launches.push("launched"); return { terminal: "fixture-terminal" }; },
  };
  await f.onBox(async () => {
    const runtime = createRuntime(options, io);
    const started = runtime.start(home, placement, { waitForSessionRow: true });
    try {
      const beforeRow = await Promise.race([
        started.then(result => ({ status: "settled", result, launches: [...launches] })),
        watching.promise.then(() => ({ status: "waiting", launches: [...launches] })),
      ]);
      expect(beforeRow).toEqual({ status: "waiting", launches: [] });
      const arrivedOrigin = origin === "its own" ? row.origin_machine : arrivalBox;
      if (origin === "another") expect(arrivedOrigin).not.toBe(row.origin_machine);
      f.boxStore(placement.stores[0], db => db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)")
        .run(arrivalSession, row.started_at, arrivedOrigin));
      if (origin === "its own") {
        expect(await started).toEqual({ ok: true, value: { terminal: "fixture-terminal" } });
        expect(launches).toEqual(["launched"]);
      } else {
        expect(await started).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
        expect(launches).toEqual([]);
      }
    } finally { expire?.(); await started; }
  });
});

it("keeps moveId and publishes before activation", async () => {
  const f = await fixture();
  const awaitingExactOwner = await f.runtime.startSession(f.request);
  const issuedHome = await f.runtime.homes.read(id);
  expect(issuedHome).toMatchObject({ state: "running", epoch: 9, moveId });
  expect(f.activations).toEqual([{ home: issuedHome, verifiedReplica: issuedHome, replica: issuedHome }]);
  expect(f.launches).toHaveLength(1);
  expect(f.launches[0]).toMatchObject({ replica: issuedHome, membership: { state: "active", epoch: 9 } });
  expect(f.launches[0].argv.slice(-2)).toEqual(["--session", f.placement.file]);
  expect(awaitingExactOwner).toMatchObject({ status: "starting", outcome: "pending" });
  expect(f.inspections).toEqual(["owner-conflict"]);
  expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "starting", observedAt: null });
  expect(await readAwayHomeFence(f.hub.root, id)).toEqual({ machineId: box, epoch: 9, moveId });

  f.admit(); f.advance(13);
  const ownerCheckedAt = f.clock.now();
  const confirmed = await f.runtime.startSession(f.request);
  expect(confirmed).toMatchObject({ status: "running", outcome: "complete", observedAt: ownerCheckedAt });
  expect(f.calls.filter(r => r.kind === "confirm").at(-1)).toEqual({ version: 1, kind: "confirm", exact: true, admitted: true, home: issuedHome, placement: f.placement });
  expect(f.launches).toHaveLength(1);
});

it.each(["exact", "admitted"] as const)("does not complete from a successful confirmation missing %s", async flag => {
  const f = await fixture();
  f.admit();
  f.rpc(async (request, handle) => {
    const reply = await handle();
    if (request.kind === "confirm" && reply.ok) {
      const value = { ...reply.value as Record<string, unknown> };
      delete value[flag];
      return { ok: true, value };
    }
    return reply;
  });
  expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "pending", status: "starting", observedAt: null });
  expect(f.inspections).toContain("session-inspect");
  expect(f.launches).toHaveLength(1);
});

it("a delayed Start cannot spawn after the next Stop", async () => {
  const f = await fixture();
  const held = deferred(), release = deferred();
  f.rpc(async (request, handle) => {
    const reply = await handle();
    if (request.kind === "home" && reply.ok && (reply.value as { home: RelocateHome }).home.epoch === 9) {
      held.resolve(); await release.promise;
    }
    return reply;
  });
  const delayed = f.runtime.startSession(f.request);
  try {
    expect(await Promise.race([held.promise.then(() => "held"), delayed.then(() => "settled")])).toBe("held");
    const stopped = f.runtime.stopSession({ ...f.request, operationId: "stop-10", homeEpoch: 9, mode: "hard" });
    await vi.waitFor(async () => expect(await f.targetRuntime.homes.read(id)).toMatchObject({ state: "stopped", epoch: 10 }));
    await f.targetRuntime.adapters.stop.enforceLocal((await f.targetRuntime.homes.read(id)) as StoppedHome);
    f.advance(10_000);
    release.resolve();
    expect(await delayed).toMatchObject({ outcome: "refused", homeEpoch: 10 });
    f.advance(DEFAULT_LIMITS.readyMs);
    await stopped;
    expect(await f.runtime.homes.read(id)).toMatchObject({ state: "stopped", epoch: 10 });
    expect(f.activations).toEqual([]);
    expect(f.launches).toEqual([]);
  } finally { release.resolve(); }
});

it.each([false, true])("replays a lost CAS reply at epoch 9 (owner already present: %s)", async ownerExists => {
  const f = await fixture();
  const swap = f.runtime.homes.compareAndSwap;
  let cas = 0;
  f.runtime.homes.compareAndSwap = async (...args) => {
    const result = await swap(...args);
    if (++cas === 1) throw new Error("Start CAS reply lost");
    return result;
  };
  f.admit();
  await f.runtime.startSession(f.request).catch(() => {});
  expect(await f.runtime.homes.read(id)).toMatchObject({ state: "running", epoch: 9 });
  expect(f.cache.operation(f.request.operationId)).toMatchObject({ action: "start", request: f.request, committed: { epoch: 9 } });
  if (ownerExists) { await f.runtime.sync.sync(box); await f.tick(); }
  expect(await f.runtime.startSession(f.request)).toMatchObject({ status: "running", outcome: "complete", homeEpoch: 9 });
  expect(await f.targetRuntime.homes.read(id)).toEqual(await f.runtime.homes.read(id));
  expect(cas).toBe(1);
  expect(f.launches).toHaveLength(1);
  expect(await f.runtime.startSession({ ...f.request, homeEpoch: 9 })).toMatchObject({ outcome: "refused" });
});

it.each(["missing placement", "pending Stop", "stale epoch", "old agent", "displaced", "new terminal"] as const)("refuses Start with %s without granting a home", async why => {
  const f = await fixture();
  let request = f.request;
  if (why === "missing placement") writeFileSync(f.placement.file, "not the session\n");
  if (why === "pending Stop") f.saveStop([]);
  if (why === "stale epoch") request = { ...request, homeEpoch: 7 };
  if (why === "old agent") f.rpc(async (r, handle) => r.kind === "hello"
    ? { ok: true, value: { version: 1, machineId: box, spider: true, pi: true } } : handle());
  if (why === "displaced") f.saveStop([f.proof], [mac]);
  if (why === "new terminal") vi.mocked(hc.invokeCli).mockImplementation(async () => ({ terminals: [{ address: "new", state: "live", pid: identity.pid, labels: {} }] }));
  expect(await f.runtime.startSession(request)).toMatchObject({ outcome: "refused" });
  expect(await f.runtime.homes.read(id)).toEqual(f.stopped);
  expect(await f.targetRuntime.homes.read(id)).toEqual(f.stopped);
  expect(f.cache.operation(request.operationId)).toBeNull();
  expect(f.activations).toEqual([]);
  expect(f.launches).toEqual([]);
});

it("does not grant an away epoch without a move ID", async () => {
  const f = await fixture({ adopted: true });
  const cas = vi.spyOn(f.runtime.homes, "compareAndSwap");
  expect(f.stopped.moveId).toBeNull();
  expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "refused", reason: expect.stringContaining("relocate") });
  expect(await f.runtime.homes.read(id)).toEqual(f.stopped);
  expect(await readAwayHomeFence(f.hub.root, id)).toBeNull();
  expect(cas).not.toHaveBeenCalled();
  expect(f.activations).toEqual([]);
  expect(f.launches).toEqual([]);
});

it("records exact admission on box contact after its supervisor launches", async () => {
  const f = await fixture();
  f.rpc(async (r, handle) => {
    if (r.kind === "start") throw new Error("Launch delivery lost");
    return handle();
  });
  expect(await f.runtime.startSession(f.request)).toMatchObject({ status: "starting", outcome: "pending" });
  expect(f.launches).toEqual([]);
  f.admit(); await f.tick();
  f.advance(5);
  await f.runtime.sync.sync(box);
  f.advance(0);
  await vi.waitFor(async () => expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "running", observedAt: f.clock.now() }));
  expect(f.launches).toHaveLength(1);
});

it("starts on the Mac at the next epoch and only explicit Start restarts that epoch", async () => {
  const f = await fixture({ at: mac, adopted: true });
  f.admit();
  expect(await f.runtime.startSession(f.request)).toMatchObject({ status: "running", outcome: "complete", homeEpoch: 9 });
  expect(await f.runtime.homes.read(id)).toMatchObject({ state: "running", epoch: 9, moveId: null });
  await f.exit();
  f.runtime.resumeSessionStops(); f.advance(0);
  expect(await f.runtime.startSession(f.request)).toMatchObject({ outcome: "complete", homeEpoch: 9 });
  expect(f.launches).toHaveLength(1);
  expect(await f.runtime.startSession({ ...f.request, operationId: "start-9", homeEpoch: 9 })).toMatchObject({ outcome: "complete", homeEpoch: 9 });
  expect(f.launches).toHaveLength(2);
  expect(f.calls).toEqual([]);
  expect(f.launches.map(launch => launch.membership)).toEqual([{ state: "active", epoch: 9 }, { state: "active", epoch: 9 }]);
  expect(f.localImportReceipts()).toEqual([]);
});

it.each(["Mac", "box"] as const)("a pending %s Start caches late admission without another launch, request, or sync", async machine => {
  const f = await fixture(machine === "Mac" ? { at: mac, adopted: true } : {});
  expect(await f.runtime.startSession(f.request)).toMatchObject({ status: "starting", outcome: "pending" });
  expect(f.launches).toHaveLength(1);
  const before = f.calls.length;
  f.admit(); f.advance(1_000);
  await vi.waitFor(async () => expect(await f.runtime.sessionStatus(id)).toMatchObject({ status: "running", observedAt: f.clock.now() }));
  expect(f.launches).toHaveLength(1);
  expect(f.calls.slice(before).map(request => request.kind)).toEqual(machine === "Mac" ? [] : ["locate", "confirm"]);
});

it.each(["file", "lease", "home", "terminal"] as const)("checks the exact %s again before the native spawn", async changes => {
  const f = await fixture();
  f.beforeSpawn(async () => {
    if (changes === "file") writeFileSync(f.placement.file, "replaced after placement verification\n");
    if (changes === "lease") await f.leaseFromAnotherOwner();
    if (changes === "terminal") {
      f.terminalRecord.pid = process.pid;
      const invoke = vi.mocked(hc.invokeCli).getMockImplementation()!;
      vi.mocked(hc.invokeCli).mockImplementation((binary, argv, ...rest) => argv[0] === "ls"
        ? Promise.resolve({ terminals: [f.terminalRecord] }) : invoke(binary, argv, ...rest));
      const exec = vi.mocked(processApi.execFileSync).getMockImplementation()!;
      vi.mocked(processApi.execFileSync).mockImplementation((cmd, ...args) =>
        cmd === "ps" && Array.isArray(args[0]) && args[0][1] === String(process.pid) ? "pi\n" : Reflect.apply(exec, processApi, [cmd, ...args]));
    }
    if (changes === "home") {
      const home = await f.runtime.homes.read(id);
      if (home?.state !== "running") throw new Error("Expected published running home");
      const stopped: StoppedHome = { ...home, state: "stopped", epoch: 10 };
      await f.runtime.homes.compareAndSwap(home, stopped);
      await f.runtime.sync.sync(box);
    }
  });
  const result = await f.runtime.startSession(f.request);
  expect(result.outcome).not.toBe("complete");
  expect(f.launches).toEqual([]);
});

it("the box rejects activation under the stopped predecessor", async () => {
  const f = await fixture();
  const granted = { ...f.stopped, state: "running", epoch: 9 } as const;
  expect(await handleRelocateAgent({ version: 1, kind: "activate", home: granted, placement: f.placement }, f.targetRuntime.options))
    .toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
  expect(f.member()).toEqual({ state: "frozen", epoch: 8 });
});

it("reports the cached Stop without a terminal, through the relocate socket and CLI", async () => {
  const f = await fixture();
  writeFileSync(f.placement.file, "unavailable copy\n");
  const server = await serveV0Control(f.hub.root, f.runtime.services);
  try {
    const client = requestV0Services(f.hub.root);
    expect(await client.relocate({ sessionId: id, destinationMachine: box })).toEqual({ ok: true, value: {
      home: f.stopped, moveId, disposition: "already-home", stop: await f.runtime.sessionStatus(id),
    } });
    const out: string[] = [], err: string[] = [];
    expect(await runV0Control({ kind: "relocate", session: id, machine: box }, f.hubConfig, [{ id, name: null }], client,
      { out: line => out.push(line), err: line => err.push(line), confirmation: async () => null })).toBe(0);
    expect(out.join("")).toMatch(/stopped/i);
    expect(out.join("")).not.toMatch(/terminal/i);
    expect(err).toEqual([]);
    expect(f.launches).toEqual([]);
  } finally { await server.close(); }
});

it("rejects a stopped relocate reply that claims a running terminal", async () => {
  const f = await fixture();
  const server = await serveV0Control(f.hub.root, {
    ...f.runtime.services,
    async relocate() {
      const stop = await f.runtime.sessionStatus(id);
      return { ok: true, value: { home: f.stopped, moveId, disposition: "already-home", stop, terminal } };
    },
  });
  try {
    await expect(requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: box })).rejects.toMatchObject({
      submission: 'unknown', cause: expect.objectContaining({ message: expect.stringMatching(/invalid v0 relocate reply/i) }),
    });
  } finally { await server.close(); }
});
