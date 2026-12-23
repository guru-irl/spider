import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UsageRuntime, supportsUsageWorkers, type UsageRuntimeOptions } from "../runtime.js";
import { usageDoctorLines } from "../doctor.js";
import type { PanelUsage, UsageWorkerCommand, UsageWorkerEvent } from "../protocol.js";
import { computePace } from "../billing-pace.js";

class FakeWorker extends EventEmitter {
  commands: unknown[] = [];
  terminations = 0;
  postMessage(command: unknown) { this.commands.push(command); }
  unref() {}
  async terminate() { this.terminations++; return 0; }
}
const roots = { registryDb: "fixture/registry.db", sessionsDir: "fixture/sessions", ledgerFile: "fixture/usage.db", authPath: "fixture/auth.json", leaseDir: "fixture/leases" };
const snapshot: UsageWorkerEvent = { type: "snapshot", health: { schemaVersion: 1, calls: 3, sources: 1, parseErrors: 0, sourceErrors: 0, unpricedModels: [], aggregateCalls: 0, lastIngestAt: 1 }, counter: { availability: "disabled", role: "inactive", lastAttemptAt: null, lastSuccessAt: null, nextPollAt: null, snapshotAgeMs: null, errorCode: null, notice: null, latest: null }, backfill: "complete", reconciliation: { windowStart: 0, windowEnd: 1, computedAIC: 0, counterAIC: null, gap: null, ratio: null, unpricedCalls: 0, estimated: true } };
let instances: UsageRuntime[];
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden"); })); instances = []; });
afterEach(async () => { const stops = instances.map(r => r.stop()); await vi.advanceTimersByTimeAsync(2000); await Promise.all(stops); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function fixture(extra: Partial<UsageRuntimeOptions> = {}) {
  const worker = new FakeWorker();
  const factory = vi.fn(() => worker as any);
  const changed = vi.fn();
  const runtime = new UsageRuntime({ bundleUrl: new URL("file:///fixture/dist/extension.js?build=123"), roots, child: false, workerFactory: factory, onSnapshot: changed, ...extra });
  instances.push(runtime);
  return { runtime, factory, worker, changed };
}
const panelCommands = (worker: FakeWorker) => worker.commands.filter((value): value is Extract<UsageWorkerCommand, { type: 'panel-usage' }> => (value as UsageWorkerCommand).type === 'panel-usage');
const panelValue = (at = Date.now()): PanelUsage => ({ monthCost: { credits: 5, label: '5' },
  pace: computePace({ now: at, snapshots: [], budget: 5000, correctedMonth: 100, correctedWindow: 10 }), updatedAt: null });
async function panelFixture() {
  const f = fixture({ supportsWorkers: () => true }); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0); return f;
}
function reply(worker: FakeWorker, index = 0, data: PanelUsage | null = panelValue()) {
  worker.emit('message', { type: 'panel-usage', requestId: panelCommands(worker)[index]!.requestId, data });
}
it('reports the original sample time to pending and late subscribers', async () => {
  const f = await panelFixture(), at = Date.now();
  const first = f.runtime.readPanel(at, 'human');
  const pending = f.runtime.readPanel(at + 1000, 'human');
  reply(f.worker, 0, panelValue(at));
  expect(await first).toMatchObject({ sampledAt: at });
  expect(await pending).toMatchObject({ sampledAt: at });
  expect(await f.runtime.readPanel(at + 29999, 'human')).toMatchObject({ sampledAt: at });
  expect(panelCommands(f.worker)).toHaveLength(1);
  const next = f.runtime.readPanel(at + 30000, 'human');
  reply(f.worker, 1, panelValue(at + 30000));
  expect(await next).toMatchObject({ sampledAt: at + 30000 });
});
it('requests a fresh panel immediately on each account switch, including the return', async () => {
  vi.setSystemTime(Date.UTC(2026, 10, 15, 12));
  const f = await panelFixture(), at = Date.now();
  const publish = (terminalEpoch: number, budgetBound: boolean) => f.worker.emit('message', {
    ...snapshot, counter: { ...snapshot.counter, terminalEpoch, budgetBound },
  });
  const value = (terminalEpoch: number, used: number, budget: number | undefined) => ({
    ...panelValue(at), terminalEpoch, monthCost: { credits: used, label: String(used) },
    pace: computePace({ now: at, snapshots: [{ ts: at, creditsUsed: used, accountLogin: 'fixture.invalid', resetDate: '2026-12-01', raw: {} }], budget, correctedMonth: null, correctedWindow: null }),
  });
  publish(1, true);
  const initial = f.runtime.readPanel(at, 'human', 5000);
  reply(f.worker, 0, value(1, 20, 5000));
  expect(await initial).toMatchObject({ monthCost: { credits: 20 }, pace: { used: 20, budget: 5000 } });
  publish(2, false);
  const next = f.runtime.readPanel(at, 'human', 5000);
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 1, value(2, 60, undefined));
  expect(await next).toMatchObject({ monthCost: { credits: 60 }, pace: { used: 60, budget: null } });
  publish(3, false);
  const returned = f.runtime.readPanel(at, 'human', 5000);
  expect(panelCommands(f.worker)).toHaveLength(3);
  reply(f.worker, 2, value(3, 25, undefined));
  expect(await returned).toMatchObject({ monthCost: { credits: 25 }, pace: { used: 25, budget: null } });
});

