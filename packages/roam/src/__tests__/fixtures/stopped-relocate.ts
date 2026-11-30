import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { mapWorkspace } from "@spider/db-core/roam/repo-map";
import { createReplica, type ReplicaFixture } from "@spider/db-core/testutil";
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
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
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
