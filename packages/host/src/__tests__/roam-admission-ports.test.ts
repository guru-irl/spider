import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindSession, migrate, openDb, openDbAt, paths, setGlobalDbPathForTests, writeRoamMachineRole, type Db } from "@spider/db-core";
import * as dbCore from "@spider/db-core";
import * as nativePaths from "../../../db-core/src/native-paths";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { createRunningIntentAuthority, seedNewParticipant } from "@spider/roam/session-control";
import { ensurePrivateStoreLink, mapWorkspace, publishFreshLink, readBoxLanding } from "@spider/db-core/roam/repo-map";
import { associateFolder, listStoreLinks } from "@spider/db-core/roam/store-links";
import { disabledIntercom } from "@spider/roam/contracts";
import { createParticipantAdmission, openAdmissionRuntime, productionParticipantAdmission } from "../roam/readiness";
import { createStorePort } from "@spider/roam/stores";
import { listStoreKeys } from "@spider/roam/store-inventory";
import { readLocalIdentity } from "@spider/roam/runtime";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { assignInitialHome, casHome, sessionHome } from "@spider/roam/homes";
import { createHostSessionFixture } from "./fixtures/pi-events";
import { claimIdLock, inspectIdLock } from "@spider/herdr/sessions/id-lock";
import { writeLaunchHandoff } from "@spider/herdr/sessions/launch-handoff";
import { createSessionLeases, type ProcessInventoryPorts } from "@spider/herdr/sessions/lease";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { openJournal } from "@spider/roam/journal";
import { rollbackMoveId } from "@spider/roam/move-recovery";
import { revokeMachine } from "@spider/roam/revocation";
import { createAdmissionPorts, registerAdmission } from "../roam/admission";
import * as relocateAdmission from "../roam/relocate-admission";
import { liveStore } from "../session-run-db";

let root = "";
const initialGlobalRoot = paths.globalRoot;
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  paths.globalRoot = initialGlobalRoot; setGlobalDbPathForTests(null);
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});
function fixture({ git = true, machineId }: { git?: boolean; machineId?: string } = {}) {
  const base = resolve(".spider/scratch/roam-admission-ports");
  mkdirSync(base, { recursive: true }); root = mkdtempSync(join(base, "case-"));
  const globalRoot = join(root, "global"), cwd = join(root, "current"), bound = join(root, "bound");
  mkdirSync(globalRoot, { recursive: true, mode: 0o700 });
  for (const dir of [cwd, bound]) {
    mkdirSync(dir, { recursive: true });
    if (git) execFileSync("git", ["init", "-q", dir]);
  }
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", globalRoot);
  paths.globalRoot = globalRoot; setGlobalDbPathForTests(join(globalRoot, "spider.db"));
  if (machineId) {
    mkdirSync(join(globalRoot, "roam"), { recursive: true, mode: 0o700 });
    writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  }
  const global = openDbAt(join(globalRoot, "spider.db"), "global"); dbs.push(global);
  const machine = (global.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: string }).machine_id;
  const worktree = (dir: string, key: string) => {
    const db = openDbAt(join(dir, ".spider", "project.db"), "worktree"); dbs.push(db);
    db.prepare("UPDATE roam_meta SET store_key = ?, capture_enabled = 1 WHERE id = 1").run(key);
    db.prepare("INSERT INTO sessions(id, reason, started_at, origin_machine) VALUES (?, ?, ?, ?)").run("session-1", "fixture", 1, machine);
    db.prepare("INSERT INTO roam_sessions(session_id, epoch, state) VALUES (?, ?, ?)").run("session-1", 1, "active");
    return db;
  };
  const current = worktree(cwd, "worktree:fixture:current");
  const file = join(root, "session.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "session-1", cwd }) + "\n");
  const identity = { pid: 4242, startIdentity: "start-4242" };
  const probe = async (pid: number) => pid === identity.pid ? { kind: "live" as const, startIdentity: identity.startIdentity } : { kind: "absent" as const };
  const ports = createAdmissionPorts({ identity, probe, bootId: async () => "boot-fixture" });
  const ctx = { cwd, mode: "tui", hasUI: false, ui: { notify() {} }, sessionManager: { getSessionId: () => "session-1", getSessionFile: () => file } } as unknown as ExtensionContext;
  ports.setContext(ctx);
  return { globalRoot, cwd, bound, global, current, file, machine, identity, probe, ports, worktree, ctx };
}

it("publishes a fresh native landing only for the exact hub reservation", () => {
  const f = fixture({ git: false }), rootDir = join(root, "reserved-landing"), stateDir = join(rootDir, ".spider");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeRoamMachineRole(f.global, { version: 1, role: "hub", machineId: f.machine, hubMachineId: f.machine });
  const repo = `repo:${randomUUID()}` as const, worktree = `worktree:${repo.slice(5)}:${randomUUID()}` as const, nonce = randomUUID();
  const folder = statSync(rootDir, { bigint: true }), state = statSync(stateDir, { bigint: true });
  const files = { repo: join(stateDir, "repo.db"), worktree: join(stateDir, "project.db") };
  const reservation = { machine: "44444444-4444-4444-8444-444444444444", session: "landing-root", nonce,
    stores: [worktree, repo], folder: { path: rootDir, dev: String(folder.dev), ino: String(folder.ino) },
    state: { path: stateDir, dev: String(state.dev), ino: String(state.ino) }, files };
  writeLocal(f.global, "box-landing", worktree, { ...reservation, state: null, files: { ...files, repo: null } });
  expect(readBoxLanding(f.global, worktree)).toMatchObject({ state: null, files: { repo: null } });
  expect(() => publishFreshLink(f.global, worktree, files.worktree, "native", nonce)).toThrow();
  expect(() => publishFreshLink(f.global, repo, files.repo, "native", nonce)).toThrow();
  writeLocal(f.global, "box-landing", worktree, reservation);
  expect(readBoxLanding(f.global, worktree)).toEqual(reservation);
  expect(() => publishFreshLink(f.global, worktree, files.worktree, "native", randomUUID())).toThrow();
  expect(existsSync(files.worktree)).toBe(false);
  const link = publishFreshLink(f.global, worktree, files.worktree, "native", nonce);
  expect(link).toMatchObject({ key: worktree, file: files.worktree, storage: "native", machineId: f.machine });
  expect(existsSync(files.worktree)).toBe(true);
  expect(publishFreshLink(f.global, worktree, files.worktree, "native", nonce)).toEqual(link);
  expect(existsSync(files.repo)).toBe(false);
  writeRoamMachineRole(f.global, undefined);
  expect(() => publishFreshLink(f.global, repo, files.repo, "native", nonce)).toThrow();
  expect(existsSync(files.repo)).toBe(false);
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine,
    hubMachineId: "44444444-4444-4444-8444-444444444444" });
  expect(() => publishFreshLink(f.global, repo, files.repo, "native", nonce)).toThrow();
  expect(existsSync(files.repo)).toBe(false);
});

