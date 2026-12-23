import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, openDbReadOnly, paths, setGlobalDbPathForTests } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { ensureStoreLinkSchema } from "@spider/db-core/roam/schema";
import { associateFolder, linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { seedSession } from "@spider/db-core/roam/seed";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "@spider/db-core/roam/ledger-descriptors";
import { isUnprovedSeed, readPlan, readRelease, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { HUB, BOX, WORK_KEY, roamingInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { backupStores, collectStores, convertStores } from "../deploy-min-data";
import { createV0Runtime } from "../relocate/runtime";
import { handleRelocateAgent } from "../relocate/remote";
import { claimMoveFolder } from "../relocate/folder-registry";
import type { Peer, Transport } from "../contracts";
import type { RelocateId, SessionId } from "../relocate/types";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import * as local from "../relocate/local";
import * as processIdentity from "../../../subagents/src/process-identity";
import * as broker from "@spider/intercom/broker/roam-link-client";
import * as brokerSpawn from "@spider/intercom/broker/spawn";

// Linux uses /proc/self/fd for pinned folders. macOS tests map owned fixture
// descriptors to the same paths while leaving the actual folder code in use.
const descriptors = vi.hoisted(() => new Map<number, string>());
vi.mock("node:fs/promises", async load => {
  const fs = await load<typeof import("node:fs/promises")>();
  const path = <T>(value: T): T => {
    if (process.platform !== "darwin" || typeof value !== "string") return value;
    const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(value);
    if (!match) return value;
    const base = descriptors.get(Number(match[1]));
    if (!base) throw new Error("Unowned fixture descriptor");
    return `${base}${match[2] ?? ""}` as T;
  };
  return { ...fs,
    async open(file: Parameters<typeof fs.open>[0], flags: Parameters<typeof fs.open>[1], mode?: number) {
      const target = path(file), handle = await fs.open(target, flags, mode);
      if (process.platform === "darwin" && typeof target === "string") descriptors.set(handle.fd, target.replace(/\/\//g, "/"));
      return handle;
    },
    lstat: ((file, options) => fs.lstat(path(file), options)) as typeof fs.lstat,
    mkdir: ((file, options) => fs.mkdir(path(file), options)) as typeof fs.mkdir,
    readdir: ((file, options) => Reflect.apply(fs.readdir, fs, [path(file), options])) as typeof fs.readdir,
    rmdir: ((file, options) => fs.rmdir(path(file), options)) as typeof fs.rmdir,
  };
});

const OTHER = "33333333-3333-4333-8333-333333333333";
const PARENT = "parent" as SessionId;
const OLD = "never-moved" as SessionId;
const LOCAL = "unplanned-hub" as SessionId;
const REMOTE = "unplanned-box" as SessionId;
const SIBLING = "second-agent" as SessionId;
const NATIVE_KEY = "worktree:native-fixture:native-worktree";
const REPO = "repo:fixture-repo";
const stamp = "2026-01-01T00:00:00.000Z";
const body = [
  { type: "message", id: "entry", parentId: null, timestamp: stamp,
    message: { role: "user", content: [{ type: "text", text: "original history" }] } },
  { type: "message", id: "reply", parentId: "entry", timestamp: stamp,
    message: { role: "assistant", content: [{ type: "text", text: "original reply" }] } },
].map(entry => JSON.stringify(entry)).join("\n") + "\n";

async function convertedFixture() {
  const f = roamingInput("globalOnlySynced");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", f.root);
  vi.spyOn(handoff, "processStartIdentity").mockReturnValue("converted-fixture-process");
  vi.spyOn(idLock, "localBootId").mockResolvedValue("00000000-0000-4000-8000-000000000003");
  onTestFinished(() => { descriptors.clear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  for (const source of f.sources) {
    const home = join(f.root, source.machine), parent = join(home, "workspaces");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(source.globalRoot, 0o700); chmodSync(join(source.globalRoot, "roam"), 0o700);
    if (!source.projects.length) continue;
    const old = source.projects[0].project, project = join(parent, "project");
    if (source.machine === BOX) {
      const stat = lstatSync(parent, { bigint: true });
      await claimMoveFolder({ root: source.globalRoot, box: BOX, home,
        request: { moveId: "v0-11111111-1111-4111-8111-111111111111" as RelocateId, sessionId: PARENT,
          sourceMachine: HUB, expectedEpoch: 1, logicalPath: ["workspaces", "project"], stores: [WORK_KEY, REPO] },
        policy: { version: 1, approvedParents: [{ path: parent, dev: String(stat.dev), ino: String(stat.ino), namePattern: "[a-z-]+" }],
          protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [] } });
      renameSync(join(old, ".spider"), join(project, ".spider"));
      rmdirSync(old);
    } else renameSync(old, project);
    for (const item of [...source.projects, ...source.repos]) {
      item.path = project + item.path.slice(old.length);
      item.project = project;
    }
    const global = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
    try {
      global.prepare("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?")
        .run(project, project, source.projects[0].path, old);
      global.prepare("UPDATE session_bindings SET worktree_root=? WHERE worktree_root=?").run(project, old);
      const saved = readLocal<Record<string, unknown>>(global, "relocate-managed", PARENT);
      if (saved) writeLocal(global, "relocate-managed", PARENT, { ...saved, repository: project, cwd: project });
    } finally { global.close(); }
    if (source.machine === HUB) {
      const file = join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
      const header = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...header, cwd: project }) + "\n");
    }
  }
  function transcript(id: string, project: string, machine = HUB) {
    const agent = machine === HUB ? f.root : join(f.root, machine, "agent");
    const dir = join(agent, "sessions", id); mkdirSync(dir, { recursive: true });
    const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd: project }) + "\n" + body);
    return file;
  }
  appendFileSync(join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl"), body);
  const hubProject = f.sources[0].projects[0].project;
  const work = openDb(f.sources[0].projects[0].path, { fileMustExist: true });
  try {
    work.exec("UPDATE roam_meta SET capture_enabled=0");
    work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(OLD, HUB);
    work.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,?,1,'unmoved work',1,0)").run("c".repeat(32), OLD);
    work.exec("UPDATE roam_meta SET capture_enabled=1");
  } finally { work.close(); }
  const oldTranscript = transcript(OLD, hubProject);

  function nativeFolder(machine: string, id: SessionId, uuid: string) {
    const source = f.sources.find(item => item.machine === machine)!;
    const project = join(f.root, machine, "workspaces", id), state = join(project, ".spider");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const wt = legacyReplica("worktree", machine), repo = legacyReplica("repo", machine);
    for (const replica of [wt, repo]) replica.db.exec("UPDATE roam_meta SET store_key=NULL,capture_enabled=0");
    wt.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, machine);
    wt.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,?,1,'local work',1,0)").run(uuid.repeat(32), id);
    wt.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'orphan',1,'held original',2,0)").run("f".repeat(32));
    wt.db.close(); repo.db.close();
    const projectFile = join(state, "project.db"), repoFile = join(state, "repo.db");
    renameSync(join(wt.root, "store.db"), projectFile); renameSync(join(repo.root, "store.db"), repoFile);
    const global = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
    try {
      global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
        .run(project, project, projectFile);
      global.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(id, project);
    } finally { global.close(); }
    return { project, projectFile, repoFile, transcript: transcript(id, project, machine) };
  }
  const nativeHub = nativeFolder(HUB, LOCAL, "d"), nativeBox = nativeFolder(BOX, REMOTE, "e");
  const boxWork = openDb(f.sources[1].projects[0].path, { fileMustExist: true });
  try {
    boxWork.exec("UPDATE roam_meta SET capture_enabled=0");
    boxWork.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'orphan-box',1,'box held original',1,0)").run("7".repeat(32));
    boxWork.exec("UPDATE roam_meta SET capture_enabled=1");
  } finally { boxWork.close(); }
  // The box session is already known to the hub. Add its home with the old
  // release and deliver the actual v14 change to both global replicas.
  const oldSync = join(f.control, "v14-home-sync.mjs");
  writeFileSync(oldSync, `
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [archive, root, hub, ...peers] = process.argv.slice(2);
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context); throw error;
} } });
Object.assign(process.env, { VITEST: 'true', SPIDER_GLOBAL_ROOT: root, SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd() });
const load = path => import(pathToFileURL(resolve(archive, 'packages/db-core/src', path)).href);
const { openDb } = await load('db.ts');
const { exportBatch } = await load('roam/export.ts');
const { validateBatch } = await load('roam/codec.ts');
const { applyBatch } = await load('roam/apply.ts');
const { createReplicaEffects } = await load('roam/effects.ts');
const source = openDb(hub);
try {
  source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('unplanned-box',?,1,1,'running')").run('${BOX}');
  const { machine_id, stream_id, store_key } = source.prepare('SELECT * FROM roam_meta').get();
  for (const [index, path] of peers.entries()) {
    const target = openDb(path);
    try {
      const after = target.prepare('SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?').pluck().get(machine_id, stream_id) ?? 0;
      const data = await exportBatch(source, { after, targetBytes: 65536, batchId: 'new-home-' + index, relayRefs: false }, { encode: (_, body) => body });
      const valid = await validateBatch(data, { storeKey: store_key, senderMachine: machine_id, senderStream: stream_id, now: Date.now(), peerToHub: false });
      applyBatch(target, valid, { hubMachine: machine_id, now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => null });
      const peer = target.prepare('SELECT * FROM roam_meta').get();
      const reverseAfter = source.prepare('SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?').pluck().get(peer.machine_id, peer.stream_id) ?? 0;
      const reverse = await exportBatch(target, { after: reverseAfter, targetBytes: 65536, batchId: 'ack-home-' + index, relayRefs: true }, { encode: (_, body) => body });
      const checked = await validateBatch(reverse, { storeKey: store_key, senderMachine: peer.machine_id, senderStream: peer.stream_id, now: Date.now(), peerToHub: true });
      applyBatch(source, checked, { hubMachine: machine_id, now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => null });
    } finally { target.close(); }
  }
} finally { source.close(); }
`);
  execFileSync(process.execPath, [oldSync, process.env.LEDGER_V14_SOURCE!, f.root,
    ...f.sources.map(source => join(source.globalRoot, "spider.db"))], { stdio: "pipe" });

  const peers: Peer[] = f.sources.slice(1).map(({ machine, globalRoot }, i) => ({ machineId: machine,
    alias: `box${i + 1}.invalid`, globalRoot, node: "/fixture/node", cli: "/fixture/cli", pi: "/fixture/pi", core: "/fixture/core" }));
  for (const source of f.sources) {
    const { machine, globalRoot } = source;
    chmodSync(join(globalRoot, "roam"), 0o700);
    writeFileSync(join(globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, machineId: machine, hubMachineId: HUB,
      role: machine === HUB ? "hub" : "box", peers: machine === HUB ? peers : [], coreUnit: "fixture.service",
      limits: { retryDelaysMs: [] } }), { mode: 0o600 });
    if (!source.projects.length) continue;
    const common = join(source.projects[0].project, ".git");
    mkdirSync(join(common, "spider"), { recursive: true });
    const repoPath = join(common, "spider", "repo.db");
    renameSync(source.repos[0].path, repoPath); source.repos[0].path = repoPath;
    const repo = openDb(repoPath, { fileMustExist: true });
    try { repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); } finally { repo.close(); }
    const global = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
    try {
      global.prepare("UPDATE projects SET git_common_dir=? WHERE project_key=?").run(common, source.projects[0].project);
      if (machine === HUB) {
        const folder = lstatSync(hubProject, { bigint: true });
        writeLocal(global, "relocate-native-origin", PARENT, { machineId: HUB,
          folder: { path: hubProject, dev: String(folder.dev), ino: String(folder.ino) },
          file: join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl") });
      }
      writeLocal(global, "mapping-redirect", REPO, repoPath);
      global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(source.projects[0].project);
      global.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(source.projects[0].project);
      if (machine === BOX) {
        // The archived pair models a cached box copy. It was never the running home.
        writeLocal(global, "relocate-managed", PARENT, undefined);
        mkdirSync(join(globalRoot, "roam", "stores"), { recursive: true, mode: 0o700 });
        ensureStoreLinkSchema(global);
        for (const [key, file, scope] of [[REPO, repoPath, "repo"], [WORK_KEY, source.projects[0].path, "worktree"]] as const) {
          const original = openDb(file, { fileMustExist: true });
          const stream = original.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
          original.close();
          const privateFile = replicaPath(global, key);
          // This v14 box already held the replica in private storage. Its
          // physical identity and catalog link are actual fixture files; the
          // converter, not the test, creates all schema-upgrade proofs.
          renameSync(file, privateFile);
          const copy = lstatSync(privateFile, { bigint: true });
          global.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)").run(key, privateFile, BOX, stream, String(copy.dev), String(copy.ino));
          writeLocal(global, "mapping-redirect", key, privateFile);
          source.additional.push({ path: privateFile, scope });
        }
        const folder = lstatSync(source.projects[0].project, { bigint: true });
        associateFolder(global, { path: source.projects[0].project, dev: String(folder.dev), ino: String(folder.ino),
          worktreeKey: WORK_KEY, repoKey: REPO });
      }
    } finally { global.close(); }
    for (const extra of source.additional) openDb(extra.path, { fileMustExist: true }).close();
  }
  // Run the same stopped-store conversion used by deployment, not hand-written v15 proofs.
  const stores = f.sources.map(source => {
    const dir = join(f.control, source.machine); mkdirSync(dir);
    return { source, dir, stores: backupStores(source.globalRoot, dir, false) };
  });
  for (const site of stores) for (const store of site.stores) {
    const db = openDbReadOnly(store.backup)!;
    try { expect(Number(db.pragma("user_version"))).toBe(14); } finally { db.close(); }
  }
  const parts = stores.map(({ source, dir, stores }) => collectStores(source.globalRoot, dir, source.machine, stores, false));
  const homes = stores.flatMap(({ source, stores }) => convertStores(parts, source.machine, "fixture-release", null, stores));
  for (const site of stores) convertStores(parts, site.source.machine, "fixture-release", homes, site.stores);
  for (const site of stores) for (const store of site.stores) {
    const db = openDbReadOnly(store.target)!;
    try { expect(Number(db.pragma("user_version"))).toBe(15); } finally { db.close(); }
  }

  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.sources[0].globalRoot);
  vi.stubEnv("HOME", join(f.root, HUB));
  vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  for (const source of f.sources) {
    const agent = source.machine === HUB ? f.root : join(f.root, source.machine, "agent");
    mkdirSync(join(agent, "sessions"), { recursive: true, mode: 0o700 });
    chmodSync(agent, 0o700);
    mkdirSync(join(source.globalRoot, "herdr"), { recursive: true, mode: 0o700 });
    writeFileSync(join(source.globalRoot, "herdr", "config.json"), JSON.stringify({ mode: "core-only",
      core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, globalRoot: source.globalRoot,
      agentDirectory: agent, shellRc: "/fixture/shell", machines: [] }), { mode: 0o600 });
    if (source.machine !== HUB) {
      const parent = join(f.root, source.machine, "workspaces"), stat = lstatSync(parent, { bigint: true });
      const policy = JSON.stringify({ version: 1, approvedParents: [{ path: parent, dev: String(stat.dev), ino: String(stat.ino),
        namePattern: "[a-z-]+" }], protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [] });
      writeFileSync(join(source.globalRoot, "roam", "move-policy.json"), policy, { mode: 0o600 });
      writeFileSync(join(source.globalRoot, "roam", "move-policy.sha256"), createHash("sha256").update(policy).digest("hex") + "\n", { mode: 0o600 });
    }
  }
  let brokerReady = false;
  const fences = new Map<string, string>();
  vi.spyOn(brokerSpawn, "spawnBrokerIfNeeded").mockImplementation(async () => { brokerReady = true; });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_agent, request) => {
    if (!brokerReady) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "fixture-broker" };
    if (request.kind !== "fenceResident" && request.kind !== "unfenceResident") return { kind: "refused", code: "incomplete" };
    const ok = request.kind === "fenceResident" || fences.get(request.sessionId) === request.fenceId;
    if (ok && request.kind === "fenceResident") fences.set(request.sessionId, request.fenceId);
    else if (ok) fences.delete(request.sessionId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok };
  });
  type Owner = { machine: string; pid: number; file: string; cwd: string; epoch: number };
  const owners = new Map<string, Owner[]>([
    [PARENT, [{ machine: HUB, pid: 83001, cwd: hubProject, epoch: 1,
      file: join(f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl") }]],
    [OLD, [{ machine: HUB, pid: 83002, cwd: hubProject, epoch: 1, file: oldTranscript }]],
    [LOCAL, [{ machine: HUB, pid: 83003, cwd: nativeHub.project, epoch: 1, file: nativeHub.transcript }]],
    [REMOTE, [{ machine: BOX, pid: 83004, cwd: nativeBox.project, epoch: 1, file: nativeBox.transcript }]],
  ]);
  const stops: { id: string; machine: string }[] = [], launches: { id: string; machine: string }[] = [];
  let onStop: ((id: string) => void) | undefined, onInstall: (() => void) | undefined, onCall: ((kind: string) => void) | undefined;
  const processStart = (pid: number) => pid === process.pid || [...owners.values()].flat().some(owner => owner.pid === pid)
    ? "converted-fixture-process" : null;
  vi.spyOn(processIdentity, "processStartTime").mockImplementation(processStart);
  const realLocal = local.createLocalRuntime;
  vi.spyOn(local, "createLocalRuntime").mockImplementation((options, provided) => {
    if (provided) return realLocal(options, provided);
    const machine = options.config.machineId, base = local.createLocalIO(options);
    return realLocal(options, { ...base,
      async inspect(id) {
        const owner = owners.get(id)?.find(row => row.machine === machine);
        return owner ? { identity: { pid: owner.pid, startIdentity: "converted-fixture-process" },
          bootId: "00000000-0000-4000-8000-000000000003", operationId: null, pendingOperationId: null,
          pendingFile: null, pendingCoreId: null } : null;
      },
      async probe(pid) { return processStart(pid) ? { kind: "live", startIdentity: "converted-fixture-process", pi: true } : { kind: "absent" }; },
      async terminals(id) {
        return (owners.get(id) ?? []).filter(row => row.machine === machine).map(owner => ({ ...owner,
          launch: { sessionId: id, machineId: machine, epoch: owner.epoch, file: owner.file, cwd: owner.cwd },
          state: "live" as const, terminal: "fixture-terminal", owned: true }));
      },
      async tree() { return { descendants: [], groups: [] }; }, async groupBlockers() { return []; },
      async signal() { throw new Error("Unexpected process signal"); },
      async shutdown(operation) {
        const id = operation.args.sessionId as string;
        stops.push({ id, machine });
        owners.set(id, (owners.get(id) ?? []).filter(row => row.machine !== machine));
        onStop?.(id);
        return { delivered: true };
      },
      async launch({ home, placement }, guard) {
        await guard?.();
        const id = home.sessionId;
        expect(owners.get(id) ?? []).toEqual([]);
        owners.set(id, [...owners.get(id) ?? [], { machine, pid: 83010 + launches.length, file: placement.file,
          cwd: placement.cwd, epoch: home.epoch }]);
        launches.push({ id, machine });
        return { terminal: "fixture-terminal" };
      },
    });
  });
  const calls: string[] = [], runtimes = new Map<string, ReturnType<typeof createV0Runtime>>();
  const originalGlobal = paths.globalRoot;
  paths.globalRoot = f.sources[0].globalRoot;
  onTestFinished(() => { paths.globalRoot = originalGlobal; setGlobalDbPathForTests(null); });
  const transport: Transport = {
    async bootstrapProbe() { throw new Error("Unexpected bootstrap"); }, async resolve(peer) { return peer; },
    async run() { throw new Error("Unexpected process"); }, async write() { throw new Error("Unexpected write"); },
    async read(_peer, file) { return readFileSync(file); },
    async exec(peer, argv, options) {
      calls.push(peer.machineId);
      const input = JSON.parse(options.stdin!.toString());
      if (argv[3] === "resident-fence") return Buffer.from(JSON.stringify({ ...input, ok: true }));
      onCall?.(input.kind);
      if (input.kind === "install") onInstall?.();
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const target = runtimes.get(peer.machineId);
      if (!target) throw new Error("Unknown fixture machine");
      const prior = { root: process.env.SPIDER_GLOBAL_ROOT, home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR };
      process.env.SPIDER_GLOBAL_ROOT = target.options.root;
      process.env.HOME = join(f.root, peer.machineId);
      process.env.PI_CODING_AGENT_DIR = join(f.root, peer.machineId, "agent");
      paths.globalRoot = target.options.root;
      setGlobalDbPathForTests(target.options.globalDb.raw.name);
      try { return Buffer.from(JSON.stringify(await handleRelocateAgent(input, target.options))); }
      finally {
        process.env.SPIDER_GLOBAL_ROOT = prior.root; process.env.HOME = prior.home; process.env.PI_CODING_AGENT_DIR = prior.agent;
        paths.globalRoot = f.sources[0].globalRoot; setGlobalDbPathForTests(runtimes.get(HUB)!.options.globalDb.raw.name);
      }
    },
  };
  for (const source of f.sources) {
    const runtime = createV0Runtime(source.globalRoot, { transport });
    runtimes.set(source.machine, runtime);
    onTestFinished(() => runtime.close());
  }
  const hub = runtimes.get(HUB)!;
  expect(readUpgrade(hub.options.globalDb).kind).toBe("upgrade");
  expect(readPlan(hub.options.globalDb).holders.some(pin => pin.key === WORK_KEY && pin.machine === OTHER)).toBe(false);
  expect((await hub.sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(readRelease(hub.options.globalDb, WORK_KEY, PARENT)).toBeDefined();
  calls.length = 0;
  function addOldWork() {
    const db = openDb(f.sources[0].projects[0].path, { fileMustExist: true });
    try {
      const owner = { project: WORK_KEY, sessionId: OLD };
      const work = commitChange(db, owner, { op: "add", operationId: "current-work",
        goal: "current work", doneWhen: "Verified", next: "Check", steps: ["Check the old data"],
        references: [{ kind: "file", destination: "fixture-evidence", label: "Evidence" }] });
      commitChange(db, owner, { op: "record", id: work.id, operationId: "current-checkpoint",
        expectedRevision: work.revision, checkpoint: "Checked" });
    } finally { db.close(); }
  }
  function addSibling() {
    const db = openDb(nativeHub.projectFile, { fileMustExist: true });
    try {
      db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(SIBLING, HUB);
      commitChange(db, { project: nativeHub.project, sessionId: SIBLING }, { op: "add", operationId: "sibling-work",
        goal: "sibling work", doneWhen: "Verified", next: "Check" });
    } finally { db.close(); }
    const file = transcript(SIBLING, nativeHub.project);
    owners.set(SIBLING, [{ machine: HUB, pid: 83006, cwd: nativeHub.project, file, epoch: 1 }]);
    return file;
  }
  function freshFolder() {
    const id = "after-upgrade" as SessionId, project = join(f.root, HUB, "workspaces", id), state = join(project, ".spider");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const projectFile = join(state, "project.db"), repoFile = join(state, "repo.db");
    const db = openDb(projectFile), repo = openDb(repoFile);
    try {
      migrate(db, "worktree", { machineId: HUB, globalRoot: f.sources[0].globalRoot });
      migrate(repo, "repo", { machineId: HUB, globalRoot: f.sources[0].globalRoot });
      db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, HUB);
      commitChange(db, { project, sessionId: id }, { op: "add", operationId: "new-work", goal: "new local work",
        doneWhen: "Verified", next: "Check" });
    } finally { db.close(); repo.close(); }
    hub.options.globalDb.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
      .run(project, project, projectFile);
    hub.options.globalDb.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(id, project);
    const file = transcript(id, project);
    owners.set(id, [{ machine: HUB, pid: 83005, cwd: project, file, epoch: 1 }]);
    return { id, project, projectFile, transcript: file };
  }
  return { f, hub, runtimes, calls, stores, owners, stops, launches, nativeHub, nativeBox, oldTranscript, addOldWork, addSibling, freshFolder,
    onStop: (hook: (id: string) => void) => { onStop = hook; }, onInstall: (hook: () => void) => { onInstall = hook; },
    onCall: (hook: (kind: string) => void) => { onCall = hook; } };
}

type Fixture = Awaited<ReturnType<typeof convertedFixture>>;
type Case = "A" | "B" | "C" | "D" | "E";

// Snapshot the actual rows, not SQLite WAL bytes, which can be checkpointed by a reader.
function databaseRows(path: string): unknown {
  const db = openDbReadOnly(path);
  if (!db) throw new Error(`Missing database ${path}`);
  try {
    const tables = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
    return tables.map(({ name, sql }) => ({ name, sql, rows: db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
      .map(row => JSON.stringify(row)).sort() }));
  } finally { db.close(); }
}
function nonDatabaseFiles(root: string): [string, string][] {
  const files: [string, string][] = [];
  function visit(path: string, relative: string) {
    for (const name of readdirSync(path).sort()) {
      if (!relative && (name === "control" || name === "exchange")) continue;
      const file = join(path, name), part = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(file);
      if (stat.isDirectory()) visit(file, part);
      else if (stat.isFile() && !/\.db(?:-wal|-shm|-journal)?$/.test(name))
        files.push([part, createHash("sha256").update(readFileSync(file)).digest("hex")]);
      else if (!stat.isFile()) throw new Error(`Unexpected fixture file ${file}`);
    }
  }
  visit(root, "");
  return files;
}
function databaseFiles(f: Fixture): string[] {
  return [...new Set([...f.stores.flatMap(site => site.stores.map(store => store.target)),
    ...f.f.sources.map(site => join(site.globalRoot, "roam", "journal.db"))])].sort();
}
function held(path: string): unknown[] {
  const db = openDbReadOnly(path);
  if (!db) throw new Error("Missing store");
  try {
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_held_todos'").get()
      ? db.prepare("SELECT * FROM ledger_held_todos ORDER BY id").all() : [];
  } finally { db.close(); }
}
function sessionData(path: string, id: string) {
  const db = openDbReadOnly(path);
  if (!db) throw new Error("Missing session store");
  try {
    const session = db.prepare("SELECT * FROM sessions WHERE id=?").all(id);
    const ledger = Object.fromEntries(LEDGER_ENTITIES.map(entity => {
      const owner = ledgerOwnerSql(LEDGER_DESCRIPTORS[entity].owner, "source", "session_id");
      const rows = db.prepare(`SELECT source.* FROM ${entity} source WHERE ${owner}=?`).all(id) as Record<string, unknown>[];
      // Project and its generated tuple key can change when a native store is keyed.
      return [entity, rows.map(({ project: _project, roam_key: _key, ...row }) => row)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))];
    })) as Record<typeof LEDGER_ENTITIES[number], Record<string, unknown>[]>;
    return { session, ledger };
  } finally { db.close(); }
}

const refusal = { code: "home-unavailable", message: "The Ledger home or store proof is incomplete or changed.",
  nextStep: "Run spider roam doctor on the hub and restore the verified stores before retrying." };

async function runCase(which: Case) {
  const f = await convertedFixture();
  const planned = f.f.sources[0].projects[0].path;
  let id: SessionId, source: string, destination: string, file: string, transcript: string;
  if (which === "A") ({ projectFile: file, transcript } = f.nativeHub), id = LOCAL, source = HUB, destination = BOX;
  else if (which === "B") { f.addOldWork(); id = OLD; source = HUB; destination = BOX; file = planned; transcript = f.oldTranscript; }
  else if (which === "C") { id = PARENT; source = HUB; destination = OTHER; file = planned;
    transcript = join(f.f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl"); }
  else if (which === "D") { const fresh = f.freshFolder(); id = fresh.id; source = HUB; destination = BOX;
    file = fresh.projectFile; transcript = fresh.transcript; }
  else ({ projectFile: file, transcript } = f.nativeBox), id = REMOTE, source = BOX, destination = HUB;

  const plan = readPlan(f.hub.options.globalDb);
  const worktrees = plan.holders.filter(pin => pin.machine === HUB && pin.key.startsWith("worktree:"));
  if (which === "C") {
    expect(readRelease(f.hub.options.globalDb, WORK_KEY, id)).toBeDefined();
    expect(plan.holders.filter(pin => pin.key === WORK_KEY).map(pin => pin.machine).sort()).toEqual([HUB, BOX].sort());
  } else {
    for (const pin of worktrees) expect(readRelease(f.hub.options.globalDb, pin.key, id)).toBeUndefined();
  }
  if (which === "E") expect(existsSync(join(f.f.root, HUB, "workspaces", REMOTE))).toBe(false);
  const db = openDbReadOnly(file)!;
  try {
    expect(db.pragma("user_version")).toBe(15);
    expect(db.prepare("SELECT id,origin_machine FROM sessions WHERE id=?").get(id)).toEqual({ id, origin_machine: source });
    if (which === "A" || which === "E") {
      expect(readUpgrade(db).kind).toBe("native");
      expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
      expect(held(file)).toEqual([expect.objectContaining({ session_id: "orphan", text: "held original" })]);
    }
    if (which === "B") {
      expect(held(file)).toContainEqual(expect.objectContaining({ session_id: OLD, text: "unmoved work" }));
      expect(readRelease(f.hub.options.globalDb, WORK_KEY, id)).toBeUndefined();
    }
    if (which === "D") expect(readUpgrade(db).kind).toBe("fresh");
  } finally { db.close(); }
  const expected = sessionData(file, id);
  expect(expected.session).toHaveLength(1);
  expect(expected.ledger.ledger_work).not.toEqual([]);
  expect(expected.ledger.ledger_events).not.toEqual([]);
  const dbFiles = [...new Set([...databaseFiles(f), file])].sort();
  const before = dbFiles.map(path => [path, databaseRows(path)] as const);
  const heldBefore = dbFiles.map(path => [path, held(path)] as const);
  const filesBefore = nonDatabaseFiles(f.f.root), transcriptBefore = readFileSync(transcript, "utf8");
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([source]);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: destination });
  if (!result.ok) {
    expect(result).toMatchObject({ ok: false, step: "check", moveId: null, refusal: { code: "home-unavailable" } });
    if (which === "C" || which === "E") expect(result.home).toMatchObject({ sessionId: id, machineId: source, epoch: 1, state: "running" });
    else expect(result.home).toBeNull();
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([source]);
    expect(f.stops).toEqual([]); expect(f.launches).toEqual([]); expect(f.calls).toEqual([]);
    expect(dbFiles.map(path => [path, databaseRows(path)] as const)).toEqual(before);
    expect(nonDatabaseFiles(f.f.root)).toEqual(filesBefore);
    expect(readFileSync(transcript, "utf8")).toBe(transcriptBefore);
    return;
  }
  if (!("placement" in result.value)) throw new Error("The running agent was not relocated");
  expect(result.value).toMatchObject({ disposition: "relocated", home: { sessionId: id, machineId: destination, state: "running" } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([destination]);
  expect(readFileSync(result.value.placement.file, "utf8")).toContain(body);
  const destinationDb = f.runtimes.get(destination)!.options.ledger!.open(result.value.placement.stores[0]);
  expect(sessionData(destinationDb.raw.name, id)).toEqual(expected);
  const returned = await f.hub.services.relocate({ sessionId: id, destinationMachine: source });
  expect(returned).toMatchObject({ ok: true, value: { disposition: "relocated", home: { sessionId: id, machineId: source, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([source]);
  expect(sessionData(file, id)).toEqual(expected);
  expect(sessionData(destinationDb.raw.name, id)).toEqual(expected);
  expect(dbFiles.map(path => [path, held(path)] as const)).toEqual(heldBefore);
  expect(f.calls.every(machine => machine === source || machine === destination)).toBe(true);
  expect.fail("The move now works. Replace the pinned refusal with this round-trip assertion.");
}

it("refuses a planned receiver with a lagging cursor before stopping the source", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  const through = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const cursor = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream) as number;
  expect(cursor).toBeLessThan(through);
  const before = await f.hub.homes.read(PARENT);
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 60_000);

// The real hello advertises sparse startup rows. The last source write at Stop
// leaves the receiver's full-sync cursor behind unless the move catches it up.
it("a converted agent moves to a lagging planned holder and straight back", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const expected = sessionData(source.raw.name, PARENT), sourceHeld = held(source.raw.name), targetHeld = held(target.raw.name);
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!result.ok || !("placement" in result.value)) throw new Error("The running agent was not relocated");
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(readFileSync(result.value.placement.file, "utf8")).toContain(body);
  expect(sessionData(target.raw.name, PARENT)).toEqual(expected);
  // The fake transport shares process.env across machines; real peers do not.
  process.env.HOME = join(f.f.root, HUB);
  const returned = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, PARENT)).toEqual(expected);
  expect(held(source.raw.name)).toEqual(sourceHeld); expect(held(target.raw.name)).toEqual(targetHeld);
  expect(f.calls.every(machine => machine === BOX)).toBe(true);
}, 90_000);

it("A: moves an unplanned hub folder to a box and back", () => runCase("A"), 60_000);
it("B: moves an old, never-moved session from a planned folder", () => runCase("B"), 60_000);
it("C: moves a planned folder to a box that never held it", () => runCase("C"), 60_000);
it("D: moves a folder created after conversion", () => runCase("D"), 60_000);
it("E: moves a box-only folder to the hub and back", () => runCase("E"), 60_000);

it("F: a second agent can use a native store after its first agent", async () => {
  const f = await convertedFixture();
  const transcript = f.addSibling();
  const db = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let first;
    do { first = seedSession(db, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!first.complete && !first.retryable);
    expect(first.complete).toBe(true);
    expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBe(NATIVE_KEY);
    const before = sessionData(db.raw.name, SIBLING), heldBefore = held(db.raw.name), text = readFileSync(transcript, "utf8");
    let second;
    do { second = seedSession(db, SIBLING, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!second.complete && !second.retryable);
    expect(second.complete).toBe(true);
    expect(sessionData(db.raw.name, SIBLING)).toEqual(before);
    expect(held(db.raw.name)).toEqual(heldBefore);
    expect(readFileSync(transcript, "utf8")).toBe(text);
    expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  } finally { db.close(); }
}, 60_000);

// The current gate refuses the first move, before the second can be tried.
// This acceptance case turns red once both moves and the round trip work.
it.fails("F: moves a second agent after the first left the same folder", async () => {
  const f = await convertedFixture();
  const transcript = f.addSibling(), expected = sessionData(f.nativeHub.projectFile, SIBLING);
  const originalHeld = held(f.nativeHub.projectFile);
  const first = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
  if (!first.ok || !("placement" in first.value)) throw new Error(`First agent did not move: ${JSON.stringify(first)}`);
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
  const second = await f.hub.services.relocate({ sessionId: SIBLING, destinationMachine: BOX });
  if (!second.ok || !("placement" in second.value)) throw new Error(`Second agent did not move: ${JSON.stringify(second)}`);
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(readFileSync(second.value.placement.file, "utf8")).toContain(body);
  const destination = f.runtimes.get(BOX)!.options.ledger!.open(second.value.placement.stores[0]);
  expect(sessionData(destination.raw.name, SIBLING)).toEqual(expected);
  const returned = await f.hub.services.relocate({ sessionId: SIBLING, destinationMachine: HUB });
  expect(returned).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(readFileSync(transcript, "utf8")).toContain(body);
  expect(sessionData(f.nativeHub.projectFile, SIBLING)).toEqual(expected);
  expect(sessionData(destination.raw.name, SIBLING)).toEqual(expected);
  expect(held(f.nativeHub.projectFile)).toEqual(originalHeld);
  expect(f.calls.every(machine => machine === BOX)).toBe(true);
}, 90_000);

it("refuses a converted session when its saved upgrade release is lost", async () => {
  const f = await convertedFixture();
  const db = f.hub.options.globalDb;
  expect(readRelease(db, WORK_KEY, PARENT)).toBeDefined();
  db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["release", WORK_KEY, PARENT]));
  const before = await f.hub.homes.read(PARENT);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it.each(["session", "link"] as const)("refuses a frozen root when its old %s and release are missing", async missing => {
  const f = await convertedFixture();
  const native = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(native, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    native.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(PARENT, HUB);
    do { seeded = seedSession(native, PARENT, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    const streamId = native.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string, stat = lstatSync(native.raw.name, { bigint: true });
    linkVerifiedStore(f.hub.options.globalDb, { key: NATIVE_KEY, file: native.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
  } finally { native.close(); }
  const original = f.hub.options.ledger!.open(WORK_KEY), global = f.hub.options.globalDb;
  if (missing === "session") {
    original.pragma("foreign_keys=OFF"); original.exec("UPDATE roam_meta SET importing=1");
    original.prepare("DELETE FROM sessions WHERE id=?").run(PARENT);
    original.exec("UPDATE roam_meta SET importing=0"); original.pragma("foreign_keys=ON");
  } else {
    global.prepare("DELETE FROM roam_folder_associations WHERE worktree_key=?").run(WORK_KEY);
    global.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(WORK_KEY);
  }
  global.exec("UPDATE roam_meta SET capture_enabled=0");
  global.prepare("DELETE FROM session_homes WHERE session_id=?").run(PARENT);
  global.prepare("DELETE FROM roam_changes WHERE entity='session_homes' AND row_key=?").run(PARENT);
  global.prepare("DELETE FROM roam_versions WHERE entity='session_homes' AND row_key=?").run(PARENT);
  global.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["release", WORK_KEY, PARENT]));
  global.exec("UPDATE roam_meta SET capture_enabled=1");
  expect(await f.hub.adapters.ports.verifyLedger({ sessionId: PARENT, destinationMachine: BOX }, null, "enter")).toMatchObject({ ok: false });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("refuses an unreleased native session that is in the frozen roots", async () => {
  const f = await convertedFixture();
  const db = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(db, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    const streamId = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = lstatSync(db.raw.name, { bigint: true });
    linkVerifiedStore(f.hub.options.globalDb, { key: NATIVE_KEY, file: db.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    expect(readRelease(f.hub.options.globalDb, NATIVE_KEY, LOCAL)).toBeUndefined();
    expect(await f.hub.adapters.ports.verifyLedger({ sessionId: LOCAL, destinationMachine: BOX }, null, "enter")).toMatchObject({ ok: false });
    expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]);
  } finally { db.close(); }
}, 90_000);

it("moves a seeded agent that has no upgrade release", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  expect(isUnprovedSeed(source, WORK_KEY, OLD)).toBe(true);
  expect(isUnprovedSeed(f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY), WORK_KEY, OLD)).toBe(true);
  const expected = sessionData(source.raw.name, OLD);
  process.env.HOME = join(f.f.root, HUB);
  process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  process.env.HOME = join(f.f.root, HUB);
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, OLD)).toEqual(expected);
  const running = await f.hub.homes.read(OLD);
  if (!running || running.state !== "running") throw new Error("Returned home is not running");
  const stopped = await f.hub.homes.compareAndSwap(running, { ...running, epoch: running.epoch + 1, state: "stopped" });
  expect(stopped).toMatchObject({ kind: "applied", home: { machineId: HUB, state: "stopped" } });
}, 90_000);

it.each(["seed", "source link", "source root proof", "destination link", "destination root proof", "prior home", "prior move", "destination"] as const)("refuses %s before stopping an unreleased agent", async fault => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  if (fault === "seed") source.prepare("UPDATE roam_seed_progress SET complete=0 WHERE session_id=? AND entity='run_events'").run(OLD);
  if (fault === "source root proof") source.prepare("UPDATE roam_ledger_upgrade SET proof=json_set(proof,'$.roots',?) WHERE k='[\"store\"]'").run("0".repeat(64));
  if (fault === "prior home") {
    f.hub.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(OLD, HUB);
    f.hub.options.globalDb.prepare("UPDATE roam_changes SET schema_version=14 WHERE entity='session_homes' AND row_key=?").run(OLD);
  }
  if (fault === "prior move") f.hub.options.globalDb.prepare("INSERT INTO roam_home_actions(move_id,session_id,expected_epoch,args_digest) VALUES ('old',?,1,'digest')").run(OLD);
  if (fault === "destination root proof") f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY).prepare(
    "UPDATE roam_ledger_upgrade SET proof=json_set(proof,'$.roots',?) WHERE k='[\"store\"]'").run("0".repeat(64));
  if (fault === "source link" || fault === "destination link") {
    const db = fault === "source link" ? f.hub.options.globalDb : f.runtimes.get(BOX)!.options.globalDb;
    db.prepare("DELETE FROM roam_folder_associations WHERE worktree_key=?").run(WORK_KEY);
    db.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(WORK_KEY);
  }
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const before = await f.hub.homes.read(OLD);
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: fault === "destination" ? "44444444-4444-4444-8444-444444444444" : BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(OLD)).toEqual(before);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("does not compare a sibling's writes with the moving agent", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  f.onStop(id => {
    if (id === OLD) commitChange(source, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "sibling-during-move",
      goal: "Sibling writes while moving", doneWhen: "Recorded", next: "Check" });
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(source.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(PARENT, "Sibling writes while moving")).toBeDefined();
}, 90_000);

it.each(["sessions", "runs", "run_events", "ledger_owners", "ledger_work", "ledger_steps", "ledger_events", "ledger_references", "ledger_operations"] as const)("refuses a receiver missing %s without launching it", async kind => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('old-run',?,'worker','done',?)").run(OLD, HUB);
  source.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES ('old-event','old-run',?,1,'finished')").run(OLD);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  let damaged = false;
  f.onInstall(() => {
    if (damaged) return;
    target.pragma("foreign_keys=OFF");
    try {
      target.raw.transaction(() => {
        target.exec("UPDATE roam_meta SET importing=1");
        const ledger = kind.startsWith("ledger_");
        const descriptor = ledger ? LEDGER_DESCRIPTORS[kind as typeof LEDGER_ENTITIES[number]] : null;
        const predicate = kind === "sessions" ? "id='never-moved'" : kind === "runs" ? "id='old-run'" :
          kind === "run_events" ? "uuid='old-event'" : `${descriptor!.key} IN (SELECT source.${descriptor!.key} FROM ${kind} source WHERE ${ledgerOwnerSql(descriptor!.owner, "source", "session_id")}=? LIMIT 1)`;
        expect(target.prepare(`DELETE FROM ${kind} WHERE ${predicate}`).run(...(ledger ? [OLD] : [])).changes).toBe(1);
        target.exec("UPDATE roam_meta SET importing=0");
      }).immediate();
    } finally { target.pragma("foreign_keys=ON"); }
    damaged = true;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(damaged).toBe(true);
  expect(result).toMatchObject({ ok: false, refusal: { message: expect.stringContaining(kind) } });
  expect(await f.hub.homes.read(OLD)).toMatchObject({ machineId: HUB, state: "running" });
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toEqual([]);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
}, 90_000);

it.each(["stop-source", "pull-source", "push-destination", "install-destination", "commit-home"] as const)(
  "recovers the source after %s refuses", async fault => {
    const f = await convertedFixture();
    f.addOldWork();
    const source = f.hub.options.ledger!.open(WORK_KEY);
    let seeded;
    do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
    let fired = false;
    const hidden = `${f.oldTranscript}.hidden`;
    f.onStop(id => {
      if (id !== OLD || fired) return;
      if (fault === "stop-source") { fired = true; throw new Error("fixture stop reply lost"); }
      if (fault === "pull-source") { fired = true; renameSync(f.oldTranscript, hidden); }
    });
    f.onCall(kind => {
      if (!fired && (fault === "push-destination" && kind === "stage-transcript" || fault === "install-destination" && kind === "install")) {
        fired = true; throw new Error("fixture peer refused");
      }
    });
    const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
    vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
      if (!fired && fault === "commit-home" && next.state === "running" && next.machineId === BOX) {
        fired = true; throw new Error("fixture CAS unavailable");
      }
      return cas(expected, next, ...rest);
    });
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
    expect(fired).toBe(true);
    if (fault === "pull-source") {
      expect(result).toMatchObject({ ok: false, step: fault, home: { machineId: HUB, state: "moving" },
        refusal: { nextStep: expect.stringContaining("finish restoring the source") } });
      expect(f.owners.get(OLD) ?? []).toEqual([]);
      renameSync(hidden, f.oldTranscript);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const undo = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
      expect(undo, JSON.stringify(undo)).toMatchObject({ ok: true, value: { disposition: "undone" } });
    } else expect(result).toMatchObject({ ok: false, step: fault, home: { machineId: HUB, state: "running" } });
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
  }, 90_000);

it("recovers a lost reply after home commit without launching two copies", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
  let fired = false;
  vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
    const result = await cas(expected, next, ...rest);
    if (!fired && next.state === "running" && next.machineId === BOX) { fired = true; throw new Error("fixture reply lost"); }
    return result;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(fired).toBe(true);
  expect(first).toMatchObject({ ok: false, step: "commit-home", home: { machineId: BOX, state: "running" } });
  expect(f.owners.get(OLD) ?? []).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.launches.filter(item => item.id === OLD)).toHaveLength(1);
}, 90_000);