it('does not join a pending panel from a previous binding or deliver its late reply', async () => {
  const f = await panelFixture(), at = Date.now();
  const publish = (terminalEpoch: number) => f.worker.emit('message', {
    ...snapshot, counter: { ...snapshot.counter, terminalEpoch, budgetBound: true },
  });
  publish(1);
  const old = f.runtime.readPanel(at, 'human');
  publish(2);
  const fresh = f.runtime.readPanel(at, 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 0, { ...panelValue(at), terminalEpoch: 1 } as PanelUsage);
  reply(f.worker, 1, { ...panelValue(at), terminalEpoch: 2, monthCost: { credits: 60, label: '60' } } as PanelUsage);
  expect(await old).toBeNull();
  expect(await fresh).toMatchObject({ monthCost: { credits: 60 } });
});

it('shares pending and completed panel work without sharing mutable results', async () => {
  const f = await panelFixture(), at = Date.now();
  const first = f.runtime.readPanel(at, 'human'), second = f.runtime.readPanel(at + 1, 'human');
  expect(panelCommands(f.worker)).toHaveLength(1);
  reply(f.worker);
  const a = await first, b = await second;
  expect(a).toEqual(b);
  a!.monthCost.credits = -1;
  expect(b?.monthCost.credits).toBe(5);
  expect((await f.runtime.readPanel(at + 2, 'human'))?.monthCost.credits).toBe(5);
  expect(panelCommands(f.worker)).toHaveLength(1);
});
it.each(['session', 'budget', 'mode', 'rewind', 'logical-expiry', 'wall-expiry', 'period'] as const)('starts fresh panel work when %s changes', async change => {
  const f = await panelFixture(), at = Date.now();
  const first = f.runtime.readPanel(at, 'human', 5000), value = panelValue(at);
  if (change === 'period') value.pace.period.end = at + 100;
  reply(f.worker, 0, value); await first;
  let requestedAt = at, session = 'human', budget = 5000;
  if (change === 'session') session = 'other';
  if (change === 'budget') budget = 2000;
  if (change === 'mode') f.runtime.configure(false, 'off');
  if (change === 'rewind') requestedAt--;
  if (change === 'logical-expiry') requestedAt += 30000;
  if (change === 'wall-expiry') await vi.advanceTimersByTimeAsync(30000);
  if (change === 'period') requestedAt += 100;
  const second = f.runtime.readPanel(requestedAt, session, budget);
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 1); expect(await second).not.toBeNull();
});
it('does not share a pending panel across a calendar-month boundary', async () => {
  vi.setSystemTime(Date.UTC(2026, 9, 31, 23, 59, 59));
  const f = await panelFixture(), first = f.runtime.readPanel(Date.now(), 'human');
  await vi.advanceTimersByTimeAsync(2000);
  const second = f.runtime.readPanel(Date.now(), 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 0); reply(f.worker, 1); await Promise.all([first, second]);
});
it('does not queue replacement work after timeout until the sampling interval expires', async () => {
  const f = await panelFixture(), first = f.runtime.readPanel(Date.now(), 'human');
  await vi.advanceTimersByTimeAsync(10000); expect(await first).toBeNull();
  reply(f.worker); // A late response cannot resurrect a timed-out request.
  expect(await f.runtime.readPanel(Date.now(), 'human')).toBeNull();
  expect(panelCommands(f.worker)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(20000);
  const next = f.runtime.readPanel(Date.now(), 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 1); expect((await next)?.monthCost.credits).toBe(5);
});
it('retains the worker limit after callers time out and releases a slot on a late reply', async () => {
  const f = await panelFixture(), at = Date.now();
  const pending = Array.from({ length: 8 }, (_, i) => f.runtime.readPanel(at, `session-${i}`));
  await vi.advanceTimersByTimeAsync(10000);
  expect(await Promise.all(pending)).toEqual(Array(8).fill(null));
  const overflow = f.runtime.readPanel(at + 30000, 'overflow');
  expect(panelCommands(f.worker)).toHaveLength(8);
  expect(await overflow).toBeNull();
  reply(f.worker, 0);
  const accepted = f.runtime.readPanel(at + 30000, 'overflow');
  expect(panelCommands(f.worker)).toHaveLength(9);
  reply(f.worker, 8);
  expect((await accepted)?.monthCost.credits).toBe(5);
});
it('does not queue a timed-out duplicate when another session was requested later', async () => {
  const f = await panelFixture(), at = Date.now();
  const a = f.runtime.readPanel(at, 'human'), b = f.runtime.readPanel(at, 'other');
  await vi.advanceTimersByTimeAsync(10000);
  expect(await Promise.all([a, b])).toEqual([null, null]);
  const again = f.runtime.readPanel(at + 30000, 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  expect(await again).toBeNull();
  reply(f.worker, 0); reply(f.worker, 1);
});
it('does not reuse timed-out work across a calibration change', async () => {
  const f = await panelFixture(), at = Date.now();
  const old = f.runtime.readPanel(at, 'human');
  await vi.advanceTimersByTimeAsync(10000); expect(await old).toBeNull();
  f.runtime.configure(false, 'off');
  const updated = f.runtime.readPanel(at + 30000, 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 0); reply(f.worker, 1);
  expect((await updated)?.monthCost.credits).toBe(5);
});
it('rejects a ninth pending subscriber without waiting for the worker deadline', async () => {
  const f = await panelFixture(), pending = Array.from({ length: 8 }, () => f.runtime.readPanel(Date.now(), 'human'));
  const excess = f.runtime.readPanel(Date.now(), 'human'); let settled = false;
  void excess.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(true);
  expect(await excess).toBeNull();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await Promise.all(pending)).toEqual(Array(8).fill(null));
  expect(panelCommands(f.worker)).toHaveLength(1);
});
it('shares an admitted panel even at the outstanding-request limit', async () => {
  const f = await panelFixture(), pending = Array.from({ length: 8 }, (_, i) => f.runtime.readPanel(Date.now(), `session-${i}`));
  const shared = f.runtime.readPanel(Date.now(), 'session-7');
  expect(await f.runtime.readPanel(Date.now(), 'overflow')).toBeNull();
  expect(panelCommands(f.worker)).toHaveLength(8);
  reply(f.worker, 7);
  expect((await shared)?.monthCost.credits).toBe(5);
  for (let i = 0; i < 7; i++) reply(f.worker, i);
  expect((await Promise.all(pending)).every(value => value?.monthCost.credits === 5)).toBe(true);
});
it('clears sampled panel values on failure and shutdown', async () => {
  const f = await panelFixture(), first = f.runtime.readPanel(Date.now(), 'human'); reply(f.worker); await first;
  f.worker.emit('message', { type: 'error', code: 'usage-ledger-unavailable' });
  const retry = f.runtime.readPanel(Date.now(), 'human');
  expect(panelCommands(f.worker)).toHaveLength(2);
  reply(f.worker, 1); await retry;
  const stop = f.runtime.stop(); f.worker.emit('message', { type: 'stopped' }); await stop;
  expect(await f.runtime.readPanel(Date.now(), 'human')).toBeNull();
});
it("construction starts no resources and startup returns before history work", async () => {
  const f = fixture();
  expect(f.factory).not.toHaveBeenCalled();
  f.runtime.start(false);
  expect(f.factory).not.toHaveBeenCalled();
  expect(f.runtime.snapshot().backfill).toBe("pending");
  await vi.advanceTimersByTimeAsync(0);
  expect(f.factory).toHaveBeenCalledTimes(1);
  const [url, options] = f.factory.mock.calls[0] as unknown as [URL, any];
  expect(url.href).toBe("file:///fixture/dist/extension.js?build=123");
  expect(options.resourceLimits.maxOldGenerationSizeMb).toBeLessThanOrEqual(256);
  expect(options.workerData.command).toMatchObject({ type: "start", poll: false, child: false, roots });
  expect(options.workerData.command.owner).toMatch(new RegExp(`^${process.pid}:`));
  expect(options.execArgv).toEqual([]);
});
it("does not inherit arbitrary NODE_OPTIONS preloads in the worker", async () => {
  vi.stubEnv("NODE_OPTIONS", "--import=file:///fixture/private-preload.mjs");
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const options = (f.factory.mock.calls[0] as unknown as [URL, any])[1];
  expect(options.env).toBeDefined();
  expect(options.env.NODE_OPTIONS).toBeUndefined();
  expect(process.env.NODE_OPTIONS).toBe("--import=file:///fixture/private-preload.mjs");
});
it("child starts no worker ledger or poller", async () => {
  const f = fixture({ child: true }); f.runtime.start(true);
  await vi.advanceTimersByTimeAsync(0); await f.runtime.stop();
  expect(f.factory).not.toHaveBeenCalled(); expect(f.runtime.snapshot().health).toBeNull();
});
it("retains independent response metadata progress for doctor and distinguishes unavailable billing sources", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const config = { calibration: "auto" as const, footer: true, counterPoll: false };
  const progress = { sourcesCompleted: 2, sourcesTotal: 4, sourcesUnavailable: 1 };
  f.worker.emit("message", { ...snapshot, progress, responseMetadataBackfill: "running", responseMetadataProgress: progress });
  expect(f.runtime.snapshot()).toMatchObject({ responseMetadataBackfill: "running", responseMetadataProgress: progress });
  expect(usageDoctorLines(f.runtime.snapshot(), config).lines).toContain("- usage responseMetadata=running progress=2/4 sources unavailable=1");
  expect(usageDoctorLines(f.runtime.snapshot(), config).lines).toContain("- usage backfill=complete progress=2/4 sources unavailable=1");
  f.worker.emit("message", { ...snapshot, responseMetadataBackfill: "complete", responseMetadataProgress: { ...progress, sourcesCompleted: 3 } });
  expect(usageDoctorLines(f.runtime.snapshot(), config).lines).toContain("- usage responseMetadata=complete progress=3/4 sources unavailable=1");
});

