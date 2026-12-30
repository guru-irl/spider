import { network } from "./sync-fixture";
import { createSync } from "../sync";
import * as staging from "../staging";
import { migrate, openDb } from "@spider/db-core";
import { localEntries, writeLocal } from "@spider/db-core/roam/local-state";
import { HerdrError } from "@spider/herdr/client/parse";
import type { ApplyReceipt } from "@spider/db-core/roam/types";
import { disabledIntercom, type Outcome } from "../contracts";
import * as remoteObservations from "../remote-observations";
import * as diagnostics from "../diagnostics";
import * as launchd from "../launchd";
import * as hubService from "../hub-service-diagnostics";
import { peerEnabledDiagnostics } from "../peer-enabled";
import { openJournal } from "../journal";
import { isRevoked } from "../revocation";
import { afterEach, expect, it, vi } from "vitest";
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { main } from "../cli";
import { controlText, safeControlOutcome } from "../commands";
import { requestHubControl, startHubControl, type HubControlReply, type HubControlRequest } from "../control-socket";
import * as productionHub from "../production-hub";
import * as v0Runtime from "../relocate/runtime";
import { serveV0Control } from "../relocate/service";
import * as localRuntime from "../runtime";
import * as agent from "../agent";
import * as transportModule from "../transport";
import * as hosting from "../production-supervisor";
import * as hubRuntime from "../hub";
import * as intercomRuntime from "../intercom-runtime";
import * as localDiagnostics from "../local-diagnostics";
import * as appModule from "@spider/herdr/client/app";
import * as hcModule from "@spider/herdr/client/hc";
import { createClientFixture } from "../../../herdr/src/__tests__/testutil";

const unavailableMove = async (): Promise<never> => { throw new Error("intercom-move-unavailable"); };
const movePort = { broker: unavailableMove, bridge: unavailableMove, settlement: unavailableMove, endpoint: unavailableMove, releaseRollbackFence: unavailableMove,
  intake: { close: unavailableMove, drain: unavailableMove, inspect: unavailableMove, checkGeneration: unavailableMove, abort: unavailableMove, ready: unavailableMove } };
const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";
const roots: string[] = [];
const sockets: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) await socket.close();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture(identity = HUB, reply?: HubControlReply, withSocket = true) {
  const root = mkdtempSync(join(resolve(".spider/scratch"), "r26-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: identity }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [{ machineId: BOX, alias: "-box-1.invalid", node: "/fixture/node", pi: "/fixture/pi",
      cli: "/fixture/spider", core: "/fixture/core", globalRoot: "/fixture/global" }], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  const calls: HubControlRequest[] = [];
  if (withSocket) {
    const socket = await startHubControl(join(root, "roam", "hub.sock"), async request => {
      calls.push(request);
      return reply ?? { code: 0, reason: "Synchronization complete", value: { outcomes: [] } };
    });
    sockets.push(socket);
  }
  const out: string[] = [], err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  return { root, calls, out, err, invoke: (args: string[], options?: Parameters<typeof main>[2]) => main(args, io, options) };
}

it("refuses the retired pair-unit repair command without changing configuration", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const before = readFileSync(file);
  expect(await f.invoke(["roam", "intercom", "repair-units"])).toBe(1);
  expect(f.err.join("")).toContain("docs/guide/roaming-upgrade.md");
  expect(readFileSync(file)).toEqual(before);
});

type SyncRow = Pick<Outcome<ApplyReceipt>, "code" | "reason"> & Partial<Omit<Outcome<ApplyReceipt>, "operationKind">> & { operationKind?: string };
async function syncFixture(code: 0 | 1 | 2 | 3 = 0, rows: SyncRow[] = [], identity = HUB) {
  const f = await fixture(identity, undefined, false);
  const unexpected = async () => { throw new Error("Sync must not send a home control request"); };
  const sync = vi.fn(async (_request: { machineId?: string }) => ({
    code, reason: code === 0 ? "Synchronization complete" : "Synchronization needs attention", operationId: "", home: null,
    epoch: null, repairCommand: null, value: { outcomes: rows.map(row => ({ operationId: "", home: null, epoch: null,
      repairCommand: null, value: null, ...row }) as Outcome<ApplyReceipt>) },
  }));
  const services = { relocate: unexpected, setHome: unexpected, sync };
  sockets.push(await serveV0Control(f.root, services));
  return { ...f, sync, configPath: join(f.root, "roam", "config.json") };
}

it.each([true, false])("public doctor reports installed core drift when enabled=%s", async enabled => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.enabled = enabled; config.peers = [];
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const plistDir = join(f.root, "Library/LaunchAgents"), ports = { plistDir, async launchctl() {} };
  const options = { v0: { lifecycle: { launchd: ports } } };
  vi.stubEnv("HC_SOCKET", join(f.root, "selected.sock")); vi.stubEnv("HC_SESSION", "team");
  await launchd.installHubService({ node: process.execPath, cli: process.execPath, globalRoot: f.root, pi: process.execPath }, ports);
  vi.stubEnv("HC_SOCKET", join(f.root, "changed.sock"));
  await f.invoke(["roam", "doctor", "--json"], options);
  const first = JSON.parse(f.out.join(""));
  expect(first.value.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ reason: expect.stringContaining("hub-core-selection-mismatch"), repairCommand: "spider roam enable" })]));
  await launchd.installHubService({ node: process.execPath, cli: process.execPath, globalRoot: f.root, pi: process.execPath }, ports);
  f.out.length = 0; await f.invoke(["roam", "doctor", "--json"], options);
  expect(JSON.parse(f.out.join("")).value.diagnostics.filter((row: { reason: string }) => row.reason.includes("hub-core-selection"))).toEqual([]);
});

it.each(["missing", "invalid"] as const)("remote doctor reports %s local configuration without inventing a peer failure", async mode => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  if (mode === "missing") unlinkSync(file);
  else writeFileSync(file, "not JSON", { mode: 0o600 });
  expect(await f.invoke(["roam", "doctor", "box-1.invalid"])).toBe(1);
  expect(f.err.join("")).toMatch(/remote doctor.*unavailable/i);
  expect(f.err.join("")).toContain("roaming-config-unavailable");
  expect(f.err.join("")).not.toContain("peer-");
  expect(await f.invoke(["roam", "doctor", "box-1.invalid", "--json"])).toBe(1);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ reason: "roaming-config-unavailable", repairCommand: "spider roam doctor" });
});

it("hub v0 keeps the enrolled pair and PATH after switching bins", async () => {
  const f = await fixture(HUB, undefined, false), first = join(f.root, 'one'), second = join(f.root, 'two'); usePlatform('darwin');
  mkdirSync(first); mkdirSync(second); chmodSync(f.root, 0o700);
  for (const [bin, label] of [[first, 'first'], [second, 'second']]) {
    symlinkSync(process.execPath, join(bin, 'node'));
    const entry = join(bin, 'pi-entry.mjs'); writeFileSync(entry, `#!/usr/bin/env node\nconsole.log('${label}')\n`, { mode: 0o700 });
    symlinkSync(entry, join(bin, 'pi'));
  }
  const link = join(f.root, 'node-bin'), stableNode = join(link, 'node'), stablePi = join(link, 'pi');
  symlinkSync(first, link);
  const calls: string[] = [], ports = { plistDir: join(f.root, 'LaunchAgents'), serviceHome: f.root, async launchctl(args: readonly string[]) { calls.push(args[0]); } };
  const input = (bin: string) => ({ node: process.execPath, cli: process.execPath, globalRoot: f.root, pi: join(bin, 'pi'), mode: 'v0' as const,
    env: { HOME: f.root, PATH: [bin, '/fixture/tools', '/usr/bin', '/bin'].join(':') } });
  await launchd.installHubService(input(first), ports);
  const file = launchd.hubServiceFile(f.root, ports.plistDir, 'v0'), before = readFileSync(file, 'utf8');
  expect(before).toContain(`<string>${stableNode}</string>`); expect(before).toContain(`<string>${stablePi}</string>`);
  const servicePath = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(before)![1];
  expect(servicePath.split(':')[0]).toBe(dirname(stableNode));
  expect(servicePath.split(':')).toContain(first);
  symlinkSync(second, join(f.root, 'next')); renameSync(join(f.root, 'next'), link);
  expect(execFileSync('pi', [], { encoding: 'utf8', env: { PATH: servicePath } }).trim()).toBe('second');
  rmSync(first, { recursive: true });
  expect(execFileSync(stablePi, [], { encoding: 'utf8', env: { PATH: servicePath } }).trim()).toBe('second');
  const withoutSystem = servicePath.split(':').filter(entry => !['/usr/bin', '/bin', '/usr/sbin', '/sbin'].includes(entry)).join(':');
  expect(execFileSync(stablePi, [], { encoding: 'utf8', env: { PATH: withoutSystem } }).trim()).toBe('second');
  expect(execFileSync(stableNode, ['--version'], { encoding: 'utf8' }).trim()).toBe(process.version);
  await launchd.installHubService(input(second), ports);
  const after = readFileSync(file, 'utf8');
  expect(after).toContain(`<string>${stableNode}</string>`); expect(after).toContain(`<string>${stablePi}</string>`);
  expect(after).not.toContain(first); expect(after).not.toContain(join(second, 'pi-entry.mjs'));
});

