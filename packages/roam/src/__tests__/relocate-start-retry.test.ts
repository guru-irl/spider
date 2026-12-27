// Install fixture filesystem doubles before runtime imports capture them.
import { contextRelocateFixture, destination, id } from "./fixtures/stopped-relocate";
import { expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { CoreIdentity } from "@spider/herdr/contracts";
import * as hc from "@spider/herdr/client/hc";
import * as processLocks from "@spider/herdr/sessions/registry";
import { createLocalIO, createLocalRuntime } from "../relocate/local";
import { MoveRefusal } from "../relocate/logical-path";
import { LedgerRefusal } from "../relocate/ledger-gate";
import * as sessionFile from "../session-file";
import * as deployAdmission from "../deploy-admission";
import type { LegacySessionPlacement } from "../relocate/types";
import { join } from "node:path";
import { deferred } from "./relocate-fakes";

type Fixture = Awaited<ReturnType<typeof contextRelocateFixture>>;

// Advance only when the production retry wait is armed, not while a lock is held.
function advanceRetries(f: Fixture, expireAfter?: number) {
  const clock = f.target.options.clock, later = clock.later;
  let waits = 0;
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
    const cancel = later(ms, fn);
    if (ms === 100) setImmediate(() => f.advance(++waits === expireAfter ? f.config.limits.readyMs : 100));
    return cancel;
  });
  return () => waits;
}

it("retries a transient pre-spawn core failure during the same move", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let attempts = 0;
  f.onCoreLookup(() => { if (++attempts === 1) throw new Error("Temporary core lookup failure"); });
  advanceRetries(f);
  f.hooks((input, run) => input.kind === "confirm" && !f.launches.length
    ? Promise.resolve({ ok: false, refusal: { code: "home-conflict", message: "No launch", nextStep: "Retry." } }) : run());
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" } } });
  expect(attempts).toBe(2);
  expect(f.launches).toEqual([destination]);
  expect(await f.onBox(() => f.target.adapters.supervisor.owner(id))).toMatchObject({ kind: "live" });
  expect(log.mock.calls.filter(([line]) => String(line).includes("Temporary core lookup failure"))).toHaveLength(1);
});

it("never relaunches after a lost reply from an entered spawn", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  f.afterSpawn(() => { throw new Error("Launch reply lost"); });
  let startReply: unknown;
  f.hooks(async (input, run) => { const result = await run(); if (input.kind === "start") startReply = result; return result; });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" } } });
  expect(startReply).toMatchObject({ ok: false, refusal: { code: "start-pending", message: "The launch reply is pending; retry without starting another copy." } });
  expect(f.launches).toEqual([destination]);
  expect(await f.onBox(() => f.target.adapters.supervisor.owner(id))).toMatchObject({ kind: "live" });
  expect(log.mock.calls.filter(([line]) => String(line).includes("Launch reply lost"))).toHaveLength(1);
});

it("reports a persistent pre-spawn failure once when readiness expires", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  expect(f.exitOwner(destination)).toBe(true);
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let attempts = 0;
  f.onCoreLookup(() => { attempts++; throw new Error("Core lookup unavailable"); });
  advanceRetries(f, 2);
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: expect.stringMatching(/ran out of readiness time.*Core lookup unavailable/) } });
  expect(attempts).toBeGreaterThan(1);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Core lookup unavailable"))).toHaveLength(1);
});

it("keeps the last reason if readiness expires inside a later spawn guard", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  expect(f.exitOwner(destination)).toBe(true);
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let attempts = 0;
  f.onCoreLookup(() => {
    if (++attempts === 1) throw new Error("Core briefly unavailable");
    f.advance(f.config.limits.readyMs);
  });
  advanceRetries(f);
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: expect.stringMatching(/ran out of readiness time.*Core briefly unavailable/) } });
  expect(attempts).toBe(2);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Core briefly unavailable"))).toHaveLength(1);
});