it("directs Pi to Start when its local placement still needs conversion", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub",
    machineId: f.machine, hubMachineId: f.machine, coreUnit: "fixture.service" }), { mode: 0o600 });
  const old = { sessionId: "session-1", machineId: f.machine, historyMachine: f.machine, file: f.file,
    cwd: f.cwd, repository: f.cwd, repoKey: "fixture", workspaceId: "current", stores: ["worktree:fixture:current", "repo:fixture"] };
  writeLocal(f.global, "relocate-managed", old.sessionId, old);
  f.global.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(old.sessionId, f.machine);
  const host = createHostSessionFixture({ cwd: f.cwd, sessionId: old.sessionId, sessionFile: f.file });
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
  try {
    for (const hook of host.hooks.get("session_start") ?? []) await hook({}, host.ctx);
    expect(gate.inspect()).toMatchObject({ kind: "blocked", blockers: [{ detail: expect.stringContaining("spider roam start session-1") }] });
    expect(f.global.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' AND peer_stream LIKE 'spider-local:relocate-managed:%'").pluck().all())
      .toEqual([`spider-local:relocate-managed:${JSON.stringify([old.sessionId, old])}`]);
  } finally { await gate.close(); }
});

it("seeds and discovers a box session in the linked DB without writing to its arrival folder", async () => {
  const f = fixture({ git: false }), cwd = join(root, "empty-arrival");
  vi.spyOn(nativePaths, "discoverGit").mockImplementation(root => ({ root, checkedAt: 0, fingerprint: "fixture" }));
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  const config = { enabled: true, role: "box", machineId: f.machine, hubMachineId, peers: [], discoveryRoots: [],
    coreUnit: "fixture.service", intercom: disabledIntercom() };
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify(config), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const worktreeKey = "worktree:fixture:arrival", repoKey = "repo:fixture";
  const link = ensurePrivateStoreLink(f.global, worktreeKey, f.machine);
  ensurePrivateStoreLink(f.global, repoKey, f.machine);
  const folder = statSync(cwd, { bigint: true });
  associateFolder(f.global, { path: cwd, dev: String(folder.dev), ino: String(folder.ino), worktreeKey, repoKey });
  const worktree = openDbAt(link.file, "worktree"); dbs.push(worktree);
  worktree.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('linked-participant',1,?)").run(f.machine);
  const file = join(f.globalRoot, "linked.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "linked-participant", cwd }) + "\n");
  const admission = productionParticipantAdmission(() => cwd);
  const discovery = vi.spyOn(nativePaths, "discoverGitForCreation").mockImplementation(() => { throw new Error("creation discovery unavailable"); });
  const pending = { type: "session" as const, version: 3, id: "linked-participant", timestamp: "2026-01-01T00:00:00.000Z", cwd };
  expect(await admission.prepare("linked-participant", join(f.globalRoot, "not-yet-persisted.jsonl"), pending)).toBe("pending-file");
  discovery.mockRestore();
  await admission.prepare("linked-participant", file);
  expect(worktree.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id='linked-participant'").get()).toEqual({ state: "active", epoch: 1 });
  // Discovery must see the real DB even without a replicated location that also names it.
  f.global.prepare("DELETE FROM roam_locations WHERE session_id='linked-participant'").run();
  f.ports.setContext({ ...f.ctx, cwd });
  expect(await f.ports.load("linked-participant")).toMatchObject({ participating: true, captureSafe: true });
  expect(readdirSync(cwd)).toEqual([]);
});

it("prepares an unbound folder before the first write and seeds only after its transcript exists", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "new-folder"), id = "new-local-session";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const file = join(f.globalRoot, "new-local-session.jsonl");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const admission = productionParticipantAdmission(() => cwd);
  expect(await admission.prepare(id, file, header)).toBe("pending-file");
  const project = dbCore.resolveProject(cwd, { mode: "read-only" });
  expect(project.storage).toBe("private");
  expect(existsSync(join(cwd, ".spider", "project.db"))).toBe(false);
  expect(readLocal(f.global, "participant-origin", id)).toBeUndefined();
  const work = liveStore(project, "worktree", id);
  try {
    work.openForWrite();
    work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('first-run',?,'worker','running')").run(id);
  } finally { work.close(); }
  writeFileSync(file, JSON.stringify(header) + "\n", { mode: 0o600 });
  await admission.prepare(id, file);
  const opened = dbCore.openProjectReadOnly(project)!;
  try {
    expect(opened.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ state: "active", epoch: 1 });
    expect(opened.prepare("SELECT id FROM runs WHERE session_id=?").pluck().all(id)).toEqual(["first-run"]);
  } finally { opened.close(); }
  expect(dbCore.resolveProject(cwd, { mode: "read-only" }).storeKeys).toEqual(project.storeKeys);
  const replication = createStorePort(readLocalIdentity(f.globalRoot), f.global);
  try {
    const opened: string[] = [];
    listStoreKeys(f.global, { open(path) { opened.push(path); return dbCore.openDbReadOnly(path); } });
    expect(opened).not.toContain(project.dbPath);
    expect(opened).not.toContain(project.repoDbPath);
    const snapshot = { globalPath: f.global.raw.name, machine: f.machine, links: listStoreLinks(f.global),
      projects: [], repos: [], worktrees: [], redirects: [] };
    expect(listStoreKeys(snapshot)).not.toContain(project.storeKeys!.worktree);
    expect(listStoreKeys(snapshot)).not.toContain(project.storeKeys!.repo);
    expect(replication.list(hubMachineId)).not.toContain(project.storeKeys!.worktree);
    expect(replication.list(hubMachineId)).not.toContain(project.storeKeys!.repo);
    expect(() => replication.openStore(project.storeKeys!.worktree)).toThrow();
    expect(() => replication.openStore(project.storeKeys!.repo)).toThrow();
    const birth = readLocal(f.global, "box-birth", project.storeKeys!.worktree);
    writeLocal(f.global, "box-birth", project.storeKeys!.worktree, undefined);
    expect(replication.list(hubMachineId)).not.toContain(project.storeKeys!.worktree);
    expect(() => replication.openStore(project.storeKeys!.worktree)).toThrow();
    writeLocal(f.global, "box-birth", project.storeKeys!.worktree, birth);
  } finally { replication.close(); }
});

it("prepares the private pair during interactive startup before a tool can write", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "interactive-new"), id = "interactive-local";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const file = join(f.globalRoot, "interactive-local.jsonl");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const host = createHostSessionFixture({ cwd, sessionId: id, sessionFile: file });
  Object.assign(host.ctx.sessionManager, { getHeader: () => header });
  // The terminal lookup is the external boundary. Verify the actual ID lock
  // and run the production readiness handler against the real catalog.
  f.ports.ready = createParticipantAdmission({ cwd: () => cwd,
    open: async () => openAdmissionRuntime(f.globalRoot, async () => []),
    async terminal(sessionId) {
      const lock = await inspectIdLock(join(f.globalRoot, "herdr"), sessionId);
      if (!lock?.identity.startIdentity) throw new Error("Missing fixture ID lock");
      return { core: "fixture-core", terminal: "fixture-terminal", operationId: null,
        owner: { pid: lock.identity.pid, startIdentity: lock.identity.startIdentity } };
    } }).ready;
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
  try {
    for (const hook of host.hooks.get("session_start") ?? []) await hook({ reason: "startup" }, host.ctx);
    expect(gate.inspect().kind).toBe("ordinary");
    const project = dbCore.resolveProject(cwd, { mode: "read-only" });
    expect(project.storage).toBe("private");
    expect(readLocal(f.global, "participant-origin", id)).toBeUndefined();
    const work = dbCore.openForWrite(project, "worktree", id);
    try { work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('before-header',?,'worker','running')").run(id); }
    finally { work.close(); }
    writeFileSync(file, JSON.stringify(header) + "\n", { mode: 0o600 });
    await gate.refreshInitialHome();
    expect(gate.inspect().kind).toBe("ordinary");
    const read = dbCore.openProjectReadOnly(project)!;
    try { expect(read.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ state: "active", epoch: 1 }); }
    finally { read.close(); }
    expect(readLocal(f.global, "participant-origin", id)).toMatchObject({ kind: "box-local", machineId: f.machine, epoch: 1, file, cwd });
    expect(readLocal(f.global, "participant-ready", id)).toMatchObject({ origin: "box-local", sessionId: id, epoch: 1 });
  } finally { await gate.close(); }
});