it('hub v0 refuses a missing or mismatched enrolled Pi without replacing its plist', async () => {
  const f = await fixture(HUB, undefined, false), bin = join(f.root, 'bin'); usePlatform('darwin'); mkdirSync(bin); chmodSync(f.root, 0o700);
  symlinkSync(process.execPath, join(bin, 'node'));
  const entry = join(f.root, 'pi.mjs'); writeFileSync(entry, '#!/usr/bin/env node\n', { mode: 0o700 });
  symlinkSync(entry, join(bin, 'pi')); symlinkSync(bin, join(f.root, 'node-bin'));
  const calls: string[] = [], ports = { plistDir: join(f.root, 'LaunchAgents'), serviceHome: f.root, async launchctl(args: readonly string[]) { calls.push(args[0]); } };
  const input = { node: process.execPath, cli: process.execPath, globalRoot: f.root, pi: join(bin, 'pi'), mode: 'v0' as const, env: { HOME: f.root, PATH: bin } };
  await launchd.installHubService(input, ports);
  const file = launchd.hubServiceFile(f.root, ports.plistDir, 'v0'), before = readFileSync(file, 'utf8');
  calls.length = 0;
  await expect(launchd.installHubService({ ...input, pi: process.execPath }, ports)).rejects.toThrow();
  expect(calls).toEqual([]); expect(readFileSync(file, 'utf8')).toBe(before);
  unlinkSync(join(bin, 'pi'));
  await expect(launchd.installHubService(input, ports)).rejects.toThrow();
  expect(calls).toEqual([]); expect(readFileSync(file, 'utf8')).toBe(before);
  symlinkSync(entry, join(bin, 'pi'));
  unlinkSync(join(f.root, 'node-bin')); symlinkSync(join(f.root, 'missing-bin'), join(f.root, 'node-bin'));
  await expect(launchd.installHubService(input, ports)).rejects.toThrow(/node-bin/);
  expect(calls).toEqual([]); expect(readFileSync(file, 'utf8')).toBe(before);
});

it("remote doctor reports an unenrolled machine without inventing a peer failure", async () => {
  const f = await fixture(HUB, undefined, false);
  expect(await f.invoke(["roam", "doctor", "other.invalid"])).toBe(2);
  expect(f.err.join("")).toMatch(/remote doctor.*unavailable/i);
  expect(f.err.join("")).toContain("machine-not-enrolled");
  expect(f.err.join("")).not.toContain("peer-");
  expect(await f.invoke(["roam", "doctor", "other.invalid", "--json"])).toBe(2);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ reason: "machine-not-enrolled" });
});

it("doctor warns with missing store paths and prune removes only missing registrations once", async () => {
  const f = await fixture(HUB, undefined, false), db = openDb(join(f.root, "spider.db"));
  migrate(db, "global", { machineId: HUB, globalRoot: f.root });
  const gone = join(f.root, "gone", ".spider", "project.db"), common = join(f.root, "gone", ".git");
  mkdirSync(join(f.root, "gone", ".spider"), { recursive: true }); mkdirSync(join(common, "spider"), { recursive: true });
  mkdirSync(join(f.root, "missing-common", "spider"), { recursive: true });
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES ('gone',?,?,?,1,1)")
    .run(join(f.root, "gone"), gone, common);
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES ('live',?,?,?,1,1)").run(f.root, db.raw.name, join(f.root, "missing-common"));
  const planned = join(f.root, "planned"); mkdirSync(planned);
  db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','planned',?)").run(planned);
  const report = await localDiagnostics.runLocalDoctor({ root: f.root });
  const missing = report.diagnostics.filter(row => row.reason.startsWith("store-missing:"));
  expect(missing).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: "warning", reason: expect.stringContaining(gone), repairCommand: expect.stringContaining("Restore or mount") }),
    expect.objectContaining({ severity: "warning", reason: expect.stringContaining(join(common, "spider", "repo.db")) }),
    expect.objectContaining({ severity: "warning", reason: expect.stringContaining(join(planned, ".spider", "project.db")) }),
  ]));
  expect(report.diagnostics.filter(row => row.severity === "block" && /cannot inspect/i.test(row.reason))).toEqual([]);
  expect(await f.invoke(["roam", "stores", "prune", "--json"])).toBe(0);
  expect(db.prepare("SELECT project_key FROM projects ORDER BY project_key").all()).toEqual([{ project_key: "gone" }, { project_key: "live" }]);
  expect(JSON.parse(f.out.join("")).value).toMatchObject({ candidates: [expect.objectContaining({ path: gone }), expect.objectContaining({ key: "repository:live", path: join(f.root, "missing-common", "spider", "repo.db") })], removed: [] });
  f.out.length = 0;
  expect(await f.invoke(["roam", "stores", "prune", "--confirm", "--json"])).toBe(0);
  expect(db.prepare("SELECT project_key FROM projects ORDER BY project_key").all()).toEqual([{ project_key: "live" }]);
  expect(db.prepare("SELECT git_common_dir FROM projects WHERE project_key='live'").get()).toEqual({ git_common_dir: null });
  expect(db.prepare("SELECT path FROM roam_workspace_maps").all()).toEqual([{ path: planned }]);
  const audit = localEntries(db, "store-prune");
  expect(audit).toHaveLength(1);
  expect(await f.invoke(["roam", "stores", "prune", "--json"])).toBe(0);
  expect(localEntries(db, "store-prune")).toEqual(audit);
  db.close();
});

