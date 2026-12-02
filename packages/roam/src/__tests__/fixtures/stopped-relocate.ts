import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { migrate, openDb, openDbAt, openProject, openProjectReadOnly, openRepo, openRepoReadOnly, paths, resolveProject, setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { openLinkedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { writeRoamMachineRole } from "@spider/db-core/roam/machine-role";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import type { StoreKey } from "@spider/db-core/roam/types";
import { identity } from "../../../../db-core/src/__tests__/fixtures/store-links";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { scratchDbPath } from "@spider/db-core/testutil";
import * as hc from "@spider/herdr/client/hc";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import * as processIdentity from "../../../../subagents/src/process-identity";
import * as nativePaths from "../../../../db-core/src/native-paths";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig, type Transport } from "../../contracts";
import { sameManagedHome } from "../../relocate/home";
import { createRelocateJournal } from "../../relocate/journal";
import * as local from "../../relocate/local";
import * as processes from "../../relocate/local-process";
import { handleRelocateAgent, type RelocateAgentRequest } from "../../relocate/remote";
import { createV0Runtime, type V0Runtime } from "../../relocate/runtime";
import { createSessionStopStore } from "../../relocate/session-stop-store";
import type { ContextRelocatePlan, RelocateAdapterOptions, RelocateHome, RelocateId, RelocateJournal, SessionId } from "../../relocate/types";

export const mac = "11111111-1111-4111-8111-111111111111";
export const source = "22222222-2222-4222-8222-222222222222";
export const destination = "33333333-3333-4333-8333-333333333333";
export const id = "stopped-move" as SessionId;
const key = "worktree:fixture-repo:fixture-workspace";
const repoKey = "fixture-repo";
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
  boxAgent: string;
  boxTranscript: string;
  file: string;
  body: string;
  originalFolder: ReturnType<typeof identity>;
  project: Db;
  repo: Db;
  calls: Call[];
  launches: string[];
  moveJournal: RelocateJournal;
  stopStore: ReturnType<typeof createSessionStopStore>;
  approve(overrides?: Record<string, unknown>): void;
  withPiStores<T>(onBox: boolean, read: (wt: Db, repo: Db) => T, writable?: boolean): T;
  boxStore<T>(key: StoreKey, read: (db: Db) => T): T;
  boxCall(input: unknown): ReturnType<typeof handleRelocateAgent>;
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
  relocate(machineId?: string): ReturnType<V0Runtime["services"]["relocate"]>;
  artifactKinds(): string[];
  arrivalExists(): boolean;
}
// These tests exercise durable records and lost RPC replies, not disk loss.
// Keep real writes, renames, and the SQLite commits. Skip file flushes only
// under the one owned case directory; native database I/O is unchanged.
const fixtureIo = vi.hoisted(() => ({ root: null as string | null, fds: new Set<number>() }));
function fixtureOwns(file: unknown): boolean {
  const root = fixtureIo.root;
  return root !== null && typeof file === "string" && (file === root || file.startsWith(root + sep));
}
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs,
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

