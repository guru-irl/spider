import nodeFs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { EventEmitter, once } from "node:events";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import type { MessagePort } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import * as dbCore from "@spider/db-core";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { openUsageLedger, openUsageLedgerReadOnly } from "../ledger.js";
import { upgradeUsage } from "../migrate.js";
import { fileHolders } from "../open-files.js";
import { releaseUsageProcessLeases } from "../lease.js";
import { upgradeReportedCostSchema } from "../schema.js";
import { USAGE_SCHEMA_V4 } from "../schema-v4.js";
import { USAGE_SCHEMA_V6 } from "../schema-v6.js";
import { USAGE_SCHEMA_V7 } from "../schema-v7.js";
import { bootUsageWorker } from "../worker-entry.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { usageDoctorLines } from "../doctor.js";
import { DashboardClientError, errorCopy, shouldStopPolling } from "../web/client.js";
import { createFixtureDashboard } from "./fixtures/dashboard-assets.js";
import { startUsageHttpServer } from "../server.js";
import { DASHBOARD_ROUTES } from "../api-routes.js";
import { renderUsageFooter } from "../footer.js";
import { FooterAccumulator } from "../footer-state.js";

let root: string, file: string;
beforeEach(() => { root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-upgrade-")); file = join(root, "usage.db"); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function oldFile(): void {
  const db = openDb(file);
  try {
    db.exec(readFileSync(new URL("./fixtures/usage-v3.sql", import.meta.url), "utf8"));
    db.exec(USAGE_SCHEMA_V4); upgradeReportedCostSchema(db.raw); db.exec(USAGE_SCHEMA_V6); db.exec(USAGE_SCHEMA_V7);
    db.pragma("user_version=7");
    db.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (123,4,'{}')");
  } finally { db.close(); }
}

it("reports a missing file without creating it", () => {
  expect(upgradeUsage(file)).toEqual({ status: "missing" });
  expect(openDbReadOnly(file)).toBeUndefined();
});

it("leaves an empty first-start file for the normal opener", () => {
  writeFileSync(file, "");
  expect(upgradeUsage(file)).toEqual({ status: "missing" });
  expect(readFileSync(file)).toEqual(Buffer.alloc(0));
  const ledger = openUsageLedger(file);
  try { expect(ledger.health().schemaVersion).toBe(10); } finally { ledger.close(); }
});

it("refuses a version-zero database with foreign tables on upgrade and normal open", () => {
  const db = openDb(file);
  db.exec("CREATE TABLE foreign_data(value TEXT); INSERT INTO foreign_data VALUES ('fixture')");
  db.close();
  const before = readFileSync(file);
  expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "invalid-layout" });
  expect(() => openUsageLedger(file)).toThrow(/layout/i);
  expect(readFileSync(file)).toEqual(before);
});

it("upgrades an old ledger once, verifies its layout and preserves calls and readings", () => {
  oldFile();
  const before = openDbReadOnly(file)!;
  const calls = before.prepare("SELECT rowid,* FROM calls ORDER BY rowid").all();
  const readings = before.prepare("SELECT rowid,* FROM counter_snapshots ORDER BY rowid").all();
  before.close();
  expect(upgradeUsage(file)).toEqual({ status: "upgraded", from: 7, to: 10, seconds: expect.any(Number), checked: true });
  expect(upgradeUsage(file)).toEqual({ status: "current" });
  const db = openDbReadOnly(file)!;
  try {
    expect(db.pragma("user_version")).toBe(10);
    expect(db.prepare("SELECT rowid,* FROM calls ORDER BY rowid").all()).toEqual(calls);
    expect(db.prepare("SELECT rowid,* FROM counter_snapshots ORDER BY rowid").all()).toEqual(readings);
    expect(db.prepare("SELECT count(*) FROM poll_attempts WHERE state='legacy'").pluck().get()).toBe(readings.length);
  } finally { db.close(); }
});

