// Install the arrival fixture's filesystem doubles before runtime imports.
import { contextRelocateFixture, destination, id } from "./fixtures/stopped-relocate";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { paths } from "@spider/db-core";
import * as processLocks from "@spider/herdr/sessions/registry";
import { createHostSessionFixture } from "../../../host/src/__tests__/fixtures/pi-events";
import { registerAdmission, type AdmissionPorts } from "../../../host/src/roam/admission";
import { createLocalRuntime, type LocalIO } from "../relocate/local";
import type { MovingHome, PlacementV1, RelocateAdapterOptions, RunningHome, SessionId, V0Result } from "../relocate/types";
import { DEFAULT_LIMITS } from "../contracts";
import { openJournal } from "../journal";
import { readManagedPlacementValue } from "../relocate/local-records";
import { deferred } from "./relocate-fakes";

it("stops an agent whose stale activation read races with a move", async () => {
  const machineId = "11111111-1111-4111-8111-111111111111";
  const box = createReplica("global", machineId);
  const root = box.root, file = join(root, "session.jsonl"), originalRoot = paths.globalRoot;
  onTestFinished(() => { paths.globalRoot = originalRoot; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); box.close(); });
  paths.globalRoot = root;
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const sessionId = "activation-stop" as SessionId;
  const running: RunningHome = { sessionId, machineId, destination: null, epoch: 3, state: "running", moveId: null, updatedAt: 1 };
  const moving: MovingHome = { ...running, epoch: 4, state: "moving", moveId: "v0-test" as never,
    destination: "22222222-2222-4222-8222-222222222222", updatedAt: 11 };
  const placement: PlacementV1 = { version: 1, logicalPath: null, nativeOrigin: null, sessionId, machineId,
    historyMachine: machineId, cwd: root, file, stores: ["worktree:fixture:box", "repo:fixture"] };
  const actor = createHostSessionFixture({ cwd: root, sessionId, sessionFile: file, hasUI: false });
  const pid = process.pid + 1, bootId = "fixture-boot", startIdentity = "fixture-birth";
  const owner = { pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null, bootId, identity: { pid, startIdentity } };
  const reading = deferred(), finishRead = deferred();
  const polling = deferred(), poll = deferred();
  const queued = deferred(), closing = deferred();
  let sampled = false, inReturn = false, claimed = false, exited = false;
  let startup: Promise<void> | undefined, quit: Promise<void> | undefined, stopping: ReturnType<typeof runtime.stop> | undefined;
  let activated: V0Result<void> | undefined;
  const limits = { ...DEFAULT_LIMITS, readyMs: 5_000 };
  const options = { root, config: { machineId }, globalDb: box.db, limits,
    journal: openJournal(join(root, "roam", "journal.db")), clock: { now: () => Date.now(), later(ms: number, fn: () => void) {
      const timer = setTimeout(fn, ms); return () => clearTimeout(timer);
    } }, homes: { async read() {
      if (!sampled) { sampled = true; reading.resolve(); await finishRead.promise; return running; }
      return moving;
    } } } as unknown as RelocateAdapterOptions;
  const emit = async (name: string, event: object) => { for (const fn of actor.hooks.get(name) ?? []) await fn(event, actor.ctx); };
  const io: LocalIO = {
    inspect: async () => claimed ? owner : null, bootId: async () => bootId,
    probe: async () => exited ? { kind: "absent" } : { kind: "live", startIdentity, pi: true },
    tree: async () => ({ descendants: [], groups: [] }), groupBlockers: async () => [], writerBlockers: async () => [],
    terminals: async () => exited ? [] : [{ state: "live", owned: true, pid, terminal: "fixture" }],
    removeStaleLock: async () => { throw Error("unexpected stale lock"); }, launch: async () => { throw Error("unexpected launch"); },
    shutdown: async () => ({ delivered: false, transport: { name: "Error", code: "ENOENT", message: "not listening" } }),
    signal: async (_, signal) => {
      expect(signal).toBe("SIGTERM");
      quit = emit("session_shutdown", { reason: "quit" }).then(() => { exited = true; });
    },
    pause: async () => { polling.resolve(); await poll.promise; },
  };
  const runtime = createLocalRuntime(options, io);
  const realLock = processLocks.withProcessLock;
  vi.spyOn(processLocks, "withProcessLock").mockImplementation((r, key, work, opts) => {
    const result = realLock(r, key, work, opts);
    if (r === join(root, "herdr") && key === `v0-state:${sessionId}` && inReturn) queued.resolve();
    return result;
  });
  const ports: AdmissionPorts = {
    expectedEpoch: null, localMachine: async () => machineId, knownParticipant: () => false, warnOnce: () => {},
    load: async () => { throw Error("unexpected legacy load"); },
    lock: async () => { claimed = true; return async () => { claimed = false; }; },
    v0Lookup: async () => ({ kind: "managed", home: running }),
    v0Ready: async () => {
      activated = await runtime.activate(running, placement);
      if (!activated.ok) throw Error(activated.refusal.code);
      throw Error("moving home should forbid activation");
    },
  };
  const admission = registerAdmission(actor.pi as never, ports);
  actor.pi.on("session_shutdown", async () => { closing.resolve(); await admission.close(); });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    startup = emit("session_start", {});
    await Promise.race([reading.promise, startup.then(() => { throw Error("startup missed the barrier"); })]);
    await vi.advanceTimersByTimeAsync(1);
    stopping = runtime.stop(sessionId, moving);
    await Promise.race([polling.promise, stopping.then(result => { throw Error(`stop missed wait-exit: ${JSON.stringify(result)}`); })]);
    await closing.promise;
    inReturn = true;
    finishRead.resolve();
    await Promise.race([queued.promise, startup.then(() => { throw Error("activation never queued behind Stop"); })]);
    expect(exited).toBe(false);
    // The fallback drives the old implementation to Stop's deadline, making
    // its actual wait-exit refusal visible instead of hanging the test.
    await vi.advanceTimersByTimeAsync(1_200);
    if (!exited) await vi.advanceTimersByTimeAsync(limits.readyMs);
    poll.resolve();
    expect(await stopping).toEqual({ ok: true, value: undefined });
    await quit;
    expect(exited).toBe(true);
    expect(activated).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
  } finally {
    finishRead.resolve();
    if (!exited) await vi.advanceTimersByTimeAsync(limits.readyMs);
    poll.resolve();
    await stopping;
    await startup;
    await quit;
    await admission.close();
  }
});