it.each(["missing", "corrupt", "transport", "process", "timeout", "invalid-doctor", "missing-hc", "spawn-error", "spawn_failed", "core-unavailable"] as const)("remote doctor distinguishes a %s store peer from an unreachable box", async mode => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.peers[0].alias = "box-1.invalid";
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const remote = join(f.root, "remote"); mkdirSync(join(remote, "roam"), { recursive: true });
  writeFileSync(join(remote, "roam", "config.json"), JSON.stringify({ ...config, machineId: BOX, role: "box", peers: [] }), { mode: 0o600 });
  const db = openDb(join(remote, "spider.db")); migrate(db, "global", { machineId: BOX, globalRoot: remote });
  const common = join(remote, "deleted", ".git");
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES ('gone',?,?,?,1,1)")
    .run(join(remote, "deleted"), join(remote, "deleted", ".spider", "project.db"), common);
  if (mode === "corrupt") { mkdirSync(join(common, "spider"), { recursive: true }); writeFileSync(join(common, "spider", "repo.db"), "not sqlite"); }
  db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','planned',?)").run(join(remote, "planned"));
  const ports = { config: { ...localRuntime.readLocalIdentity(f.root), machineId: BOX, role: "box" as const, peers: [], intercom: disabledIntercom() },
    root: join(remote, "roam", "staging"), journal: openJournal(join(remote, "roam", "journal.db")), openStore() { return { db }; } };
  vi.spyOn(productionHub, "loadHerdrConfig").mockReturnValue({ core: { binary: "/home/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createTransport").mockReturnValue({ async resolve(peer: unknown) {
    if (mode === "transport") throw new HerdrError("machine-not-found", "unreachable");
    if (["missing-hc", "spawn-error", "spawn_failed", "core-unavailable"].includes(mode)) throw new HerdrError(mode, "private stderr"); return peer;
  }, async exec(_peer: unknown, argv: string[]) {
    if (mode === "process") throw new HerdrError("cli-exit", "private stderr", { exitCode: 1 });
    if (mode === "timeout") throw new HerdrError("cli-timeout", "private stderr");
    if (argv[1] === "agent") return Buffer.from(JSON.stringify(await agent.handleAgentOperation(JSON.parse(argv[2]), ports as never)));
    if (mode === "invalid-doctor") return Buffer.from("{}");
    return Buffer.from(JSON.stringify({ version: 1, machineId: BOX, kind: "doctor", value: await localDiagnostics.runLocalDoctor({ root: remote }) }));
  } } as never);
  if (["transport", "process", "invalid-doctor"].includes(mode)) {
    expect(await f.invoke(["roam", "doctor", "box-1.invalid"])).toBe(1);
    const text = f.err.join("");
    const reason = mode === "transport" ? "box-unreachable:box-1.invalid" :
      `preflight-failed:box-1.invalid:${mode === "process" ? "peer-command-failed" : "peer-response-invalid"}`;
    expect(text).toMatch(/remote doctor.*unavailable/i);
    expect(text).toContain(reason);
    expect(text).not.toContain("private stderr");
  }
  await f.invoke(["roam", "doctor", "box-1.invalid", "--json"]);
  const doctor = f.out.join("");
  if (mode === "transport") expect(doctor).toContain("box-unreachable:box-1.invalid");
  else {
    expect(doctor).not.toContain("box-unreachable"); expect(doctor).not.toContain("spider roam forget");
    if (["missing-hc", "spawn-error", "spawn_failed", "core-unavailable"].includes(mode)) expect(doctor).toContain("preflight-failed:box-1.invalid:local-herdr-unavailable");
    if (mode === "process") expect(doctor).toContain("preflight-failed:box-1.invalid:peer-command-failed");
    if (mode === "timeout") expect(doctor).toContain("preflight-failed:box-1.invalid:peer-command-timeout");
    expect(doctor).not.toContain("private stderr");
    if (mode === "missing") expect(doctor).toContain("store-missing:repo:enoent:");
    if (mode === "corrupt") {
      expect(doctor).toContain("store-uninspectable:repo:sqlite-notadb:");
      const rows = JSON.parse(doctor).value.diagnostics.filter((row: { reason: string }) => row.reason.includes("cannot inspect the registered store"));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row: { reason: string }) => row.reason.includes(join(common, "spider", "repo.db")))).toBe(true);
    }
    if (mode === "invalid-doctor") expect(doctor).toContain("preflight-failed:box-1.invalid:peer-response-invalid");
  }
  db.close();
});

it.each([["--help"], ["roam", "--help"]])("help keeps current controls and omits retired controls: %j", async (...args) => {
  const f = await fixture(HUB, undefined, false);
  expect(await f.invoke(args)).toBe(0);
  const help = f.out.join("");
  for (const command of ["relocate", "set-home", "sync", "forget", "intercom cancel"]) expect(help).toContain(`spider roam ${command} `);
  expect(help).not.toMatch(/spider roam (?:recover|cancel|claim)\b/);
  for (const word of ["--json", "--yes --consent copilot-auth"]) expect(help).toContain(word);
  expect(help).toMatch(/shell access/i);
  expect(help).toMatch(/two copies can run/i);
  expect(help).toMatch(/records revocation.*does not change homes or restore files/i);
  expect(help).toMatch(/disabled.*not.*(hosting|enable)/i);
});

it.each([
  ["recover", "move-a"], ["cancel", "move-a"], ["claim", "session-a", "mac"],
].flatMap(args => [false, true].map(json => ({ command: args[0], args, json }))))(
"rejects retired $command without touching the old hub or stores (JSON: $json)", async ({ args, json }) => {
  const f = await fixture(HUB, undefined, false), socketPath = join(f.root, "roam", "hub.sock");
  let connections = 0;
  const decoy = createServer(socket => {
    connections++;
    socket.once("data", () => socket.end('{"code":0,"reason":"decoy-replied","value":null}\n'));
  });
  await new Promise<void>((ready, reject) => decoy.once("error", reject).listen(socketPath, ready));
  sockets.push({ close: () => new Promise<void>(done => decoy.close(() => done())) });
  chmodSync(socketPath, 0o600);
  const globalFile = join(f.root, "spider.db"), journalFile = join(f.root, "roam", "journal.db");
  const db = openDb(globalFile);
  try { migrate(db, "global", { machineId: HUB, globalRoot: f.root }); } finally { db.close(); }
  const journal = openJournal(journalFile);
  journal.begin({ id: "move-a", machineId: HUB, expectedEpoch: 1, kind: "move", args: { sessionId: "session-a" } });
  const storeFiles = [globalFile, journalFile].flatMap(file => [file, `${file}-wal`, `${file}-shm`]);
  const snapshot = () => storeFiles.map(file => existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null);
  const before = snapshot(), code = await f.invoke(["roam", ...args, ...(json ? ["--json"] : [])]);
  expect.soft(code).toBe(2);
  if (json) expect.soft(JSON.parse(f.out.join(""))).toMatchObject({ code: 2, reason: "invalid-arguments" });
  else {
    expect.soft(f.err.join("")).toMatch(/invalid arguments/i);
    expect.soft(f.out).toEqual([]);
  }
  expect.soft(connections).toBe(0);
  expect(snapshot()).toEqual(before);
});

async function sessionActionFixture() {
  const f = await fixture(), db = openDb(join(f.root, "spider.db"));
  migrate(db, "global", { machineId: HUB, globalRoot: f.root });
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('s-1',?,3,NULL,1,'running',NULL)").run(BOX);
  return { ...f, db };
}

it.each(["stop", "start"] as const)("%s sends a v0 operation pinned to the current home", async action => {
  const f = await sessionActionFixture(), requests: unknown[] = [];
  const unexpected = async () => { throw new Error("unexpected"); };
  const execute = async (request: any) => { requests.push(request); return { sessionId: request.sessionId, machineId: BOX,
    homeEpoch: action === "stop" ? 4 : 3, homeState: action === "stop" ? "stopped" : "running", status: action === "stop" ? "stopped" : "running",
    observedAt: 1, outcome: "complete", reason: null, operationId: request.operationId } as any; };
  sockets.push(await serveV0Control(f.root, { sync: unexpected, relocate: unexpected, setHome: unexpected, stop: execute, start: execute, sessionStatus: unexpected }));
  try {
    expect(await f.invoke(["roam", action, "s-1"])).toBe(0);
    expect(requests).toEqual([expect.objectContaining({ sessionId: "s-1", machineId: BOX, homeEpoch: 3, ...(action === "stop" ? { mode: "graceful" } : {}) })]);
  } finally { f.db.close(); }
});

it("disabled hub refuses Stop and Start and rejects Resume", async () => {
  const f = await fixture(), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.enabled = false; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  expect(await f.invoke(["roam", "stop", "session-a"])).toBe(1);
  expect(await f.invoke(["roam", "start", "session-a"])).toBe(1);
  expect(await f.invoke(["roam", "resume", "session-a"])).toBe(2);
});

it("stop JSON returns the v0 refusal and its actual home and epoch", async () => {
  const f = await sessionActionFixture(), unexpected = async () => { throw new Error("unexpected"); };
  sockets.push(await serveV0Control(f.root, { sync: unexpected, relocate: unexpected, setHome: unexpected, start: unexpected, sessionStatus: unexpected,
    stop: async request => ({ sessionId: request.sessionId, operationId: request.operationId, machineId: BOX, homeEpoch: 5, homeState: "running", status: null, observedAt: null, outcome: "refused", reason: "home-mismatch" }) }));
  try {
    expect(await f.invoke(["roam", "stop", "s-1", "--json"])).toBe(1);
    expect(JSON.parse(f.out.join(""))).toMatchObject({ code: 1, reason: "home-mismatch", machineId: BOX, homeEpoch: 5 });
  } finally { f.db.close(); }
});