it("refresh coalesces until a snapshot acknowledges it", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 100; i++) f.runtime.refresh();
  expect(f.worker.commands).toEqual([{ type: "refresh" }]);
  f.worker.emit("message", snapshot);
  expect(f.runtime.snapshot().health?.calls).toBe(3);
  f.runtime.refresh(); expect(f.worker.commands).toHaveLength(2);
  f.runtime.configure(true); expect(f.worker.commands.at(-1)).toEqual({ type: "configure", poll: true });
});
it.each(["bun", "sea"])("unsupported %s runtime degrades without creating a worker", async () => {
  const f = fixture({ supportsWorkers: () => false }); f.runtime.start(true); await vi.advanceTimersByTimeAsync(0);
  expect(f.factory).not.toHaveBeenCalled(); expect(f.runtime.snapshot().errorCode).toBe("usage-worker-unavailable");
});
it.each([["ERR_WORKER_OUT_OF_MEMORY", "usage-worker-oom"], ["SECRET:/private/path", "usage-worker-failed"]])("sanitizes worker failure %s and leaves the last snapshot usable", async (code, expected) => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0); f.worker.emit("message", snapshot);
  f.worker.emit("error", Object.assign(new Error("private transcript content"), { code }));
  expect(f.runtime.snapshot()).toMatchObject({ errorCode: expected, health: { calls: 3 }, backfill: "failed" });
  expect(JSON.stringify(f.runtime.snapshot())).not.toContain("private transcript");
  await f.runtime.stop(); expect(f.worker.terminations).toBe(1);
});
it("an OOM exit preserves the specific sanitized diagnostic", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("error", Object.assign(new Error("private heap"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
  f.worker.emit("exit", 1);
  expect(f.runtime.snapshot().errorCode).toBe("usage-worker-oom");
});
it("a failed refresh can be retried without waiting for a successful snapshot", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.runtime.refresh(); f.worker.emit("message", { type: "error", code: "usage-ingest-failed" });
  f.runtime.refresh();
  expect(f.worker.commands).toEqual([{ type: "refresh" }, { type: "refresh" }]);
});
it("capability detection rejects Bun and SEA without depending on executable names", () => {
  const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
  try {
    Object.defineProperty(process.versions, "bun", { value: "fixture", configurable: true });
    expect(supportsUsageWorkers()).toBe(false);
  } finally {
    if (bun) Object.defineProperty(process.versions, "bun", bun); else delete (process.versions as any).bun;
  }
  const builtin = vi.spyOn(process, "getBuiltinModule").mockReturnValue({ isSea: () => true } as any);
  try { expect(supportsUsageWorkers()).toBe(false); } finally { builtin.mockRestore(); }
  expect(supportsUsageWorkers()).toBe(true);
});
it("shutdown acknowledges and terminates once and rejects obsolete snapshot handlers", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const first = f.runtime.stop(), second = f.runtime.stop();
  expect(first).toBe(second); expect(f.worker.commands).toEqual([{ type: "stop" }]);
  f.worker.emit("message", { type: "stopped" }); await first;
  expect(f.worker.terminations).toBe(1);
  f.worker.emit("message", snapshot); expect(f.runtime.snapshot().health).toBeNull();
  expect(f.worker.listenerCount("message")).toBe(0);
});
it("roaming drain fails closed if worker termination cannot be proved", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.terminate = vi.fn(async () => { throw new Error("termination unavailable"); });
  const draining = f.runtime.quiesce();
  f.worker.emit("message", { type: "stopped" });
  await expect(draining).rejects.toThrow(/termination/i);
});