it("activates once after a briefly held state lock is released", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true, realNativeLaunch: true, startupRows: true });
  const moved = await f.relocate();
  if (!moved.ok || moved.value.home.state !== "running" || !("placement" in moved.value)) throw Error("expected running arrival");
  const { home, placement } = moved.value;
  expect(home.machineId).toBe(destination);
  expect(await f.onBox(() => f.target.adapters.ports.activate(home, placement))).toEqual({ ok: true, value: undefined });
  let entries = 0;
  await f.onBox(async () => {
    const entered = deferred(), release = deferred(), queued = deferred();
    const held = processLocks.withProcessLock(join(f.box.root, "herdr"), `v0-state:${id}`, async () => {
      entered.resolve(); await release.promise;
    });
    onTestFinished(async () => { release.resolve(); await held.catch(() => {}); vi.useRealTimers(); });
    await entered.promise;
    const realLock = processLocks.withProcessLock;
    vi.spyOn(processLocks, "withProcessLock").mockImplementation((root, key, work, options) => {
      const result = realLock(root, key, async () => { entries++; return work(); }, options);
      if (root === join(f.box.root, "herdr") && key === `v0-state:${id}`) queued.resolve();
      return result;
    });
    const clock = f.target.options.clock, later = clock.later;
    let retrying = false;
    vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
      if (ms === 100) retrying = true;
      return later(ms, fn);
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let activation: Promise<V0Result<void>> | undefined;
    try {
      activation = f.target.adapters.ports.activate(home, placement);
      await queued.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(retrying).toBe(true);
      release.resolve();
      await held;
      f.advance(100);
      expect(await activation).toEqual({ ok: true, value: undefined });
    } finally {
      release.resolve();
      await held;
      f.advance(f.config.limits.readyMs);
      await activation;
      vi.useRealTimers();
    }
  });
  expect(f.membership(true)).toEqual({ epoch: home.epoch, state: "active" });
  expect(entries).toBe(1);
});

