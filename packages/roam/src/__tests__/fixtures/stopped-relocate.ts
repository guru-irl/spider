import { execFileSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { migrate, openDb, openDbAt, openProject, openProjectReadOnly, openRepo, openRepoReadOnly, paths, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { canonicalScopedJson, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { listStoreLinks, openLinkedStore, readFolderAssociation, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { writeRoamMachineRole } from "@spider/db-core/roam/machine-role";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import type { StoreKey } from "@spider/db-core/roam/types";
import { identity } from "../../../../db-core/src/__tests__/fixtures/store-links";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, expect, vi } from "vitest";
import * as broker from "@spider/intercom/broker/roam-link-client";
import * as brokerSpawn from "@spider/intercom/broker/spawn";
import * as hc from "@spider/herdr/client/hc";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import type { CoreIdentity } from "@spider/herdr/contracts";
import * as processIdentity from "../../../../subagents/src/process-identity";
import * as nativePaths from "../../../../db-core/src/native-paths";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig, type Transport } from "../../contracts";
import { sameManagedHome } from "../../relocate/home";
import { createRelocateJournal } from "../../relocate/journal";
import { nativeOriginRecord } from "../../relocate/ordinary-source";
import type { NativeOrigin } from "../../relocate/folder-registry";
import * as local from "../../relocate/local";
import * as launchEnvironment from "../../relocate/launch-environment";
import * as processes from "../../relocate/local-process";
import { handleRelocateAgent, type RelocateAgentRequest } from "../../relocate/remote";
import { createV0Runtime, runV0Agent, type V0Runtime } from "../../relocate/runtime";
import { createSessionStopStore } from "../../relocate/session-stop-store";
import type { ContextRelocatePlan, PlacementV1, RelocateAdapterOptions, RelocateHome, RelocateId, RelocateJournal, SessionId } from "../../relocate/types";

export const mac = "11111111-1111-4111-8111-111111111111";
export const source = "22222222-2222-4222-8222-222222222222";
export const destination = "33333333-3333-4333-8333-333333333333";
export const id = "stopped-move" as SessionId;

export function arrivalNotes(file: string): Array<{ type: string; customType?: string; content?: string; id: string;
  parentId: string; timestamp: string; details?: { moveId: string; sessionId: string; epoch: number } }> {
  const lines = readFileSync(file, "utf8").split("\n");
  expect(lines.pop()).toBe("");
  return lines.map(line => JSON.parse(line)).filter(entry => entry.type === "custom_message" && entry.customType === "spider-roam-arrival");
}

const key = "worktree:fixture-repo:fixture-workspace";
const repoKey = "fixture-repo";
const cleanup: Array<() => void | Promise<void>> = [];
async function closeContextFixture() {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { setGlobalDbPathForTests(null); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
}
afterEach(closeContextFixture);

const runGit: RelocateAdapterOptions["git"]["run"] = async (cwd, argv, options) => execFileSync(argv[0], argv.slice(1), {
  cwd, input: options?.stdin, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    ...options?.env },
});

type Call = { machine: string; input: RelocateAgentRequest; timeoutMs: number };
type BoxHook = (input: RelocateAgentRequest, run: () => Promise<unknown>) => Promise<unknown>;
type FixtureReplica = { root: string; db: Db; machineId: string };
interface ContextRelocateFixture {
  runtime: V0Runtime;
  target: V0Runtime;
  hub: FixtureReplica;
  box: FixtureReplica;
  config: RoamConfig;
  cwd: string;
  bound: string;
  arrival: string;
  boxHome: string;
  boxAgent: string;
  boxTranscript: string;
  file: string;
  body: string;
  originalFolder: ReturnType<typeof identity>;
  project: Db;
  repo: Db;
  calls: Call[];
  launches: string[];
  stops: { machine: string; timeoutMs: number | undefined }[];
  onBox<T>(run: () => Promise<T>): Promise<T>;
  setBoxAgentEnv(value: string | undefined): void;
  beforeSpawn(run: () => void): void;
  afterSpawn(run: () => void): void;
  onCoreLookup(run: () => void): void;
  holdFileLease(): void;
  exitOwner(machineId: string): boolean;
  now(): number;
  moveJournal: RelocateJournal;
  stopStore: ReturnType<typeof createSessionStopStore>;
  approve(overrides?: Record<string, unknown>): void;
  withPiStores<T>(onBox: boolean, read: (wt: Db, repo: Db) => T, writable?: boolean): T;
  boxStore<T>(key: StoreKey, read: (db: Db) => T): T;
  boxCall(input: unknown): ReturnType<typeof handleRelocateAgent>;
  runBoxAgent(input: unknown): ReturnType<typeof runV0Agent>;
  membership(onBox: boolean): unknown;
  writeBoxHome(home: RelocateHome): void;
  writeBoxMemory(): void;
  holdArrivalObservation(): void;
  observeArrival(): void;
  advance(ms: number): void;
  setBoxEnabled(enabled: boolean): void;
  faultAtCommit(fault: "before" | "after"): void;
  prepare(moveId: RelocateId): Promise<ContextRelocatePlan>;
  git(cwd: string, ...args: string[]): Promise<Buffer>;
  oldBox(): void;
  hooks(next: BoxHook | undefined): void;
  onClose(close: () => void | Promise<void>): void;
  addStoppedSession(sessionId: SessionId): Promise<void>;
  relocate(machineId?: string, sessionId?: SessionId): ReturnType<V0Runtime["services"]["relocate"]>;
  artifactKinds(): string[];
  arrivalExists(): boolean;
}
// These tests exercise durable records and lost RPC replies, not disk loss.
// Keep real writes, renames, and SQLite commits. Skip crash flushes only
// under the one owned case directory, including journal and transfer DBs.
const fixtureIo = vi.hoisted(() => ({ root: null as string | null, fds: new Set<number>() }));
function fixtureOwns(file: unknown): boolean {
  const root = fixtureIo.root;
  return root !== null && typeof file === "string" && (file === root || file.startsWith(root + sep));
}
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  const nodeFs = (fs as typeof fs & { default: typeof fs }).default;
  return { ...fs,
    statfsSync: ((path, options) => nodeFs.statfsSync(path, options)) as typeof fs.statfsSync,
    openSync(file: Parameters<typeof fs.openSync>[0], flags: Parameters<typeof fs.openSync>[1], mode?: number) {
      const fd = fs.openSync(file, flags, mode);
      if (fixtureOwns(file)) fixtureIo.fds.add(fd);
      return fd;
    },
    closeSync(fd: number) { fixtureIo.fds.delete(fd); fs.closeSync(fd); },
    fsyncSync(fd: number) { if (!fixtureIo.fds.has(fd)) fs.fsyncSync(fd); },
  };
});
// macOS has no procfs. Translate descriptor paths in this fixture only.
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
      if (fixtureOwns(target)) handle.sync = async () => {};
      return handle;
    },
    lstat: ((file, options) => fs.lstat(path(file), options)) as typeof fs.lstat,
    mkdir: ((file, options) => fs.mkdir(path(file), options)) as typeof fs.mkdir,
    readdir: ((file, options) => Reflect.apply(fs.readdir, fs, [path(file), options])) as typeof fs.readdir,
    rmdir: ((file, options) => fs.rmdir(path(file), options)) as typeof fs.rmdir,
  };
});

