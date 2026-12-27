import * as childProcess from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { USAGE_PROCESS_CHECK_TIMEOUT_MS } from "../server-lifecycle.js";
import { publishServerIntent, readServerRecord, writeServerRecord } from "../server-lock.js";
import { ensureUsageServer, usableUsageNode, usageProcessIdentity, type UsageServerLaunchOptions } from "../server-runtime.js";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>() }));

let root: string;
let options: UsageServerLaunchOptions;
beforeAll(async () => {
  expect(await usableUsageNode(Date.now() + USAGE_PROCESS_CHECK_TIMEOUT_MS)).toBe(true);
});
beforeEach(async () => {
  root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-launch-"));
  options = {
    bundleUrl: join(root, "never-ready.mjs"),
    lockFile: join(root, "lock.json"),
    roots: {
      registryDb: join(root, "registry.db"), sessionsDir: join(root, "sessions"),
      ledgerFile: join(root, "ledger.db"), authPath: join(root, "auth.json"), leaseDir: join(root, "lease"),
    },
    serverBuild: "synthetic@2026-10-05T00:00:00Z",
    calibrationMode: "off",
  };
  await writeFile(options.bundleUrl, "setInterval(() => {}, 1000)");
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("reports not ready without starting a server when admission spends the budget alone", async () => {
  // Use one clock for the deadline and its timer so the timer cannot wake a millisecond early.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const spawn = vi.spyOn(childProcess, "spawn");
  const start = performance.now();
  const launch = ensureUsageServer(options, { deadlineMs: 300 });
  await launch.catch(() => {});
  expect(performance.now() - start).toBeLessThan(2000);
  expect(spawn.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes("--spider-usage-server"))).toHaveLength(0);
  await expect(launch).rejects.toThrow(/^usage-server-not-ready$/);
});

it("reports busy when a live launcher holds the guard for the entire budget", async () => {
  const guard = `${options.lockFile}.guard`;
  const owner = { version: 1, instanceId: "b".repeat(32), pid: process.pid,
    processIdentity: await usageProcessIdentity(process.pid), createdAt: Date.now() };
  expect(owner.processIdentity).toBeDefined();
  await writeServerRecord(guard, owner, true);

  await expect(ensureUsageServer(options, { deadlineMs: 600 })).rejects.toThrow(/^usage-server-busy$/);
  expect(await readServerRecord(guard)).toEqual(owner);
});

it.each(["unknown version", "unsafe mode"])("keeps a live lock with %s and reports busy", async kind => {
  const owner = { version: kind === "unknown version" ? 2 : 1, instanceId: "a".repeat(32), pid: process.pid,
    processIdentity: await usageProcessIdentity(process.pid), createdAt: Date.now() - 20_000,
    port: null, secret: "s".repeat(43) };
  expect(owner.processIdentity).toBeDefined();
  await writeServerRecord(options.lockFile, owner);
  if (kind === "unsafe mode") await chmod(options.lockFile, 0o644);
  const spawn = vi.spyOn(childProcess, "spawn");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setTimerTickMode("nextTimerAsync");

  await expect(ensureUsageServer(options, { deadlineMs: 1200 })).rejects.toThrow(/^usage-server-busy$/);
  expect(JSON.parse(await readFile(options.lockFile, "utf8"))).toEqual(owner);
  expect(spawn.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes("--spider-usage-server"))).toHaveLength(0);
});

it("publishes no intent and reports not ready when its deadline has already passed", async () => {
  const file = join(root, "intent.json");
  const record = { instanceId: "c".repeat(32), pid: process.pid, processIdentity: await usageProcessIdentity(process.pid) };
  await expect(publishServerIntent(file, record, () => false, Date.now() - 1)).rejects.toThrow(/^usage-server-not-ready$/);
  expect(await readServerRecord(file)).toBeUndefined();
  expect(await readServerRecord(`${file}.guard`)).toBeUndefined();
});

it("reports busy when another live publisher holds the intent guard until the deadline", async () => {
  const file = join(root, "intent.json");
  const owner = { version: 1, instanceId: "d".repeat(32), pid: process.pid,
    processIdentity: await usageProcessIdentity(process.pid), createdAt: Date.now() };
  await writeServerRecord(`${file}.guard`, owner, true);
  const record = { instanceId: "c".repeat(32), pid: process.pid, processIdentity: owner.processIdentity };
  await expect(publishServerIntent(file, record, () => false, Date.now() + 100)).rejects.toThrow(/^usage-server-busy$/);
  expect(await readServerRecord(file)).toBeUndefined();
  expect(await readServerRecord(`${file}.guard`)).toEqual(owner);
});