it.each(["0", false, null])("rejects malformed v0 outcome %s as unknown after submission", async outcome => {
  const f = await sessionActionFixture(), file = join(f.root, "roam", "relocate.sock");
  const server = createServer(socket => socket.once("data", bytes => {
    const request = JSON.parse(String(bytes)).request;
    socket.end(`${JSON.stringify({ version: 1, kind: "stop", result: { sessionId: "s-1", operationId: request.operationId, machineId: BOX, homeEpoch: 4, homeState: "stopped", status: "stopped", observedAt: 1, outcome, reason: null } })}\n`);
  }));
  await new Promise<void>(done => server.listen(file, done)); chmodSync(file, 0o600);
  try {
    expect(await f.invoke(["roam", "stop", "s-1"])).toBe(3);
    expect(f.err.join("")).toMatch(/unknown.*status/i);
  } finally { await new Promise<void>(done => server.close(() => done())); f.db.close(); }
});

it("prints and serializes the exact validated blockers and explanation from a real move refusal", async () => {
  const refusal = { code: 1, reason: "move-preflight-blocked", operationId: "move-a", home: null, epoch: null, repairCommand: null, value: null,
    refusal: { code: "move-preflight-blocked", blockers: ["outbound-ask:a8f3", "receipt:abc"], message: "Unsettled work blocks this move." } };
  const f = await fixture(HUB, refusal as HubControlReply);
  const reply = await requestHubControl(join(f.root, "roam", "hub.sock"), { op: "move", session: "session-a", machine: "box-1.invalid" });
  const formatted = safeControlOutcome({ ...reply, operationId: reply.operationId ?? "", home: reply.home ?? null,
    epoch: reply.epoch ?? null, repairCommand: reply.repairCommand ?? null });
  expect(formatted).toMatchObject({ code: 1, reason: refusal.reason, operationId: "move-a", refusal: refusal.refusal });
  expect(controlText(formatted)).toContain("Unsettled work blocks this move.");
  expect(controlText(formatted)).toContain("outbound-ask:a8f3");
  expect(controlText(formatted)).toContain("receipt:abc");
});

it("retains safe worktree adjustments and redacted key names without leaking arbitrary warning text", async () => {
  const reply: HubControlReply = { code: 0, reason: "moved", operationId: "move-a", home: null, epoch: null, repairCommand: null,
    value: { terminal: "terminal-a", intercomAddress: "session-a@box.invalid", warnings: ["tool-auth-unverified", "user.name", "http.<redacted>.extraheader",
      "sparse-cone-defaulted-to-false", "SECRET SENTINEL", "raw:conversation-body"] } };
  const f = await fixture(HUB, reply);
  const wire = await requestHubControl(join(f.root, "roam", "hub.sock"), { op: "move", session: "session-a", machine: "box-1.invalid" });
  const result = safeControlOutcome({ ...wire, operationId: wire.operationId ?? "", home: wire.home ?? null,
    epoch: wire.epoch ?? null, repairCommand: wire.repairCommand ?? null });
  expect(result.code).toBe(0);
  expect((result.value as { warnings: unknown }).warnings).toEqual(["tool-auth-unverified", "user.name", "http.<redacted>.extraheader", "sparse-cone-defaulted-to-false"]);
  expect(JSON.stringify(result)).not.toContain("SECRET SENTINEL"); expect(JSON.stringify(result)).not.toContain("raw:conversation-body");
});

it("private hosting observation invokes the producer with the explicit root", async () => {
  const f = await fixture();
  const producer = vi.spyOn(hosting, "observeLocalHosting").mockResolvedValue({ readiness: [], suspensions: [{ sessionId: "s-1", epoch: 2 }] });
  expect(await f.invoke(["roam", "observe", "hosting"])).toBe(0);
  expect(producer).toHaveBeenCalledWith(f.root);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ version: 1, machineId: HUB, kind: "hosting", value: { suspensions: [{ sessionId: "s-1", epoch: 2 }] } });
});

it.each([1, 2])("keeps early launch warnings compatible with an older hosting observer: count %s", async count => {
  const f = await fixture(HUB, undefined, false);
  const early = { sessionId: "s-1", code: "supervisor-hosting-error" as const, check: "launch" as const, since: 1, count,
    causeCode: "participant-exited-before-readiness", exitCode: 23 };
  const persistent = { sessionId: "s-2", code: "supervisor-hosting-error" as const, check: "inspection" as const, since: 2, count: 3 };
  const readiness = { origin: "hub-operation" as const, opId: "op-1", sessionId: "s-2", epoch: 1,
    file: "/home/fixture/session.jsonl", cwd: "/home/fixture/work", core: "core-1", terminal: "terminal-1" };
  vi.spyOn(hosting, "observeLocalHosting").mockResolvedValue({ readiness: [readiness], suspensions: [], warnings: [early, persistent] });
  expect(await f.invoke(["roam", "observe", "hosting"])).toBe(0);
  const value = JSON.parse(f.out.join("")).value;
  expect(value.readiness).toEqual([readiness]);
  expect(value.warnings).toEqual([persistent]);
  expect(value.earlyWarnings).toEqual([early]);
});

it("a current hub reads early warnings without accepting private or malformed peer fields", async () => {
  const f = await fixture(HUB, undefined, false), config = localRuntime.readLocalIdentity(f.root), peer = config.peers[0];
  const early = { sessionId: "s-1", code: "supervisor-hosting-error", check: "launch", since: 1, count: 1,
    causeCode: "participant-exited-before-readiness", exitCode: 23 };
  const persistent = { sessionId: "s-2", code: "supervisor-hosting-error", check: "inspection", since: 2, count: 3 };
  const readiness = { origin: "hub-operation", opId: "op-1", sessionId: "s-2", epoch: 1,
    file: "/home/fixture/session.jsonl", cwd: "/home/fixture/work", core: "core-1", terminal: "terminal-1" };
  let value: unknown = { readiness: [readiness], suspensions: [], warnings: [persistent],
    earlyWarnings: [{ ...early, message: "private detail" }] };
  const transport = { async resolve() { return peer; }, async exec() {
    return Buffer.from(JSON.stringify({ version: 1, machineId: peer.machineId, kind: "hosting", value }));
  } } as never;
  const observed = await remoteObservations.remoteHosting(transport, peer, config);
  expect(observed).toEqual({ readiness: [{ ...readiness, terminal: `${peer.alias}/terminal-1` }], suspensions: [], warnings: [persistent, early] });
  expect(JSON.stringify(observed)).not.toContain("private detail");
  value = { readiness: [readiness], suspensions: [], earlyWarnings: [early] };
  expect((await remoteObservations.remoteHosting(transport, peer, config)).warnings).toEqual([early]);
  value = { readiness: [readiness], suspensions: [], warnings: [persistent] };
  expect((await remoteObservations.remoteHosting(transport, peer, config)).warnings).toEqual([persistent]);
  value = { readiness: [readiness], suspensions: [] };
  expect((await remoteObservations.remoteHosting(transport, peer, config)).warnings).toBeUndefined();
  for (const invalid of [
    [{ ...early, causeCode: "private detail" }], [{ ...early, exitCode: 256 }], [{ ...early, count: 3 }],
    [{ ...early, sessionId: "s-2" }], "invalid",
  ]) {
    value = { readiness: [readiness], suspensions: [], warnings: [persistent], earlyWarnings: invalid };
    await expect(remoteObservations.remoteHosting(transport, peer, config)).rejects.toThrow();
  }
});