it.each(["file", "symlink"])("fails when the WAL is still nonempty after the upgrade closes (%s)", kind => {
  oldFile();
  const opened = kind === "file" ? file : `${file}-link`;
  if (kind === "symlink") symlinkSync(file, opened);
  const wal = `${realpathSync(file)}-wal`;
  const nonempty = statSync(file);
  const realStat = nodeFs.statSync;
  const spy = vi.spyOn(nodeFs, "statSync").mockImplementation(((path, ...args) =>
    path === wal ? nonempty : realStat(path, ...args)) as typeof nodeFs.statSync);
  syncBuiltinESMExports();
  try {
    expect(upgradeUsage(opened)).toEqual({ status: "failed", reason: "checkpoint-failed" });
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
});

function onPlatform(value: NodeJS.Platform): void {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value });
  onTestFinished(() => { Object.defineProperty(process, "platform", { value: real }); });
}

it("finds a Linux process that has the ledger open through any path, without lsof", () => {
  oldFile();
  const proc = join(dirname(file), "proc"), wal = `${file}-wal`, other = join(dirname(file), "other");
  symlinkSync(dirname(file), other); writeFileSync(wal, "");
  for (const [pid, target] of [["11", join(other, basename(file))], ["12", dirname(file)], ["13", `${file}-gone`], ["16", wal]] as const) {
    mkdirSync(join(proc, pid, "fd"), { recursive: true });
    symlinkSync(target, join(proc, pid, "fd", "3"));
  }
  mkdirSync(join(proc, "14")); // Exited during the scan.
  mkdirSync(join(proc, "self", "fd"), { recursive: true });
  onPlatform("linux");
  expect(fileHolders([file, wal, `${file}-shm`], proc)).toEqual([11, 16]);
  expect(() => fileHolders([file], join(proc, "missing"))).toThrow("open-check-unavailable");
  const hidden = join(proc, "15", "fd");
  mkdirSync(hidden, { recursive: true }); chmodSync(hidden, 0);
  try {
    writeFileSync(join(proc, "15", "stat"), "15 (a) Z) S 1");
    expect(() => fileHolders([file], proc)).toThrow("open-check-failed");
    writeFileSync(join(proc, "15", "stat"), "15 (a) S) Z 1");
    expect(fileHolders([file], proc)).toEqual([11]);
  } finally { chmodSync(hidden, 0o700); }
  // Listed, but the entries can't be followed: another group, or extra capabilities.
  symlinkSync(file, join(hidden, "3")); chmodSync(hidden, 0o400);
  try {
    writeFileSync(join(proc, "15", "stat"), "15 (pi) S 1");
    expect(() => fileHolders([file], proc)).toThrow("open-check-failed");
    writeFileSync(join(proc, "15", "stat"), "15 (systemd) S 1");
    expect(fileHolders([file], proc)).toEqual([11]);
  } finally { chmodSync(hidden, 0o700); }
});

it("does not touch unrelated open files, whose mount may hang", () => {
  oldFile();
  const proc = join(dirname(file), "proc"), stuck = join(dirname(file), "stuck.txt");
  writeFileSync(stuck, ""); mkdirSync(join(proc, "11", "fd"), { recursive: true });
  symlinkSync(stuck, join(proc, "11", "fd", "3")); symlinkSync(file, join(proc, "11", "fd", "4"));
  onPlatform("linux");
  const stat = nodeFs.statSync, seen: string[] = [];
  const spy = vi.spyOn(nodeFs, "statSync").mockImplementation(((path: string, options: object) => { seen.push(String(path)); return stat(path, options); }) as typeof stat);
  syncBuiltinESMExports();
  try { expect(fileHolders([file], proc)).toEqual([11]); }
  finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(seen).toEqual([file, join(proc, "11", "fd", "4")]);
});