it("G: syncs a seeded never-moved owner over an existing planned pair", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const sourceFile = f.f.sources[0].projects[0].path;
  const source = openDb(sourceFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
  } finally { source.close(); }
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const expected = sessionData(sourceFile, OLD);
  expect(expected.session).toHaveLength(1);
  expect(expected.ledger.ledger_work).toHaveLength(1);
  expect(expected.ledger.ledger_events).toHaveLength(2);
  expect(expected.ledger.ledger_steps).toHaveLength(1);
  expect(expected.ledger.ledger_references).toHaveLength(1);
  expect(sessionData(target.raw.name, OLD).session).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  const release = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  const heldSource = held(sourceFile), heldTarget = held(target.raw.name);
  const round = await f.hub.sync.sync(BOX);
  expect(round.map(item => item.code)).not.toEqual([]);
  expect(round.filter(item => item.code !== 0)).toEqual([]);
  expect(round.map(item => item.reason)).toEqual(expect.arrayContaining(["pulled", "pushed"]));
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  const again = await f.hub.sync.sync(BOX);
  expect(again.filter(item => item.code !== 0)).toEqual([]);
  expect(sessionData(sourceFile, OLD)).toEqual(expected);
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  expect(held(sourceFile)).toEqual(heldSource);
  expect(held(target.raw.name)).toEqual(heldTarget);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)).toEqual(release);
  expect(f.calls).toContain(BOX);
}, 60_000);