it.each([
  ["agent", ["roam", "agent", "{}"]],
  ["artifact receiver", ["roam", "artifact", "receive", "{}"]],
])("the private %s never writes an outcome when cleanup fails", async (_kind, argv) => {
  const f = await fixture();
  vi.spyOn(localRuntime, "openLocalRuntime").mockReturnValue({
    agent: {}, config: { role: "box", hubMachineId: HUB, limits: {} }, close() { throw new Error("cleanup failed"); },
  } as never);
  vi.spyOn(agent, "handleAgentOperation").mockResolvedValue({ code: 0, reason: "complete" } as never);
  vi.spyOn(agent, "dispatchArtifactCommand").mockResolvedValue(Buffer.from('{"code":0}'));
  expect(await f.invoke(argv)).toBe(1);
  expect(f.out).toEqual([]);
  expect(f.err.join("")).toContain("Local roaming agent is unavailable");
});

it("sync JSON retains the real per-peer typed outcomes and receipts", async () => {
  const receipt = { batchId: "batch-a", stream: "stream-a", through: 7, sha256: "a".repeat(64), applyMs: 42 };
  const rows: SyncRow[] = [
    { code: 0, reason: "pushed", operationId: "push-a", home: null, epoch: null, repairCommand: null, value: receipt },
    { code: 1, reason: "Peer store is quarantined", operationId: "pull-a", home: null, epoch: null, repairCommand: null, value: null },
  ];
  const f = await syncFixture(1, rows);
  expect(await f.invoke(["roam", "sync", "--json"])).toBe(1);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ reason: "Synchronization needs attention", value: { outcomes: rows } });
});

it("the private legacy forget reply retains its recovered homes and presentation status", async () => {
  const home = { sessionId: "s-1", machineId: HUB, epoch: 4, moveId: null, updatedAt: 123 };
  const f = await fixture(HUB, { code: 0, reason: "destroyed-machine-recovered", operationId: "forget-a", home: null, epoch: null, repairCommand: null,
    value: { presentation: "pending", homes: [home] } });
  const reply = await requestHubControl(join(f.root, "roam", "hub.sock"), { op: "forget", machine: BOX, confirmation: `destroyed ${BOX}` });
  expect(safeControlOutcome({ ...reply, operationId: reply.operationId ?? "", home: reply.home ?? null, epoch: reply.epoch ?? null,
    repairCommand: reply.repairCommand ?? null })).toMatchObject({ code: 0, reason: "destroyed-machine-recovered", operationId: "forget-a", value: { presentation: "pending", homes: [home] } });
});

it("sync prints the bounded agent cause without exposing an unrecognized code", async () => {
  const f = await syncFixture(1, [
    { code: 1, reason: "agent-operation-failed", operationId: "op-a", causeCode: "ENOENT" },
    { code: 1, reason: "agent-operation-failed", operationId: "op-b", causeCode: "private-secret" },
  ]);
  expect(await f.invoke(["roam", "sync"])).toBe(1);
  expect(f.err.join("")).toContain("ENOENT");
  expect(f.err.join("")).not.toContain("private-secret");
  f.out.length = 0;
  expect(await f.invoke(["roam", "sync", "--json"])).toBe(1);
  const rows = JSON.parse(f.out.join("")).value.outcomes;
  expect(rows[0].causeCode).toBe("ENOENT");
  expect(rows[1]).not.toHaveProperty("causeCode");
});

it("sync shows the failed operation kind and answered refusal without untrusted identifiers", async () => {
  const f = await syncFixture(1, [
    { code: 1, reason: "agent-operation-failed", operationId: "op-a", operationKind: "stores", causeCode: "ENOENT" },
    { code: 1, reason: "roaming-disabled", operationId: "op-b", operationKind: "mirror-export" },
    { code: 1, reason: "agent-operation-failed", operationId: "op-c", operationKind: "private-secret", causeCode: "private-secret" },
  ]);
  expect(await f.invoke(["roam", "sync"])).toBe(1);
  expect(f.err.join("")).toContain("stores: agent-operation-failed [ENOENT]");
  expect(f.err.join("")).toContain("mirror-export: roaming-disabled");
  expect(f.err.join("")).not.toContain("private-secret");
  f.out.length = 0;
  expect(await f.invoke(["roam", "sync", "--json"])).toBe(1);
  const rows = JSON.parse(f.out.join("")).value.outcomes;
  expect(rows[0]).toMatchObject({ operationId: "op-a", operationKind: "stores", causeCode: "ENOENT" });
  expect(rows[1]).toMatchObject({ operationId: "op-b", operationKind: "mirror-export", reason: "roaming-disabled" });
  expect(rows[2]).not.toHaveProperty("operationKind");
  expect(JSON.stringify(rows)).not.toContain("private-secret");
});

it("sync prints a named peer process failure from the hub outcome", async () => {
  const f = await syncFixture(1, [{ code: 1, reason: "Peer command failed (spawn_failed)" }]);
  expect(await f.invoke(["roam", "sync", "--", "-box-1.invalid"])).toBe(1);
  expect(f.err.join("")).toContain("spawn_failed");
});