it("unacknowledged shutdown forces termination at the two second deadline", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const stopping = f.runtime.stop(); await vi.advanceTimersByTimeAsync(1999); expect(f.worker.terminations).toBe(0);
  await vi.advanceTimersByTimeAsync(1); await stopping; expect(f.worker.terminations).toBe(1);
});
it("stop before deferred startup never creates a worker", async () => {
  const f = fixture(); f.runtime.start(false); await f.runtime.stop(); await vi.advanceTimersByTimeAsync(0);
  expect(f.factory).not.toHaveBeenCalled();
});
it("factory failure and abnormal exit never throw into pi", async () => {
  const f = fixture({ workerFactory: () => { throw new Error("secret"); } });
  expect(() => f.runtime.start(false)).not.toThrow(); await vi.advanceTimersByTimeAsync(0);
  expect(f.runtime.snapshot().errorCode).toBe("usage-worker-failed");
  const g = fixture(); g.runtime.start(false); await vi.advanceTimersByTimeAsync(0); g.worker.emit("exit", 1);
  expect(g.runtime.snapshot().errorCode).toBe("usage-worker-failed");
});

it("worker-reported ledger failure survives a stopped event and exit", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("message", { type: "error", code: "usage-ledger-unavailable" });
  f.worker.emit("message", { type: "stopped" }); f.worker.emit("exit", 0);
  expect(f.runtime.snapshot().errorCode).toBe("usage-ledger-unavailable");
});

