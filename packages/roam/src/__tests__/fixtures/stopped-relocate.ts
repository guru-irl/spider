import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { openDbAt, openDbReadOnly, openProject, openProjectReadOnly, openRepo, openRepoReadOnly, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { openLinkedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { writeRoamMachineRole } from "@spider/db-core/roam/machine-role";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import type { StoreKey } from "@spider/db-core/roam/types";
import { identity } from "../../../../db-core/src/__tests__/fixtures/store-links";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { mapWorkspace } from "@spider/db-core/roam/repo-map";
import { createReplica, type ReplicaFixture } from "@spider/db-core/testutil";
import * as broker from "@spider/intercom/broker/roam-link-client";
import * as brokerSpawn from "@spider/intercom/broker/spawn";
import * as hc from "@spider/herdr/client/hc";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig, type Transport } from "../../contracts";
import { createRelocateJournal } from "../../relocate/journal";
import { seedLocalPlacement } from "../../relocate/local";
import * as processes from "../../relocate/local-process";
import { handleRelocateAgent, type RelocateAgentRequest } from "../../relocate/remote";
import { createV0Runtime, type V0Runtime } from "../../relocate/runtime";
import { createSessionStopStore } from "../../relocate/session-stop-store";
import type { StopObservation } from "../../relocate/session-stop-types";
import { captureLocalSession } from "../../relocate/transfer";
import type { RelocateAdapterOptions, RelocateId, RelocatePlan, SessionId, SessionPlacement, StoppedHome } from "../../relocate/types";
import { createStorePort } from "../../stores";

export const mac = "11111111-1111-4111-8111-111111111111";
export const source = "22222222-2222-4222-8222-222222222222";
export const destination = "33333333-3333-4333-8333-333333333333";
export const id = "stopped-move" as SessionId;
const key = "worktree:fixture-repo:fixture-workspace";
const repoKey = "fixture-repo", workspaceId = "fixture-workspace";
const request = { sessionId: id, destinationMachine: destination };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { setGlobalDbPathForTests(null); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

const runGit: RelocateAdapterOptions["git"]["run"] = async (cwd, argv, options) => execFileSync(argv[0], argv.slice(1), {
  cwd, input: options?.stdin, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    ...options?.env },
});

type Call = { machine: string; input: RelocateAgentRequest };
type ProofFault = "receipt" | "stale" | "older" | null;
type StopStore = ReturnType<typeof createSessionStopStore>;

interface StoppedRelocateFixture {
  runtime: V0Runtime;
  src: V0Runtime;
  target: V0Runtime;
  hub: ReplicaFixture;
  config: RoamConfig;
  checkout: string;
  originalCheckout: string | undefined;
  cache: StopStore;
  proof: StopObservation;
  stopped: StoppedHome;
  calls: readonly Call[];
  body: string;
  moveJournal: ReturnType<typeof createRelocateJournal>;
  saveStop(observations: readonly StopObservation[], displaced?: readonly string[]): void;
  membership(runtime: V0Runtime): unknown;
  git(cwd: string, ...args: string[]): ReturnType<RelocateAdapterOptions["git"]["run"]>;
  relocate(machine?: string): ReturnType<V0Runtime["services"]["relocate"]>;
  failMovingPublication(): void;
  faultAtCommit(fault: "before" | "after"): void;
  corruptSourceProof(fault: ProofFault): void;
  observeDestinationExit(): void;
  readonly activationOrLaunchEffects: readonly string[];
  readonly copies: readonly Call[];
  readonly recordAtPublication: ReturnType<StopStore["current"]> | undefined;
}

export async function stoppedRelocateFixture({ startRunning = false, targetMachine = destination, existingCheckout = targetMachine === mac,
  committedConfig = existingCheckout }: { startRunning?: boolean; targetMachine?: string;
    existingCheckout?: boolean; committedConfig?: boolean } = {}): Promise<StoppedRelocateFixture> {
  const hub = createReplica("global", mac), from = createReplica("global", source);
  const to = targetMachine === mac ? hub : createReplica("global", destination);
  const worktree = createReplica("worktree", source), sourceRepo = createReplica("repo", source), targetRepo = createReplica("repo", targetMachine);
  cleanup.push(hub.close, from.close, worktree.close, sourceRepo.close, targetRepo.close);
  if (to !== hub) cleanup.push(to.close);
  const checkout = join(from.root, "checkout"), repository = join(to.root, "repo"), file = join(from.root, "exact.jsonl");
  mkdirSync(checkout);
  const git = (cwd: string, ...args: string[]) => runGit(cwd, ["git", ...args]);
  await git(checkout, "init", "-b", "main");
  writeFileSync(join(checkout, "fixture.txt"), "base\n");
  if (committedConfig) {
    mkdirSync(join(checkout, ".pi"));
    writeFileSync(join(checkout, ".pi/settings.json"), "{}\n");
  }
  await git(checkout, "add", ".");
  await git(checkout, "commit", "-m", "base");
  await git(to.root, "clone", checkout, repository);
  writeFileSync(join(checkout, "fixture.txt"), "stopped work\n");
  const stamp = "2020-01-01T00:00:00Z";
  const body = JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: stamp,
    message: { role: "user", content: [{ type: "text", text: "same stopped session" }] } }) + "\n";
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd: checkout, timestamp: stamp }) + "\n" + body);
  const placement: SessionPlacement = { sessionId: id, machineId: source, repoKey, workspaceId, repository: checkout,
    cwd: checkout, file, stores: ["global", sourceRepo.storeKey, worktree.storeKey], historyMachine: source };
  const stopped: StoppedHome = { sessionId: id, machineId: source, epoch: 8, state: "stopped", destination: null,
    moveId: null, updatedAt: 100 };
  const running = { ...stopped, epoch: 7, state: "running" as const, updatedAt: 99 };
  for (const [replica, path, repo] of [[from, checkout, sourceRepo], [to, repository, targetRepo]] as const) {
    replica.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES (?,?,NULL)").run(repoKey, path);
    writeLocal(replica.db, "mapping-redirect", repo.storeKey, repo.db.raw.name);
  }
  for (const replica of new Set([hub, from, to])) replica.db.exec("UPDATE roam_meta SET capture_enabled=1");
  from.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run(repoKey, workspaceId, checkout);
  writeLocal(from.db, "mapping-redirect", key, worktree.db.raw.name);
  const initial = startRunning ? { ...running, epoch: 8 } : running;
  recordLocation(from.db, { sessionId: id, stores: placement.stores, file, cwd: checkout, home: startRunning ? initial : stopped });
  worktree.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
  worktree.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,8,'active')").run(id);
  hub.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,?,?,'running')").run(id, source, initial.epoch, initial.updatedAt);

  const calls: Call[] = [];
  const launchEffects: string[] = [];
  const nodes = new Map<string, V0Runtime>();
  let now = 100_000, failMovingRead = false;
  let confirmDestination = false;
  let proofFault: ProofFault = null;
  let cachedAtPublication: ReturnType<typeof cache.current> | undefined;
  const unused = async () => { throw new Error("Unexpected transport operation"); };
  const transport: Transport = {
    bootstrapProbe: unused, run: unused, write: unused,
    async read(_peer, file) { return readFileSync(file); },
    async resolve(peer) { return peer; },
    async exec(peer, argv, options) {
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const machine = peer.machineId, agent = nodes.get(machine)!;
      const input = JSON.parse(options.stdin!.toString()) as RelocateAgentRequest;
      calls.push({ machine, input });
      const home = await agent.homes.read(id);
      if (input.kind === "start") {
        expect(home).toEqual(input.home);
        if (startRunning) {
          launchEffects.push("fixture-terminal");
          return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, terminal: "fixture-terminal" } }));
        }
        return Buffer.from(JSON.stringify({ ok: false,
          refusal: { code: "home-conflict", message: "The fixture does not launch pi.", nextStep: "Inspect the saved home." } }));
      }
      if (startRunning && input.kind === "confirm") {
        expect(home).toEqual(input.home);
        expect(launchEffects).toEqual(["fixture-terminal"]);
        return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, terminal: "fixture-terminal",
          ...(input.exact && { exact: true }), ...(input.admitted && { admitted: true }) } }));
      }
      if (failMovingRead && machine === source && input.kind === "home" && home?.state === "moving") {
        failMovingRead = false;
        throw new Error("lost moving publication acknowledgement");
      }
      if (input.kind === "session-observation") {
        if (machine === source && input.home.epoch === 8 && proofFault) {
          const observation = { ...proof, ...(proofFault === "stale" ? { home: running } : { observedAt: proof.observedAt! - 1 }) };
          return Buffer.from(JSON.stringify({ ok: true, value: proofFault === "receipt"
            ? { version: 1, pending: true } : { version: 1, observation } }));
        }
        if (home?.state === "stopped" && home.epoch === 10 && (machine === source || confirmDestination)) {
          await agent.adapters.stop.enforceLocal(home); // One fixture supervisor check, without starting a service.
        }
      }
      if (machine === destination && input.kind === "home" && home?.state === "stopped") cachedAtPublication ??= cache.current(id);
      return Buffer.from(JSON.stringify(await handleRelocateAgent(input, agent.options)));
    },
  };
  const peer = (machineId: string, globalRoot: string): Peer => ({ machineId, globalRoot, alias: machineId, node: "node", pi: "pi", cli: "spider", core: "core" });
  const config: RoamConfig = { enabled: true, role: "hub", machineId: mac, hubMachineId: mac,
    peers: [peer(source, from.root), ...(to === hub ? [] : [peer(destination, to.root)])], discoveryRoots: [], coreUnit: "fixture", syncMs: 120_000,
    limits: { ...DEFAULT_LIMITS, retryDelaysMs: [] }, intercom: disabledIntercom() };
  const clock = { now: () => now, later: () => () => {} };
  vi.stubEnv("PI_CODING_AGENT_DIR", join(to.root, "agent"));
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.stubEnv("HC_SOCKET", join(hub.root, "fixture-hc.sock"));
  vi.stubEnv("HC_SESSION", "stopped-move-fixture");
  vi.spyOn(processes, "locklessPiInCheckout").mockResolvedValue([]);
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: [] };
    if (argv[0] === "run") launchEffects.push(argv.join(" "));
    throw new Error(`Unexpected Core operation: ${argv[0]}`);
  });
  const make = (replica: typeof hub, config: RoamConfig, liveHub: boolean) => {
    const runtime = createV0Runtime(replica.root, { clock, transport, gitRun: runGit, liveHub,
      openCore: () => ({ config, root: replica.root, db: replica.db, close() {} }) });
    nodes.set(config.machineId, runtime);
    cleanup.push(() => runtime.close());
    return runtime;
  };
  const src = make(from, { ...config, role: "box", machineId: source, peers: [] }, false);
  const runtime = make(hub, config, true);
  const target = targetMachine === mac ? runtime : make(to, { ...config, role: "box", machineId: destination, peers: [] }, false);
  let originalCheckout: string | undefined;
  if (existingCheckout) {
    const cwd = join(to.root, "original-checkout"), savedFile = join(to.root, "prior.jsonl");
    originalCheckout = cwd;
    await git(repository, "worktree", "add", "--detach", cwd);
    writeFileSync(savedFile, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: stamp }) + "\n" + body);
    const unmapped = createStorePort(target.options.config, to.db, { unmappedWorktree: key });
    try { unmapped.openStore(key); } finally { unmapped.close(); }
    await mapWorkspace(to.db, { repoKey, workspaceId, path: cwd });
    const savedHome = { ...running, machineId: targetMachine, epoch: 5 };
    const savedMove: RelocatePlan = { moveId: "v0-44444444-4444-4444-8444-444444444444" as RelocateId, startedAt: now,
      source: savedHome, sourcePlacement: { ...placement, machineId: targetMachine, repository, cwd, file: savedFile },
      destinationPlacement: placement, destinationPrerequisites: [] };
    const moving = { ...savedHome, state: "moving" as const, epoch: 6, destination: source, moveId: savedMove.moveId };
    const capture = await captureLocalSession(savedMove, { ...target.options, homes: { ...target.homes, read: async () => moving } },
      async () => ({ kind: "free" }));
    if (!capture.ok) throw new Error(capture.refusal.message);
  }
  const cache = createSessionStopStore(hub.db);
  await seedLocalPlacement(placement, 8, src.options);
  if (!startRunning) expect(await runtime.homes.compareAndSwap(running, stopped)).toEqual({ kind: "applied", home: stopped });
  await runtime.sync.sync(source);
  const proof: StopObservation = startRunning ? { sessionId: id, machineId: source, home: initial,
    bootId: null, observedAt: null, evidence: { kind: "checking" } } : await src.adapters.stop.enforceLocal(stopped);
  if (!startRunning) expect(proof.evidence).toEqual({ kind: "confirmed", owner: null });
  function saveStop(observations: readonly StopObservation[], displaced: readonly string[] = []) {
    cache.write({ action: displaced.length ? "force" : "stop", operationId: "fixture-stop",
      expected: { ...running, machineId: displaced[0] ?? running.machineId },
      committed: stopped, mode: "hard", displaced, observations, contactReason: null });
  }
  if (!startRunning) saveStop([proof]);
  calls.length = 0;
  const moveJournal = createRelocateJournal(runtime.options.journal, mac);
  function membership(runtime: V0Runtime) {
    const stores = createStorePort(runtime.options.config, runtime.options.globalDb);
    try { return stores.openStore(key).db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id); }
    finally { stores.close(); }
  }
  return { runtime, src, target, hub, config, checkout, originalCheckout, cache, proof, stopped, calls, body, saveStop, membership, moveJournal, git,
    async relocate(machine = targetMachine) { return runtime.services.relocate({ ...request, destinationMachine: machine }); },
    failMovingPublication() { failMovingRead = true; },
    faultAtCommit(fault: "before" | "after") {
      const compare = runtime.homes.compareAndSwap;
      runtime.homes.compareAndSwap = async (...args) => {
        if (args[1].machineId === destination && args[1].epoch === 10) {
          runtime.homes.compareAndSwap = compare;
          if (fault === "after") await compare(...args);
          throw new Error("lost commit reply");
        }
        return compare(...args);
      };
    },
    corruptSourceProof(fault) { proofFault = fault; },
    observeDestinationExit() { confirmDestination = true; now += 1; },
    get activationOrLaunchEffects() {
      return [...launchEffects, ...calls.flatMap(({ input }) => ["activate", "start"].includes(input.kind) ? [input.kind] : [])];
    },
    get copies() {
      return calls.filter(({ input }) => {
        if (input.kind === "capture" || input.kind === "install") return true;
        if (input.kind !== "artifact") return false;
        const { operation } = input.input as { operation: { args: { kind: string } } };
        return operation.args.kind === "session" || operation.args.kind === "workspace";
      });
    },
    get recordAtPublication() { return cachedAtPublication; },
  };
}