it("remote doctor reports a failed peer process rather than a generic unavailable message", async () => {
  const f = await fixture(), hc = await createClientFixture();
  try {
    for (const key of ["HC_SESSION", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SOCKET", "HERDR_FAKE_ROOT"] as const)
      vi.stubEnv(key, hc.localEnv[key]!);
    vi.spyOn(productionHub, "loadHerdrConfig").mockReturnValue({ core: { binary: hc.hcBinary } } as never);
    const alias = "-box-1.invalid";
    await hc.configure({ machines: [{ id: "remote-core", name: alias, host: "box-1.invalid", target: "box-1.invalid", via: false }],
      roamFixture: { execReplyBase64: Buffer.from('{"version":1}').toString("base64"), execExitCode: 1 } });
    await hc.writeRoamFile(alias, "/fixture/global/roam/machine.json", Buffer.from(JSON.stringify({ machineId: BOX })));
    expect(await f.invoke(["roam", "doctor", "--", alias])).toBe(1);
    expect(f.err.join("")).toContain("Peer command failed (exit 1)");
  } finally { await hc.close(); }
});

it("production hub composes intercom independently from replication peers", async () => {
  const f = await fixture(), agentDir = join(f.root, "agent"); mkdirSync(agentDir, { mode: 0o700 });
  const config = localRuntime.readLocalIdentity(f.root), other = { ...config.peers[0], machineId: "00000000-0000-4000-8000-000000000003", alias: "other.invalid" };
  config.intercom = { enabled: true, mode: "peers", machineAlias: "hub.invalid", protocolFeature: "federation-v1",
    routes: [{ kind: "direct", peer: other, edgeEpoch: "edge-1" }], limits: { queueMessages: 500, queueBytes: 5242880 } };
  const order: string[] = [], bridge = { async start() { order.push("bridge-start"); }, async stop() { order.push("bridge-stop"); },
    diagnostics() { return []; }, move: movePort, readiness() { return { state: "ready" as const, reason: null }; } };
  const factory = vi.spyOn(intercomRuntime, "createMachineIntercom").mockReturnValue(bridge);
  vi.spyOn(localRuntime, "openLocalCore").mockReturnValue({ root: f.root, config, db: {}, close() { order.push("core-close"); } } as never);
  mkdirSync(join(f.root, "herdr"), { mode: 0o700 });
  writeFileSync(join(f.root, "herdr", "config.json"), JSON.stringify({ mode: "full", agentDirectory: agentDir, globalRoot: f.root,
    core: { binary: "/fixture/hc", config: "/fixture/core" }, app: { binary: "/fixture/app", home: "/fixture/home" }, shellRc: "/fixture/rc", spaces: [], machines: [] }), { mode: 0o600 });
  vi.spyOn(localDiagnostics, "createLocalDiagnosticPorts").mockReturnValue({ async probeProcess() { return { kind: "live", startIdentity: "fixture-process" }; } } as never);
  const legacyLaunch = vi.fn();
  vi.spyOn(hcModule, "createHcClient").mockReturnValue({ run: legacyLaunch, async dispose() {} } as never);
  const app = vi.spyOn(appModule, "createAppClient").mockReturnValue({} as never);
  const transport = vi.spyOn(transportModule, "createTransport").mockReturnValue({} as never);
  const hub = vi.spyOn(hubRuntime, "runStandaloneHub").mockImplementation(async ports => {
    await ports.intercom?.start();
    return { async stop() { await ports.intercom?.stop(); }, agentPorts: {} as never };
  });
  vi.stubEnv("HC_SOCKET", "/home/fixture/private-core.sock");
  const startupLog = vi.spyOn(console, "error").mockImplementation(() => {});
  const service = await productionHub.startProductionHub(f.root);
  try {
    expect(startupLog).toHaveBeenCalledWith("hub-core-selection: socket=explicit");
    expect(JSON.stringify(startupLog.mock.calls)).not.toContain("/home/fixture/private-core.sock");
    expect(factory).toHaveBeenCalledOnce();
    expect(factory.mock.calls[0][0]).toMatchObject({ root: f.root, agentDir, config: { machineId: HUB } });
    const roamingEnabled = factory.mock.calls[0][0].roamingEnabled;
    expect(roamingEnabled).toBeTypeOf("function");
    expect(roamingEnabled?.()).toBe(true);
    const configFile = join(f.root, "roam/config.json"), raw = JSON.parse(readFileSync(configFile, "utf8"));
    writeFileSync(configFile, JSON.stringify({ ...raw, enabled: false }), { mode: 0o600 });
    expect(roamingEnabled?.()).toBe(false);
    expect(transport.mock.calls.map(([input]) => input.enrolled.map(peer => peer.machineId))).toEqual([[BOX], [other.machineId]]);
    expect(hub.mock.calls[0][0].intercom).toMatchObject({ move: bridge.move });
    expect(hub.mock.calls[0][0].intercom?.readiness?.()).toEqual(bridge.readiness?.());
    expect(app).not.toHaveBeenCalled();
    expect(legacyLaunch).not.toHaveBeenCalled();
    expect(hub.mock.calls[0][0].placement).toBeUndefined();
    expect(order).toEqual(["bridge-start"]);
  } finally { await service.stop(); }
  expect(order).toEqual(["bridge-start", "bridge-stop", "core-close"]);
});

it("the Mac hub refuses core-only mode before starting placement", async () => {
  const f = await fixture(), close = vi.fn(), app = vi.spyOn(appModule, "createAppClient");
  const hc = vi.spyOn(hcModule, "createHcClient").mockImplementation(() => { throw new Error("core started before mode check"); });
  mkdirSync(join(f.root, "herdr"), { recursive: true });
  writeFileSync(join(f.root, "herdr", "config.json"), JSON.stringify({ mode: "core-only", core: { binary: "/fixture/hc", config: "/fixture/core" }, agentDirectory: "/fixture/agent", globalRoot: f.root, shellRc: "/fixture/rc", machines: [] }));
  vi.spyOn(localRuntime, "openLocalCore").mockReturnValue({ config: { enabled: true, role: "hub" }, close } as never);
  await expect(productionHub.startProductionHub(f.root)).rejects.toThrow("This view is available on the Mac.");
  expect(app.mock.calls.length).toBe(0);
  expect(hc.mock.calls.length).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it.each(["--", "--machine"])("sync accepts a leading-dash alias with %s and prints success", async flag => {
  const f = await syncFixture();
  expect(await f.invoke(["roam", "sync", flag, "-box-1.invalid"])).toBe(0);
  expect(f.sync).toHaveBeenCalledExactlyOnceWith({ machineId: BOX });
  expect(f.out).toEqual(["Synchronization complete\n"]);
  expect(f.err).toEqual([]);
});

it.each([
  ["disabled Mac", "roaming-disabled"], ["box caller", "mac-hub-required"],
  ["invalid config", "roaming-config-unavailable"], ["identity mismatch", "roaming-config-unavailable"],
] as const)("sync refuses a %s before socket dispatch", async (scenario, reason) => {
  const f = await syncFixture(0, [], ["box caller", "identity mismatch"].includes(scenario) ? BOX : HUB);
  const config = JSON.parse(readFileSync(f.configPath, "utf8"));
  if (scenario === "disabled Mac") config.enabled = false;
  if (scenario === "box caller") Object.assign(config, { role: "box", machineId: BOX, peers: [] });
  writeFileSync(f.configPath, scenario === "invalid config" ? "not JSON" : JSON.stringify(config));
  expect(await f.invoke(["roam", "sync", "--json"])).toBe(1);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ code: 1, reason });
  expect(f.sync).not.toHaveBeenCalled();
});

it("unknown or ambiguous machines and malformed options cannot dispatch a sync", async () => {
  const f = await syncFixture();
  const config = JSON.parse(readFileSync(f.configPath, "utf8"));
  // Enrolled aliases and IDs are unique separately, but an alias can match a different peer's UUID.
  config.peers.push({ ...config.peers[0], machineId: "00000000-0000-4000-8000-000000000003", alias: BOX });
  writeFileSync(f.configPath, JSON.stringify(config));
  for (const selector of ["missing.invalid", BOX, "mac", HUB]) {
    f.out.length = 0;
    expect(await f.invoke(["roam", "sync", "--machine", selector, "--json"])).toBe(2);
    expect(JSON.parse(f.out.join(""))).toMatchObject({ code: 2, reason: "machine-not-enrolled" });
  }
  expect(await f.invoke(["roam", "sync", "--machine"])).toBe(2);
  expect(await f.invoke(["roam", "sync", "--bogus"])).toBe(2);
  expect(await f.invoke(["roam", "sync", "--", "-box-1.invalid", "extra"])).toBe(2);
  expect(f.sync).not.toHaveBeenCalled();
});

it("sync refuses when only the old hub socket exists without connecting or starting a service", async () => {
  const f = await fixture(HUB, undefined, false);
  const contacted = vi.fn();
  const decoy = createServer(socket => {
    contacted(); socket.on("error", () => {});
    socket.once("data", () => socket.end('{"code":0,"reason":"Synchronization complete","value":{"outcomes":[]}}\n'));
  });
  const oldSocket = join(f.root, "roam", "hub.sock");
  await new Promise<void>((ready, reject) => { decoy.once("error", reject); decoy.listen(oldSocket, ready); });
  chmodSync(oldSocket, 0o600);
  sockets.push({ close: () => new Promise<void>(done => decoy.close(() => done())) });
  const unexpected = async () => { throw new Error("The CLI must not start a service"); };
  const startV0 = vi.spyOn(v0Runtime, "startV0Hub").mockImplementation(unexpected);
  const startOld = vi.spyOn(productionHub, "startProductionHub").mockImplementation(unexpected);
  expect(await f.invoke(["roam", "sync", "--json"])).toBe(1);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ code: 1, reason: "hub-unavailable" });
  expect(contacted).not.toHaveBeenCalled();
  expect(startV0).not.toHaveBeenCalled(); expect(startOld).not.toHaveBeenCalled();
  expect(existsSync(join(f.root, "roam", "relocate.sock"))).toBe(false);
});

it("disabled local doctor prints status without the upgrade verdict or move bindings", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.enabled = false; config.peers = [];
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const global = openDb(join(f.root, "spider.db")); migrate(global, "global", { machineId: HUB, globalRoot: f.root }); global.close();
  const doctor = vi.spyOn(localDiagnostics, "runLocalDoctor");
  expect(await f.invoke(["roam", "doctor"])).toBe(0);
  expect(f.out.join("")).toBe("Roaming is disabled.\n");
  expect(f.err).toEqual([]);
  expect(doctor).not.toHaveBeenCalled();
});

it("doctor reports an unconfigured root even with unreadable old evidence", async () => {
  const f = await fixture(HUB, undefined, false);
  unlinkSync(join(f.root, "roam", "config.json")); unlinkSync(join(f.root, "roam", "machine.json"));
  const journal = join(f.root, "roam", "journal.db");
  writeFileSync(journal, "invalid journal", { mode: 0o600 });
  expect(await f.invoke(["roam", "doctor"])).toBe(0);
  expect(f.out.join("")).toBe("Roaming is disabled.\n");
  f.out.length = 0;
  expect(await f.invoke(["roam", "doctor", "--json"])).toBe(0);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ reason: "roaming-disabled", value: { enabled: false, diagnostics: [] } });
  expect(readFileSync(journal, "utf8")).toBe("invalid journal");
});