it.each(["usage-ingest-lease-lost", "usage-ingest-lease-busy"])("%s becomes a healthy follower without failing backfill", async code => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("message", snapshot);
  f.worker.emit("message", { type: "error", code });
  const state = f.runtime.snapshot();
  expect(state).toMatchObject({ backfill: "complete", errorCode: null, ingestRole: "follower" });
  const report = usageDoctorLines(state, { calibration: "auto", footer: true, counterPoll: true });
  expect(report.ok).toBe(true);
  expect(report.lines.join("\n")).toContain("ingest: follower (another ingest participant owns ingestion)");
});
it("runtime snapshots retain bounded diagnostics without sharing mutable rows", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const diagnostics = { rows: Array.from({ length: 20 }, (_, i) => ({ code: "EACCES", count: 1, sourceLabel: `source-${i}.jsonl`, projectLabel: "Unknown project", lastCheckedAt: 1 })), truncated: false };
  f.worker.emit("message", { ...snapshot, sourceErrorDiagnostics: diagnostics });
  const state = f.runtime.snapshot();
  expect(state.sourceErrorDiagnostics?.rows).toHaveLength(20);
  expect(state.sourceErrorDiagnostics?.truncated).toBe(false);
  expect(usageDoctorLines(state, { calibration: "auto", footer: true, counterPoll: false }).lines.join("\n")).toContain("code=EACCES count=1 source=source-0.jsonl");
  state.sourceErrorDiagnostics!.rows[0]!.sourceLabel = "changed";
  expect(f.runtime.snapshot().sourceErrorDiagnostics?.rows[0]?.sourceLabel).toBe("source-0.jsonl");
  f.worker.emit("message", { ...snapshot, sourceErrorDiagnostics: { rows: diagnostics.rows.slice(0, 1), truncated: true } });
  expect(f.runtime.snapshot().sourceErrorDiagnostics?.truncated).toBe(true);
  f.worker.emit("message", snapshot);
  expect(f.runtime.snapshot().sourceErrorDiagnostics).toBeUndefined();
});