export async function contextRelocateFixture({ stopped = false }: { stopped?: boolean } = {}): Promise<ContextRelocateFixture> {
  const parent = dirname(scratchDbPath("context-move"));
  mkdirSync(parent, { recursive: true });
  const caseRoot = mkdtempSync(join(parent, "mv-"));
  fixtureIo.root = caseRoot;
  cleanup.push(() => {
    fixtureIo.root = null;
    fixtureIo.fds.clear();
    proc.clear();
    rmSync(caseRoot, { recursive: true, force: true });
  });
  function replica(name: "hub" | "box", machineId: string): FixtureReplica {
    const root = mkdirPath(join(caseRoot, name));
    const db = openDb(join(root, "store.db"));
    cleanup.push(() => db.close());
    migrate(db, "global", { machineId, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    return { root, db, machineId };
  }
  const hub = replica("hub", mac), box = replica("box", destination);
  const hubHome = join(hub.root, "home"), boxHome = join(box.root, "home");
  const cwd = join(hubHome, "src", "arrival"), bound = join(hubHome, "bound-context");
  const arrival = join(boxHome, "src", "arrival"), boxParent = join(boxHome, "src");
  const hubAgent = join(hub.root, "agent"), boxAgent = join(box.root, "agent");
  const file = join(hubAgent, "sessions", "native", `first_${id}.jsonl`);
  const originalFolder = identity(mkdirPath(cwd));
  const state = mkdirPath(join(bound, ".spider"));
  mkdirPath(boxParent); mkdirPath(join(boxAgent, "sessions")); mkdirPath(join(hubAgent, "sessions", "native"));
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
    writeFileSync(join(box.root, "roam", "move-policy.json"), policy, { mode: 0o600 });
    writeFileSync(join(box.root, "roam", "move-policy.sha256"), createHash("sha256").update(policy).digest("hex") + "\n", { mode: 0o600 });
  };
  approve();
  // No real Pi or Herdr launches. The scenario drives the production control RPCs,
  // journal, row exchange and artifact transport with an in-process wire.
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
  vi.spyOn(processes, "locklessPiInCheckout").mockResolvedValue([]);
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, argv) => {
    if (argv[0] === "ls") return { terminals: [] };
    throw new Error(`Unexpected Core operation: ${argv[0]}`);
  });
  const calls: Call[] = [], launches: string[] = [];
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
  let inBox = false;
  async function withBoxEnv<T>(run: () => Promise<T>): Promise<T> {
    if (inBox) throw new Error("box calls overlap; process.env is shared");
    inBox = true;
    const before = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, SPIDER_GLOBAL_ROOT: process.env.SPIDER_GLOBAL_ROOT };
    process.env.HOME = boxHome;
    process.env.PI_CODING_AGENT_DIR = boxAgent;
    process.env.SPIDER_GLOBAL_ROOT = box.root;
    try { return await run(); }
    finally {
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
      calls.push({ machine: p.machineId, input });
      const run = async () => {
        if (input.kind === "hello" && oldBox) {
          return { ok: true, value: { version: 1, machineId: destination, sessionStopVersion: 1, pi: true, spider: true, projectConfigCheck: 2 } };
        }
        return withBoxEnv(async () => {
          if (observeArrival && input.kind === "session-observation" && input.home.machineId === destination &&
              (await target.homes.read(id))?.state === "stopped") {
            await target.adapters.stop.enforceLocal(input.home);
          }
          return handleRelocateAgent(input, target.options);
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
  // Keep the real home, journal, activation and readiness checks. Replace
  // only the native launch/confirmation boundary in this in-process fixture.
  const createLocal = local.createLocalRuntime;
  vi.spyOn(local, "createLocalRuntime").mockImplementation((options, io) => {
    const ports = createLocal(options, io ?? { ...local.createLocalIO(options), probe: ownerProbe, bootId: idLock.localBootId });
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
    const replica = onBox ? box : hub;
    paths.globalRoot = replica.root;
    setGlobalDbPathForTests(replica.db.raw.name);
    let wt: Db | undefined, repoHandle: Db | undefined;
    try {
      const resolved = resolveProject(onBox ? arrival : cwd, { sessionId: id, explicitCwd: false, mode: writable ? "register" : "read-only" });
      wt = writable ? openProject(resolved.projectKey) : openProjectReadOnly(resolved);
      repoHandle = writable ? openRepo(resolved) : openRepoReadOnly(resolved);
      if (!wt || !repoHandle) throw new Error("Pi could not open both resolved stores");
      return read(wt, repoHandle);
    } finally { wt?.close(); repoHandle?.close(); paths.globalRoot = hub.root; setGlobalDbPathForTests(hub.db.raw.name); }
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
  const boxTranscript = join(boxAgent, "sessions", "roaming", `${id}.jsonl`);
  return { runtime, target, hub, box, config, cwd, bound, arrival, boxAgent, boxTranscript, file, body, originalFolder, project, repo, calls, launches, approve,
    moveJournal: createRelocateJournal(runtime.options.journal, mac), stopStore, membership, writeBoxHome,
    holdArrivalObservation() { observeArrival = false; }, observeArrival() { observeArrival = true; advance(1); }, advance,
    setBoxEnabled(enabled: boolean) { Object.assign(boxConfig, { enabled }); },
    faultAtCommit(fault: "before" | "after") {
      const compare = runtime.homes.compareAndSwap;
      runtime.homes.compareAndSwap = async (...args) => {
        if (args[1].machineId === destination && args[1].state === "stopped") {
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
    onClose(close) { cleanup.push(close); },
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
