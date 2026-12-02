import { afterEach, expect, it, vi } from "vitest";
import { createSessionOperations, MOVE_PROGRESS_ELAPSED_MS_LIMIT } from "../relocate/session-operations";
import { isMoveProgress, MOVE_ELAPSED_MS_LIMIT } from "../../../herdr/assets/shared/feed.js";
import { relocate, type SettledRelocateOutcome } from "../relocate/relocate";
import type { RelocateId, RelocateRequest, SessionId, StoppedHome } from "../relocate/types";
import { assertSafeHistories, deferred, destination, ports, request, sessionId, source, state } from "./relocate-fakes";

const clock = { now: () => Date.now(), later(ms: number, run: () => void) {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
} };
const machineLabels = () => new Map([[source, "Laptop"], [destination, "Build box"]]);
const notAllowed = { ok: false, step: "check", home: null, moveId: null,
  refusal: { code: "replication-disabled", message: "private error", nextStep: "private command" } } satisfies SettledRelocateOutcome;

function fixture() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(10_000);
  return createSessionOperations({ clock, monotonicNow: Date.now, machineLabels });
}

afterEach(() => { vi.useRealTimers(); assertSafeHistories(); });

it("publishes a queued request, then admission and heartbeat with strictly rising revisions", async () => {
  const ops = fixture(), holdTurn = deferred(), holdMove = deferred(), admitted = deferred();
  const before = ops.enqueue(sessionId, () => holdTurn.promise);
  const s = state();
  const moving = ops.relocate(request, async (_mark, publish) => {
    admitted.resolve();
    await holdMove.promise;
    return relocate(request, ports(s), undefined, publish);
  }, async () => s.home);
  try {
    const [queued] = ops.moveProgress();
    expect(queued).toMatchObject({ state: "queued", revision: 1, moveId: null, startedAt: null, phase: null, elapsedMs: null });
    expect(isMoveProgress(queued)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(ops.moveProgress()).toEqual([queued]);
    holdTurn.resolve(); await before; await admitted.promise;
    const [active] = ops.moveProgress();
    expect(active).toMatchObject({ requestId: queued.requestId, state: "active", startedAt: 10_500, destinationLabel: "Build box", elapsedMs: 0 });
    expect(isMoveProgress(active)).toBe(true);
    expect(active.revision).toBeGreaterThan(queued.revision);
    await vi.advanceTimersByTimeAsync(2_000);
    const [heartbeat] = ops.moveProgress();
    expect(heartbeat).toMatchObject({ requestId: queued.requestId, revision: active.revision + 1, updatedAt: 12_500, elapsedMs: 2_000 });
    holdMove.resolve();
    await expect(moving).resolves.toMatchObject({ ok: true });
    const [result] = ops.moveProgress();
    expect(result).toMatchObject({ state: "settled", moveId: "v0-move-1", outcome: "relocated", finishedAt: 12_500, elapsedMs: 2_000,
      phase: "done", sourceLabel: "Laptop", destinationLabel: "Build box", completedPhases: ["preparing", "stopping", "copying", "starting"],
      availability: { state: "running", machineLabel: "Build box", homeEpoch: 3 } });
    expect(isMoveProgress(result)).toBe(true);
    expect(result.revision).toBeGreaterThan(heartbeat.revision);
    expect(result).not.toHaveProperty("step");
    expect(result).not.toHaveProperty("expectedDurationMs");
    expect(JSON.stringify(result)).not.toContain("terminal-destination");
  } finally { holdTurn.resolve(); holdMove.resolve(); await moving; }
});

it("shares the seven-day elapsed limit with the feed validator", () => {
  expect(MOVE_PROGRESS_ELAPSED_MS_LIMIT).toBe(MOVE_ELAPSED_MS_LIMIT);
  expect(MOVE_ELAPSED_MS_LIMIT).toBe(604_800_000);
});

it.each([
  ["fractional", 1.75, 1],
  ["negative", -0.5, 0],
  ["over seven days", 604_800_001.5, 604_800_000],
] as const)("publishes bounded whole milliseconds for %s elapsed time", async (_name, elapsed, expected) => {
  let monotonic = 100;
  const ops = createSessionOperations({ clock, monotonicNow: () => monotonic, machineLabels });
  const admitted = deferred(), finish = deferred();
  const moving = ops.relocate(request, async (_mark, publish) => {
    monotonic = 100 + elapsed;
    publish({ kind: "source", machineId: source });
    admitted.resolve();
    await finish.promise;
    return notAllowed;
  }, async () => null);
  try {
    await admitted.promise;
    const [row] = ops.moveProgress();
    expect(row.elapsedMs).toBe(expected);
    expect(isMoveProgress(row)).toBe(true);
  } finally { finish.resolve(); await moving; }
});

it.each(["success", "refusal", "throw"] as const)("clears the active heartbeat on %s", async ending => {
  const ops = fixture(), s = state();
  const result = ops.relocate(request, async (_mark, publish) => {
    if (ending === "throw") throw new Error("private stack");
    return ending === "refusal" ? notAllowed : relocate(request, ports(s), undefined, publish);
  }, async () => { if (ending === "throw") throw new Error("read unavailable"); return s.home; });
  if (ending === "throw") {
    await expect(result).rejects.toThrow("private stack");
    expect(ops.moveProgress()).toMatchObject([{ state: "interrupted", outcome: null }]);
  } else {
    await result;
    expect(ops.moveProgress()).toMatchObject([{ state: "settled", outcome: ending === "success" ? "relocated" : "failed" }]);
  }
  if (ending === "refusal") {
    expect(ops.moveProgress()).toMatchObject([{ reasonCode: "replication-disabled", moveId: null, availability: { state: "unknown" } }]);
    expect(JSON.stringify(ops.moveProgress())).not.toContain("private");
  }
  const settled = ops.moveProgress();
  expect(settled.every(isMoveProgress)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(ops.moveProgress()).toEqual(settled);
});

it("returns the same move result when the progress observer throws", async () => {
  const expected = await relocate(request, ports(state()));
  const s = state();
  const result = await relocate(request, ports(s), undefined, () => { throw new Error("display unavailable"); });
  expect(expected.ok).toBe(true);
  expect(result).toEqual(expected);
  expect(s.home).toMatchObject({ machineId: destination, state: "running", epoch: 3 });
});

it.each(["success", "error"] as const)("keeps the move's %s when its final progress projection throws", async ending => {
  fixture();
  let projecting = false;
  const ops = createSessionOperations({ clock: { ...clock, now() {
    if (projecting) throw new Error("display clock unavailable");
    return clock.now();
  } } });
  const s = state();
  const expected = await relocate(request, ports(state()));
  const originalError = new Error("move failed before settling");
  const running = ops.relocate(request, async (_mark, publish) => {
    const result = ending === "success" ? await relocate(request, ports(s), undefined, publish) : undefined;
    projecting = true;
    if (!result) throw originalError;
    return result;
  }, async () => s.home);
  if (ending === "success") await expect(running).resolves.toEqual(expected);
  else await expect(running).rejects.toBe(originalError);
  expect(ops.activeMove(sessionId)).toBeNull();
  expect(ops.moveProgress()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("retains only the last 32 settled results, for ten minutes", async () => {
  const ops = fixture();
  for (let i = 0; i < 34; i++) {
    const req: RelocateRequest = { sessionId: `move-test-${i}` as SessionId, destinationMachine: destination };
    await ops.relocate(req, async () => notAllowed, async () => null);
  }
  expect(ops.moveProgress()).toHaveLength(32);
  expect(ops.moveProgress().map(row => row.sessionId)).not.toContain("move-test-1");
  await vi.advanceTimersByTimeAsync(599_999);
  expect(ops.moveProgress()).toHaveLength(32);
  await vi.advanceTimersByTimeAsync(1);
  expect(ops.moveProgress()).toEqual([]);
});

it.each([false, true])("publishes entry ahead of work and completion after durable save (refusal=%s)", async refused => {
  const ops = fixture(), s = state(), p = ports(s);
  if (refused) s.refuse = { effect: "push-destination", code: "transfer-failed" };
  const events: {kind: string; step: string | undefined; stepStartedAt: number | undefined; effect: string | undefined; completed: readonly string[]; revision: number}[] = [];
  await ops.relocate(request, (_mark, publish) => relocate(request, p, undefined, event => {
    publish(event);
    if (event.kind === "step" || event.kind === "checkpoint") {
      const [row] = ops.moveProgress();
      events.push({ kind: event.kind, step: row.step, stepStartedAt: row.stepStartedAt, effect: s.effects.at(-1), completed: row.completedPhases, revision: row.revision });
    }
  }), async () => s.home);
  expect(events.map(x => [x.step ?? null, x.effect ?? null])).toEqual([
    ["check", null], [null, "save-check"],
    ["mark-moving", "save-check"], [null, "save-mark-moving"],
    ["stop-source", "save-mark-moving"], [null, "save-stop-source"],
    ["pull-source", "save-stop-source"], [null, "save-pull-source"], ["push-destination", "save-pull-source"],
    ...(!refused ? [[null, "save-push-destination"], ["install-destination", "save-push-destination"],
      [null, "save-install-destination"], ["commit-home", "save-install-destination"],
      [null, "save-commit-home"], ["start-destination", "save-commit-home"], [null, "save-start-destination"],
      ["confirm", "save-start-destination"], [null, "save-confirm"]] : []),
  ]);
  expect(events.filter(row => row.kind === "step").map(row => row.stepStartedAt)).toEqual(Array(refused ? 5 : 9).fill(10_000));
  expect(events.filter(row => row.kind === "checkpoint").every(row => row.stepStartedAt === undefined)).toBe(true);
  expect(events.every((row, i) => i === 0 || row.revision > events[i - 1].revision)).toBe(true);
  expect(events.find(x => x.effect === "save-install-destination")?.completed).toEqual(refused ? undefined : ["preparing", "stopping", "copying"]);
  if (refused) expect(ops.moveProgress()).toMatchObject([{ state: "settled", outcome: "failed", phase: "copying",
    completedPhases: ["preparing", "stopping"], reasonCode: "transfer-failed" }]);
});

it("reports a refused activation in startup after the home is committed", async () => {
  const ops = fixture(), s = state();
  s.refuse = { effect: `activate-${destination}`, code: "install-failed" };
  const result = await ops.relocate(request, (_mark, publish) => relocate(request, ports(s), undefined, publish), async () => s.home);
  expect(result).toMatchObject({ ok: false, step: "start-destination", home: { machineId: destination, state: "running", epoch: 3 } });
  expect(ops.moveProgress()).toMatchObject([{ state: "settled", phase: "starting", reasonCode: "install-failed", availability: { state: "unknown" } }]);
  expect(s.attempts).not.toContain(`start-${destination}`);
});

it("keeps committed but unconfirmed startup interrupted, not failed or running", async () => {
  const ops = fixture(), s = state();
  s.refuse = { effect: "confirm-destination", code: "start-pending" };
  await ops.relocate(request, (_mark, publish) => relocate(request, ports(s), undefined, publish), async () => s.home);
  expect(ops.moveProgress()).toMatchObject([{ state: "interrupted", outcome: null, phase: "starting", reasonCode: "start-pending", availability: { state: "unknown" } }]);
  expect(ops.moveProgress()[0]).not.toHaveProperty("finishedAt");
});


it.each([false, true])("reuses an original admission time only when it is known (restart=%s)", async restarted => {
  const ops = fixture(), s = state();
  s.failBefore = "install-destination";
  await ops.relocate(request, (_mark, publish) => relocate(request, ports(s), undefined, publish), async () => s.home);
  const [first] = ops.moveProgress();
  expect(first).toMatchObject({ moveId: "v0-move-1", startedAt: 10_000, state: "settled", outcome: "failed" });
  await vi.advanceTimersByTimeAsync(5_000);
  const retry = restarted ? createSessionOperations({ clock, monotonicNow: Date.now, machineLabels }) : ops;
  const observed: ReturnType<typeof retry.moveProgress>[number][] = [];
  await retry.relocate(request, (_mark, publish) => relocate(request, ports(s), undefined, event => {
    publish(event);
    if (event.kind === "move") observed.push(...retry.moveProgress());
  }), async () => s.home);
  expect(observed).toMatchObject([{ moveId: first.moveId, state: "active", startedAt: restarted ? null : 10_000,
    elapsedMs: restarted ? null : 5_000 }]);
  expect(observed[0].requestId).not.toBe(first.requestId);
});


it("updates a settled stopped move only when reconciliation proves the exact home", async () => {
  const ops = fixture();
  const moveId = "v0-held" as RelocateId;
  const home: StoppedHome = { sessionId, machineId: destination, moveId, state: "stopped", epoch: 3, destination: null, updatedAt: 20 };
  const pending = { sessionId, machineId: destination, homeEpoch: 3, homeState: "stopped" as const,
    status: "stop-pending" as const, reason: "not confirmed", observedAt: null,
    workspaceConfigHold: { reason: "workspace-config-changed" as const, paths: ["/private/config"] } };
  await ops.relocate(request, async (_mark, publish) => {
    publish({ kind: "move", moveId });
    return { ok: true, value: { home, moveId, disposition: "relocated", stop: pending } };
  }, async () => home);
  const [unverified] = ops.moveProgress();
  expect(unverified).toMatchObject({ state: "settled", outcome: "relocated", reasonCode: "workspace-config-changed", availability: { state: "unknown" } });
  const proof = { ...pending, status: "stopped" as const, observedAt: 30, reason: null };
  ops.observeStopped(home, { ...proof, homeEpoch: 99 });
  expect(ops.moveProgress()).toEqual([unverified]);
  await vi.advanceTimersByTimeAsync(500);
  ops.observeStopped(home, proof);
  expect(ops.moveProgress()).toMatchObject([{ ...unverified, revision: unverified.revision + 1, updatedAt: 10_500,
    availability: { state: "stopped", machineLabel: "Build box", homeEpoch: 3 } }]);
  expect(JSON.stringify(ops.moveProgress())).not.toContain("/private/config");
});

it("takes bounded display labels from the admission roster without exposing machine IDs", async () => {
  fixture();
  const wait = deferred(), admitted = deferred(), s = state();
  let sourceLabel = "🧱".repeat(60) + "\n";
  const hiddenId = "22222222-2222-4222-8222-222222222222";
  const moving = createSessionOperations({ clock, monotonicNow: Date.now,
    machineLabels: () => new Map([[source, sourceLabel], [destination, hiddenId]]) });
  const result = moving.relocate(request, async (_mark, publish) => {
    admitted.resolve(); await wait.promise;
    return relocate(request, ports(s), undefined, publish);
  }, async () => s.home);
  await admitted.promise;
  sourceLabel = "Changed after admission";
  wait.resolve(); await result;
  expect(moving.moveProgress()).toMatchObject([{ sourceLabel: "🧱".repeat(40), destinationLabel: "Unknown machine" }]);
});