it("an ingest exception fails backfill with its distinct code", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("message", snapshot); f.worker.emit("message", { type: "error", code: "usage-ingest-failed" });
  expect(f.runtime.snapshot()).toMatchObject({ backfill: "failed", errorCode: "usage-ingest-failed" });
  expect(usageDoctorLines(f.runtime.snapshot(), { calibration: "auto", footer: true, counterPoll: true }).ok).toBe(false);
});

it("calibration DTO preserves old snapshots and reloads", async () => {
  const f = fixture(); f.runtime.start(false, "auto"); await vi.advanceTimersByTimeAsync(0);
  expect((f.factory.mock.calls[0] as unknown as [URL, any])[1].workerData.command.calibration).toBe("auto");
  f.worker.emit("message", snapshot);
  expect(f.runtime.snapshot().calibration).toMatchObject({ status: "uncalibrated", factor: null });
  const calibration = { status: "calibrated", factor: 0.56, windowStart: 0, windowEnd: 86400000, coveredHours: 24, computedAic: 1000, counterDelta: 560, unpricedCalls: 0, method: "trailing-7d-ratio" };
  f.worker.emit("message", { ...snapshot, calibration });
  expect(f.runtime.snapshot().calibration).toEqual(calibration);
  f.runtime.configure(false, "off");
  expect(f.worker.commands.at(-1)).toMatchObject({ type: "configure", poll: false, calibration: "off" });
  expect(f.runtime.snapshot()).toMatchObject({ health: { calls: 3 }, calibration: { status: "off", factor: null } });
  f.runtime.configure(false, "auto");
  expect(f.runtime.snapshot()).toMatchObject({ health: { calls: 3 }, calibration: { status: "uncalibrated" } });
  f.worker.emit("message", { ...snapshot, calibration });
  expect(f.runtime.snapshot().calibration?.factor).toBe(0.56);
});

it("unchanged calibration keeps legacy poll-only configure DTO", async () => {
  const f = fixture(); f.runtime.start(true, "auto"); await vi.advanceTimersByTimeAsync(0);
  f.runtime.configure(false, "auto");
  expect(f.worker.commands.at(-1)).toEqual({ type: "configure", poll: false });
  f.runtime.configure(false, "off");
  expect(f.worker.commands.at(-1)).toEqual({ type: "configure", poll: false, calibration: "off" });
  f.runtime.configure(true, "off");
  expect(f.worker.commands.at(-1)).toEqual({ type: "configure", poll: true });
});

it("runtime snapshot enforces off after a calibrated worker event", async () => {
  const f = fixture(); f.runtime.start(false, "off"); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("message", { ...snapshot, calibration: { status: "calibrated", factor: 0.56 } });
  expect(f.runtime.snapshot().calibration).toMatchObject({ status: "off", factor: null });
});