// Translate only the Linux descriptor paths on macOS. Policy, folder claims,
// transcripts, sync cursor writes, and SQLite readers still use real files.
const proc = vi.hoisted(() => new Map<number, string>());
vi.mock("node:fs/promises", async load => {
  const fs = await load<typeof import("node:fs/promises")>();
  const path = <T>(value: T): T => {
    if (process.platform !== "darwin" || typeof value !== "string") return value;
    const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(value);
    if (!match) return value;
    const base = proc.get(Number(match[1]));
    if (!base) throw new Error("Unowned fixture fd");
    return `${base}${match[2] ?? ""}` as T;
  };
  return { ...fs,
    async open(file: Parameters<typeof fs.open>[0], flags: Parameters<typeof fs.open>[1], mode?: number) {
      const target = path(file), handle = await fs.open(target, flags, mode);
      if (process.platform === "darwin" && typeof target === "string") proc.set(handle.fd, target.replace(/\/\//g, "/"));
      return handle;
    },
    lstat: ((file, options) => fs.lstat(path(file), options)) as typeof fs.lstat,
    mkdir: ((file, options) => fs.mkdir(path(file), options)) as typeof fs.mkdir,
    readdir: ((file, options) => fs.readdir(path(file), options)) as typeof fs.readdir,
    rmdir: ((file, options) => fs.rmdir(path(file), options)) as typeof fs.rmdir,
  };
});

export async function contextRelocateFixture({ stopped = false } = {}) {
  const hub = createReplica("global", mac), box = createReplica("global", destination);
  cleanup.push(hub.close, box.close);
  const hubHome = join(hub.root, "home"), boxHome = join(box.root, "home");
  const cwd = join(hubHome, "src", "arrival"), bound = join(hubHome, "bound-context");
  const arrival = join(boxHome, "src", "arrival"), boxParent = join(boxHome, "src");
  const hubAgent = join(hub.root, "agent"), boxAgent = join(box.root, "agent");
  const file = join(hubAgent, "sessions", "native", `first_${id}.jsonl`);
  const originalFolder = identity(mkdirPath(cwd));
  const state = mkdirPath(join(bound, ".spider"));
  mkdirPath(boxParent); mkdirPath(join(boxAgent, "sessions")); mkdirPath(join(hubAgent, "sessions", "native"));
  const hubHerdr = mkdirPath(join(hub.root, "herdr"));
  writeFileSync(join(hubHerdr, "config.json"), JSON.stringify({ mode: "core-only",
    core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, globalRoot: hub.root,
    agentDirectory: hubAgent, shellRc: "/fixture/shell", machines: [] }), { mode: 0o600, flag: "wx" });
  writeFileSync(join(cwd, "source-only.txt"), "keep on the hub\n");
  const stamp = "2020-01-01T00:00:00Z";
  const body = JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: stamp,
    message: { role: "user", content: [{ type: "text", text: "same session history" }] } }) + "\n";
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: stamp }) + "\n" + body, { mode: 0o600 });
  const project = openDbAt(join(state, "project.db"), "worktree"), repo = openDbAt(join(state, "repo.db"), "repo");
  cleanup.push(() => project.close(), () => repo.close());
  for (const db of [project, repo]) db.prepare("UPDATE roam_meta SET machine_id=?").run(mac);
  hub.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
    .run(bound, bound, project.raw.name);
  hub.db.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(id, bound);
  project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, mac);
  project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('unrelated',1,?)").run(mac);
  project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('unrelated',1,'active')").run();
  project.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('unrelated-run','unrelated','worker','running')").run();
  project.prepare("INSERT INTO todos(session_id,seq,text,created_at) VALUES (?,1,'hub todo',1)").run(id);
  repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('hub-memory','fixture','hub memory',1)").run();

  const peer: Peer = { machineId: destination, globalRoot: box.root, alias: "arrival.invalid", node: 'node', pi: 'pi', cli: 'spider', core: 'core' };
  const config: RoamConfig = { enabled: true, role: "hub", machineId: mac, hubMachineId: mac,
    peers: [peer], discoveryRoots: [], coreUnit: "fixture", syncMs: 120_000,
    limits: { ...DEFAULT_LIMITS, retryDelaysMs: [], readyMs: 2500 }, intercom: disabledIntercom() };
  for (const [replica, role] of [[hub, "hub"], [box, "box"]] as const) {
    mkdirPath(join(replica.root, "roam"));
    writeFileSync(join(replica.root, "roam", "machine.json"), JSON.stringify({ machineId: replica.machineId }), { mode: 0o600 });
    writeRoamMachineRole(replica.db, { version: 1, role, machineId: replica.machineId, hubMachineId: mac });
  }
  const approve = (overrides: Record<string, unknown> = {}) => {
    const policy = JSON.stringify({ version: 1, approvedParents: [{ path: boxParent, ...identity(boxParent), namePattern: "[a-z]+" }],
      protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [], ...overrides });
    writeFileSync(join(box.root, "roam", "move-policy.json"), policy, { mode: 0o600 });
    writeFileSync(join(box.root, "roam", "move-policy.sha256"), createHash("sha256").update(policy).digest("hex") + "\n", { mode: 0o600 });
  };
  approve();
  // No real process launches. The scenario drives the production control RPCs,
  // journal, row exchange and artifact transport with an in-process wire.
  vi.stubEnv("HOME", hubHome);
  vi.stubEnv("PI_CODING_AGENT_DIR", hubAgent);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.stubEnv("HC_SOCKET", join(hub.root, "fixture-hc.sock"));
  vi.stubEnv("HC_SESSION", "context-move-fixture");
  setGlobalDbPathForTests(hub.db.raw.name);
  // Use the real hub adapter and directory checks. Double only the subprocess and broker socket.
  const brokerInstanceId = "fixture-hub-broker";
  let brokerReady = false;
  let residentFence: string | undefined;
  vi.spyOn(brokerSpawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    if (options?.agentDir !== hubAgent || options.env?.SPIDER_GLOBAL_ROOT !== hub.root)
      throw new Error("Unexpected context move broker root");
    brokerReady = true;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (agentDir, request) => {
    if (!brokerReady || agentDir !== hubAgent) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId };
    if ((request.kind !== "fenceResident" && request.kind !== "unfenceResident") ||
        request.sessionId !== id || request.expectedBrokerInstanceId !== brokerInstanceId)
      return { kind: "refused", code: "incomplete" };
    const ok = request.kind === "fenceResident" || residentFence === request.fenceId;
    if (ok) residentFence = request.kind === "fenceResident" ? request.fenceId : undefined;
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok };
  });
  vi.spyOn(processes, "locklessPiInCheckout").mockResolvedValue([]);
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: [] };
    throw new Error(`Unexpected Core operation: ${argv[0]}`);
  });
  const calls: Call[] = [], launches: string[] = [];
  let oldBox = false;
  let hook: ((input: RelocateAgentRequest, run: () => Promise<unknown>) => Promise<unknown>) | undefined;
  async function boxCall(input: unknown) {
    const before = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
    process.env.HOME = boxHome;
    process.env.PI_CODING_AGENT_DIR = boxAgent;
    try { return await handleRelocateAgent(input, target.options); }
    finally { Object.assign(process.env, before); }
  }
  const unused = async () => { throw new Error("Unexpected context move transport operation"); };
  const transport: Transport = {
    bootstrapProbe: unused, run: unused, write: unused,
    read: async (_peer, path) => readFileSync(path), resolve: async p => p,
    async exec(p, argv, options) {
      expect(p.machineId).toBe(destination);
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const input = JSON.parse(options.stdin!.toString()) as RelocateAgentRequest;
      calls.push({ machine: p.machineId, input });
      const run = async () => {
        if (input.kind === "hello" && oldBox) {
          return { ok: true, value: { version: 1, machineId: destination, sessionStopVersion: 1, pi: true, spider: true, projectConfigCheck: 2 } };
        }
        if (input.kind === "start" || input.kind === "confirm") {
          expect(await target.homes.read(id)).toEqual(input.home);
          if (input.kind === "start") launches.push(destination);
          return { ok: true, value: { version: 1, terminal: 'fixture-terminal', exact: true } };
        }
        if (input.kind === "session-observation" && input.home.state === "stopped" && input.home.machineId === destination &&
            (await target.homes.read(id))?.state === "stopped") {
          await target.adapters.stop.enforceLocal(input.home);
        }
        return boxCall(input);
      };
      return Buffer.from(JSON.stringify(await (hook ? hook(input, run) : run())));
    },
  };
  const make = (replica: ReplicaFixture, config: RoamConfig, liveHub: boolean) => {
    const runtime = createV0Runtime(replica.root, { transport, liveHub, gitRun: runGit,
      openCore: () => ({ config, root: replica.root, db: replica.db, close() {} }) });
    cleanup.push(() => runtime.close());
    return runtime;
  };
  const target = make(box, { ...config, role: "box", machineId: destination, peers: [] }, false);
  const runtime = make(hub, config, true);

  if (stopped) {
    // A native session can already have a stopped home and frozen capture
    // before acquiring a folder association. Keep both files in place.
    project.prepare("UPDATE roam_meta SET store_key=?").run(key);
    repo.prepare("UPDATE roam_meta SET store_key=?").run(`repo:${repoKey}`);
    seedSession(project, id, 1, key, DEFAULT_LIMITS.hardBatchBytes);
    await runtime.homes.initialize(id, mac);
    const stop = await runtime.stopSession({ sessionId: id, operationId: 'native-stop', machineId: mac, homeEpoch: 1, mode: 'graceful' });
    expect(stop).toMatchObject({ outcome: 'complete', homeState: 'stopped' });
  }

  function withPiStores<T>(onBox: boolean, read: (wt: Db, repo: Db) => T, writable = false): T {
    setGlobalDbPathForTests((onBox ? box : hub).db.raw.name);
    let wt: Db | undefined, repoHandle: Db | undefined;
    try {
      const resolved = resolveProject(onBox ? arrival : cwd, { sessionId: id, explicitCwd: false, mode: writable ? "register" : "read-only" });
      wt = writable ? openProject(resolved.projectKey) : openProjectReadOnly(resolved);
      repoHandle = writable ? openRepo(resolved) : openRepoReadOnly(resolved);
      if (!wt || !repoHandle) throw new Error("Pi could not open both resolved stores");
      return read(wt, repoHandle);
    } finally { wt?.close(); repoHandle?.close(); setGlobalDbPathForTests(hub.db.raw.name); }
  }
  function boxStore<T>(key: StoreKey, read: (db: Db) => T): T {
    const link = verifyStoreLink(box.db, key);
    const db = openLinkedStore(box.db, link, path => openDbAt(path, key.startsWith("worktree:") ? "worktree" : "repo"));
    try { return read(db); } finally { db.close(); }
  }
  function writeBoxMemory() {
    withPiStores(true, (_project, repoHandle) => {
      const row = repoHandle.prepare("SELECT store_key FROM roam_meta").pluck().get() as StoreKey;
      enableMemoryCapture(repoHandle, row);
      repoHandle.prepare("INSERT INTO memory(uuid, category, content, created_at) VALUES ('box-memory', 'fixture', 'returned memory', 2)").run();
    }, true);
  }
  return { runtime, target, hub, box, config, cwd, bound, arrival, boxAgent, file, body, originalFolder, project, repo, calls, launches, approve,
    withPiStores, boxStore, boxCall, writeBoxMemory, oldBox() { oldBox = true; }, hooks(next: typeof hook) { hook = next; },
    relocate(machineId = destination) { return runtime.services.relocate({ sessionId: id, destinationMachine: machineId }); },
    artifactKinds() {
      return [...new Set(calls.flatMap(({ input }) => {
        if (input.kind !== 'artifact') return [];
        const { operation } = input.input as { operation: { args: { kind: string } } };
        return operation.args.kind === 'batch' ? [] : [operation.args.kind];
      }))];
    },
    arrivalExists() { return existsSync(arrival); },
  };
}

function mkdirPath(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return realpathSync(path);
}