it("does not prepare a folder for an unpinned noninteractive session", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "noninteractive-new"), id = "noninteractive-local";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const file = join(f.globalRoot, "noninteractive.jsonl");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const host = createHostSessionFixture({ cwd, sessionId: id, sessionFile: file, hasUI: false });
  Object.assign(host.ctx.sessionManager, { getHeader: () => header });
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
  try {
    for (const hook of host.hooks.get("session_start") ?? []) await hook({ reason: "startup" }, host.ctx);
    expect(gate.inspect().kind).toBe("ordinary");
    expect(dbCore.resolveProject(cwd, { mode: "read-only" }).storage).toBe("native");
    expect(readdirSync(cwd)).toEqual([]);
  } finally { await gate.close(); }
});

it.each(["hub", "child", "capture-off", "mismatch"] as const)("does not reserve a folder for %s", async mode => {
  vi.stubEnv("PI_SUBAGENT_CHILD", mode === "child" ? "1" : "0");
  const f = fixture({ git: false }), cwd = join(root, `excluded-${mode}`), id = "excluded";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = mode === "hub" ? f.machine : "44444444-4444-4444-8444-444444444444";
  const role = mode === "hub" ? "hub" : "box";
  writeRoamMachineRole(f.global, { version: 1, role, machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role, machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  if (mode !== "capture-off") enableMemoryCapture(f.global, "global");
  const file = join(f.globalRoot, "excluded.jsonl");
  const header = { type: "session" as const, version: 3, id: mode === "mismatch" ? "different" : id,
    timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const before = listStoreLinks(f.global);
  if (mode === "mismatch") await expect(productionParticipantAdmission(() => cwd).prepare(id, file, header)).rejects.toThrow();
  else await productionParticipantAdmission(() => cwd).prepare(id, file, header);
  expect(listStoreLinks(f.global)).toEqual(before);
  expect(readLocal(f.global, "box-folder-create", cwd)).toBeUndefined();
  expect(readdirSync(cwd)).toEqual([]);
});

it("finishes an interrupted folder reservation on the next interactive start", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "retry-start"), id = "retry-start";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const stores = join(f.globalRoot, "roam", "stores"); mkdirSync(stores, { mode: 0o700 }); chmodSync(stores, 0o777);
  const file = join(f.globalRoot, "retry-start.jsonl");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const start = async () => {
    const host = createHostSessionFixture({ cwd, sessionId: id, sessionFile: file });
    Object.assign(host.ctx.sessionManager, { getHeader: () => header });
    const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
    for (const hook of host.hooks.get("session_start") ?? []) await hook({ reason: "startup" }, host.ctx);
    return gate;
  };
  const first = await start();
  try { expect(first.inspect().kind).toBe("ordinary"); }
  finally { await first.close(); chmodSync(stores, 0o700); }
  const pending = readLocal<{ keys: { worktree: string; repo: string } }>(f.global, "box-folder-create", cwd)!;
  expect(pending).toBeDefined();
  const second = await start();
  try {
    expect(second.inspect().kind).toBe("ordinary");
    const project = dbCore.resolveProject(cwd, { mode: "read-only" });
    expect(project.storage).toBe("private");
    expect(project.storeKeys).toEqual(pending.keys);
    expect(existsSync(join(cwd, ".spider", "project.db"))).toBe(false);
  } finally { await second.close(); }
});

it("keeps an interactive session working natively after preparation fails", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "prepare-failed"), id = "prepare-failed";
  mkdirSync(cwd, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const stores = join(f.globalRoot, "roam", "stores"); mkdirSync(stores, { mode: 0o700 }); chmodSync(stores, 0o777);
  const file = join(f.globalRoot, "prepare-failed.jsonl");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const host = createHostSessionFixture({ cwd, sessionId: id, sessionFile: file });
  Object.assign(host.ctx.sessionManager, { getHeader: () => header });
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
  try {
    for (const hook of host.hooks.get("session_start") ?? []) await hook({ reason: "startup" }, host.ctx);
    expect(gate.inspect().kind).toBe("ordinary");
    const project = dbCore.resolveProject(cwd, { mode: "read-only" });
    expect(project.storage).toBe("native");
    const work = dbCore.openForWrite(project, "worktree", id);
    try { work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('native-run',?,'worker','running')").run(id); }
    finally { work.close(); }
    chmodSync(stores, 0o700);
    writeFileSync(file, JSON.stringify(header) + "\n", { mode: 0o600 });
    await gate.refreshInitialHome();
    expect(gate.inspect().kind).toBe("ordinary");
    expect(dbCore.resolveProject(cwd, { mode: "read-only" }).storage).toBe("native");
    const read = dbCore.openProjectReadOnly(project)!;
    try { expect(read.prepare("SELECT id FROM runs WHERE session_id=?").pluck().all(id)).toEqual(["native-run"]); }
    finally { read.close(); }
    expect(readLocal(f.global, "participant-origin", id)).toBeUndefined();
  } finally { chmodSync(stores, 0o700); await gate.close(); }
});

it.each(["project.db", "repo.db", "project.db-wal", "repo.db-shm"])("does not prepare a folder with native %s", async name => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "native-existing"), id = "native-existing";
  mkdirSync(join(cwd, ".spider"), { recursive: true, mode: 0o700 });
  const native = join(cwd, ".spider", name), bytes = Buffer.from("leave this file unchanged");
  writeFileSync(native, bytes);
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  expect(await productionParticipantAdmission(() => cwd).prepare(id, join(f.globalRoot, "pending.jsonl"), header)).toBe("pending-file");
  expect(readdirSync(join(cwd, ".spider"))).toEqual([name]);
  expect(readFileSync(native)).toEqual(bytes);
  expect(readLocal(f.global, "box-folder-create", cwd)).toBeUndefined();
  expect(readLocal(f.global, "participant-origin", id)).toBeUndefined();
});