it("distinguishes a missing open-check tool from a failed check on macOS", () => {
  oldFile();
  onPlatform("darwin");
  const exists = nodeFs.existsSync;
  const missing = vi.spyOn(nodeFs, "existsSync").mockImplementation(path =>
    path === "/usr/sbin/lsof" || path === "/usr/bin/lsof" ? false : exists(path));
  syncBuiltinESMExports();
  try { expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "open-check-unavailable" }); }
  finally { missing.mockRestore(); syncBuiltinESMExports(); }
  const failed = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
    pid: 0, output: [], stdout: "", stderr: "private error and path", status: 2, signal: null,
  } as unknown as ReturnType<typeof childProcess.spawnSync>);
  syncBuiltinESMExports();
  try { expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "open-check-failed" }); }
  finally { failed.mockRestore(); syncBuiltinESMExports(); }
});

it.each([
  ["ENOSPC", "disk-full"], ["SQLITE_FULL", "disk-full"],
  ["EACCES", "io-error"], ["SQLITE_IOERR_WRITE", "io-error"],
  ["SQLITE_CORRUPT", "check-failed"], ["SQLITE_NOTADB", "check-failed"],
])("returns a safe reason for %s", (code, reason) => {
  oldFile();
  const open = vi.spyOn(dbCore, "openDbReadOnly").mockImplementation(() => {
    throw Object.assign(new Error(`private detail ${file}`), { code });
  });
  try { expect(upgradeUsage(file)).toEqual({ status: "failed", reason }); }
  finally { open.mockRestore(); }
});

it("distinguishes a full disk when inspecting the file", () => {
  oldFile();
  const spy = vi.spyOn(nodeFs, "realpathSync").mockImplementation((() => {
    throw Object.assign(new Error(`private ${file}`), { code: "ENOSPC" });
  }) as unknown as typeof nodeFs.realpathSync);
  syncBuiltinESMExports();
  try { expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "disk-full" }); }
  finally { spy.mockRestore(); syncBuiltinESMExports(); }
});

it("fails safely when another connection has the ledger open", () => {
  oldFile();
  const db = openDbReadOnly(file)!;
  try {
    db.prepare("SELECT count(*) FROM calls").get();
    expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "locked" });
    expect(db.pragma("user_version")).toBe(7);
  } finally { db.close(); }
  expect(upgradeUsage(file).status).toBe("upgraded");
});

it("refuses an active write transaction without changing the ledger", () => {
  oldFile();
  const db = openDb(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "locked" });
    expect(db.pragma("user_version")).toBe(7);
    db.exec("ROLLBACK");
  } finally { db.close(); }
});

it("refuses a changed old layout without blessing it", () => {
  oldFile();
  const db = openDb(file); db.exec("CREATE INDEX unexpected_fixture ON calls(ts)"); db.close();
  expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "invalid-layout" });
  const after = openDbReadOnly(file)!;
  try { expect(after.pragma("user_version")).toBe(7); } finally { after.close(); }
});

it("refuses an idle process holding the file open", async () => {
  oldFile();
  const child = spawn(process.execPath, ["-e", `require('node:fs').openSync(process.argv[1],'r');
    require('node:fs').writeSync(1,'ready\\n'); process.stdin.resume();`, file], { stdio: ["pipe", "pipe", "pipe"] });
  onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  await new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding("utf8"); let out = "";
    child.stdout.on("data", chunk => { out += chunk; if (out.includes("ready\n")) resolve(); });
    child.once("error", reject); child.once("exit", () => reject(new Error("fixture holder exited")));
  });
  expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "locked" });
  child.stdin.end(); await exited;
  expect(upgradeUsage(file)).toMatchObject({ status: "upgraded", from: 7, to: 10 });
});