// A case gets its own fresh installation. Rebase file proofs alongside the
// catalog links; never give an upgraded or unverified snapshot a new identity.
export function bindFreshFixtureCopy(file: string): void {
  const db = openDb(file, { fileMustExist: true });
  try {
    const proof = readUpgrade(db);
    if (proof.kind !== "fresh") throw new Error("Expected a fresh visited store");
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(
      canonicalScopedJson({ ...proof, instance: scopedFileIdentity(file).instance }), '["store"]');
  } finally { db.close(); }
}

type VisitedSnapshot = { directory: string; from: string; files: readonly string[]; databases: readonly string[] };
const policyPath = "roam/move-policy.json", approvalPath = "roam/move-policy.sha256";
const folderRecords = "roam/move-folders";
function fixtureRoot(prefix: string): string {
  const parent = mkdirPath(join(process.env.SPIDER_TEST_FIXTURE_CHECKOUT ?? process.cwd(), ".spider", "scratch"));
  return mkdtempSync(join(parent, prefix));
}
function writeWhole(file: string, value: string | Buffer) {
  writeFileSync(`${file}.new`, value, { mode: 0o600, flag: "wx" });
  renameSync(`${file}.new`, file);
}

export async function contextRelocateFixture({ stopped = false, baseline, nativeEffects = false, realNativeLaunch = false, siblingAgent = false, startupRows = false, overlapBoxCalls = false }: {
  stopped?: boolean; baseline?: VisitedSnapshot; nativeEffects?: boolean; realNativeLaunch?: boolean; siblingAgent?: boolean; startupRows?: boolean; overlapBoxCalls?: boolean;
} = {}): Promise<ContextRelocateFixture> {
  if (stopped && baseline) throw new Error("Visited snapshots start running");
  const caseRoot = fixtureRoot("mv-");
  fixtureIo.root = caseRoot;
  cleanup.push(() => {
    fixtureIo.root = null;
    fixtureIo.fds.clear();
    proc.clear();
    rmSync(caseRoot, { recursive: true, force: true });
  });
  const pragma = Database.prototype.pragma;
  vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
    if (fixtureOwns(this.name) && /^synchronous\s*=/.test(source)) source = "synchronous = OFF";
    return pragma.call(this, source, options);
  });
  if (baseline) for (const file of baseline.files) {
    const target = join(caseRoot, file);
    mkdirPath(dirname(target));
    copyFileSync(join(baseline.directory, file), target, constants.COPYFILE_FICLONE);
  }
  if (baseline) for (const file of baseline.databases) bindFreshFixtureCopy(join(caseRoot, file));
  function replica(name: "hub" | "box", machineId: string): FixtureReplica {
    const home = mkdirPath(join(caseRoot, name));
    const root = name === "box" ? mkdirPath(join(home, "global")) : home;
    const db = openDb(join(root, "store.db"));
    cleanup.push(() => db.close());
    migrate(db, "global", { machineId, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    return { root, db, machineId };
  }
  const hub = replica("hub", mac), box = replica("box", destination);
  const hubHome = join(hub.root, "home"), boxHome = dirname(box.root);
  const cwd = join(hubHome, "src", "arrival"), bound = join(hubHome, "bound-context");
  const arrival = join(boxHome, "src", "arrival"), boxParent = join(boxHome, "src");
  const hubAgent = join(hub.root, "agent"), boxAgent = join(siblingAgent ? boxHome : box.root, "agent");
  const file = join(hubAgent, "sessions", "native", `first_${id}.jsonl`);
  const boxTranscript = join(boxAgent, "sessions", "roaming", `${id}.jsonl`);
  const originalFolder = identity(mkdirPath(cwd));
  const state = mkdirPath(join(bound, ".spider"));
  mkdirPath(boxParent); mkdirPath(join(boxAgent, "sessions")); mkdirPath(join(hubAgent, "sessions", "native"));
  const hubHerdr = mkdirPath(join(hub.root, "herdr"));
  writeFileSync(join(hubHerdr, "config.json"), JSON.stringify({ mode: "core-only",
    core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, globalRoot: hub.root,
    agentDirectory: hubAgent, shellRc: "/fixture/shell", machines: [] }), { mode: 0o600, flag: "wx" });
  mkdirPath(join(box.root, "herdr"));
  writeWhole(join(box.root, "herdr", "config.json"), JSON.stringify({ mode: "core-only",
    core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, globalRoot: box.root,
    agentDirectory: boxAgent, shellRc: "/fixture/shell", machines: [] }));
  writeFileSync(join(cwd, "source-only.txt"), "keep on the hub\n");
  const stamp = "2020-01-01T00:00:00Z";
  const body = JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: stamp,
    message: { role: "user", content: [{ type: "text", text: "same session history" }] } }) + "\n";
  if (!baseline) writeWhole(file, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: stamp }) + "\n" + body);
  const project = openDb(join(state, "project.db")), repo = openDb(join(state, "repo.db"));
  cleanup.push(() => project.close(), () => repo.close());
  migrate(project, "worktree", { machineId: mac, globalRoot: hub.root });
  migrate(repo, "repo", { machineId: mac, globalRoot: hub.root });
  if (baseline) {
    restoreVisitedCatalogs(baseline, caseRoot, hub, box, cwd, bound, arrival);
    for (const [transcript, currentCwd] of [[file, cwd], [boxTranscript, arrival]]) {
      const bytes = readFileSync(transcript), newline = bytes.indexOf(10);
      const header = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
      writeWhole(transcript, Buffer.concat([Buffer.from(JSON.stringify({ ...header, cwd: currentCwd }) + "\n"), bytes.subarray(newline + 1)]));
    }
  } else {
    hub.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run(bound, bound, project.raw.name);
    hub.db.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(id, bound);
    project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, mac);
    project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('unrelated',1,?)").run(mac);
    project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('unrelated',1,'active')").run();
    project.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('unrelated-run','unrelated','worker','running')").run();
    project.prepare("INSERT INTO runs(session_id,id,agent,status,task) VALUES (?,'hub-run','worker','cancelled','hub task')").run(id);
    repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('hub-memory','fixture','hub memory',1)").run();
  }

  const peer: Peer = { machineId: destination, globalRoot: box.root, alias: "arrival.invalid", node: 'node', pi: 'pi', cli: 'spider', core: 'core' };
  const config: RoamConfig = { enabled: true, role: "hub", machineId: mac, hubMachineId: mac,
    peers: [peer], discoveryRoots: [], coreUnit: "fixture", syncMs: 120_000,
    limits: { ...DEFAULT_LIMITS, retryDelaysMs: [], readyMs: 15_000 }, intercom: disabledIntercom() };
  for (const [replica, role] of [[hub, "hub"], [box, "box"]] as const) {
    mkdirPath(join(replica.root, "roam"));
    writeFileSync(join(replica.root, "roam", "machine.json"), JSON.stringify({ machineId: replica.machineId }), { mode: 0o600 });
    writeRoamMachineRole(replica.db, { version: 1, role, machineId: replica.machineId, hubMachineId: mac });
    enableMemoryCapture(replica.db, "global");
  }
  const approve = (overrides: Record<string, unknown> = {}) => {
    const policy = JSON.stringify({ version: 1, approvedParents: [{ path: boxParent, ...identity(boxParent), namePattern: "[a-z]+" }],
      protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [], ...overrides });
    writeWhole(join(box.root, policyPath), policy);
    writeWhole(join(box.root, approvalPath), createHash("sha256").update(policy).digest("hex") + "\n");
  };
  if (baseline) {
    const policy = JSON.parse(readFileSync(join(box.root, policyPath), "utf8"));
    approve({ ...policy, approvedParents: policy.approvedParents.map((parent: { namePattern: string }) => ({
      ...parent, path: boxParent, ...identity(boxParent),
    })) });
  } else approve();
  // No real Pi or Herdr launches. The scenario drives the production control RPCs,
  // journal, row exchange and artifact transport with an in-process wire.
  // Launch-record checks are exercised separately with real private records.
  vi.spyOn(launchEnvironment, "assertMovableToolLimits").mockResolvedValue();
  vi.stubEnv("HOME", hubHome);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", hub.root);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", `${dirname(hubHome)}:${dirname(boxHome)}`);
  // Keep the real locks and DBs, but never spawn ps, sysctl, or a CLI for
  // fixed answers about the one synthetic owner. Git fixture setup remains real.
  const startIdentity = "context-fixture-process";
  const processStart = (pid: number) => pid === process.pid ? startIdentity : null;
  vi.spyOn(processIdentity, "processStartTime").mockImplementation(processStart);
  vi.spyOn(handoff, "processStartIdentity").mockImplementation(processStart);
  vi.spyOn(idLock, "localBootId").mockResolvedValue("00000000-0000-4000-8000-000000000003");
  const ownerProbe: local.LocalIO["probe"] = async pid => pid === process.pid
    ? { kind: "live", startIdentity, pi: false } : { kind: "absent" };
  vi.spyOn(local, "probeLocalProcess").mockImplementation(ownerProbe);
  vi.spyOn(nativePaths, "discoverGit").mockImplementation(cwd => {
    const path = resolve(cwd);
    // These fixtures use only standalone folders and plain Git repositories,
    // never a nested repo or a Git worktree with an external common directory.
    const isFixture = [hubHome, boxHome].some(home => {
      const suffix = relative(home, path);
      return suffix === "" || suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
    });
    const common = isFixture && existsSync(join(path, ".git")) ? join(path, ".git") : undefined;
    return { root: path, common, checkedAt: 0, fingerprint: "fixture" };
  });
  vi.stubEnv("PI_CODING_AGENT_DIR", hubAgent);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.stubEnv("HC_SOCKET", join(hub.root, "fixture-hc.sock"));
  vi.stubEnv("HC_SESSION", "context-move-fixture");
  const defaultRoot = paths.globalRoot;
  paths.globalRoot = hub.root;
  cleanup.push(() => { paths.globalRoot = defaultRoot; });
  setGlobalDbPathForTests(hub.db.raw.name);
  // Use the real hub adapter and directory checks. Double only the subprocess and broker socket.
  const brokerInstanceId = "fixture-hub-broker";
  let brokerReady = false;
  const nativeSessions = new Set([id]);
  const residentFences = new Map<SessionId, string>();
  vi.spyOn(brokerSpawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    if (options?.agentDir !== hubAgent || options.env?.SPIDER_GLOBAL_ROOT !== hub.root)
      throw new Error("Unexpected context move broker root");
    brokerReady = true;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (agentDir, request) => {
    if (!brokerReady || agentDir !== hubAgent) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId };
    if ((request.kind !== "fenceResident" && request.kind !== "unfenceResident") ||
        !nativeSessions.has(request.sessionId as SessionId) || request.expectedBrokerInstanceId !== brokerInstanceId)
      return { kind: "refused", code: "incomplete" };
    const sessionId = request.sessionId as SessionId;
    const ok = request.kind === "fenceResident" || residentFences.get(sessionId) === request.fenceId;
    if (ok && request.kind === "fenceResident") residentFences.set(sessionId, request.fenceId);
    else if (ok) residentFences.delete(sessionId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok };
  });
  vi.spyOn(processes, "locklessPiInCheckout").mockResolvedValue([]);
  let currentNative: { home: import("../../relocate/types").RunningHome; placement: import("../../relocate/types").SessionPlacement } | undefined;
  let coreLookup: (() => void) | undefined, leaseHeld = false;
  if (realNativeLaunch) vi.spyOn(hc, "observeCoreIdentity").mockImplementation(async () => {
    if (currentNative) coreLookup?.();
    return { coreId: "fixture-core", sessionNamespace: "fixture", socket: "/fixture.sock" } as CoreIdentity;
  });
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: [] };
    if (argv[0] === "run" && currentNative) {
      const { home, placement } = currentNative, machine = home.machineId;
      expect(owners.has(machine)).toBe(false);
      owners.set(machine, { pid: 83008, launch: { sessionId: id, machineId: machine, epoch: home.epoch,
        cwd: placement.cwd, file: placement.file } });
      launches.push(machine);
      afterSpawn?.();
      return { address: "fixture-terminal" };
    }
    throw new Error(`Unexpected Core operation: ${argv[0]}`);
  });
  const calls: Call[] = [], launches: string[] = [];
  const stops: ContextRelocateFixture["stops"] = [];
  let beforeSpawn: (() => void) | undefined, afterSpawn: (() => void) | undefined;
  let oldBox = false, observeArrival = true;
  let fixtureNow = Date.now();
  const timers = new Set<{ at: number; fn: () => void }>();
  const immediates = new Set<NodeJS.Immediate>();
  const clock = { now: () => fixtureNow, later(ms: number, fn: () => void) {
    if (ms === 0) {
      const handle = setImmediate(() => { immediates.delete(handle); fn(); });
      immediates.add(handle);
      return () => { clearImmediate(handle); immediates.delete(handle); };
    }
    const timer = { at: fixtureNow + ms, fn };
    timers.add(timer);
    return () => { timers.delete(timer); };
  } };
  function advance(ms: number) {
    const end = fixtureNow + ms;
    for (;;) {
      const next = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      fixtureNow = next.at;
      timers.delete(next);
      next.fn();
    }
    fixtureNow = end;
  }
  cleanup.push(() => { for (const handle of immediates) clearImmediate(handle); immediates.clear(); timers.clear(); });
  let hook: BoxHook | undefined;
  let boxAgentEnv: string | undefined = boxAgent;
  let inBox = false, overlap = 0;
  let drained: (() => void) | undefined;
  async function withBoxEnv<T>(run: () => Promise<T>): Promise<T> {
    if (inBox) {
      if (!overlapBoxCalls) throw new Error("box calls overlap; process.env is shared");
      overlap++;
      try { return await run(); }
      finally { if (--overlap === 0) drained?.(); }
    }
    inBox = true;
    const before = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, SPIDER_GLOBAL_ROOT: process.env.SPIDER_GLOBAL_ROOT };
    process.env.HOME = boxHome;
    if (boxAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = boxAgentEnv;
    process.env.SPIDER_GLOBAL_ROOT = box.root;
    paths.globalRoot = box.root;
    setGlobalDbPathForTests(box.db.raw.name);
    try { return await run(); }
    finally {
      while (overlap) await new Promise<void>(resolve => { drained = resolve; });
      drained = undefined;
      paths.globalRoot = hub.root;
      setGlobalDbPathForTests(hub.db.raw.name);
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      inBox = false;
    }
  }
  const boxCall = (input: unknown) => withBoxEnv(() => handleRelocateAgent(input, target.options));
  const unused = async () => { throw new Error("Unexpected context move transport operation"); };
  const transport: Transport = {
    bootstrapProbe: unused, run: unused, write: unused,
    read: async (_peer, path) => readFileSync(path), resolve: async p => p,
    async exec(p, argv, options) {
      expect(p.machineId).toBe(destination);
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const input = JSON.parse(options.stdin!.toString()) as RelocateAgentRequest;
      calls.push({ machine: p.machineId, input, timeoutMs: options.timeoutMs });
      const run = async () => {
        if (input.kind === "check-hello" && oldBox) {
          return { ok: false, refusal: { code: "invalid-arguments", message: "Unsupported operation.", nextStep: "Update the box." } };
        }
        if (input.kind === "hello" && oldBox) {
          return { ok: true, value: { version: 1, machineId: destination, sessionStopVersion: 1, pi: true, spider: true, projectConfigCheck: 2 } };
        }
        if (!startupRows && "plan" in input && Object.hasOwn(input.plan, "startupRows")) {
          return { ok: false, refusal: { code: "invalid-arguments", message: "Unsupported fixture plan.", nextStep: "Use the older plan." } };
        }
        return withBoxEnv(async () => {
          if (observeArrival && input.kind === "session-observation" && input.home.machineId === destination &&
              (await target.homes.read(input.sessionId))?.state === "stopped") {
            await target.adapters.stop.enforceLocal(input.home);
          }
          const reply = await handleRelocateAgent(input, target.options);
          if (input.kind === "hello" && !startupRows && reply.ok) {
            // Default to the preceding context-only release. Its batch fault
            // cases must still exercise the full cut, even on a new hub.
            const { startupRows: _capability, ...value } = reply.value as Record<string, unknown>;
            return { ok: true, value };
          }
          return reply;
        });
      };
      return Buffer.from(JSON.stringify(await (hook ? hook(input, run) : run())));
    },
  };
  const make = (instance: ReturnType<typeof replica>, config: RoamConfig, liveHub: boolean) => {
    const runtime = createV0Runtime(instance.root, { transport, liveHub, gitRun: runGit, clock,
      openCore: () => ({ config, root: instance.root, db: instance.db, close() {} }) });
    cleanup.push(() => runtime.close());
    return runtime;
  };
  // Keep the real home, journal, activation and readiness checks. The lock
  // case also uses the full launch path with an in-process owner and terminal.
  const owners = new Map<string, { pid: number; launch: { sessionId: string; machineId: string; epoch: number; file: string; cwd: string } }>();
  const createLocal = local.createLocalRuntime;
  vi.spyOn(local, "createLocalRuntime").mockImplementation((options, io) => {
    const machine = options.config.machineId;
    const base = { ...local.createLocalIO(options), probe: ownerProbe, bootId: idLock.localBootId };
    if (nativeEffects && !io) {
      const bootId = "00000000-0000-4000-8000-000000000003";
      const startIdentity = "fixture-pi";
      return createLocal(options, { ...base,
        async inspect(sessionId) {
          const owner = owners.get(machine);
          return sessionId === id && owner ? { identity: { pid: owner.pid, startIdentity }, bootId,
            operationId: null, pendingOperationId: null, pendingFile: null, pendingCoreId: null } : base.inspect(sessionId);
        },
        async probe(pid) {
          return owners.get(machine)?.pid === pid ? { kind: "live", startIdentity, pi: true } : ownerProbe(pid);
        },
        async terminals(sessionId) {
          const owner = owners.get(machine);
          return sessionId === id && owner ? [{ ...owner, state: "live", terminal: "fixture-terminal", owned: true }] : [];
        },
        async tree() { return { descendants: [], groups: [] }; },
        async groupBlockers() { return []; },
        ...(realNativeLaunch ? { async fileLease(file: string) {
          return leaseHeld ? { pid: process.pid, startIdentity: "context-fixture-process", bootId } : createSessionLeases(join(options.root, "herdr")).get(file);
        } } : {}),
        async signal() { throw new Error("Unexpected fallback signal"); },
        async shutdown(operation, timeoutMs) {
          expect(operation).toMatchObject({ machineId: machine, kind: "session-shutdown", args: { sessionId: id } });
          expect(owners.delete(machine)).toBe(true);
          stops.push({ machine, timeoutMs });
          return { delivered: true };
        },
        async launch({ home, placement }, guard, remaining, admitSpawn) {
          if (realNativeLaunch) {
            currentNative = { home, placement };
            try { return await base.launch({ home, placement }, async () => { beforeSpawn?.(); await guard?.(); }, remaining, admitSpawn); }
            finally { currentNative = undefined; }
          }
          beforeSpawn?.();
          await guard?.();
          expect(owners.has(machine)).toBe(false);
          owners.set(machine, { pid: 83008, launch: { sessionId: id, machineId: machine, epoch: home.epoch,
            cwd: placement.cwd, file: placement.file } });
          launches.push(machine);
          afterSpawn?.();
          return { terminal: "fixture-terminal" };
        },
      });
    }
    const ports = createLocal(options, io ?? base);
    return { ...ports,
      async start(home, placement) {
        expect(sameManagedHome(await options.homes.read(id), home)).toBe(true);
        const ready = ports.checkLaunchReady(home, placement);
        if (!ready.ok) return ready;
        launches.push(home.machineId);
        return { ok: true, value: { terminal: "fixture-terminal" } };
      },
      async confirm(home) {
        expect(sameManagedHome(await options.homes.read(id), home)).toBe(true);
        return { ok: true, value: { terminal: "fixture-terminal" } };
      },
    };
  });
  const boxConfig = { ...config, role: "box", machineId: destination, peers: [] } as const;
  const target = make(box, boxConfig, false);
  const runtime = make(hub, config, true);
  const stopStore = createSessionStopStore(hub.db);

  async function stopNative(sessionId: SessionId, operationId: string) {
    seedSession(project, sessionId, 1, key, DEFAULT_LIMITS.hardBatchBytes);
    await runtime.homes.initialize(sessionId, mac);
    const stop = await runtime.stopSession({ sessionId, operationId, machineId: mac, homeEpoch: 1, mode: 'graceful' });
    expect(stop).toMatchObject({ outcome: 'complete', homeState: 'stopped' });
  }
  if (stopped) {
    // A native session can already have a stopped home and frozen capture
    // before acquiring a folder association. Keep both files in place.
    project.prepare("UPDATE roam_meta SET store_key=?").run(key);
    repo.prepare("UPDATE roam_meta SET store_key=?").run(`repo:${repoKey}`);
    await stopNative(id, 'native-stop');
  }
  async function addStoppedSession(sessionId: SessionId) {
    nativeSessions.add(sessionId);
    writeWhole(join(dirname(file), `first_${sessionId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: sessionId, cwd, timestamp: stamp }) + "\n" + body);
    project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, mac);
    hub.db.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(sessionId, bound);
    await stopNative(sessionId, `native-stop-${sessionId}`);
  }

  function withPiStores<T>(onBox: boolean, read: (wt: Db, repo: Db) => T, writable = false): T {
    const replica = onBox ? box : hub;
    const previous = inBox ? box : hub;
    paths.globalRoot = replica.root;
    setGlobalDbPathForTests(replica.db.raw.name);
    let wt: Db | undefined, repoHandle: Db | undefined;
    try {
      const resolved = resolveProject(onBox ? arrival : cwd, { sessionId: id, explicitCwd: false, mode: writable ? "register" : "read-only" });
      wt = writable ? openProject(resolved.projectKey) : openProjectReadOnly(resolved);
      repoHandle = writable ? openRepo(resolved) : openRepoReadOnly(resolved);
      if (!wt || !repoHandle) throw new Error("Pi could not open both resolved stores");
      return read(wt, repoHandle);
    } finally { wt?.close(); repoHandle?.close(); paths.globalRoot = previous.root; setGlobalDbPathForTests(previous.db.raw.name); }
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
  function membership(onBox: boolean) {
    return withPiStores(onBox, wt => wt.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id));
  }
  function writeBoxHome(home: RelocateHome) {
    box.db.raw.transaction(() => {
      box.db.prepare("UPDATE roam_meta SET importing=1").run();
      box.db.prepare(`INSERT OR REPLACE INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination)
        VALUES (?,?,?,?,?,?,?)`).run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt, home.state, home.destination);
      box.db.prepare("UPDATE roam_meta SET importing=0").run();
    }).immediate();
  }
  return { runtime, target, hub, box, config, cwd, bound, arrival, boxHome, boxAgent, boxTranscript, file, body, originalFolder, project, repo, calls, launches, approve,
    moveJournal: createRelocateJournal(runtime.options.journal, mac), stopStore, membership, writeBoxHome, stops,
    onBox: withBoxEnv, setBoxAgentEnv(value) { boxAgentEnv = value; }, now: clock.now, beforeSpawn(run) { beforeSpawn = run; },
    afterSpawn(run) { afterSpawn = run; }, onCoreLookup(run) { coreLookup = run; }, holdFileLease() { leaseHeld = true; },
    exitOwner: machineId => owners.delete(machineId),
    holdArrivalObservation() { observeArrival = false; }, observeArrival() { observeArrival = true; advance(1); }, advance,
    setBoxEnabled(enabled: boolean) { Object.assign(boxConfig, { enabled }); },
    faultAtCommit(fault: "before" | "after") {
      const compare = runtime.homes.compareAndSwap;
      runtime.homes.compareAndSwap = async (...args) => {
        if (args[1].machineId === destination && args[1].state !== "moving") {
          runtime.homes.compareAndSwap = compare;
          if (fault === "after") await compare(...args);
          throw new Error("lost commit reply");
        }
        return compare(...args);
      };
    },
    async prepare(moveId: RelocateId) {
      const home = await runtime.homes.read(id) ?? await runtime.homes.initialize(id, mac);
      if (home.state === "moving") throw new Error("The fixture already has a moving home");
      const plan = await runtime.adapters.ports.check({ sessionId: id, destinationMachine: destination }, home, moveId);
      if (!plan.ok || plan.value.version !== 1) throw new Error(JSON.stringify(plan));
      return plan.value;
    },
    git(cwd: string, ...args: string[]) { return runGit(cwd, ["git", ...args]); },
    withPiStores, boxStore, boxCall, writeBoxMemory, oldBox() { oldBox = true; }, hooks(next) { hook = next; },
    runBoxAgent(input) { return withBoxEnv(() => runV0Agent(input, box.root)); },
    onClose(close) { cleanup.push(close); },
    addStoppedSession,
    relocate(machineId = destination, sessionId = id) { return runtime.services.relocate({ sessionId, destinationMachine: machineId }); },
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

// Only settled state is copied. The next move uses its own journal and
// staging directories. Keep streams, generations, cursors and session rows;
// rebase file paths and proofs that necessarily change on copying a file.
async function snapshotVisited(f: ContextRelocateFixture, directory: string): Promise<VisitedSnapshot> {
  const from = dirname(f.hub.root), files: string[] = [];
  const target = (path: string) => {
    const name = relative(from, path);
    files.push(name);
    const copy = join(directory, name);
    mkdirPath(dirname(copy));
    return copy;
  };
  for (const db of [f.hub.db, f.box.db, f.project, f.repo]) await db.raw.backup(target(db.raw.name));
  for (const link of listStoreLinks(f.box.db)) {
    const db = openLinkedStore(f.box.db, link, file => openDb(file, { fileMustExist: true, checkpointOnClose: false }));
    try { await db.raw.backup(target(link.file)); } finally { db.close(); }
  }
  const databases = files.slice();
  const claims = join(f.box.root, folderRecords);
  for (const path of [f.file, f.boxTranscript, join(f.box.root, policyPath), join(f.box.root, approvalPath),
    ...readdirSync(claims).map(name => join(claims, name))]) copyFileSync(path, target(path), constants.COPYFILE_FICLONE);
  for (const file of files) chmodSync(join(directory, file), 0o600);
  return { directory, from, files, databases };
}

export async function snapshotVisitedBox(onClose: (close: () => void) => void): Promise<{ away: VisitedSnapshot; home: VisitedSnapshot }> {
  const directory = fixtureRoot("mv-baseline-");
  onClose(() => rmSync(directory, { recursive: true, force: true }));
  try {
    const f = await contextRelocateFixture();
    expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running", epoch: 3 } } });
    const away = await snapshotVisited(f, join(directory, "away"));
    expect(await f.relocate(mac)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "running", epoch: 5 } } });
    const home = await snapshotVisited(f, join(directory, "home"));
    return { away, home };
  } finally { await closeContextFixture(); }
}

function restoreVisitedCatalogs(baseline: VisitedSnapshot, to: string, hub: FixtureReplica, box: FixtureReplica,
  cwd: string, bound: string, arrival: string) {
  const rebase = (path: string) => {
    if (!path.startsWith(baseline.from + sep)) throw new Error("Path outside visited fixture");
    return join(to, relative(baseline.from, path));
  };
  const oldPath = (path: string) => join(baseline.from, relative(to, path));
  mkdirPath(arrival);
  hub.db.prepare("UPDATE projects SET project_key=?,real_path=?,db_path=replace(db_path,?,?) WHERE project_key=?")
    .run(bound, bound, baseline.from, to, oldPath(bound));
  hub.db.prepare("UPDATE session_bindings SET worktree_root=? WHERE session_id=?").run(bound, id);
  const native = readLocal<NativeOrigin>(hub.db, nativeOriginRecord, id)!;
  const origin = { ...native, folder: { path: cwd, ...identity(cwd) }, file: rebase(native.file) };
  writeLocal(hub.db, nativeOriginRecord, id, origin);
  for (const [replica, folderPath] of [[hub, cwd], [box, arrival]] as const) {
    const db = replica.db;
    // Copies can reuse inode numbers freed by the deleted originals, so one
    // row's new identity may still be another row's old one. Clear every old
    // identity before writing the new ones.
    const links = listStoreLinks(db).map(link => ({ key: link.key, file: rebase(link.file) }));
    db.raw.transaction(() => {
      for (const { key } of links) db.prepare("UPDATE roam_store_links SET dev='',ino=? WHERE store_key=?").run(key, key);
      for (const { key, file } of links) {
        const { dev, ino } = identity(file);
        db.prepare("UPDATE roam_store_links SET file=?,dev=?,ino=? WHERE store_key=?").run(file, dev, ino, key);
      }
    }).immediate();
    const association = readFolderAssociation(db, oldPath(folderPath));
    if (association) {
      const { dev, ino } = identity(folderPath);
      db.prepare("UPDATE roam_folder_associations SET path=?,dev=?,ino=? WHERE path=?").run(folderPath, dev, ino, association.path);
    }
    const placement = readLocal<PlacementV1>(db, "relocate-managed", id)!;
    writeLocal(db, "relocate-managed", id, { ...placement, cwd: folderPath, file: rebase(placement.file),
      nativeOrigin: replica === hub ? origin : null });
    db.prepare("UPDATE roam_locations SET cwd=replace(cwd,?,?),file=replace(file,?,?)")
      .run(baseline.from, to, baseline.from, to);
  }
  const claims = join(box.root, folderRecords);
  const [claim, ...other] = readdirSync(claims);
  if (!claim || other.length) throw new Error("Expected one visited folder claim");
  const record = JSON.parse(readFileSync(join(claims, claim), "utf8"));
  const digest = createHash("sha256").update(`${box.machineId}\0${arrival}`).digest("hex");
  const renamed = join(claims, `${digest}.json`);
  renameSync(join(claims, claim), renamed);
  writeWhole(renamed, JSON.stringify({ ...record, path: arrival, ...identity(arrival) }));
}

function mkdirPath(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return realpathSync(path);
}