it("does not prepare a folder whose native state directory is a symlink", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture({ git: false }), cwd = join(root, "native-symlink"), target = join(root, "unrelated-state"), id = "native-symlink";
  mkdirSync(cwd, { mode: 0o700 }); mkdirSync(target, { mode: 0o700 }); symlinkSync(target, join(cwd, ".spider"));
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const header = { type: "session" as const, version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
  await productionParticipantAdmission(() => cwd).prepare(id, join(f.globalRoot, "pending.jsonl"), header);
  expect(readLocal(f.global, "box-folder-create", cwd)).toBeUndefined();
  expect(dbCore.resolveProject(cwd, { mode: "read-only" }).storage).toBe("native");
  expect(readdirSync(target)).toEqual([]);
});

function placedSession(id: string) {
  const f = fixture({ git: false });
  vi.spyOn(nativePaths, "discoverGit").mockImplementation(path => ({ root: path, checkedAt: 0, fingerprint: "fixture" }));
  const arrival = join(root, "placement"); mkdirSync(arrival, { mode: 0o700 });
  const hubMachineId = "44444444-4444-4444-8444-444444444444";
  writeRoamMachineRole(f.global, { version: 1, role: "box", machineId: f.machine, hubMachineId });
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: f.machine,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: disabledIntercom() }), { mode: 0o600 });
  enableMemoryCapture(f.global, "global");
  const worktreeKey = "worktree:fixture:arrival", repoKey = "repo:fixture";
  const link = ensurePrivateStoreLink(f.global, worktreeKey, f.machine);
  ensurePrivateStoreLink(f.global, repoKey, f.machine);
  const folder = statSync(arrival, { bigint: true });
  associateFolder(f.global, { path: arrival, dev: String(folder.dev), ino: String(folder.ino), worktreeKey, repoKey });
  const worktree = openDbAt(link.file, "worktree"); dbs.push(worktree);
  const bound = f.worktree(f.bound, "worktree:fixture:bound");
  bindSession(f.global, id, f.bound);
  const file = join(f.globalRoot, `${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd: f.cwd }) + "\n");
  writeLocal(f.global, "relocate-managed", id, { version: 1, sessionId: id, machineId: f.machine, historyMachine: f.machine,
    cwd: arrival, file, logicalPath: ["placement"], stores: [worktreeKey, repoKey], nativeOrigin: null });
  return { ...f, arrival, worktree, bound, worktreeKey, file };
}

it("discovers the linked placement instead of a different cwd or binding", async () => {
  const id = "placed-discovery", f = placedSession(id);
  f.worktree.prepare("UPDATE roam_meta SET capture_enabled=1 WHERE id=1").run();
  f.worktree.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, f.machine);
  f.worktree.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(id);
  const state = await f.ports.load(id);
  expect(state).toMatchObject({ participating: true, captureSafe: true, origin: f.machine });
  expect(state.states).toEqual([{ sessionId: id, epoch: 1, state: "active", moveId: null, freezeSeq: null }]);
  expect(readdirSync(f.arrival)).toEqual([]);
});

it("discovers placement membership when the home lookup is unavailable", async () => {
  const id = "placed-unavailable", f = placedSession(id);
  f.worktree.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(id);
  vi.spyOn(relocateAdmission, "loadRelocateAdmission").mockResolvedValue({ kind: "unavailable" });
  expect(await f.ports.v0Lookup!(id as never)).toEqual({ kind: "unavailable" });
  expect(f.ports.knownParticipant(id)).toBe(true);
});

it("seeds only the linked placement when the cwd and binding differ", async () => {
  const id = "placed-seed", f = placedSession(id);
  await productionParticipantAdmission(() => f.cwd).prepare(id, f.file);
  expect(f.worktree.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(id)).toEqual({ state: "active", epoch: 1 });
  expect(f.current.prepare("SELECT 1 FROM roam_sessions WHERE session_id=?").get(id)).toBeUndefined();
  expect(f.bound.prepare("SELECT 1 FROM roam_sessions WHERE session_id=?").get(id)).toBeUndefined();
  expect(JSON.parse(f.global.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").pluck().get(id) as string)).toEqual([f.worktreeKey]);
  expect(readdirSync(f.arrival)).toEqual([]);
});

function uncapturedHub() {
  const f = fixture({ git: false });
  execFileSync("git", ["init", "-q", f.cwd]);
  f.current.prepare("DELETE FROM roam_sessions WHERE session_id='session-1'").run();
  f.current.prepare("UPDATE roam_meta SET capture_enabled=0 WHERE id=1").run();
  const config = { enabled: false, role: 'hub', machineId: f.machine, hubMachineId: f.machine, peers: [], discoveryRoots: [],
    coreUnit: 'fixture.service', intercom: { enabled: true, mode: 'hub-only', machineAlias: 'hub.invalid', routes: [] } };
  const configFile = join(f.globalRoot, 'roam', 'config.json');
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const host = createHostSessionFixture({ cwd: f.cwd, sessionId: 'session-1', sessionFile: f.file });
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, f.ports);
  const emitStart = async () => { for (const hook of host.hooks.get('session_start') ?? []) await hook({}, host.ctx); };
  const enable = () => writeFileSync(configFile, JSON.stringify({ ...config, enabled: true }), { mode: 0o600 });
  const capture = async () => {
    await mapWorkspace(f.global, { repoKey: 'fixture', workspaceId: 'current', path: f.cwd });
    enableMemoryCapture(f.global, 'global');
    seedNewParticipant({ globalDb: f.global, machineId: f.machine, sessionId: 'session-1', file: f.file, cwd: f.cwd,
      stores: [{ key: 'worktree:fixture:current', db: f.current }], limit: 4096 });
  };
  return { ...f, host, gate, emitStart, enable, capture };
}

it.each([false, true])('re-admits the same live session after enable, capture and enrollment without a reload (already enabled: %s)', async alreadyEnabled => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = uncapturedHub(), lock = vi.spyOn(f.ports, 'lock'), load = vi.spyOn(f.ports, 'load');
  if (alreadyEnabled) f.enable();
  try {
    await f.emitStart();
    expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
    expect(lock).toHaveBeenCalledTimes(alreadyEnabled ? 1 : 0);
    expect((await f.ports.load('session-1')).participating).toBe(false);
    expect(sessionHome(f.global, 'session-1')).toBeNull();
    if (!alreadyEnabled) f.enable();
    await f.capture();
    const home = assignInitialHome(f.global, 'session-1', f.machine, f.machine);
    await f.gate.refreshInitialHome();
    expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home, blockers: [] });
    expect(lock).toHaveBeenCalledTimes(1);
    load.mockClear();
    for (let i = 0; i < 10; i++) await f.gate.refreshInitialHome();
    expect(load).not.toHaveBeenCalled();
  } finally { await f.gate.close(); }
});

it('a disabled hub stays ordinary after capture and home changes without new refresh DB reads', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = uncapturedHub(), lock = vi.spyOn(f.ports, 'lock'), load = vi.spyOn(f.ports, 'load');
  try {
    await f.emitStart();
    await f.capture(); assignInitialHome(f.global, 'session-1', f.machine, f.machine);
    load.mockClear();
    const open = vi.spyOn(dbCore, 'openGlobalReadOnly');
    for (let i = 0; i < 10; i++) await f.gate.refreshInitialHome();
    expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
    expect(load).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled(); expect(lock).not.toHaveBeenCalled();
  } finally { await f.gate.close(); }
});

it('an enabled uncaptured session does not perform a full admission lookup on unchanged ticks', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = uncapturedHub(); f.enable();
  try {
    await f.emitStart();
    const load = vi.spyOn(f.ports, 'load'), open = vi.spyOn(dbCore, 'openGlobalReadOnly');
    for (let i = 0; i < 10; i++) await f.gate.refreshInitialHome();
    expect(load).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
    expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
  } finally { await f.gate.close(); }
});

it.each([[0, null], [1, 'excluded by policy'], [0, 'excluded by policy']] as const)('a policy-excluded worktree (%s, %s) remains outside admission even after an initial home appears', async (roamable, problem) => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const f = uncapturedHub(); f.enable();
  f.current.prepare('UPDATE roam_meta SET roamable=?,problem=? WHERE id=1').run(roamable, problem);
  try {
    await f.emitStart();
    assignInitialHome(f.global, 'session-1', f.machine, f.machine);
    const load = vi.spyOn(f.ports, 'load'), lock = vi.spyOn(f.ports, 'lock');
    for (let i = 0; i < 10; i++) await f.gate.refreshInitialHome();
    expect(f.gate.inspect()).toEqual({ kind: 'ordinary', home: null, blockers: [] });
    expect(load).not.toHaveBeenCalled(); expect(lock).not.toHaveBeenCalled();
  } finally { await f.gate.close(); }
});

it("reads active membership and origin from the real migrated worktree", async () => {
  const f = fixture();
  const state = await f.ports.load("session-1");
  expect(state).toMatchObject({ participating: true, origin: f.machine, captureSafe: true, initialConflict: false, unfinishedFreeze: false });
  expect(state.states).toEqual([{ sessionId: "session-1", epoch: 1, state: "active", moveId: null, freezeSeq: null }]);
  expect(await f.ports.localMachine()).toBe(f.machine);
});

it.each([
  ["box-local", "missing", "participant-config-unavailable"], ["hub-intent", "missing", "participant-config-unavailable"],
  ["box-local", "unsafe", "participant-config-unavailable"], ["hub-intent", "unsafe", "participant-config-unavailable"],
  ["box-local", "wrong-role", "participant-not-box"], ["hub-intent", "capture-disabled", "participant-capture-uninitialized"],
] as const)("blocks a %s participant with %s enrollment before claiming a lock", async (provenance, failure, reason) => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture();
  f.global.prepare("UPDATE roam_meta SET store_key='global',capture_enabled=1 WHERE id=1").run();
  if (failure !== "missing") {
    const config = { enabled: false, role: failure === "wrong-role" ? "hub" : "box", machineId: f.machine,
      hubMachineId: failure === "wrong-role" ? f.machine : "00000000-0000-4000-8000-000000000001", peers: [], discoveryRoots: [], coreUnit: "fixture.service" };
    const configFile = join(f.globalRoot, "roam", "config.json");
    writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    if (failure === "unsafe") chmodSync(configFile, 0o644);
    if (failure === "capture-disabled") f.global.prepare("UPDATE roam_meta SET capture_enabled=0 WHERE id=1").run();
  }
  if (provenance === "box-local") {
    writeLocal(f.global, "participant-origin", "session-1", { kind: "box-local", machineId: f.machine, epoch: 1,
      file: f.file, cwd: f.cwd, pid: f.identity.pid, startIdentity: f.identity.startIdentity, stopped: false });
  } else {
    f.global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES(?,?,1,NULL,1)").run("session-1", f.machine);
    await createRunningIntentAuthority(f.global).set({ sessionId: "session-1", epoch: 1, file: f.file, cwd: f.cwd,
      desired: "running", suspended: null, moveId: null }, "start-1", { kind: "box-participant", machineId: f.machine, hubMachineId: "00000000-0000-4000-8000-000000000001" });
  }
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect()).toMatchObject({ kind: "blocked", blockers: [{ detail: expect.stringContaining(reason) }] });
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it("admits a nonparticipant when capture is off and enrollment is unreadable", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture();
  f.current.prepare("DELETE FROM roam_sessions WHERE session_id='session-1'").run();
  f.global.prepare("UPDATE roam_meta SET capture_enabled=0 WHERE id=1").run();
  const configFile = join(f.globalRoot, "roam", "config.json");
  writeFileSync(configFile, "unreadable configuration", { mode: 0o600 }); chmodSync(configFile, 0o644);
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect()).toMatchObject({ kind: "ordinary", blockers: [] });
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it("checks the separate bound worktree as well as the current worktree", async () => {
  const f = fixture();
  const bound = f.worktree(f.bound, "worktree:fixture:bound");
  bindSession(f.global, "session-1", f.bound);
  let state = await f.ports.load("session-1");
  expect(state.states).toHaveLength(2);
  expect(state.captureSafe).toBe(true);
  bound.prepare("UPDATE roam_sessions SET state = 'retired' WHERE session_id = ?").run("session-1");
  state = await f.ports.load("session-1");
  expect(state.states.map(row => row.state).sort()).toEqual(["active", "retired"]);
});

it("an absent membership in an affected bound worktree is not treated as active", async () => {
  const f = fixture();
  const bound = f.worktree(f.bound, "worktree:fixture:bound");
  bound.prepare("DELETE FROM roam_sessions WHERE session_id = ?").run("session-1");
  bindSession(f.global, "session-1", f.bound);
  const state = await f.ports.load("session-1");
  expect(state.participating).toBe(true);
  expect(state.captureSafe).toBe(false);
});

it("other journal tables never block admission", async () => {
  const f = fixture();
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE operations(session_id TEXT, state TEXT); INSERT INTO operations VALUES ('session-1', 'pending')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
  const hooks = new Map<string, Function>();
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect().kind).toBe("ordinary");
  await gate.close();
});

it("pending operations in the shared journal do not block admission", async () => {
  const f = fixture();
  const journal = openJournal(join(f.globalRoot, "roam", "journal.db"));
  const operation = { id: "op-1", machineId: f.machine, expectedEpoch: 1, kind: "sync", args: { sessionId: "session-1" } };
  journal.begin(operation);
  journal.record(operation.id, "started", { pending: true });
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
  const hooks = new Map<string, Function>();
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect().kind).toBe("ordinary");
  await gate.close();
});

it("unfinished freeze row blocks the participant", async () => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE freeze_journal(session_id TEXT, state TEXT); INSERT INTO freeze_journal VALUES ('other-session', 'frozen')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
  journal.exec("INSERT INTO freeze_journal VALUES ('session-1', 'frozen')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(true);
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect().kind).toBe("control-only");
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it.each(["complete", "aborted"])("complete or aborted freeze rows do not block: %s", async terminal => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE freeze_journal(session_id TEXT, state TEXT); INSERT INTO freeze_journal VALUES ('other-session', 'frozen')");
  journal.prepare("INSERT INTO freeze_journal VALUES (?, ?)").run("session-1", terminal);
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
  const hooks = new Map<string, Function>();
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect().kind).toBe("ordinary");
  await gate.close();
});

it("SQLite identifier casing does not hide an unfinished freeze", async () => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE FREEZE_JOURNAL(SESSION_ID TEXT, STATE TEXT); INSERT INTO FREEZE_JOURNAL VALUES ('session-1', 'freezing')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(true);
});

it("a nonterminal row remains blocking alongside a completed row", async () => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE freeze_journal(session_id TEXT, state TEXT); INSERT INTO freeze_journal VALUES ('session-1', 'complete'), ('session-1', 'freezing')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(true);
});

it.each([null, "COMPLETE", "ABORTED"])("a malformed or nonterminal state %s blocks its session", async state => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE freeze_journal(session_id TEXT, state TEXT COLLATE NOCASE)");
  journal.prepare("INSERT INTO freeze_journal VALUES (?, ?)").run("session-1", state);
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(true);
});

it("freeze rows use exact session identity even if the table has a different collation", async () => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec("CREATE TABLE freeze_journal(session_id TEXT COLLATE NOCASE, state TEXT); INSERT INTO freeze_journal VALUES ('SESSION-1', 'frozen')");
  expect((await f.ports.load("session-1")).unfinishedFreeze).toBe(false);
});

it.each([
  "CREATE TABLE freeze_journal(session_id TEXT)",
  "CREATE TABLE freeze_journal(session_id INTEGER, state TEXT)",
  "CREATE TABLE freeze_journal(session_id TEXT, state INTEGER)",
  "CREATE TABLE source_table(session_id TEXT, state TEXT); CREATE VIEW freeze_journal AS SELECT session_id, state FROM source_table",
])("a malformed freeze journal blocks a known participant: %s", async schema => {
  const f = fixture();
  const journal = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(journal);
  journal.exec(schema);
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(f.ports.knownParticipant("session-1")).toBe(true);
  expect(gate.inspect().kind).toBe("blocked");
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it("an unreadable freeze journal blocks a known participant", async () => {
  const f = fixture();
  const journalPath = join(f.globalRoot, "roam", "journal.db"), read = dbCore.openDbReadOnlyAt;
  vi.spyOn(dbCore, "openDbReadOnlyAt").mockImplementation(file => {
    if (file === journalPath) throw new Error("SQLITE_BUSY after retries");
    return read(file);
  });
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(f.ports.knownParticipant("session-1")).toBe(true);
  expect(gate.inspect().kind).toBe("blocked");
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it("the empty home marker is an initial conflict, not an assigned home", async () => {
  const f = fixture();
  f.global.prepare("INSERT INTO session_homes(session_id, machine_id, epoch, updated_at) VALUES (?, ?, ?, ?)").run("session-1", "", 1, 1);
  const state = await f.ports.load("session-1");
  expect(state.home).toBeNull();
  expect(state.initialConflict).toBe(true);
  expect(state.participating).toBe(true);
});

it("explicit unfreeze rechecks the real session context before reopening", async () => {
  const f = fixture();
  const hooks = new Map<string, Function>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI;
  const gate = registerAdmission(pi, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect().kind).toBe("ordinary");
  await gate.freeze("move-1", 1);
  expect(gate.inspect().kind).toBe("control-only");
  await gate.unfreeze("move-1", 1);
  expect(gate.inspect().kind).toBe("ordinary");
  await gate.close();
});

it("a local home remains admitted without a hub connection", async () => {
  const f = fixture();
  f.global.prepare("INSERT INTO session_homes(session_id, machine_id, epoch, updated_at) VALUES (?, ?, ?, ?)").run("session-1", f.machine, 1, 1);
  const hooks = new Map<string, Function>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI;
  const gate = registerAdmission(pi, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(gate.inspect()).toMatchObject({ kind: "ordinary", home: { machineId: f.machine, epoch: 1 } });
  await gate.close();
});

it("a worktree read failure cannot hide an existing global home", async () => {
  const f = fixture();
  f.global.prepare("INSERT INTO session_homes(session_id, machine_id, epoch, updated_at) VALUES (?, ?, ?, ?)").run("session-1", f.machine, 1, 1);
  const read = dbCore.openProjectReadOnly;
  vi.spyOn(dbCore, "openProjectReadOnly").mockImplementation(project => {
    if (project.dbPath === join(f.cwd, ".spider", "project.db")) throw new Error("SQLITE_BUSY after retries");
    return read(project);
  });
  const hooks = new Map<string, Function>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI;
  const gate = registerAdmission(pi, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(f.ports.knownParticipant("session-1")).toBe(true);
  expect(gate.inspect().kind).toBe("blocked");
  await gate.close();
});

it("a missing global store cannot admit a known worktree participant", async () => {
  const f = fixture();
  vi.spyOn(dbCore, "openGlobalReadOnly").mockReturnValue(undefined);
  const hooks = new Map<string, Function>(), lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(f.ports.knownParticipant("session-1")).toBe(true);
  expect(gate.inspect().kind).toBe("blocked");
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it.each(["global", "roster"] as const)("%s read failure cannot hide an existing worktree membership", async failure => {
  const f = fixture();
  if (failure === "global") vi.spyOn(dbCore, "openGlobalReadOnly").mockImplementation(() => { throw new Error("SQLITE_BUSY after retries"); });
  else f.global.prepare("INSERT INTO roam_locations(session_id, stores_json) VALUES (?, ?)").run("session-1", "not-json");
  const hooks = new Map<string, Function>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI;
  const lock = vi.spyOn(f.ports, "lock");
  const gate = registerAdmission(pi, f.ports);
  await hooks.get("session_start")!({ reason: "resume" }, f.ctx);
  expect(f.ports.knownParticipant("session-1")).toBe(true);
  expect(gate.inspect().kind).toBe("blocked");
  expect(lock).not.toHaveBeenCalled();
  await gate.close();
});

it("a missing machine identity is an error and is not recreated", async () => {
  const f = fixture();
  await f.ports.load("session-1");
  const file = join(f.globalRoot, "roam", "machine.json");
  unlinkSync(file);
  await expect(f.ports.localMachine()).rejects.toThrow();
  expect(() => unlinkSync(file)).toThrow();
});

it("admission adopts both launcher-held locks before the spawn reply", async () => {
  const f = fixture();
  const lockRoot = join(f.globalRoot, "herdr");
  const parent = { pid: 4241, startIdentity: "launcher-start" };
  const probe = async (pid: number) => pid === parent.pid ? { kind: "live" as const, startIdentity: parent.startIdentity } : f.probe(pid);
  const leases = createSessionLeases(lockRoot);
  const inventory: ProcessInventoryPorts = { leases, presence: createProcessPresence(lockRoot), processes: async () => [], probe };
  const launcher = await claimIdLock(lockRoot, "session-1", parent, probe, { bootId: async () => "boot-fixture" });
  const lease = await leases.claim(f.file, parent, inventory);
  const handoff = await launcher.prepareHandoff("launch-1", f.file);
  const handoffFile = await writeLaunchHandoff(lockRoot, { version: 1, operationId: handoff.operationId, sessionId: "session-1",
    sessionFile: f.file, nonce: handoff.nonce, leaseToken: lease.token });
  vi.stubEnv("SPIDER_HERDR_HANDOFF_FILE", handoffFile);
  vi.stubEnv("SPIDER_HERDR_LEASE_FILE", undefined);
  vi.stubEnv("SPIDER_HERDR_LEASE_TOKEN", undefined);
  expect(existsSync(handoffFile)).toBe(true);
  const ports = createAdmissionPorts({ identity: f.identity, probe, bootId: async () => "boot-fixture" });
  const hooks = new Map<string, Function>();
  const gate = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, ports);
  try {
    await hooks.get("session_start")!({ reason: "startup" }, f.ctx);
    expect(gate.inspect().kind).toBe("ordinary");
    expect(await leases.get(f.file)).toMatchObject(f.identity);
    expect(existsSync(handoffFile)).toBe(false);
    expect(process.env.SPIDER_HERDR_HANDOFF_FILE).toBeUndefined();
    expect(process.env.SPIDER_HERDR_HANDOFF_NONCE).toBeUndefined();
    await launcher.release();
    const other = { pid: 4243, startIdentity: "other-start" };
    await expect(claimIdLock(lockRoot, "session-1", other, probe, { bootId: async () => "boot-fixture" })).rejects.toThrow(/owner/i);
    await gate.close();
    expect(await leases.get(f.file)).toBeNull();
    const replacement = await claimIdLock(lockRoot, "session-1", other, probe, { bootId: async () => "boot-fixture" });
    await replacement.release();
  } finally {
    await gate.close();
    await launcher.cancelHandoff(handoff.operationId);
    await launcher.release();
    await leases.release(f.file, lease.token);
  }
});

it.each(["nonprivate", "symlink", "wrong-file", "wrong-lease"] as const)("admission refuses unsafe handoff file: %s", async mode => {
  const f = fixture(), lockRoot = join(f.globalRoot, "herdr");
  const parent = { pid: 4241, startIdentity: "launcher-start" };
  const probe = async (pid: number) => pid === parent.pid ? { kind: "live" as const, startIdentity: parent.startIdentity } : f.probe(pid);
  const leases = createSessionLeases(lockRoot);
  const inventory: ProcessInventoryPorts = { leases, presence: createProcessPresence(lockRoot), processes: async () => [], probe };
  const launcher = await claimIdLock(lockRoot, "session-1", parent, probe, { bootId: async () => "boot-fixture" });
  const lease = await leases.claim(f.file, parent, inventory);
  const handoff = await launcher.prepareHandoff("launch-1", f.file);
  const path = await writeLaunchHandoff(lockRoot, { version: 1, operationId: handoff.operationId, sessionId: "session-1",
    sessionFile: mode === "wrong-file" ? join(root, "another.jsonl") : f.file,
    nonce: handoff.nonce, leaseToken: mode === "wrong-lease" ? "f".repeat(64) : lease.token });
  if (mode === "nonprivate") chmodSync(path, 0o644);
  if (mode === "symlink") { renameSync(path, `${path}.saved`); symlinkSync(`${path}.saved`, path); }
  const ports = createAdmissionPorts({ identity: f.identity, probe, bootId: async () => "boot-fixture", env: { SPIDER_HERDR_HANDOFF_FILE: path } });
  try {
    await expect(ports.lock("session-1", f.file)).rejects.toMatchObject({ code: mode === "wrong-lease" ? "lease-token-invalid" : "invalid-launch-handoff" });
    expect(await inspectIdLock(lockRoot, "session-1")).toMatchObject({ identity: parent, pendingOperationId: "launch-1" });
    expect(await leases.get(f.file)).toMatchObject(parent);
    expect(existsSync(path)).toBe(true);
  } finally { await launcher.cancelHandoff("launch-1"); await leases.release(f.file, lease.token); }
});

it("a wrong nonce in the private file leaves the intended handoff intact", async () => {
  const f = fixture(), lockRoot = join(f.globalRoot, "herdr");
  const parent = { pid: 4241, startIdentity: "launcher-start" };
  const probe = async (pid: number) => pid === parent.pid ? { kind: "live" as const, startIdentity: parent.startIdentity } : f.probe(pid);
  const leases = createSessionLeases(lockRoot);
  const inventory: ProcessInventoryPorts = { leases, presence: createProcessPresence(lockRoot), processes: async () => [], probe };
  const launcher = await claimIdLock(lockRoot, "session-1", parent, probe, { bootId: async () => "boot-fixture" });
  const lease = await leases.claim(f.file, parent, inventory);
  const handoff = await launcher.prepareHandoff("launch-1", f.file);
  const record = { version: 1 as const, operationId: handoff.operationId, sessionId: "session-1", sessionFile: f.file,
    nonce: handoff.nonce, leaseToken: lease.token };
  const path = await writeLaunchHandoff(lockRoot, { ...record, nonce: "0".repeat(64) });
  const ports = createAdmissionPorts({ identity: f.identity, probe, bootId: async () => "boot-fixture", env: { SPIDER_HERDR_HANDOFF_FILE: path } });
  await expect(ports.lock("session-1", f.file)).rejects.toMatchObject({ code: "session-id-owner" });
  expect(existsSync(path)).toBe(true);
  expect(await inspectIdLock(lockRoot, "session-1")).toMatchObject({ identity: parent, pendingOperationId: "launch-1" });
  expect(await leases.get(f.file)).toMatchObject(parent);
  unlinkSync(path);
  await writeLaunchHandoff(lockRoot, record);
  const release = await ports.lock("session-1", f.file);
  expect(existsSync(path)).toBe(false);
  expect(await leases.get(f.file)).toMatchObject(f.identity);
  await release();
  await launcher.release();
});

it("a preclaimed ID lock is adopted by the exact process and boot identity", async () => {
  const f = fixture();
  const lockRoot = join(f.globalRoot, "herdr");
  await f.ports.load("session-1");
  const launcher = await claimIdLock(lockRoot, "session-1", f.identity, f.probe, { bootId: async () => "boot-fixture" });
  const release = await f.ports.lock("session-1", f.file);
  const other = { pid: 4243, startIdentity: "start-4243" };
  await expect(claimIdLock(lockRoot, "session-1", other, f.probe, { bootId: async () => "boot-fixture" })).rejects.toThrow(/owner/i);
  await release();
  const after = await claimIdLock(lockRoot, "session-1", other, async () => ({ kind: "absent" }), { bootId: async () => "boot-fixture" });
  await after.release();
  await launcher.release();
});


async function ownedIntent(kind: "box-participant" | "hub-return" | "hub-restoration", rollback = false) {
  const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
  const box = kind === "box-participant", machineId = box ? BOX : HUB, sourceMachine = box || rollback ? HUB : BOX, moveId = "owned-move";
  const f = fixture({ machineId });
  enableMemoryCapture(f.global, "global");
  const hubDb = box ? openDb(join(root, "hub.db")) : f.global;
  if (box) {
    dbs.push(hubDb);
    migrate(hubDb, "global", { machineId: HUB, globalRoot: f.globalRoot });
    enableMemoryCapture(hubDb, "global");
  }
  hubDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES(?,?,1,NULL,1)").run("session-1", sourceMachine);
  const source = sessionHome(hubDb, "session-1");
  if (!source || source === "unknown") throw Error("Missing test source");
  const moved = casHome(hubDb, source, rollback ? BOX : machineId, moveId, HUB);
  const home = rollback ? casHome(hubDb, moved, HUB, rollbackMoveId(moveId), HUB) : moved;
  if (box) {
    const artifact = await exportBatch(hubDb, { after: 0, targetBytes: 16_384, batchId: randomUUID() }, { encode: (_entity, body) => body });
    const now = Date.now();
    const batch = await validateBatch(artifact, { storeKey: "global", senderMachine: HUB, senderStream: artifact.header.senderStream, now });
    applyBatch(f.global, batch, { hubMachine: HUB, now, sessionHome: () => null, effects: createReplicaEffects(() => {}) });
    expect(sessionHome(f.global, "session-1")).toEqual(home);
  }
  f.current.prepare("UPDATE roam_sessions SET epoch=?,move_id=? WHERE session_id='session-1'").run(home.epoch, home.moveId);
  const config = { enabled: true, role: box ? "box" : "hub", machineId, hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture.service",
    intercom: { enabled: false, mode: "hub-only", machineAlias: null, routes: [] } };
  writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify(config), { mode: 0o600 });
  writeFileSync(join(f.globalRoot, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const owner = box ? { kind, machineId, hubMachineId: HUB } : kind === "hub-restoration" ? { kind, machineId, moveId, revokedMachineId: BOX } : { kind, machineId, moveId };
  const intent = { sessionId: "session-1", epoch: home.epoch, desired: "running", suspended: null, file: f.file, cwd: f.cwd, moveId: home.moveId };
  const row = { intent, operationId: "owned-start", owner };
  const save = () => f.global.raw.transaction(() => writeLocal(f.global, "participant-intent", "session-1", row)).immediate();
  save();
  const journal = openJournal(join(f.globalRoot, "roam", "journal.db"));
  journal.begin({ id: moveId, kind: kind === "hub-restoration" ? "restore-destroyed-home" : "move", machineId: HUB,
    expectedEpoch: kind === "hub-restoration" ? home.epoch : source.epoch, args: { sessionId: "session-1" } });
  if (kind !== "hub-restoration") journal.record(moveId, "move-action-complete", { action: "check", value: { source: { ...source } } });
  if (kind === "hub-restoration") {
    journal.record(moveId, "forget-home", { source: { ...source }, home: { ...home } });
    const privateDb = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(privateDb); revokeMachine(privateDb, BOX);
  }
  f.ports.ready = async () => {};
  const hooks = new Map<string, Function>(), admission = registerAdmission({ on(name: string, handler: Function) { hooks.set(name, handler); } } as unknown as ExtensionAPI, f.ports);
  const start = () => hooks.get("session_start")!({ reason: "startup" }, f.ctx);
  return { ...f, HUB, BOX, home, owner, row, save, journal, admission, start };
}

it.each(["hub-return", "hub-restoration", "box-participant"] as const)("admits the recorded %s owner with its matching provenance", async kind => {
  const f = await ownedIntent(kind);
  try { await f.start(); expect(f.admission.inspect()).toEqual({ kind: "ordinary", home: f.home, blockers: [] }); }
  finally { await f.admission.close(); }
});

it.each(["missing owner", "unknown kind", "different machine", "different epoch", "different move", "missing revocation", "forged revocation", "forged provenance", "on a box"])(
  "refuses a hub restoration intent with %s", async mismatch => {
    const f = await ownedIntent("hub-restoration"), row = f.row as unknown as { owner?: Record<string, unknown>; intent: { epoch: number }; operationId: string };
    if (mismatch === "missing owner") delete row.owner;
    if (mismatch === "unknown kind") row.owner!.kind = "unknown";
    if (mismatch === "different machine") row.owner!.machineId = f.BOX;
    if (mismatch === "different epoch") row.intent.epoch++;
    if (mismatch === "different move") row.owner!.moveId = "forged-move";
    if (mismatch === "forged revocation") row.owner!.revokedMachineId = "00000000-0000-4000-8000-000000000003";
    if (mismatch === "forged provenance") row.owner!.kind = "hub-return";
    if (mismatch === "missing revocation") {
      const privateDb = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(privateDb); privateDb.prepare("DELETE FROM roam_machine_revocations").run();
    }
    if (mismatch === "on a box") {
      const config = { enabled: true, role: "box", machineId: f.BOX, hubMachineId: f.HUB, peers: [], discoveryRoots: [], coreUnit: "fixture.service",
        intercom: { enabled: false, mode: "hub-only", machineAlias: null, routes: [] } };
      writeFileSync(join(f.globalRoot, "roam", "config.json"), JSON.stringify(config), { mode: 0o600 });
      writeFileSync(join(f.globalRoot, "roam", "machine.json"), JSON.stringify({ machineId: f.BOX }), { mode: 0o600 });
    }
    f.save();
    try { await f.start(); expect(f.admission.inspect().kind).toBe("blocked"); expect(await inspectIdLock(join(f.globalRoot, "herdr"), "session-1")).toBeNull(); }
    finally { await f.admission.close(); }
  });

it.each(["different hub", "different machine", "not enrolled"])("a box-owned intent still refuses %s", async mismatch => {
  const f = await ownedIntent("box-participant"), owner = f.row.owner as unknown as Record<string, unknown>;
  if (mismatch === "different hub") owner.hubMachineId = "00000000-0000-4000-8000-000000000003";
  if (mismatch === "different machine") owner.machineId = f.HUB;
  if (mismatch === "not enrolled") unlinkSync(join(f.globalRoot, "roam", "machine.json"));
  f.save();
  try { await f.start(); expect(f.admission.inspect().kind).toBe("blocked"); expect(await inspectIdLock(join(f.globalRoot, "herdr"), "session-1")).toBeNull(); }
  finally { await f.admission.close(); }
});


it("admits a normal hub rollback owner only through its original move provenance", async () => {
  const f = await ownedIntent("hub-return", true);
  try { await f.start(); expect(f.admission.inspect()).toEqual({ kind: "ordinary", home: f.home, blockers: [] }); }
  finally { await f.admission.close(); }
});

it.each(["different machine", "different epoch", "different move", "missing move commit", "missing move check", "forged restoration"])(
  "refuses a normal hub-return intent with %s", async mismatch => {
    const f = await ownedIntent("hub-return"), owner = f.row.owner as unknown as Record<string, unknown>;
    if (mismatch === "different machine") owner.machineId = f.BOX;
    if (mismatch === "different epoch") f.row.intent.epoch++;
    if (mismatch === "different move") owner.moveId = "forged-move";
    if (mismatch === "missing move commit") f.global.prepare("DELETE FROM roam_home_actions").run();
    if (mismatch === "missing move check") {
      const privateDb = openDb(join(f.globalRoot, "roam", "journal.db")); dbs.push(privateDb); privateDb.prepare("DELETE FROM roam_operation_actions WHERE action='move-action-complete'").run();
    }
    if (mismatch === "forged restoration") { owner.kind = "hub-restoration"; owner.revokedMachineId = f.BOX; }
    f.save();
    try { await f.start(); expect(f.admission.inspect().kind).toBe("blocked"); expect(await inspectIdLock(join(f.globalRoot, "herdr"), "session-1")).toBeNull(); }
    finally { await f.admission.close(); }
  });
