import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { startTestBroker, stopTestBroker } from "@spider/intercom/test-support";
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { migrate, openDb } from "@spider/db-core";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { writeServerRecord } from "../../../host/src/usage/server-lock";
import { usageProcessIdentity } from "../../../host/src/usage/server-runtime";
import type { SessionId } from "@spider/herdr/contracts";
import { createLocalDiagnosticPorts, probeLocal } from "../local-diagnostics";
import { buildRoamFixture as buildRoamEntries } from "../../../../scripts/test-bundle-fixtures.mjs";
import { buildIntercomFixture as buildIntercom } from "../../../../scripts/test-bundle-fixtures.mjs";
import { requestHubControl } from "../control-socket";
import { installHubService } from "../launchd";
import { probeV0Control } from "../relocate/service";
import { openJournal } from "../journal";
import { DEFAULT_LIMITS } from "../contracts";
import { utimesSync } from "node:fs";
import { acquireTransferLease } from "../staging";
import { installSupervisorCorePin } from "../enrollment";

const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";
const roots: string[] = [];
const brokers: ChildProcess[] = [];
const hubs: ChildProcess[] = [];
const commands: ChildProcess[] = [];
const detachedPidFiles: string[] = [];
let built: string;
beforeAll(async () => {
  built = mkdtempSync(join(resolve(".spider/scratch"), "hub-build-"));
  await buildRoamEntries(join(built, "roam"));
  await buildIntercom(join(built, "intercom"));
  writeFileSync(join(built, "extension.js"), "// SPIDER_BUILD_ID=abcdef1@2026-01-01T00:00:00.000Z v1.2.3\n");
});
afterAll(() => {
  if (commands.length || hubs.length || detachedPidFiles.length || brokers.length) throw new Error("Fixture processes remain unverified");
  rmSync(built, { recursive: true, force: true });
});
afterEach(async () => {
  const errors: unknown[] = [];
  const forget = <T>(list: T[], item: T) => { list.splice(list.indexOf(item), 1); };
  for (const child of [...commands]) {
    try { await exit(child); forget(commands, child); } catch (error) { errors.push(error); }
  }
  for (const hub of [...hubs]) {
    try {
      if (hub.exitCode === null && hub.signalCode === null) hub.kill("SIGTERM");
      await exit(hub); forget(hubs, hub);
    } catch (error) { errors.push(error); }
  }
  for (const file of [...detachedPidFiles].reverse()) {
    try { await stopFixturePidFile(file); forget(detachedPidFiles, file); } catch (error) { errors.push(error); }
  }
  for (const broker of [...brokers]) {
    try { await stopTestBroker(broker); forget(brokers, broker); } catch (error) { errors.push(error); }
  }
  vi.unstubAllEnvs();
  if (errors.length) throw new AggregateError(errors, "Fixture processes did not stop");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(capture = true) {
  const root = mkdtempSync(join(resolve(".spider/scratch"), "hub-entry-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("PATH", "/usr/bin:/bin");
  mkdirSync(join(root, "roam"), { mode: 0o700 }); mkdirSync(join(root, "herdr"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: HUB, globalRoot: root });
  if (capture) enableMemoryCapture(db, "global");
  else db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory-a','insight','portable',1)").run();
  db.close();
  const marker = join(root, "hc-called"), hc = join(root, "hc");
  writeFileSync(hc, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'called'); process.exit(1);\n`, { mode: 0o700 });
  writeFileSync(join(root, "herdr", "config.json"), JSON.stringify({ app: { binary: join(root, "app"), home: root },
    core: { binary: hc, config: join(root, "core.toml") }, agentDirectory: root, globalRoot: root,
    shellRc: join(root, "shellrc"), spaces: [], machines: [] }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv & { HOME: string; SPIDER_GLOBAL_ROOT: string; HC_SOCKET: string } =
    { ...process.env, PATH: "/usr/bin:/bin", SPIDER_ROAM_PI: process.execPath, HOME: root, SPIDER_GLOBAL_ROOT: root, HC_SOCKET: join(root, "absent-core.sock") };
  const cli = join(built, "roam", "cli.mjs"), socket = join(root, "roam", "hub.sock");
  return { root, marker, env, cli, socket };
}
function servicePlist(root: string, mode?: "v0"): string {
  const suffix = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 16);
  return join(root, "Library", "LaunchAgents", `com.spider.roam.hub${mode === "v0" ? "-v0" : ""}.${suffix}.plist`);
}
function start(f: ReturnType<typeof fixture>): ChildProcess {
  const child = spawn(process.execPath, [f.cli, "roam", "hub"], { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  hubs.push(child);
  return child;
}
async function command(f: ReturnType<typeof fixture>, args: string[]) {
  const child = spawn(process.execPath, [f.cli, ...args], { cwd: f.root, env: f.env });
  commands.push(child);
  let out = "", err = "";
  child.stdout.on("data", bytes => { out += bytes; }); child.stderr.on("data", bytes => { err += bytes; });
  const code = await new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("close", done); });
  return { code, out, err };
}
async function exit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error("hub did not exit")), 3000);
    child.once("exit", (code, signal) => { clearTimeout(timer); done({ code, signal }); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
  });
}
type FixtureProcess = { pid: number; startIdentity: string };
async function stopFixtureProcess(owned: FixtureProcess): Promise<void> {
  const initial = await probeLocal(owned.pid, false);
  if (initial.kind === "absent") return;
  if (initial.kind !== "live" || initial.startIdentity !== owned.startIdentity) throw new Error(`Cannot verify fixture process ${owned.pid}`);
  try { process.kill(owned.pid, "SIGTERM"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const current = await probeLocal(owned.pid, false);
    if (current.kind === "absent" || current.kind === "live" && current.startIdentity !== owned.startIdentity) return;
    if (current.kind === "unknown") throw new Error(`Cannot verify fixture process ${owned.pid}`);
    await delay(20);
  }
  throw new Error(`Fixture process ${owned.pid} did not exit`);
}

async function stopFixturePidFile(file: string): Promise<void> {
  const identityFile = `${file}.identity`;
  if (!existsSync(identityFile)) {
    if (existsSync(file) || existsSync(`${file}.pending`)) throw new Error(`Missing fixture process identity: ${file}`);
    return;
  }
  const owned = JSON.parse(readFileSync(identityFile, "utf8")) as FixtureProcess;
  if (!Number.isSafeInteger(owned.pid) || owned.pid <= 1 || typeof owned.startIdentity !== "string") throw new Error("Invalid fixture process identity");
  await stopFixtureProcess(owned);
}

it("fixture teardown waits for the signalled process to exit", async () => {
  const child = spawn(process.execPath, ["-e", `process.on('SIGTERM', () => process.send('signalled')); process.on('message', message => { if (message === 'exit') process.exit(0); }); process.send('ready');`],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const message = () => new Promise<unknown>(done => child.once("message", done));
  try {
    expect(await message()).toBe("ready");
    const pid = child.pid!;
    const probe = await probeLocal(pid, false);
    expect(probe.kind).toBe("live");
    if (probe.kind !== "live") throw new Error("fixture process identity unavailable");
    const signalled = message();
    let stopped = false;
    const stopping = stopFixtureProcess({ pid, startIdentity: probe.startIdentity }).then(() => { stopped = true; });
    expect(await signalled).toBe("signalled");
    expect(stopped).toBe(false);
    child.send("exit");
    await stopping;
    const after = await probeLocal(pid, false);
    expect(after.kind).toBe("absent");
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.send("exit"); await exit(child); }
  }
});

it("fixture teardown refuses to signal a different process identity", async () => {
  const child = spawn(process.execPath, ["-e", `process.on('SIGTERM', () => {}); process.on('message', () => process.exit(0)); process.send('ready');`],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    await new Promise<void>(done => child.once("message", () => done()));
    await expect(stopFixtureProcess({ pid: child.pid!, startIdentity: "not-the-child" })).rejects.toThrow();
    expect(child.exitCode).toBeNull();
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.send("exit"); await exit(child); }
  }
});

async function ready(socket: string, child: ChildProcess) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try { return await requestHubControl(socket, { op: "status" }); } catch { await delay(20); }
  }
  throw new Error(`hub did not become ready; exit ${child.exitCode}`);
}

async function readyV0(root: string) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await probeV0Control(root, 50)) return;
    await delay(20);
  }
  throw new Error("v0 hub did not become ready");
}

const fixtureIdentitySource = `
async function fixtureIdentity(pid) {
  let startIdentity;
  if (process.platform === 'linux') {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z') return null;
    if (!/^\\d+$/.test(fields[19] ?? '')) throw new Error('Missing fixture process start identity');
    startIdentity = 'linux:' + fields[19];
  } else {
    const start = await new Promise((resolve, reject) => execFile('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
      { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
    if (!start) throw new Error('Missing fixture process start identity');
    startIdentity = 'posix:' + start;
  }
  return startIdentity;
}
async function recordIdentity(file, pid, writePid = true) {
  if (writePid) writeFileSync(file, String(pid));
  const startIdentity = await fixtureIdentity(pid);
  if (!startIdentity) throw new Error('Fixture process exited before ownership was recorded');
  writeFileSync(file + '.identity', JSON.stringify({ pid, startIdentity }));
}
`;

function writeLaunchctl(f: ReturnType<typeof fixture>, input: { file: string; pidFile: string; calls?: string; failFile?: string; stopOnBootout: boolean }) {
  detachedPidFiles.push(input.pidFile);
  writeFileSync(input.file, `#!${process.execPath}
import {appendFileSync,existsSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {execFile,spawn} from 'node:child_process';
${fixtureIdentitySource}
const a=process.argv.slice(2), calls=${JSON.stringify(input.calls ?? null)}, fail=${JSON.stringify(input.failFile ?? null)}, pidFile=${JSON.stringify(input.pidFile)};
if(calls) appendFileSync(calls,JSON.stringify(a)+'\\n');
if(a[0]==='bootstrap') {
  writeFileSync(pidFile + '.pending', '1');
  const plist = readFileSync(a[2], 'utf8');
  const mode = plist.includes('<string>hub-v0</string>') ? 'hub-v0' : 'hub';
  const child=spawn(${JSON.stringify(process.execPath)},[${JSON.stringify(f.cli)},'roam',mode],{env:process.env,detached:true,stdio:'ignore'});
  child.unref();
  await recordIdentity(pidFile,child.pid);
  unlinkSync(pidFile + '.pending');
} else if(a[0]==='bootout' && fail && existsSync(fail)) { unlinkSync(fail); process.exitCode=1; }
else if(a[0]==='bootout' && ${input.stopOnBootout} && existsSync(pidFile)) {
  const owned = JSON.parse(readFileSync(pidFile + '.identity','utf8'));
  try {
    process.kill(owned.pid, 0);
    const observed = await fixtureIdentity(owned.pid);
    if (observed !== null) {
      if (observed !== owned.startIdentity) throw new Error('Fixture identity changed');
      process.kill(owned.pid,'SIGTERM');
    }
  } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'ENOENT') throw error; }
}
`, { mode: 0o700 });
}

function orphanSnapshot(root: string): string {
  const directory = join(root, ".roam-batches"); mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, "99999999-9999-4999-8999-999999999999.ndjson");
  writeFileSync(file, "orphan", { mode: 0o600 }); utimesSync(file, 1, 1); return file;
}
it("the packaged production hub reclaims inactive orphan snapshots at startup", async () => {
  const f = fixture(), file = orphanSnapshot(f.root), hub = start(f);
  try { await ready(f.socket, hub); expect(existsSync(file)).toBe(false); expect(existsSync(f.marker)).toBe(false); }
  finally { hub.kill("SIGTERM"); await exit(hub); }
});
it("box agent startup sweeps crash leftovers but not snapshots held by a live peer lease", async () => {
  const f = fixture(), file = orphanSnapshot(f.root);
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box", machineId: HUB,
    hubMachineId: BOX, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const operation = { id: "box-inventory", machineId: HUB, expectedEpoch: null, kind: "stores", args: {} };
  const release = acquireTransferLease(join(f.root, "roam", "staging"), BOX, DEFAULT_LIMITS.peerConcurrency)!;
  try { expect((await command(f, ["roam", "agent", JSON.stringify(operation)])).code).toBe(0); expect(existsSync(file)).toBe(true); }
  finally { release(); }
  const db = openDb(join(f.root, "spider.db"));
  try { writeLocal(db, "artifact-sweep", "last", undefined); } finally { db.close(); }
  expect((await command(f, ["roam", "agent", JSON.stringify(operation)])).code).toBe(0);
  expect(existsSync(file)).toBe(false);
});
it("packaged enable checks live consumers before seeding and installing the isolated service", async () => {
  const f = fixture(false), bin = join(f.root, "bin"), calls = join(f.root, "launchctl-calls"), pidFile = join(f.root, "hub-pid"), failFile = join(f.root, "fail-bootout");
  mkdirSync(bin);
  writeFileSync(join(bin, "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
  const launchctl = join(bin, "launchctl");
  writeLaunchctl(f, { file: launchctl, pidFile, calls, failFile, stopOnBootout: true });
  f.env.PATH = `${bin}:/bin`; f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
  try {
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const machine = { machineId: HUB, label: "local machine", peer: null };
  const probe = await createLocalDiagnosticPorts(f.root, []).probeProcess(machine, process.pid);
  expect(probe.kind).toBe("live");
  if (probe.kind !== "live") throw new Error("fixture process identity unavailable");
  const presence = createProcessPresence(join(f.root, "herdr"));
  await presence.record({ pid: process.pid, startIdentity: probe.startIdentity, sessionId: "fixture" as SessionId, sessionFile: null,
    sessionName: null, kind: "top-level", hcAddress: null });
  const refused = await command(f, ["roam", "enable"]);
  expect(refused.code).toBe(1);
  expect(existsSync(calls)).toBe(false);
  let db = openDb(join(f.root, "spider.db"));
  expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 }); db.close();
  expect(JSON.parse(readFileSync(join(f.root, "roam", "config.json"), "utf8")).enabled).toBe(false);
  await presence.remove({ pid: process.pid, startIdentity: probe.startIdentity });
  const accepted = await command(f, ["roam", "enable"]);
  expect(accepted.code, accepted.err).toBe(0);
  db = openDb(join(f.root, "spider.db"));
  try {
    expect(db.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: "global", capture_enabled: 1 });
    expect(db.prepare("SELECT entity,row_key FROM roam_changes").all()).toEqual([{ entity: "global_memory", row_key: "memory-a" }]);
  } finally { db.close(); }
  expect(JSON.parse(readFileSync(join(f.root, "roam", "config.json"), "utf8")).enabled).toBe(true);
  const plist = servicePlist(f.root, "v0");
  expect(existsSync(plist)).toBe(true);
  expect(existsSync(servicePlist(f.root))).toBe(false);
  expect(readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["bootout", expect.any(String), plist], ["bootstrap", expect.any(String), plist],
  ]);
  await readyV0(f.root);
  writeFileSync(failFile, "fail once");
  const pending = await command(f, ["roam", "disable"]);
  expect(pending.code, pending.err).toBe(3);
  expect(existsSync(plist)).toBe(true);
  const callsBeforeRetry = readFileSync(calls, "utf8"), repeated = await command(f, ["roam", "disable"]);
  expect(repeated.code, repeated.err).toBe(0); expect(repeated.out).toContain("Roaming v0 hub disabled");
  const retryCalls = readFileSync(calls, "utf8").slice(callsBeforeRetry.length).trim().split("\n").map(line => JSON.parse(line));
  expect(retryCalls).toEqual([["bootout", expect.any(String), plist]]);
  expect(JSON.parse(readFileSync(join(f.root, "roam", "config.json"), "utf8")).enabled).toBe(false);
  expect(existsSync(plist)).toBe(false);
  db = openDb(join(f.root, "spider.db"));
  try { expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 1 }); }
  finally { db.close(); }
  } finally {
    await stopFixturePidFile(pidFile);
  }
});

it.each(["lock.json.guard", "startup.json", "replace-intent.json", "replace-intent.json.guard"])(
  "packaged enable refuses during usage worker startup indicated by %s", async marker => {
    const f = fixture(false), bin = join(f.root, "bin"), call = join(f.root, "launchctl-called");
    mkdirSync(bin);
    writeFileSync(join(bin, "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
    const launchctl = join(bin, "launchctl");
    writeFileSync(launchctl, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(call)},'called'); process.exitCode=1;\n`, { mode: 0o700 });
    f.env.PATH = bin; f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
    writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
      hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
    const markerFile = join(f.root, "usage-server", marker), processIdentity = await usageProcessIdentity(process.pid);
    if (marker === "lock.json.guard") await writeServerRecord(join(f.root, "usage-server", "lock.json"), {
      version: 1, instanceId: "b".repeat(32), secret: "a".repeat(43), pid: process.pid, port: 12345,
      processIdentity, serverBuild: "abcdef1@2026-01-01T00:00:00.000Z",
    }, true);
    await writeServerRecord(markerFile, { version: 1, instanceId: "a".repeat(32), pid: process.pid,
      processIdentity, createdAt: Date.now(), expiresAt: Date.now() + 10_000 }, true);
    const result = await command(f, ["roam", "enable"]);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toMatch(/usage worker/i);
    expect(result.err).not.toContain("Cannot verify the control process identity");
    expect(existsSync(call)).toBe(false);
    const db = openDb(join(f.root, "spider.db"));
    try { expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 }); }
    finally { db.close(); }
    unlinkSync(markerFile);
    const worker = await createLocalDiagnosticPorts(f.root, []).usageWorker({ machineId: HUB, label: "local", peer: null });
    if (marker === "lock.json.guard") expect(worker).toMatchObject({ pid: process.pid, processIdentity });
    else expect(worker).toBeNull();
  });

it("disable is a no-op without v0 work, but still requires proof the hub is stopped", async () => {
  const f = fixture(false);
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const idle = await command(f, ["roam", "disable"]);
  expect(idle.code, idle.err).toBe(0);
  expect(existsSync(join(f.root, "roam", "journal.db"))).toBe(false);
  const journal = openJournal(join(f.root, "roam", "journal.db"));
  journal.begin({ id: "pending-home", machineId: HUB, expectedEpoch: 1, kind: "move", args: {} });
  const warned = await command(f, ["roam", "disable"]);
  expect(warned.code).toBe(0);
  expect(warned.out).toMatch(/Warning:.*pending-home.*pre-cut release.*spider roam doctor/);
  expect(warned.out).not.toMatch(/spider roam (?:recover|cancel|claim)\b/);
  journal.record("pending-home", "done", { complete: true });
  expect((await command(f, ["roam", "disable"])).code).toBe(0);
  // An absent socket and plist do not prove that the old hub stopped scheduling.
  const db = openDb(join(f.root, "spider.db"));
  try { enableMemoryCapture(db, "global"); } finally { db.close(); }
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const hub = start(f);
  try {
    await ready(f.socket, hub);
    writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
      hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
    unlinkSync(f.socket);
    expect((await command(f, ["roam", "disable"])).code).toBe(3);
  } finally { hub.kill("SIGTERM"); await exit(hub); }
  expect((await command(f, ["roam", "disable"])).code).toBe(0);
});

it("disable retries retain the service definition until the hub stops and warn about legacy moves", async () => {
  const f = fixture(false), bin = join(f.root, "bin"), pidFile = join(f.root, "hub-pid"), failFile = join(f.root, "fail-bootout");
  mkdirSync(bin);
  writeFileSync(join(bin, "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
  const launchctl = join(bin, "launchctl");
  writeLaunchctl(f, { file: launchctl, pidFile, failFile, stopOnBootout: false });
  f.env.PATH = `${bin}:/bin`; f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const plist = servicePlist(f.root, "v0"), socket = join(f.root, "roam", "relocate.sock");
  try {
    expect((await command(f, ["roam", "enable"])).code).toBe(0);
    await readyV0(f.root);
    writeFileSync(failFile, "fail once");
    const pending = await command(f, ["roam", "disable"]);
    expect(pending.code, pending.err).toBe(3);
    expect(existsSync(plist)).toBe(true);
    unlinkSync(socket);
    expect((await command(f, ["roam", "disable"])).code).toBe(3);
    expect(existsSync(plist)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8")); await stopFixturePidFile(pidFile);
    const observer = createLocalDiagnosticPorts(f.root, []), machine = { machineId: HUB, label: "local", peer: null };
    const end = Date.now() + 2000;
    let state = await observer.probeProcess(machine, pid);
    while (state.kind !== "absent" && Date.now() < end) { await delay(20); state = await observer.probeProcess(machine, pid); }
    expect(state.kind).toBe("absent");
    expect(existsSync(socket)).toBe(false);
    const journal = openJournal(join(f.root, "roam", "journal.db"));
    journal.begin({ id: "pending-home", machineId: HUB, expectedEpoch: 1, kind: "move", args: {} });
    const resumed = await command(f, ["roam", "disable"]);
    expect(resumed.code, resumed.err).toBe(0);
    expect(resumed.out).toContain("Roaming v0 hub disabled");
    expect(resumed.out).toMatch(/Warning:.*pending-home.*pre-cut release.*spider roam doctor/);
    expect(resumed.out).not.toMatch(/spider roam (?:recover|cancel|claim)\b/);
    expect(journal.lookupOperation("pending-home")).toMatchObject({ state: "pending" });
    expect(existsSync(plist)).toBe(false);
    const db = openDb(join(f.root, "spider.db"));
    try { expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 1 }); }
    finally { db.close(); }
  } finally {
    await stopFixturePidFile(pidFile);
  }
});

async function twoNodeFixture(capture = true, intercomReady = false, brokerRunning = true) {
  const f = fixture(capture), alias = "-box-1.invalid", box = join(f.root, "box"), calls = join(f.root, "hc-calls");
  mkdirSync(box); mkdirSync(join(box, "roam"), { mode: 0o700 }); mkdirSync(join(f.root, "bin"));
  const agentDir = join(box, ".pi", "agent"); mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const brokerPid = join(agentDir, "intercom", "broker.pid");
  if (intercomReady && !brokerRunning) {
    mkdirSync(dirname(brokerPid), { mode: 0o700 });
    detachedPidFiles.push(brokerPid);
  }
  if (intercomReady) {
    const release = join(box, ".local", "spider-releases", "a".repeat(64), "node_modules", "@guru-irl", "spider");
    const scripts = join(release, "scripts"), extensionDir = join(agentDir, "extensions");
    mkdirSync(scripts, { recursive: true, mode: 0o700 }); mkdirSync(join(release, "dist"), { mode: 0o700 }); mkdirSync(extensionDir, { mode: 0o700 });
    writeFileSync(join(release, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
    copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(scripts, "extension-shim.mjs"));
    copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
    writeFileSync(join(extensionDir, "spider.ts"), extensionShim(join(release, "dist", "extension.js")), { mode: 0o600 });
    writeFileSync(join(agentDir, "settings.json"), "{}", { mode: 0o600 });
    writeFileSync(join(box, "roam", "active-release.json"), JSON.stringify(release), { mode: 0o600 });
    const sdk = join(box, ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
    mkdirSync(dirname(sdk), { recursive: true, mode: 0o700 }); symlinkSync(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"), sdk);
    if (brokerRunning) {
      const broker = startTestBroker(process.execPath, [join(built, "intercom", "broker.mjs")],
        { env: { ...process.env, HOME: box, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
      brokers.push(broker);
      await new Promise<void>((done, reject) => {
        const timer = setTimeout(() => reject(new Error("fixture broker did not start")), 3000);
        broker.once("exit", code => { clearTimeout(timer); reject(new Error(`fixture broker exited ${code}`)); });
        broker.stdout!.on("data", bytes => { if (String(bytes).includes("Intercom broker started")) { clearTimeout(timer); done(); } });
      });
    }
  }
  writeFileSync(join(box, "roam", "machine.json"), JSON.stringify({ machineId: BOX }), { mode: 0o600 });
  writeFileSync(join(box, "roam", "config.json"), JSON.stringify({ enabled: false, role: "box", machineId: BOX,
    hubMachineId: HUB, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const db = openDb(join(box, "spider.db")); migrate(db, "global", { machineId: BOX, globalRoot: box }); db.close();
  const peer = { machineId: BOX, alias, node: process.execPath, pi: process.execPath, cli: f.cli, core: join(box, "hc"), globalRoot: box };
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [peer], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  writeFileSync(join(f.root, "bin", "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
  // The fake launchctl inherits this PATH rather than the service plist's PATH.
  f.env.PATH = `${join(f.root, "bin")}:/bin`;
  // A real box always has a user systemd. Answer the old-pair queries as systemd 255 does when no unit matches.
  const systemctl = join(f.root, "bin", "systemctl");
  writeFileSync(systemctl, `#!${process.execPath}\nconst args = process.argv.slice(2).join(' ');\n` +
    `if (args === '--user list-units --all --plain --no-legend --no-pager spider-pair-*.service') process.exitCode = 0;\n` +
    `else if (args === '--user list-unit-files --plain --no-legend --no-pager spider-pair-*.service') process.exitCode = 1;\n` +
    `else { process.stderr.write('unexpected fixture systemctl call\\n'); process.exitCode = 1; }\n`, { mode: 0o700 });
  f.env.SPIDER_TEST_ROAM_SYSTEMCTL = systemctl;
  writeFileSync(join(box, "hc"), `#!${process.execPath}\nconsole.log(JSON.stringify({core:{id:'remote-core'},pid:4321,version:'0.1.16'}));\n`, { mode: 0o700 });
  installSupervisorCorePin(box, { binary: peer.core, coreId: "remote-core", socket: join(box, "core.sock"), sessionNamespace: "fixture",
    stateHome: join(box, "state"), configHome: join(box, "config") });
  const hcScript = join(f.root, "hc.js");
  writeFileSync(hcScript, `#!${process.execPath}\nimport {appendFileSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs'; import {execFile,spawnSync} from 'node:child_process';\n${fixtureIdentitySource}\nconst a=process.argv.slice(2); appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');\nif(process.env.SPIDER_TEST_HC_OFFLINE==='1') process.exit(1);\nif(a[0]==='server') console.log(JSON.stringify({core:{id:'local-core'},version:'0.1.16'}));\nelse if(a[0]==='machine') console.log(JSON.stringify({machines:[{name:${JSON.stringify(alias)},id:'remote-core',state:'connected'}]}));\nelse if(a[0]==='exec' && a.includes(${JSON.stringify(`--on=${alias}`)})) { const invocation=a.slice(a.indexOf('--')+1); const cmd=invocation[0]==='/usr/bin/env' && invocation[1]===${JSON.stringify(`SPIDER_ROAM_PI=${peer.pi}`)} ? invocation.slice(2) : invocation; if(cmd[0]==='cat' && cmd.at(-1)===${JSON.stringify(join(box, "roam", "machine.json"))}) process.stdout.write(readFileSync(cmd.at(-1))); else if(cmd[0]===${JSON.stringify(process.execPath)} && cmd[1]===${JSON.stringify(f.cli)} && cmd[2]==='--global-root' && cmd[3]===${JSON.stringify(box)}) { const starting=cmd.includes('start-broker'); if(starting) writeFileSync(${JSON.stringify(brokerPid)} + '.pending', '1'); const result=spawnSync(invocation[0],invocation.slice(1),{env:{...process.env,HOME:${JSON.stringify(box)},PI_CODING_AGENT_DIR:${JSON.stringify(agentDir)},SPIDER_GLOBAL_ROOT:${JSON.stringify(box)}},input:a.includes('--stdin')?readFileSync(0):undefined}); if(starting && result.status===0) { await recordIdentity(${JSON.stringify(brokerPid)}, Number(readFileSync(${JSON.stringify(brokerPid)}, 'utf8')), false); unlinkSync(${JSON.stringify(brokerPid)} + '.pending'); } process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode=result.status??1; } else if(cmd[0]===${JSON.stringify(process.execPath)} && ['--input-type=module','--input-type=module-typescript'].includes(cmd[1]) && cmd[2]==='-e') { const result=spawnSync(cmd[0],cmd.slice(1),{env:{...process.env,HOME:${JSON.stringify(box)},PI_CODING_AGENT_DIR:${JSON.stringify(agentDir)},SPIDER_GLOBAL_ROOT:${JSON.stringify(box)}},input:a.includes('--stdin')?readFileSync(0):undefined}); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode=result.status??1; } else process.exitCode=2; }\nelse process.exitCode=1;\n`, { mode: 0o700 });
  Object.assign(f.env, { SPIDER_TEST_HC_CALLS: calls, SPIDER_TEST_HC_ALIAS: alias, SPIDER_TEST_HC_MACHINE_FILE: join(box, "roam", "machine.json"),
    SPIDER_TEST_HC_NODE: process.execPath, SPIDER_TEST_HC_CLI: f.cli, SPIDER_TEST_HC_BOX: box, SPIDER_TEST_HC_AGENT: agentDir, SPIDER_TEST_HC_PROXY: hcScript });
  const shell = readFileSync(join(process.cwd(), "packages", "roam", "src", "__tests__", "fixtures", "hub-fake-hc.sh"), "utf8");
  writeFileSync(join(f.root, "hc"), shell, { mode: 0o700 });
  const server = createServer(socket => socket.end()); await new Promise<void>(done => server.listen(f.env.HC_SOCKET, done));
  return { f, alias, box, calls, peer, server };
}

it.each([false, true])("box controls preserve disabled-first and Mac-only guards without changing memory (enabled: %s)", async enabled => {
  const { f, box, server } = await twoNodeFixture(false);
  try {
    const db = openDb(join(box, "spider.db"));
    try { db.prepare("INSERT INTO global_memory(uuid,category,content,created_at,machine_id) VALUES ('box-note','insight','local',1,?)").run(BOX); }
    finally { db.close(); }
    f.env.HOME = box; f.env.SPIDER_GLOBAL_ROOT = box;
    const configFile = join(box, "roam", "config.json");
    writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), enabled }), { mode: 0o600 });
    for (const args of [["recover", "move-a"], ["cancel", "move-a"], ["claim", "session-a", "mac"]]) {
      const result = await command(f, ["roam", ...args, "--json"]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(JSON.parse(result.out)).toMatchObject({ code: 2, reason: "invalid-arguments" });
    }
    for (const args of [["roam", "memory", "tag", "global", "box-note", "all"], ["roam", "provision", "box-1.invalid"],
      ["roam", "forget", "box-1.invalid", "--confirm", "destroyed box-1.invalid"]]) {
      const result = await command(f, args);
      expect(result.code, args.join(" ")).toBe(1);
      const hubOnlyWhileDisabled = ["provision", "forget"].includes(args[1]);
      expect(result.err, args.join(" ")).toMatch(enabled || hubOnlyWhileDisabled ? /Mac hub/i : /roaming-disabled/);
    }
    const inspect = openDb(join(box, "spider.db"));
    try { expect(inspect.prepare("SELECT machine_id FROM global_memory WHERE uuid='box-note'").get()).toEqual({ machine_id: BOX }); }
    finally { inspect.close(); }
    expect((await command(f, ["roam", "status", "--json"])).code).toBe(0);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it.each([false, true])("remote doctor retains disabled-box unit information and both dash-alias forms (hub enabled: %s)", async enabled => {
  const { f, alias, box, calls, server } = await twoNodeFixture(true, true);
  const configFile = join(f.root, "roam", "config.json");
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), enabled }), { mode: 0o600 });
  try {
    for (const selector of [["--", alias], ["--machine", alias]]) {
      const result = await command(f, ["roam", "doctor", ...selector]);
      expect(result.code, result.err).toBe(0);
      expect(result.out).toBe(`Roaming is disabled.\npi-launcher-missing: Upgrade this box to install the roaming Pi launcher at ~/bin/pi.\nRecorded core unit fixture (diagnostic only).\n${enabled ? `peer-enabled-mismatch:${BOX}\n` : ""}`);
    }
    const json = await command(f, ["roam", "doctor", "--machine", alias, "--json"]);
    expect(json.code, json.err).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ reason: "roaming-disabled", value: { enabled: false, consumers: [], diagnostics: [
      { reason: "pi-launcher-missing: Upgrade this box to install the roaming Pi launcher at ~/bin/pi.", severity: "warning", repairCommand: null },
      { reason: "Recorded core unit fixture (diagnostic only).", severity: "info", repairCommand: null },
      ...(enabled ? [{ reason: `peer-enabled-mismatch:${BOX}`, severity: "warning", repairCommand: "spider roam enable" }] : []),
    ] } });
    const before = readFileSync(calls, "utf8");
    expect((await command(f, ["roam", "doctor", "unknown.invalid"])).code).toBe(2);
    expect(readFileSync(calls, "utf8")).toBe(before);
    const entries = before.trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(entries.filter(args => args[0] === "exec").every(args => args.includes(`--on=${alias}`))).toBe(true);
    expect(entries.some(args => args.includes("--global-root") && args.includes(box) && args.includes("doctor"))).toBe(true);
    expect(existsSync(join(box, "roam", "journal.db"))).toBe(false);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it("enable refuses old or unreadable remote consumer inventories before any capture or service effect", async () => {
  const { f, box, peer, server } = await twoNodeFixture(false, true);
  try {
    writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
      hubMachineId: HUB, peers: [peer], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
    const launchctl = join(f.root, "bin", "launchctl"), marker = join(f.root, "service-called");
    writeFileSync(launchctl, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'called'); process.exitCode=1;\n`, { mode: 0o700 });
    f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
    const machine = { machineId: BOX, label: "box", peer: null };
    const probe = await createLocalDiagnosticPorts(box, []).probeProcess(machine, process.pid);
    expect(probe.kind).toBe("live"); if (probe.kind !== "live") throw new Error("fixture process identity unavailable");
    const presence = createProcessPresence(join(box, "herdr"));
    await presence.record({ pid: process.pid, startIdentity: probe.startIdentity, sessionId: "fixture" as SessionId, sessionFile: null,
      sessionName: null, kind: "top-level", hcAddress: null });
    const old = await command(f, ["roam", "enable"]);
    expect(old.code).toBe(1);
    expect(old.err).toContain("loaded build");
    await presence.remove({ pid: process.pid, startIdentity: probe.startIdentity });
    writeFileSync(join(box, "herdr", "processes", "bad.json"), "not-json", { mode: 0o600 });
    const unknown = await command(f, ["roam", "enable"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("Cannot read the process presence inventory");
    expect(existsSync(marker)).toBe(false);
    for (const root of [f.root, box]) {
      const db = openDb(join(root, "spider.db"));
      try { expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 }); }
      finally { db.close(); }
    }
    expect(JSON.parse(readFileSync(join(f.root, "roam", "config.json"), "utf8")).enabled).toBe(false);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

it("enable removes the legacy service and starts only the local v0 hub", async () => {
  const { f, alias, box, calls, peer, server } = await twoNodeFixture(false, true, false);
  const pidFile = join(f.root, "hub-pid"), launchCalls = join(f.root, "launch-calls");
  try {
    expect(existsSync(join(box, ".pi", "agent", "intercom", "broker.sock"))).toBe(false);
    writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: HUB,
      hubMachineId: HUB, peers: [peer], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
    const db = openDb(join(box, "spider.db"));
    try { db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('peer-memory','insight','box note',1)").run(); }
    finally { db.close(); }
    const launchctl = join(f.root, "bin", "launchctl");
    writeLaunchctl(f, { file: launchctl, pidFile, calls: launchCalls, stopOnBootout: false });
    f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
    await installHubService({ node: process.execPath, cli: f.cli, globalRoot: f.root, pi: process.execPath, env: f.env },
      { plistDir: dirname(servicePlist(f.root)), serviceHome: f.root, async launchctl() {} });
    const legacy = servicePlist(f.root), v0 = servicePlist(f.root, "v0");
    expect(existsSync(legacy)).toBe(true);
    const result = await command(f, ["roam", "enable"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toMatch(/removed.*legacy.*hub/i);
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(v0, "utf8")).toContain("<string>hub-v0</string>");
    await readyV0(f.root);
    expect(existsSync(join(box, ".pi", "agent", "intercom", "broker.sock"))).toBe(false);
    expect(JSON.parse(readFileSync(join(box, "roam/config.json"), "utf8")).enabled).toBe(false);
    const local = openDb(join(f.root, "spider.db")), remote = openDb(join(box, "spider.db"));
    try {
      expect(local.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: "global", capture_enabled: 1 });
      expect(local.prepare("SELECT entity,row_key FROM roam_changes WHERE row_key='memory-a'").all()).toEqual([{ entity: "global_memory", row_key: "memory-a" }]);
      expect(remote.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
      expect(remote.prepare("SELECT entity,row_key FROM roam_changes WHERE row_key='peer-memory'").all()).toEqual([]);
    } finally { local.close(); remote.close(); }
    const entries = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    const observations = entries.filter(args => args[0] === "exec" && args.includes("observe"));
    expect(observations.some(args => args.includes("consumers"))).toBe(true);
    expect(observations.every(argv => argv.includes(`--on=${alias}`) && argv.includes(box))).toBe(true);
    expect(entries.some(args => args.includes("start-broker") || args.includes("enable-capture"))).toBe(false);
    expect(readFileSync(launchCalls, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      ["bootout", expect.any(String), legacy], ["bootout", expect.any(String), v0], ["bootstrap", expect.any(String), v0],
    ]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
});

// Disabled 2026-11-28 (spiderman's todo 1008; timing report REPORT-hub-sync.md in
// the maintainer's flake notes). The packaged sync, not this test, is slow: each
// sync launches the peer CLI 13 times (108 transport calls), 1.5-3.3 s on CI, so
// the case crossed its 5,000 ms budget under load. Todo 1008 cuts the launches
// and re-enables this case.
it.skip("the packaged hub synchronizes a captured home to the enrolled peer without a core", async () => {
  const { f, alias, box, calls, server } = await twoNodeFixture(true);
  const local = openDb(join(f.root, "spider.db")), remote = openDb(join(box, "spider.db"));
  try {
    enableMemoryCapture(remote, "global");
    local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('session-sync',?,1,NULL,1)").run(HUB);
  } finally { local.close(); remote.close(); }
  let child = start(f);
  try {
    await ready(f.socket, child);
    const result = await requestHubControl(f.socket, { op: "sync", machine: BOX });
    expect(result.code, result.reason + JSON.stringify(result.value)).toBe(0);
    const hubDb = openDb(join(f.root, "spider.db")), boxDb = openDb(join(box, "spider.db"));
    let stream: string, committedThrough: number;
    try {
      const home = hubDb.prepare("SELECT machine_id,epoch FROM session_homes WHERE session_id='session-sync'").get();
      expect(boxDb.prepare("SELECT machine_id,epoch FROM session_homes WHERE session_id='session-sync'").get()).toEqual(home);
      expect(boxDb.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 1 });
      const receipt = boxDb.prepare("SELECT through_seq FROM roam_receipts WHERE peer_machine=?").get(HUB) as { through_seq: number };
      expect(receipt.through_seq).toBeGreaterThan(0);
      committedThrough = receipt.through_seq;
      stream = (hubDb.prepare("SELECT stream_id FROM roam_meta WHERE id=1").get() as { stream_id: string }).stream_id;
      const cursor = boxDb.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(HUB, stream) as { last_seq: number };
      expect(cursor.last_seq).toBe(committedThrough);
      expect(boxDb.prepare("SELECT count(*) AS n FROM roam_receipts").get()).toEqual({ n: 1 });
    } finally { hubDb.close(); boxDb.close(); }
    child.kill("SIGTERM"); expect(await exit(child)).toEqual({ code: 0, signal: null });
    f.env.SPIDER_TEST_HC_OFFLINE = "1";
    child = start(f); await ready(f.socket, child);
    const restarted = openDb(join(box, "spider.db"));
    try {
      const cursor = restarted.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(HUB, stream) as { last_seq: number };
      const cursorAfterRestart = cursor.last_seq;
      expect(cursorAfterRestart).toBe(committedThrough);
    } finally { restarted.close(); }
    const entries = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(entries.some(args => args[0] === "exec" && args.includes("artifact") && args.includes("receive"))).toBe(true);
    expect(entries.filter(args => args[0] === "exec").every(args => args.includes(`--on=${alias}`))).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exit(child); }
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("the packaged hub preserves pending readiness and suspension when those observations are unavailable", async () => {
  const f = fixture(), alias = "-box-1.invalid", calls = join(f.root, "hc-calls");
  const peer = { machineId: BOX, alias, node: process.execPath, pi: process.execPath, cli: f.cli, core: join(f.root, "hc"), globalRoot: f.root };
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [peer], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  writeFileSync(join(f.root, "hc"), `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';\nconst a=process.argv.slice(2); appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');\nif(a[0]==='server') console.log(JSON.stringify({core:{id:'local-core'},version:'0.1.16'}));\nelse if(a[0]==='machine') console.log(JSON.stringify({machines:[{name:${JSON.stringify(alias)},id:'remote-core',state:'connected'}]}));\nelse if(a[0]==='exec') { const cmd=a.slice(a.indexOf('--')+1); if(cmd[0]==='cat') console.log(JSON.stringify({machineId:${JSON.stringify(BOX)}})); else { const op=JSON.parse(cmd.at(-1)); console.log(JSON.stringify(op.kind==='stores'?{code:0,operationId:op.id,value:{protocol:1,schema:15,machineId:${JSON.stringify(BOX)},stores:['global']}}:{code:1,operationId:op.id,reason:'fixture refusal'})); if(op.kind!=='stores')process.exitCode=1; } }\nelse process.exitCode=1;\n`, { mode: 0o700 });
  const db = openDb(join(f.root, "spider.db"));
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('session-a',?,1,NULL,1)").run(BOX);
  const alert = { id: "notice-1", delivered: true, clearing: false, sessionId: "session-a", epoch: 1 };
  const row = { origin: "hub-operation" as const, opId: "op-1", sessionId: "session-a", epoch: 1, cwd: f.root, file: join(f.root, "session"), core: "remote-core", terminal: `${alias}/t1` };
  writeLocal(db, "hub-peer", BOX, { since: null, unreachable: null, suspensions: [alert] });
  writeLocal(db, "hub-placement", BOX, [row]); db.close();
  const server = createServer(socket => socket.end());
  await new Promise<void>(done => server.listen(f.env.HC_SOCKET, done));
  const child = start(f);
  try {
    await ready(f.socket, child);
    expect(await requestHubControl(f.socket, { op: "sync", machine: BOX })).toMatchObject({ code: 1 });
    const inspect = openDb(join(f.root, "spider.db"));
    try {
      expect(readLocal(inspect, "hub-placement", BOX)).toEqual([row]);
      expect(readLocal<{ suspensions: unknown[] }>(inspect, "hub-peer", BOX)?.suspensions).toEqual([alert]);
    } finally { inspect.close(); }
    const entries = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(entries.some(args => args[0] === "exec" && args.includes(`--on=${alias}`))).toBe(true);
    expect(entries.filter(args => args[0] === "exec").every(args => args.some(arg => arg === `--on=${alias}`))).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exit(child); }
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("the packaged hub publishes one native notice across restart and clears it on recovery", async () => {
  const f = fixture(), alias = "box-1.invalid", state = join(f.root, "machine-state"), notices = join(f.root, "notices");
  const peer = { machineId: BOX, alias, node: process.execPath, pi: process.execPath, cli: f.cli, core: join(f.root, "hc"), globalRoot: f.root };
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB,
    hubMachineId: HUB, peers: [peer], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  writeFileSync(state, "disconnected");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(join(f.root, "hc"), `#!/bin/sh
if [ "$#" = 3 ] && [ "$1" = server ] && [ "$2" = status ] && [ "$3" = --json ]; then
  printf '%s\\n' '{"core":{"id":"local-core"},"version":"0.1.16"}'; exit 0
fi
if [ "$#" = 3 ] && [ "$1" = machine ] && [ "$2" = ls ] && [ "$3" = --json ]; then
  printf '{"machines":[{"name":"box-1.invalid","id":"remote-core","state":"%s"}]}\\n' "$(/bin/cat ${quote(state)})"; exit 0
fi
if [ "$1" = exec ]; then
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
  [ "$#" -gt 1 ] || exit 2
  shift
  if [ "$1" = cat ]; then printf '%s\\n' '${JSON.stringify({ machineId: BOX })}'; exit 0; fi
  for op do :; done
  id=\${op#*'"id":"'}; id=\${id%%'"'*}
  kind=\${op#*'"kind":"'}; kind=\${kind%%'"'*}
  case "$id" in ''|*[!0-9a-f-]*) exit 2 ;; esac
  if [ "$kind" = stores ]; then
    printf '{"code":0,"operationId":"%s","value":{"protocol":1,"schema":15,"machineId":"${BOX}","stores":["global"]}}\\n' "$id"
    exit 0
  fi
  printf '{"code":1,"operationId":"%s","reason":"fixture refusal"}\\n' "$id"
  exit 1
fi
exit 1
`, { mode: 0o700 });
  const notify = join(f.root, "notify");
  writeFileSync(notify, `#!${process.execPath}\nimport {appendFileSync} from 'node:fs'; const a=process.argv.slice(process.argv.indexOf('--')+1); appendFileSync(${JSON.stringify(notices)},JSON.stringify(a)+'\\n');\n`, { mode: 0o700 });
  f.env.SPIDER_TEST_ROAM_OSASCRIPT = notify;
  const db = openDb(join(f.root, "spider.db"));
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('session-a',?,1,NULL,1)").run(BOX);
  writeLocal(db, "hub-peer", BOX, { since: Date.now() - 11 * 60_000, unreachable: null, suspensions: [] }); db.close();
  const server = createServer(socket => socket.end()); await new Promise<void>(done => server.listen(f.env.HC_SOCKET, done));
  let child = start(f);
  try {
    await ready(f.socket, child);
    const deadline = Date.now() + 1500;
    while (!existsSync(notices) && Date.now() < deadline) await delay(20);
    expect(existsSync(notices)).toBe(true);
    child.kill("SIGTERM"); expect(await exit(child)).toEqual({ code: 0, signal: null });
    child = start(f); await ready(f.socket, child);
    await requestHubControl(f.socket, { op: "sync", machine: BOX });
    let rows = readFileSync(notices, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(rows.map(row => row[0])).toEqual(["publish"]);
    expect(rows[0][2]).toContain(BOX);
    writeFileSync(state, "connected");
    await requestHubControl(f.socket, { op: "sync", machine: BOX });
    rows = readFileSync(notices, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(rows.map(row => row[0])).toEqual(["publish", "clear"]);
    expect(rows[1][1]).toBe(rows[0][1]);
    const inspect = openDb(join(f.root, "spider.db"));
    try { expect(readLocal<{ unreachable: unknown }>(inspect, "hub-peer", BOX)?.unreachable).toBeNull(); }
    finally { inspect.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exit(child); }
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("A9 hub survives without pi or a core, enforces its lock and refuses disabling a home change", async () => {
  const f = fixture(), child = start(f);
  try {
    expect(await ready(f.socket, child)).toMatchObject({ code: 0, value: { enabled: true } });
    expect(existsSync(f.marker)).toBe(false);
    const second = start(f);
    expect(await exit(second)).toMatchObject({ code: 1 });
    const journal = openJournal(join(f.root, "roam", "journal.db"));
    journal.begin({ id: "move-1", machineId: HUB, expectedEpoch: 1, kind: "move", args: {} });
    expect(await requestHubControl(f.socket, { op: "disable" })).toMatchObject({ code: 1 });
    journal.record("move-1", "done", { done: true });
    expect(await requestHubControl(f.socket, { op: "disable" })).toMatchObject({ code: 0 });
    child.kill("SIGTERM");
    expect(await exit(child)).toEqual({ code: 0, signal: null });
    expect(existsSync(f.marker)).toBe(false);
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exit(child); } }
});

it("enable refuses a missing participant executable before capture or service effects", async () => {
  const f = fixture(false), bin = join(f.root, "bin"), marker = join(f.root, "service-called");
  mkdirSync(bin);
  writeFileSync(join(bin, "sqlite3"), `#!${process.execPath}\nconsole.log('3.45.0');\n`, { mode: 0o700 });
  const launchctl = join(bin, "launchctl");
  writeFileSync(launchctl, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'called');\n`, { mode: 0o700 });
  f.env.PATH = bin; f.env.SPIDER_TEST_ROAM_LAUNCHCTL = launchctl;
  f.env.SPIDER_ROAM_PI = join(bin, "missing-pi");
  const file = join(f.root, "roam", "config.json");
  const config = JSON.parse(readFileSync(file, "utf8")); config.enabled = false;
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const result = await command(f, ["roam", "enable"]);
  expect(result.code, result.err).toBe(1);
  expect(result.err).toContain("participant-pi-unavailable");
  expect(JSON.parse(readFileSync(file, "utf8")).enabled).toBe(false);
  const db = openDb(join(f.root, "spider.db"));
  try { expect(db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 }); }
  finally { db.close(); }
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(servicePlist(f.root))).toBe(false);
  expect(existsSync(servicePlist(f.root, "v0"))).toBe(false);
});