it("retries a transient state-lock error before launch is called", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const withLock = processLocks.withProcessLock;
  let inStart = false, faulted = false;
  vi.spyOn(processLocks, "withProcessLock").mockImplementation(async (root, key, work, options) => {
    if (inStart && !faulted && root === join(f.box.root, "herdr") && key === `v0-state:${id}`) {
      faulted = true;
      throw new Error("Temporary state lock failure");
    }
    return withLock(root, key, work, options);
  });
  advanceRetries(f);
  f.hooks(async (input, run) => {
    if (input.kind === "confirm" && !f.launches.length) return { ok: false, refusal: { code: "home-conflict", message: "No launch", nextStep: "Retry." } };
    if (input.kind !== "start") return run();
    inStart = true;
    try { return await run(); } finally { inStart = false; }
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(faulted).toBe(true);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Temporary state lock failure"))).toHaveLength(1);
});

it("refuses a changed home before retrying a failed native lookup", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const waiting = deferred(), clock = f.target.options.clock, later = clock.later;
  let attempts = 0;
  f.onCoreLookup(() => { attempts++; throw new Error("Temporary core lookup failure"); });
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
    const cancel = later(ms, fn);
    if (ms === 100) waiting.resolve();
    return cancel;
  });
  f.hooks((input, run) => input.kind === "confirm" && !f.launches.length
    ? Promise.resolve({ ok: false, refusal: { code: "home-unavailable", message: "No launch", nextStep: "Retry." } }) : run());
  const move = f.relocate();
  try {
    expect(await Promise.race([waiting.promise.then(() => "waiting"), move])).toBe("waiting");
    const home = await f.target.homes.read(id);
    if (home?.state !== "running") throw new Error("Expected a committed home");
    f.writeBoxHome({ ...home, state: "stopped", epoch: home.epoch + 1 });
    f.advance(100);
    expect(await move).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
    expect(attempts).toBe(1);
    expect(f.launches).toEqual([]);
    expect(log.mock.calls.filter(([line]) => String(line).includes("Temporary core lookup failure"))).toHaveLength(1);
  } finally { f.advance(f.config.limits.readyMs); await move; }
});

it("logs a busy arrival read once even when the start succeeds", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const prepare = Database.prototype.prepare;
  let inStart = false, faulted = false;
  vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql) {
    if (inStart && !faulted && this.name.startsWith(join(f.box.root, "roam", "stores") + "/") && sql.startsWith("SELECT origin_machine FROM sessions")) {
      faulted = true;
      throw new Database.SqliteError("Busy receiving store", "SQLITE_BUSY");
    }
    return prepare.call(this, sql);
  });
  advanceRetries(f);
  f.hooks(async (input, run) => {
    if (input.kind === "confirm" && !f.launches.length) return { ok: false, refusal: { code: "home-conflict", message: "No launch", nextStep: "Retry." } };
    if (input.kind !== "start") return run();
    inStart = true;
    try { return await run(); } finally { inStart = false; }
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(faulted).toBe(true);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("The linked project or repo is busy."))).toHaveLength(1);
});

it("does not infer pre-spawn proof from an unknown launcher", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let attempts = 0, startReply: unknown;
  f.beforeSpawn(() => { attempts++; throw new Error("Unknown launch outcome"); });
  advanceRetries(f);
  f.hooks(async (input, run) => {
    if (input.kind === "start") return startReply = await run();
    if (input.kind === "confirm") return { ok: false, refusal: { code: "home-conflict", message: "No launch", nextStep: "Retry." } };
    return run();
  });
  expect(await f.relocate()).toMatchObject({ ok: false });
  expect(startReply).toMatchObject({ ok: false, refusal: { code: "start-pending", message: "The launch reply is pending; retry without starting another copy." } });
  expect(attempts).toBe(1);
  expect(f.launches).toEqual([]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Unknown launch outcome"))).toHaveLength(1);
});

it("preserves readiness time when a slow transcript check fails before spawn", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const inspect = sessionFile.inspectSession;
  let inStart = false, faulted = false;
  vi.spyOn(sessionFile, "inspectSession").mockImplementation(async (...args) => {
    if (inStart && args[0] === f.boxTranscript && !faulted) {
      faulted = true;
      f.advance(f.config.limits.readyMs + 1);
      throw new Error("Transcript read interrupted");
    }
    return inspect(...args);
  });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  advanceRetries(f);
  f.hooks(async (input, run) => {
    if (input.kind === "confirm" && !f.launches.length) return { ok: false, refusal: { code: "home-conflict", message: "No launch", nextStep: "Retry." } };
    if (input.kind !== "start") return run();
    inStart = true;
    try { return await run(); } finally { inStart = false; }
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(faulted).toBe(true);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Transcript read interrupted"))).toHaveLength(1);
});

it("scrubs a private pre-spawn error from the log and refusal", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  expect(f.exitOwner(destination)).toBe(true);
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  f.onCoreLookup(() => { throw new Error("password=synthetic-secret"); });
  advanceRetries(f, 2);
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: expect.stringContaining("[private error message omitted]") } });
  const lines = log.mock.calls.map(([line]) => String(line)).filter(line => line.includes("[private error message omitted]"));
  expect(lines).toHaveLength(1);
  expect(JSON.stringify({ result, lines })).not.toContain("synthetic-secret");
  expect(f.launches).toEqual([destination]);
});