it("rolls back a killed upgrade and can then upgrade the same ledger", async () => {
  oldFile();
  const original = openDbReadOnly(file)!;
  const calls = original.prepare("SELECT rowid,* FROM calls ORDER BY rowid").all();
  const readings = original.prepare("SELECT rowid,* FROM counter_snapshots ORDER BY rowid").all();
  original.close();
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/upgrade-kill-child.mjs", import.meta.url)), file],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  let output = "", errors = "";
  child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { errors += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { output += chunk; if (output.includes("migration-started\n")) resolve(); });
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`child exited before migration: ${errors}`)));
  });
  child.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);
  const db = openDbReadOnly(file)!;
  try {
    expect(db.pragma("user_version")).toBe(7);
    expect(db.prepare("SELECT rowid,* FROM calls ORDER BY rowid").all()).toEqual(calls);
    expect(db.prepare("SELECT rowid,* FROM counter_snapshots ORDER BY rowid").all()).toEqual(readings);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='poll_attempts'").get()).toBeUndefined();
  } finally { db.close(); }
  expect(upgradeUsage(file)).toMatchObject({ status: "upgraded", from: 7, to: 10, checked: true });
});

it("does not upgrade or change an old ledger through ordinary openers", () => {
  oldFile();
  const bytes = readFileSync(file);
  expect(() => openUsageLedger(file)).toThrow(/usage data needs an upgrade/i);
  expect(() => openUsageLedgerReadOnly(file)).toThrow(/usage data needs an upgrade/i);
  expect(readFileSync(file)).toEqual(bytes);
});

it("creates a current ledger on a fresh ordinary open", () => {
  const ledger = openUsageLedger(file);
  try { expect(ledger.health().schemaVersion).toBe(10); } finally { ledger.close(); }
  expect(upgradeUsage(file)).toEqual({ status: "current" });
});

it("reports an upgrade state to the worker without ingesting or repeatedly retrying", async () => {
  oldFile();
  class Port extends EventEmitter {
    events: unknown[] = [];
    closed = false;
    postMessage(event: unknown) { this.events.push(event); }
    close() { this.closed = true; }
  }
  const port = new Port(), roots = { ledgerFile: file, registryDb: join(root, "registry.db"), sessionsDir: join(root, "sessions"),
    authPath: join(root, "auth.json"), leaseDir: join(root, "leases") };
  const before = readFileSync(file);
  await bootUsageWorker(port as unknown as MessagePort, { type: "start", roots, owner: "fixture", child: false, poll: false }, {
    discover: async () => { throw new Error("must not ingest"); }, monotonicNow: () => 0,
  });
  expect(port.events).toContainEqual({ type: "error", code: "usage-upgrade-required" });
  port.emit("message", { type: "refresh" });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(port.events.filter(event => (event as { type: string }).type === "error")).toHaveLength(1);
  port.emit("message", { type: "stop" });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(port.closed).toBe(true);
  expect(readFileSync(file)).toEqual(before);
});

it("does not checkpoint an old ledger when live turn messages arrive", async () => {
  oldFile();
  const child = spawnSync(process.execPath, ["-e", `const D=require('better-sqlite3');
    const db=new D(process.argv[1]); db.pragma('journal_mode=WAL');
    db.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (456,5,'{}')"); process.exit(0);`, file], { cwd: process.cwd() });
  expect(child.status).toBe(0);
  class Port extends EventEmitter { postMessage() {} close() {} }
  const port = new Port(), roots = { ledgerFile: file, registryDb: join(root, "registry.db"), sessionsDir: join(root, "sessions"),
    authPath: join(root, "auth.json"), leaseDir: join(root, "leases") };
  const main = readFileSync(file), wal = readFileSync(`${file}-wal`);
  await bootUsageWorker(port as unknown as MessagePort, { type: "start", roots, owner: "fixture", child: false, poll: false, sessionId: "fixture" });
  expect(readFileSync(file).equals(main)).toBe(true);
  expect(readFileSync(`${file}-wal`).equals(wal)).toBe(true);
  port.emit("message", { type: "live-entry", entryId: "new" });
  port.emit("message", { type: "stop" });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(readFileSync(file)).toEqual(main);
  expect(readFileSync(`${file}-wal`)).toEqual(wal);
});