it("refuses without writing when the state lock stays busy", async () => {
  const machineId = "11111111-1111-4111-8111-111111111111", box = createReplica("global", machineId);
  const entered = deferred(), release = deferred();
  let held: Promise<void> | undefined;
  onTestFinished(async () => { release.resolve(); await held?.catch(() => {}); vi.useRealTimers(); vi.restoreAllMocks(); box.close(); });
  const sessionId = "busy-activation" as SessionId;
  const home: RunningHome = { sessionId, machineId, destination: null, epoch: 1, state: "running", moveId: null, updatedAt: 1 };
  const placement: PlacementV1 = { version: 1, logicalPath: null, nativeOrigin: null, sessionId, machineId,
    historyMachine: machineId, cwd: box.root, file: join(box.root, "session.jsonl"), stores: ["worktree:fixture:box", "repo:fixture"] };
  held = processLocks.withProcessLock(join(box.root, "herdr"), `v0-state:${sessionId}`, async () => {
    entered.resolve(); await release.promise;
  });
  await entered.promise;
  const realLock = processLocks.withProcessLock, queued = deferred();
  let work = 0;
  vi.spyOn(processLocks, "withProcessLock").mockImplementation((root, key, run, opts) => {
    const result = realLock(root, key, async () => { work++; return run(); }, opts);
    if (root === join(box.root, "herdr") && key === `v0-state:${sessionId}`) queued.resolve();
    return result;
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const options = { root: box.root, config: { machineId }, globalDb: box.db, limits: { ...DEFAULT_LIMITS, readyMs: 2_500 },
    clock: { now: () => Date.now(), later(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    homes: { read: async () => home } } as unknown as RelocateAdapterOptions;
  const activation = createLocalRuntime(options, {} as LocalIO).activate(home, placement);
  try {
    await queued.promise;
    await vi.advanceTimersByTimeAsync(2_500);
    const result = await activation;
    expect(result.ok).toBe(false);
    if (result.ok) throw Error("busy activation succeeded");
    expect(["install-failed", "start-pending"]).toContain(result.refusal.code);
    expect(work).toBe(0);
    expect(readManagedPlacementValue(box.db, sessionId)).toBeUndefined();
    expect(box.db.prepare("SELECT * FROM roam_locations WHERE session_id=?").get(sessionId)).toBeUndefined();
  } finally {
    release.resolve();
    await held;
    await activation;
  }
});

it("does not retry a lock-occupied error from inside activation", async () => {
  const machineId = "11111111-1111-4111-8111-111111111111", box = createReplica("global", machineId);
  onTestFinished(() => { vi.restoreAllMocks(); box.close(); });
  const sessionId = "inner-lock-error" as SessionId;
  const home: RunningHome = { sessionId, machineId, destination: null, epoch: 1, state: "running", moveId: null, updatedAt: 1 };
  const placement: PlacementV1 = { version: 1, logicalPath: null, nativeOrigin: null, sessionId, machineId,
    historyMachine: machineId, cwd: box.root, file: join(box.root, "session.jsonl"), stores: ["worktree:fixture:box", "repo:fixture"] };
  let reads = 0, now = 0;
  const options = { root: box.root, config: { machineId }, globalDb: box.db, limits: { ...DEFAULT_LIMITS, readyMs: 2_500 },
    clock: { now: () => now, later(ms: number, fn: () => void) {
      if (ms !== 100) return () => {};
      const handle = setImmediate(() => { now += ms; fn(); });
      return () => clearImmediate(handle);
    } }, homes: { async read() {
      if (++reads === 1) return home;
      throw Object.assign(new Error("inner lock busy"), { code: "lock-occupied" });
    } } } as unknown as RelocateAdapterOptions;
  const result = await createLocalRuntime(options, {} as LocalIO).activate(home, placement);
  expect(result).toMatchObject({ ok: false, refusal: { code: "install-failed" } });
  expect(reads).toBe(2);
  expect(readManagedPlacementValue(box.db, sessionId)).toBeUndefined();
});