it("disabled local doctor adds only real peer flag mismatches", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.enabled = false; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const global = openDb(join(f.root, "spider.db")); migrate(global, "global", { machineId: HUB, globalRoot: f.root }); global.close();
  vi.spyOn(productionHub, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createTransport").mockReturnValue({} as never);
  vi.spyOn(remoteObservations, "remoteDoctor").mockResolvedValue({ enabled: true, diagnostics: [], consumers: [] });
  expect(await f.invoke(["roam", "doctor"])).toBe(0);
  expect(f.out.join("").trim().split("\n")).toEqual(["Roaming is disabled.", `peer-enabled-mismatch:${BOX}`]);
  expect(f.out.join("")).not.toContain("adapter-unbound");
});

it.each([false, true])("remote doctor omits the retired verdict from an older peer; peer enabled=%s", async enabled => {
  const f = await fixture(HUB, undefined, false);
  const unit = { severity: "info", reason: "Recorded core unit fixture (diagnostic only).", repairCommand: null };
  vi.spyOn(productionHub, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createTransport").mockReturnValue({ async resolve(peer: unknown) { return peer; },
    async exec(_peer: unknown, argv: readonly string[]) {
      expect(argv).toEqual(["roam", "observe", "doctor"]);
      return Buffer.from(JSON.stringify({ version: 1, machineId: BOX, kind: "doctor", value: { enabled, consumers: [], diagnostics: [
        { severity: "block", reason: "legacy-upgrade-unverified: Old evidence is unreadable.", repairCommand: null }, unit,
      ] } }));
    },
  } as never);
  expect(await f.invoke(["roam", "doctor", BOX, "--json"])).toBe(0);
  const report = JSON.parse(f.out.join(""));
  expect(report).toMatchObject({ reason: enabled ? "doctor-complete" : "roaming-disabled", value: { enabled, diagnostics: [
    unit, ...(enabled ? [] : [{ severity: "warning", reason: `peer-enabled-mismatch:${BOX}`, repairCommand: "spider roam enable" }]),
  ] } });
});

it("enabled doctor summarizes an absent move-binding inventory once", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.peers = [];
  config.intercom = { enabled: true, mode: "hub-only", machineAlias: "hub.invalid", protocolFeature: "federation-v1", routes: [] };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  expect(localRuntime.readLocalIdentity(f.root).intercom.enabled).toBe(true);
  vi.spyOn(localDiagnostics, "runLocalDoctor").mockResolvedValue({ enabled: true, diagnostics: [], consumers: [] });
  const code = await f.invoke(["roam", "doctor"]);
  expect(code, `stdout: ${f.out.join("")} stderr: ${f.err.join("")}`).toBe(0);
  expect(f.out.join("")).toContain("move-binding-inventory-unavailable");
  expect(f.out.join("")).not.toContain("adapter-unbound:");
});

it.each([
  ["healthy direct routes", null],
  ["pending move", /^move-pending: Move old-move /],
  ["newer global schema", /^global: core schema 16 /],
] as const)("enabled v0 doctor omits the upgrade verdict: %s", async (scenario, block) => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.peers = []; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  writeFileSync(join(f.root, "roam/intercom-v0.json"), JSON.stringify({ version: 1, sendTo: [], acceptFrom: [] }), { mode: 0o600 });
  const global = openDb(join(f.root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: f.root });
    if (scenario === "newer global schema") global.pragma("user_version = 16");
  } finally { global.close(); }
  if (scenario === "pending move") openJournal(join(f.root, "roam/journal.db")).begin({ id: "old-move", kind: "move", machineId: HUB, expectedEpoch: 1, args: {} });
  // Use real inventory and DB reads, not system-wide launchctl or sqlite CLI probes.
  vi.spyOn(hubService, "inspectHubService").mockResolvedValue({ running: true, socketAvailable: true, lastExitCode: null });
  vi.spyOn(diagnostics, "doctorLocal").mockResolvedValue([]);
  expect(await f.invoke(["roam", "doctor", "--json"])).toBe(block ? 1 : 0);
  const report = JSON.parse(f.out.join(""));
  expect(report).toMatchObject({ reason: block ? "doctor-blocked" : "doctor-complete", value: { enabled: true } });
  expect(report.value.diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
  if (block) expect(report.value.diagnostics).toContainEqual(expect.objectContaining({ severity: "block", reason: expect.stringMatching(block) }));
});

it("doctor JSON returns its real report rows instead of scraping selected stdout lines", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.peers = [];
  config.intercom = { enabled: true, mode: "hub-only", machineAlias: "hub.invalid", protocolFeature: "federation-v1", routes: [] };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const diagnostic = { reason: "pi-auth-missing: Pi sign-in is unverified.", severity: "block" as const, repairCommand: null };
  vi.spyOn(localDiagnostics, "runLocalDoctor").mockResolvedValue({ enabled: true, diagnostics: [diagnostic], consumers: [] });
  expect(await f.invoke(["roam", "doctor", "--json"])).toBe(1);
  expect(JSON.parse(f.out.join(""))).toMatchObject({ code: 1, value: { enabled: true, diagnostics: [diagnostic,
    { reason: "move-binding-inventory-unavailable", severity: "warning", repairCommand: "spider roam doctor" }] } });
});

it.each([["roam", "forget", "box-1.invalid"], ["roam", "forget", "box-1.invalid", "--confirm", "destroyed wrong"]])
("forget warns before rejecting missing or wrong confirmation: %j", async (...args) => {
  const f = await fixture(HUB, undefined, true), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.peers[0].alias = "box-1.invalid"; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  expect(await f.invoke(args)).toBe(2);
  expect(f.err.join("")).toMatch(/two copies can run/i);
  expect(f.err.join("")).toMatch(/records revocation.*does not change homes or restore files/i);
  expect(f.err.join("")).not.toMatch(/last copied transcript/i);
  expect(f.calls).toEqual([]);
});

it("forgets a box selected by alias when the confirmation names its UUID", async () => {
  const f = await fixture(), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.peers[0].alias = "box-1.invalid"; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  expect(await f.invoke(["roam", "forget", "box-1.invalid", "--confirm", `destroyed ${BOX}`])).toBe(0);
  expect(f.out.join("")).toMatch(/recorded revocation.*did not change.*homes or restore files/i);
  expect(f.calls).toEqual([]);
  const journal = openDb(join(f.root, "roam", "journal.db"), { fileMustExist: true });
  try { expect(isRevoked(journal, BOX)).toBe(true); } finally { journal.close(); }
});

it("disabled forget invokes only the confirmed typed port and returns its real pending presentation", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.enabled = false; config.peers[0].alias = "box-1.invalid"; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const home = { sessionId: "s-1", machineId: HUB, epoch: 4, moveId: null, updatedAt: 123 };
  const actual: import("../move-ports").AdapterMachineRecoveryOutcome = { ok: true, code: 0, operationId: "forget-a", reason: "destroyed-machine-recovered", presentation: "pending", value: [home],
    results: [{ sessionId: home.sessionId, code: 0, reason: "restored", home, presentation: "pending", repairCommand: null }] };
  const calls: Array<{ machine: string; confirmed: true }> = [];
  const runDisabledForget = async (input: { machine: string; confirmed: true }): Promise<typeof actual> => { calls.push(input); return actual; };
  expect(await main(["roam", "forget", "box-1.invalid", "--confirm", `destroyed ${BOX}`, "--json"],
    { out: text => f.out.push(text), err: text => f.err.push(text) }, { runDisabledForget })).toBe(0);
  expect(calls).toEqual([{ machine: BOX, confirmed: true }]);
  expect(JSON.parse(f.out.join(""))).toEqual(actual);
});