it("does not write or checkpoint an old ledger during forced-stop cleanup", () => {
  oldFile();
  const child = spawnSync(process.execPath, ["-e", `const D=require('better-sqlite3');
    const db=new D(process.argv[1]); db.pragma('journal_mode=WAL');
    db.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (456,5,'{}')"); process.exit(0);`, file], { cwd: process.cwd() });
  expect(child.status).toBe(0);
  const main = readFileSync(file), wal = readFileSync(`${file}-wal`);
  releaseUsageProcessLeases(file, "fixture");
  expect(readFileSync(file)).toEqual(main);
  expect(readFileSync(`${file}-wal`)).toEqual(wal);
});

it("still releases this process's leases on a current ledger", () => {
  const ledger = openUsageLedger(file); ledger.close();
  const db = openDb(file);
  db.prepare("INSERT INTO leases(name,owner,owner_pid,owner_host) VALUES ('ingest',?,?,?)").run("fixture", process.pid, hostname());
  db.close();
  releaseUsageProcessLeases(file, "fixture");
  const after = openDbReadOnly(file)!;
  try { expect(after.prepare("SELECT owner FROM leases WHERE name='ingest'").pluck().get()).toBeNull(); }
  finally { after.close(); }
});

it("settles dashboard and doctor on one actionable upgrade state", () => {
  oldFile();
  expect(() => openDashboardReader(file, { instanceId: "fixture", serverBuild: "fixture", now: () => 1, calibrationMode: () => "auto" }))
    .toThrow("upgrade-required");
  const error = new DashboardClientError("upgrade-required");
  expect(errorCopy(error)).toContain("Usage data needs an upgrade");
  expect(errorCopy(error)).toContain("usage-upgrade.mjs");
  expect(errorCopy(error)).toMatch(/stop.*back up.*-wal.*run/i);
  expect(shouldStopPolling(error)).toBe(true);
  const diagnosis = usageDoctorLines({ health: null, counter: null, backfill: "failed", reconciliation: null, errorCode: "usage-upgrade-required" },
    { calibration: "auto", footer: true, counterPoll: true });
  expect(diagnosis.ok).toBe(false);
  expect(diagnosis.lines.join("\n")).toContain("usage-upgrade.mjs");
});

it("serves a settled upgrade error while the footer remains usable", async () => {
  oldFile();
  const options = { instanceId: "fixture", serverBuild: "fixture", now: () => 1, calibrationMode: () => "auto" as const };
  const secret = randomBytes(32).toString("base64url");
  const server = await startUsageHttpServer({ ...options, secret, reader: undefined, routes: DASHBOARD_ROUTES,
    dashboardDir: createFixtureDashboard(undefined, join(root, "assets")), retryOpenReader: () => openDashboardReader(file, options) });
  const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string; cookie?: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path, headers, agent: false }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }));
    });
    req.on("error", reject); req.end();
  });
  try {
    const mint = await get("/local/bootstrap-nonce", { Authorization: `Bearer ${secret}` });
    expect(mint.status).toBe(200);
    const boot = await get(`/bootstrap?nonce=${JSON.parse(mint.body).data.nonce}`);
    expect(boot.status).toBe(303);
    const response = await get("/api/overview", { Cookie: boot.cookie! });
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: "upgrade-required", message: expect.stringContaining("usage-upgrade.mjs") } });
    const footer = renderUsageFooter({ cwd: "fixture", branch: null, sessionName: null, modelId: "fixture-model", thinking: "off",
      context: { percent: 5, contextWindow: 1000 }, subscription: true, totals: new FooterAccumulator().snapshot(),
      counter: { availability: "unavailable", snapshot: null }, statuses: new Map() }, 100);
    expect(footer.join(" ")).toContain("fixture-model");
  } finally { await server.close(); }
});

it("refuses an unknown future version without exposing data or paths", () => {
  oldFile();
  const db = openDb(file);
  db.pragma("user_version=99"); db.pragma("journal_mode=DELETE"); db.close();
  const before = readFileSync(file);
  expect(upgradeUsage(file)).toEqual({ status: "failed", reason: "unsupported-version" });
  expect(readFileSync(file)).toEqual(before);
});