it("only the native pre-spawn path supplies proof that launch was not issued", async () => {
  const f = await contextRelocateFixture();
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  await f.onBox(async () => {
    const io = createLocalIO(f.target.options), coreError = new Error("core failed"), guardError = new Error("guard failed");
    const core = vi.spyOn(hc, "observeCoreIdentity").mockRejectedValueOnce(coreError).mockResolvedValue({
      coreId: "fixture-core", sessionNamespace: "fixture", socket: "/fixture.sock",
    } as CoreIdentity);
    await expect(io.launch({ home, placement })).rejects.toMatchObject({ name: "LaunchNotIssued", cause: coreError });
    await expect(io.launch({ home, placement }, async () => { throw guardError; })).rejects.toMatchObject({ name: "LaunchNotIssued", cause: guardError });
    const refusal = new MoveRefusal("home-conflict", "The home changed.");
    await expect(io.launch({ home, placement }, async () => { throw refusal; })).rejects.toBe(refusal);
    const ledgerRefusal = new LedgerRefusal();
    await expect(io.launch({ home, placement }, async () => { throw ledgerRefusal; })).rejects.toBe(ledgerRefusal);
    const admissionError = new Error("admission outcome unknown");
    await expect(io.launch({ home, placement }, undefined, undefined, async () => { throw admissionError; })).rejects.toBe(admissionError);
    const spawnError = new Error("spawn outcome unknown");
    vi.mocked(hc.invokeCli).mockImplementation(async (_binary, argv) => {
      if (argv[0] === "ls") return { terminals: [] };
      if (argv[0] === "run") throw spawnError;
      throw new Error("Unexpected core operation");
    });
    await expect(io.launch({ home, placement }, undefined, undefined, spawn => spawn())).rejects.toBe(spawnError);
    core.mockRestore();
  });
});

it("reports a still-held file lease when readiness expires", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  expect(f.exitOwner(destination)).toBe(true);
  f.holdFileLease();
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const waits = advanceRetries(f, 2);
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: expect.stringContaining("The exact session file is still leased.") } });
  expect(waits()).toBe(2);
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("The exact session file is still leased."))).toHaveLength(1);
});

it("keeps a maintenance refusal when admission closes before spawn", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw new Error("Expected a running arrival");
  const { home, placement } = moved.value;
  expect(f.exitOwner(destination)).toBe(true);
  vi.spyOn(deployAdmission, "readAdmission").mockResolvedValue({ state: "valid", mode: "closed", run: null, generation: 0 });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const result = await f.onBox(() => f.target.adapters.ports.start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: "Maintenance prevents a new session start." } });
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Maintenance prevents a new session start"))).toHaveLength(1);
});

it("does not retry after state-lock release fails following a launch", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const withLock = processLocks.withProcessLock;
  let inStart = false, faulted = false;
  vi.spyOn(processLocks, "withProcessLock").mockImplementation(async (root, key, work, options) => {
    const value = await withLock(root, key, work, options);
    if (inStart && !faulted && root === join(f.box.root, "herdr") && key === `v0-state:${id}`) {
      faulted = true;
      throw new Error("State lock release failed");
    }
    return value;
  });
  f.hooks(async (input, run) => {
    if (input.kind !== "start") return run();
    inStart = true;
    try { return await run(); } finally { inStart = false; }
  });
  const result = await f.relocate();
  expect(faulted).toBe(true);
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" } } });
  expect(f.launches).toEqual([destination]);
  expect(log.mock.calls.filter(([line]) => String(line).includes("State lock release failed"))).toHaveLength(1);
});

it("logs but does not retry an uncertain legacy launch", async () => {
  const f = await contextRelocateFixture();
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running") throw new Error("Expected a running arrival");
  const home = { ...moved.value.home, moveId: null };
  const placement: LegacySessionPlacement = { sessionId: id, machineId: destination, repoKey: "repo", workspaceId: "workspace",
    repository: f.arrival, cwd: f.arrival, file: f.boxTranscript, stores: [], historyMachine: destination };
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let attempts = 0;
  const options = { ...f.target.options, homes: { ...f.target.options.homes, read: async () => home } };
  const io = { ...createLocalIO(options), inspect: async () => null, terminals: async () => [], writerBlockers: async () => [],
    launch: async () => { attempts++; throw new Error("Legacy launch reply lost"); } };
  vi.mocked(createLocalRuntime).mockRestore();
  const result = await f.onBox(() => createLocalRuntime(options, io).start(home, placement));
  expect(result).toMatchObject({ ok: false, refusal: { code: "start-pending", message: "The launch reply is pending; retry without starting another copy." } });
  expect(attempts).toBe(1);
  expect(log.mock.calls.filter(([line]) => String(line).includes("Legacy launch reply lost"))).toHaveLength(1);
});