it("disabled forget prints the exact pending launch command instead of hiding it behind doctor", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.enabled = false; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const repairCommand = "cd '/fixture/workspace' && 'pi' --session '/fixture/session.jsonl'";
  const actual: import("../move-ports").AdapterMachineRecoveryOutcome = { ok: false, code: 3, operationId: "forget-a", reason: "recovery-launch-pending", value: null, recovered: [],
    results: [{ sessionId: "s-1", code: 3, reason: "recovery-launch-pending", home: null, presentation: null, repairCommand }] };
  expect(await main(["roam", "forget", BOX, "--confirm", `destroyed ${BOX}`], { out: text => f.out.push(text), err: text => f.err.push(text) }, { runDisabledForget: async () => actual })).toBe(3);
  expect(f.err.join("")).toContain(repairCommand);
  expect(f.calls).toEqual([]);
});

it.each(["hub-running", "not-disabled"] as const)("disabled forget returns the port's %s refusal unchanged", async reason => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.enabled = false; config.peers[0].alias = "box-1.invalid"; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const actual = { ok: false as const, reason }, runDisabledForget: import("../disabled-forget-contract").RunDisabledForget = async () => actual;
  expect(await main(["roam", "forget", "box-1.invalid", "--confirm", `destroyed ${BOX}`, "--json"],
    { out: text => f.out.push(text), err: text => f.err.push(text) }, { runDisabledForget })).toBe(1);
  expect(JSON.parse(f.out.join(""))).toEqual(actual);
});

it("doctor reports enabled flag drift and preserves both configurations", async () => {
  const f = await fixture(), config = localRuntime.readLocalIdentity(f.root), before = readFileSync(join(f.root, "roam/config.json"), "utf8");
  vi.spyOn(remoteObservations, "remoteDoctor").mockResolvedValue({ enabled: false, diagnostics: [], consumers: [] });
  expect(await peerEnabledDiagnostics(config, {} as never)).toEqual([{ reason: `peer-enabled-mismatch:${BOX}`, severity: "warning", repairCommand: "spider roam enable" }]);
  vi.mocked(remoteObservations.remoteDoctor).mockResolvedValue({ enabled: true, diagnostics: [], consumers: [] });
  expect(await peerEnabledDiagnostics({ ...config, enabled: false }, {} as never)).toEqual([{ reason: `peer-enabled-mismatch:${BOX}`, severity: "warning", repairCommand: "spider roam disable" }]);
  expect(readFileSync(join(f.root, "roam/config.json"), "utf8")).toBe(before);
});


it("remote doctor retains non-stopping hosting warnings when scheduling is disabled", async () => {
  const f = await fixture(HUB, undefined, false);
  vi.spyOn(productionHub, "loadHerdrConfig").mockReturnValue({ core: { binary: "/fixture/hc" } } as never);
  vi.spyOn(transportModule, "createTransport").mockReturnValue({} as never);
  vi.spyOn(remoteObservations, "remoteDoctor").mockResolvedValue({ enabled: false, consumers: [], diagnostics: [
    { code: "supervisor-hosting-error", severity: "warning", reason: "Session session-a: supervisor-hosting-error (restart); hosting checks will retry automatically.", repairCommand: null },
    { severity: "warning", reason: "disabled informational diagnostic", repairCommand: null },
    { severity: "block", reason: "disabled hosting prerequisite", repairCommand: null },
  ] });
  expect(await f.invoke(["roam", "doctor", "--", "-box-1.invalid"])).toBe(0);
  expect(f.out.join("")).toContain("supervisor-hosting-error (restart)");
  expect(f.out.join("")).not.toContain("disabled hosting prerequisite");
  expect(f.out.join("")).not.toContain("disabled informational diagnostic");
});

it("sync enables capture when an absent store returns", async () => {
  const net = network(), remote = net.remotes.get(BOX)!;
  const path = join(remote.global.root, "returning"), file = join(path, ".spider", "repo.db");
  remote.global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES ('returning',?)").run(path);
  writeLocal(remote.global.db, "mapping-redirect", "repo:returning", file);
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(net.root);
  try {
    const discovery = await agent.handleAgentOperation({ id: "before-enable", machineId: BOX, expectedEpoch: null, kind: "stores", args: {} }, remote.ports);
    expect(discovery).toMatchObject({ code: 0, value: { ungathered: [expect.objectContaining({ key: "repo:returning", code: "missing" })] } });
    mkdirSync(join(path, ".spider"), { recursive: true });
    const returned = openDb(file); migrate(returned, "repo", { machineId: BOX, globalRoot: remote.global.root });
    returned.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('returning-memory','insight','portable',1)").run();
    expect(returned.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
    returned.close();
    const sync = createSync({ config: net.config, globalDb: net.global.db, transport: net.transport, journal: net.journal, clock: net.clock, stores: net.stores });
    expect((await sync.sync()).every(row => row.code === 0)).toBe(true);
    const captured = openDb(file);
    try { expect(captured.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 1 }); } finally { captured.close(); }
    expect(net.stores.openStore("repo:returning").db.prepare("SELECT content FROM memory WHERE uuid='returning-memory'").get()).toEqual({ content: "portable" });
  } finally { net.close(); }
});

it("disabled doctor reports an ungathered corrupt store as a warning with its path", async () => {
  const f = await fixture(HUB, undefined, false), file = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.enabled = false; config.peers = []; writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const db = openDb(join(f.root, "spider.db")); migrate(db, "global", { machineId: HUB, globalRoot: f.root });
  const path = join(f.root, "broken"), store = join(path, ".spider", "project.db");
  mkdirSync(join(path, ".spider"), { recursive: true }); writeFileSync(store, "not sqlite");
  db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','broken',?)").run(path); db.close();
  expect(await f.invoke(["roam", "doctor", "--json"])).toBe(0);
  expect(JSON.parse(f.out.join("")).value.diagnostics).toContainEqual(expect.objectContaining({ severity: "warning", reason: expect.stringContaining(store) }));
  expect(JSON.parse(f.out.join("")).value.diagnostics.filter((row: { severity: string }) => row.severity === "block")).toEqual([]);
});
it("disabled doctor names a foreign-machine mapped worktree without machine IDs", async () => {
  const f = await fixture(HUB, undefined, false), configFile = join(f.root, "roam/config.json"), config = JSON.parse(readFileSync(configFile, "utf8"));
  config.enabled = false; config.peers = []; writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const db = openDb(join(f.root, "spider.db")); migrate(db, "global", { machineId: HUB, globalRoot: f.root });
  const path = join(f.root, "foreign"), file = join(path, ".spider", "project.db");
  mkdirSync(join(path, ".spider"), { recursive: true });
  const foreign = openDb(file); migrate(foreign, "worktree", { machineId: BOX, globalRoot: f.root }); foreign.close();
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('foreign',?,?,1,1)").run(path, file);
  db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','foreign',?)").run(path); db.close();
  expect(await f.invoke(["roam", "doctor", "--json"])).toBe(0);
  const diagnostics = JSON.parse(f.out.join("")).value.diagnostics as Array<{ reason: string; repairCommand: string }>;
  const rows = diagnostics.filter(row => row.reason.includes("store-machine-mismatch"));
  expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ severity: "warning", reason: expect.stringContaining(file),
    repairCommand: expect.stringContaining("belongs to another machine identity") })]));
  expect(JSON.stringify(rows)).not.toContain(HUB); expect(JSON.stringify(rows)).not.toContain(BOX);
});

it("prune reports a bounded failed path and check instead of discarding it", async () => {
  const f = await fixture(HUB, undefined, false), db = openDb(join(f.root, "spider.db"));
  migrate(db, "global", { machineId: HUB, globalRoot: f.root });
  const path = join(f.root, "denied"), file = join(path, "project.db"); mkdirSync(path);
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('denied',?,?,1,1)").run(path, file); db.close();
  chmodSync(path, 0);
  try {
    expect(await f.invoke(["roam", "stores", "prune", "--confirm"])).toBe(1);
    expect(f.out.join("") + f.err.join("")).toContain(file);
    expect(f.out.join("") + f.err.join("")).toContain("eacces");
    f.out.length = 0; f.err.length = 0;
    expect(await f.invoke(["roam", "stores", "prune", "--confirm", "--json"])).toBe(1);
    expect(JSON.parse(f.out.join("")).value).toEqual({ failure: { check: "eacces", path: file } });
  } finally { chmodSync(path, 0o700); }
});