it("standby acknowledges refresh without discarding calibration or failure", async () => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const calibration = { status: "calibrated", factor: 0.56, windowStart: 0, windowEnd: 86400000, coveredHours: 24, computedAic: 1000, counterDelta: 560, unpricedCalls: 0, method: "trailing-7d-ratio" };
  f.worker.emit("message", { ...snapshot, calibration });
  f.runtime.refresh(); f.worker.emit("message", { type: "error", code: "usage-ingest-failed" });
  f.worker.emit("message", { type: "standby" });
  expect(f.runtime.snapshot()).toMatchObject({ ingestRole: "standby", errorCode: "usage-ingest-failed", calibration });
  f.runtime.refresh(); expect(f.worker.commands.filter((command: any) => command.type === "refresh")).toHaveLength(2);
});

it("dashboard runtime disables polling on every command", async () => {
  const f = fixture({ dashboardMode: true }); f.runtime.start(true, "auto");
  await vi.advanceTimersByTimeAsync(0);
  expect((f.factory.mock.calls[0] as unknown as [URL, any])[1].workerData.command).toMatchObject({ dashboardMode: true, poll: false, calibration: "auto" });
  f.runtime.configure(true, "off");
  expect(f.worker.commands.at(-1)).toEqual({ type: "configure", poll: false, calibration: "off" });
});

it.each([
  null, {}, { rows: null }, { rows: "bad", truncated: false }, { rows: [], truncated: "false" },
  { rows: [null], truncated: false },
  ...["sourceLabel", "projectLabel", "code", "count", "lastCheckedAt"].map(field => ({
    rows: [{ sourceLabel: "source", projectLabel: "project", code: "EACCES", count: 1, lastCheckedAt: 1, [field]: null }], truncated: false,
  })),
  { rows: Array.from({ length: 21 }, () => ({ sourceLabel: "source", projectLabel: "project", code: "EACCES", count: 1, lastCheckedAt: 1 })), truncated: false },
  { rows: [{ sourceLabel: "source", projectLabel: "project", code: "EACCES", count: NaN, lastCheckedAt: 1 }], truncated: false },
])("drops malformed replayed source diagnostics without throwing: %j", async sourceErrorDiagnostics => {
  const f = fixture(); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  f.worker.emit("message", { ...snapshot, sourceErrorDiagnostics: { rows: [], truncated: false } });
  expect(() => f.worker.emit("message", { ...snapshot, sourceErrorDiagnostics })).not.toThrow();
  expect(f.runtime.snapshot().sourceErrorDiagnostics).toBeUndefined();
  expect(f.runtime.snapshot().backfill).toBe(snapshot.backfill);
});


it("runtime carries corrected month snapshots without ledger work and clears legacy fields",async()=>{
 const f=fixture();f.runtime.start(false);await vi.advanceTimersByTimeAsync(0);
 f.worker.emit("message",{...snapshot,monthUsed:48,monthPeriod:{start:0,end:86400000}});
 expect(f.runtime.snapshot()).toMatchObject({monthUsed:48,monthPeriod:{start:0,end:86400000}});
 f.worker.emit("message",snapshot);expect(f.runtime.snapshot().monthUsed).toBeUndefined();
});

it("passes opener session identity to the worker and retains collector metadata", async () => {
  const f = fixture({ sessionId: "fixture-session" }); f.runtime.start(false); await vi.advanceTimersByTimeAsync(0);
  const options = (f.factory.mock.calls[0] as unknown as [URL, any])[1];
  expect(options.workerData.command.sessionId).toBe("fixture-session");
  const collector = { kind: "pi" as const, sessionId: "fixture-session", owner: "fixture-owner" };
  f.worker.emit("message", { ...snapshot, collector }); expect(f.runtime.snapshot().collector).toEqual(collector);
});

it("metadata progress stays separate from calls and clears for older worker snapshots", async()=>{
 const f=fixture();f.runtime.start(false);await vi.advanceTimersByTimeAsync(0);
 f.worker.emit("message",{...snapshot,metadataBackfill:"running"});
 expect(f.runtime.snapshot()).toMatchObject({backfill:"complete",metadataBackfill:"running"});
 f.worker.emit("message",snapshot);expect(f.runtime.snapshot().metadataBackfill).toBeUndefined();
});
