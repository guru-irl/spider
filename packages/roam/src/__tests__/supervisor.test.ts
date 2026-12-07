import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { Home, Probe, SessionState } from "@spider/db-core/roam/types";
import { localHostingWarningDiagnostics } from "../local-diagnostics";
import { validHostingWarnings, type HostingWarning } from "../hosting-warning";
import type { HostIntent } from "../contracts";
import type { IntentState, IntentStore, VersionedIntent } from "../intent";
import { createIntentStore, LEGACY_AUTOMATIC_READ_SUSPENSION } from "../intent";
import { createDurableLaunchPort, createSupervisor, type SupervisorPorts } from "../supervisor";
import type { BoxRestartOffer } from "../planned-restart";

const local = "10e674f6-9567-4109-a66c-a6870586c3e1";
const remote = "cc675f62-57b4-4c33-9a9d-cd2d3e711fa3";
const intent: HostIntent = { sessionId: "session-1", epoch: 1, desired: "running", suspended: null,
  file: "/fixture/session.jsonl", cwd: "/fixture/work", moveId: null };
const active: SessionState = { sessionId: "session-1", epoch: 1, state: "active", moveId: null, freezeSeq: null };
const ready = { origin: "hub-operation" as const, opId: "launch-1", sessionId: "session-1", epoch: 1, cwd: intent.cwd, file: intent.file,
  core: "core-1", terminal: "terminal-1" };

async function supervisorModule() {
  const name = "../supervisor";
  const module = await import(name).catch(() => undefined);
  expect(module?.createSupervisor).toBeTypeOf("function");
  return module;
}

function fixture(intentStore?: IntentStore) {
  let now = 1_000_000;
  const timers: Array<{ at: number; delay: number; fn(): void; cancelled: boolean }> = [];
  const clock = { now: () => now, later(delay: number, fn: () => void) {
    const timer = { at: now + delay, delay, fn, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; };
  } };
  const rows = new Map<string, VersionedIntent>();
  rows.set(intent.sessionId, { version: 1, value: { intent: { ...intent }, failures: [], supervision: { kind: "idle", nextAttemptAt: null } } });
  const intents: IntentStore = intentStore ?? {
    async list() { return [...rows.keys()].sort(); },
    async get(id) { return structuredClone(rows.get(id) ?? null); },
    async update(id, expected, next) {
      const currentVersion = rows.get(id)?.version ?? null;
      if (currentVersion !== expected) return { kind: "stale", currentVersion };
      const version = (currentVersion ?? 0) + 1;
      rows.set(id, { version, value: structuredClone(next) }); return { kind: "updated", version };
    },
  };
  const listeners = new Set<() => void>(), intentListeners = new Set<() => void>();
  let home: Home | null | "unknown" | "conflict" = { sessionId: intent.sessionId, machineId: local, epoch: 1, moveId: null, updatedAt: 1 };
  let origin = local, states: readonly SessionState[] = [active], unfinishedFreeze = false;
  let authoritative: HostIntent | null = { ...intent }, sequence = 0;
  let owner: Probe = { kind: "absent" };
  let diagnostics: Array<{ reason: string; severity: "warning" | "block"; repairCommand: string | null }> = [];
  const launches: Array<{ intent: HostIntent; at: number }> = [], notices: string[] = [], stops: string[] = [];
  const warnings: Array<{ sessionId: string; warning: unknown }> = [];
  const ports: SupervisorPorts = {
    async hostingWarning(sessionId, warning) { warnings.push({ sessionId, warning }); },
    clock, intents, runningIntents: {
      async list() { return authoritative ? [authoritative.sessionId] : []; },
      async get(id: string) { return authoritative?.sessionId === id ? { ...authoritative } : null; },
      subscribe(listener: () => void) { intentListeners.add(listener); return () => intentListeners.delete(listener); },
    }, events: { subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); } },
    journal: { begin() { return { kind: "new" as const, result: null }; }, record() {}, read() { return []; } },
    async inspect(id: string) { const row = await intents.get(id); if (!row) throw new Error("missing intent");
      if (!authoritative) throw new Error("missing authoritative intent");
      return { home, origin, localMachine: local, states, unfinishedFreeze, intent: { ...authoritative }, owner, diagnostics }; },
    launch: async () => { throw new Error("launch port is not initialized"); },
    async stop(id: string): Promise<Probe> { stops.push(id); owner = { kind: "absent" }; return owner; },
    async notify(_id: string, reason: string) { notices.push(reason); },
  };
  ports.launch = createDurableLaunchPort({ intents, operationId: () => `launch-${++sequence}`,
    async authorize(value) { return JSON.stringify(authoritative) === JSON.stringify(value); },
    async invoke({ intent: value, reservation, beforeSpawn }) {
      expect(await beforeSpawn()).toBe("admitted");
      launches.push({ intent: value, at: now });
      owner = { kind: "live", identity: { bootId: "boot-1", pid: 100 + launches.length, startTime: `start-${launches.length}` } };
      return { code: 0, reason: "ready", operationId: reservation.operationId, home: typeof home === "object" ? home : null,
        epoch: value.epoch, repairCommand: null, value: { ...ready, epoch: value.epoch, file: value.file, cwd: value.cwd, opId: reservation.operationId } };
    },
  });
  return { ports, intents, launches, notices, stops, timers, listeners, warnings,
    now() { return now; },
    advance(ms: number) { now += ms; },
    fire(delay: number) {
      const timer = timers.find(item => !item.cancelled && item.delay === delay);
      if (!timer) throw new Error(`Missing timer ${delay}`);
      timer.cancelled = true; now = timer.at; timer.fn();
    },
    setHome(value: typeof home) { home = value; }, setOrigin(value: string) { origin = value; },
    setStates(value: readonly SessionState[]) { states = value; }, setFreeze(value: boolean) { unfinishedFreeze = value; },
    setOwner(value: Probe) { owner = value; }, setDiagnostics(value: typeof diagnostics) { diagnostics = value; },
    setAuthoritative(value: HostIntent | null) { authoritative = value; },
    deleteView() { rows.delete(intent.sessionId); },
    emitIntent() { for (const listener of [...intentListeners]) listener(); },
    intentListeners,
    emit() { for (const listener of [...listeners]) listener(); },
    state: async (): Promise<IntentState> => (await intents.get(intent.sessionId))!.value,
  };
}

function plannedFixture(intentStore?: IntentStore) {
  const f = fixture(intentStore);
  const digest = "a".repeat(64);
  const offer: BoxRestartOffer = { version: 1, sessionId: intent.sessionId, homeEpoch: intent.epoch,
    owner: { bootId: "boot-1", pid: 91, startTime: "before-update" },
    target: { digest, release: `/fixture/prefix/spider-releases/${digest}/node_modules/@guru-irl/spider`, key: "verified-target" } };
  const successor = { bootId: "boot-1", pid: 92, startTime: "after-update" };
  const signals = { current: true, offered: true, exited: false, ready: false, loseReply: false };
  const events: string[] = [];
  const launches: Array<{ intent: HostIntent; target: BoxRestartOffer["target"] | undefined }> = [];
  f.setOwner({ kind: "live", identity: offer.owner });
  f.ports.plannedRestart = {
    async enabled() { return true; },
    async operationId() { return "launch-1-restart-1"; },
    async offer() { return signals.offered ? offer : undefined; },
    async recheck() { return signals.current ? "current" : "cancelled"; },
    async prepareExit(plan) { expect(plan).toEqual(offer); events.push("flushed"); return "flushed"; },
    async confirmExit(plan) { expect(plan.owner).toEqual(offer.owner); return signals.exited; },
    async readiness(plan, identity) { expect(plan).toEqual(offer); expect(identity).toEqual(successor); return signals.ready; },
  };
  const restart = vi.fn(async () => {});
  f.ports.restart = restart;
  f.ports.launch = createDurableLaunchPort({ intents: f.intents,
    async authorize(value) { return value.desired === "running" && (await f.ports.inspect(intent.sessionId)).owner.kind === "absent"; },
    async authorizePlanned(plan) { return plan.target.key === offer.target.key && signals.current && signals.exited; },
    async invoke(request) {
      events.push(request.mode);
      if (request.mode === "initial") {
        if (await request.beforeSpawn() !== "admitted") throw new Error("Expected a reserved exact launch");
        launches.push({ intent: request.intent, target: request.plannedRestart?.target });
        f.setOwner({ kind: "live", identity: successor });
        if (signals.loseReply) throw new Error("Fixture lost launch reply");
      }
      const operationId = request.reservation.operationId;
      return { code: 0, reason: "ready", operationId, home: null, epoch: intent.epoch, repairCommand: null,
        value: { ...ready, opId: operationId } };
    },
  });
  return { ...f, successor, offer, signals, events, launches, restart };
}

it("keeps the acknowledged plan until exact exit proof and successor readiness, without counting a crash", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("planned-restart")), "planned-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = plannedFixture(createIntentStore(root));
  const supervisor = createSupervisor(f.ports);
  await supervisor.reconcile(); // Observe the old owner.
  const row = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, row.version, { ...row.value, failures: [f.now() - 10] });
  await supervisor.reconcile(); // Make the offer durable.
  expect((await f.state()).plannedRestart).toEqual({ offer: f.offer, phase: "offered" });
  expect(f.events).toEqual([]);
  await supervisor.reconcile(); // Prepare the Pi while it is still alive.
  expect((await f.state()).plannedRestart).toEqual({ offer: f.offer, phase: "acknowledged" });
  expect(f.events).toEqual(["flushed"]);
  expect(f.launches).toEqual([]);
  f.setOwner({ kind: "absent" });
  await supervisor.reconcile(); // A missing ownership lock is not proof of old-birth exit.
  expect(f.launches).toEqual([]);
  f.signals.exited = true;
  f.signals.loseReply = true;
  await supervisor.reconcile(); // The launch runs, but its reply never arrives.
  expect(f.launches).toEqual([{ intent, target: f.offer.target }]);
  expect((await f.state()).plannedRestart).toBeDefined();
  const reopened = createIntentStore(root);
  expect((await reopened.get(intent.sessionId))?.value.plannedRestart).toEqual({ offer: f.offer, phase: "acknowledged" });
  const restarted = createSupervisor({ ...f.ports, intents: reopened });
  await restarted.reconcile(); // Adopt the same launch; external readiness is still pending.
  expect(f.events).toEqual(["flushed", "initial", "reconcile"]);
  expect((await f.state()).plannedRestart).toBeDefined();
  f.signals.ready = true;
  await restarted.reconcile();
  await restarted.reconcile();
  expect(f.launches).toHaveLength(1);
  expect(f.restart).not.toHaveBeenCalled();
  expect(await f.state()).toEqual({ intent, failures: [f.now() - 10],
    supervision: { kind: "live", identity: f.successor, stableSince: f.now() } });
});

it("cancels an offer when the target rolls back before Pi is asked to exit", async () => {
  const f = plannedFixture(), supervisor = createSupervisor(f.ports);
  await supervisor.reconcile();
  await supervisor.reconcile();
  expect((await f.state()).plannedRestart).toBeDefined();
  f.signals.current = false;
  f.signals.offered = false;
  await supervisor.reconcile();
  expect(f.events).toEqual([]);
  expect(f.launches).toEqual([]);
  expect(await f.state()).toEqual({ intent, failures: [], supervision: { kind: "live", identity: f.offer.owner, stableSince: f.now() } });
});

it("does not grant a second spawn even if the owner is absent after an uncertain invocation", async () => {
  const f = plannedFixture(), supervisor = createSupervisor(f.ports);
  const requests: string[] = [];
  f.ports.launch = createDurableLaunchPort({ intents: f.intents, async authorize() { return true; }, async authorizePlanned() { return true; },
    async invoke(request) {
      // The first attempt was admitted but never produced an observable owner or a definitive reply.
      requests.push(`${request.mode}:${await request.beforeSpawn()}`);
      return { code: 3, reason: "launch-pending", operationId: request.reservation.operationId, home: null,
        epoch: intent.epoch, repairCommand: null, value: null };
    },
  });
  await supervisor.reconcile();
  await supervisor.reconcile();
  await supervisor.reconcile();
  f.setOwner({ kind: "absent" });
  f.signals.exited = true;
  await supervisor.reconcile();
  await createSupervisor(f.ports).reconcile();
  expect(requests).toEqual(["initial:admitted", "reconcile:pending"]);
});

it("holds an acknowledged exit after rollback without a successor or crash count", async () => {
  const f = plannedFixture(), supervisor = createSupervisor(f.ports);
  await supervisor.reconcile();
  await supervisor.reconcile();
  await supervisor.reconcile();
  expect((await f.state()).plannedRestart?.phase).toBe("acknowledged");
  f.setOwner({ kind: "absent" });
  f.signals.exited = true;
  f.signals.current = false;
  await supervisor.reconcile();
  await supervisor.reconcile();
  expect((await f.state()).plannedRestart).toBeUndefined();
  expect(await f.state()).toMatchObject({ intent: { desired: "running", suspended: expect.any(String) }, failures: [] });
  expect(f.restart).not.toHaveBeenCalled();
  expect(f.launches).toEqual([]);
});

it("does not leave a reserved planned launch after an authoritative Stop", async () => {
  const f = plannedFixture(), supervisor = createSupervisor(f.ports);
  const adapter = f.ports.plannedRestart!;
  adapter.operationId = async () => {
    f.setAuthoritative({ ...intent, desired: "stopped" });
    return "launch-1-restart-1";
  };
  await supervisor.reconcile();
  await supervisor.reconcile();
  await supervisor.reconcile();
  f.setOwner({ kind: "absent" });
  f.signals.exited = true;
  await supervisor.reconcile();
  expect(f.launches).toEqual([]);
  expect(await f.state()).toEqual({ intent: { ...intent, desired: "stopped" }, failures: [],
    supervision: { kind: "idle", nextAttemptAt: null } });
});

it("does not excuse a crash while an offer is still unacknowledged", async () => {
  const f = plannedFixture(), supervisor = createSupervisor(f.ports);
  await supervisor.reconcile();
  await supervisor.reconcile();
  expect((await f.state()).plannedRestart).toBeDefined();
  f.setOwner({ kind: "absent" });
  await supervisor.reconcile();
  expect(f.events).toEqual([]);
  expect(f.launches).toEqual([]);
  expect(f.restart).toHaveBeenCalledOnce();
  expect(await f.state()).toEqual({ intent, failures: [f.now()], supervision: { kind: "idle", nextAttemptAt: f.now() + 5_000 } });
});

it.each([1, 2, 0])("retries a reserved launch after a hosting read fails at inspection %s", async failureAt => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), original = new Error("fixture hosting inspection failed"), inspect = f.ports.inspect, get = f.ports.runningIntents.get;
  const current = (await f.intents.get(intent.sessionId))!;
  const reserved: IntentState = { ...current.value, supervision: { kind: "launching", operationId: "reserved-launch", phase: "reserved" } };
  await f.intents.update(intent.sessionId, current.version, reserved);
  original.name = "FixtureHostingError";
  let calls = 0;
  if (failureAt === 0) f.ports.runningIntents.get = async id => { if (++calls === 1) throw original; return get(id); };
  else f.ports.inspect = async id => { if (++calls === failureAt) throw original; return inspect(id); };
  const requests: Parameters<SupervisorPorts["launch"]>[0][] = [], launch = f.ports.launch;
  f.ports.launch = async request => { requests.push(request); return launch(request); };
  const evidence = vi.spyOn(console, "error").mockImplementation(() => {});
  const supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    expect(f.launches).toEqual([]);
    expect(evidence.mock.calls.map(args => JSON.parse(String(args[0])))).toContainEqual({
      event: "supervisor-hosting-error", sessionId: intent.sessionId,
      code: "supervisor-hosting-error", check: failureAt === 0 ? "running-intent" : "inspection",
      ...(failureAt === 0 ? {} : { causeCode: "inspection-unavailable" }),
    });
    expect(await f.state()).toEqual(reserved);
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(requests).toEqual([{ intent, mode: "reconcile", reservation: { operationId: "reserved-launch" } }]);
    expect(await f.state()).toMatchObject({ intent, failures: [], supervision: { kind: "live" } });
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(f.notices).toEqual([]);
  } finally { await supervisor.stop(); evidence.mockRestore(); }
});

it("never launches while hosting inspection remains unreadable", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture();
  f.ports.inspect = async () => { throw new Error("Unsafe hosting state file"); };
  const evidence = vi.spyOn(console, "error").mockImplementation(() => {});
  const supervisor = module.createSupervisor(f.ports);
  try {
    for (let attempt = 0; attempt < 3; attempt++) await supervisor.reconcile();
    expect(f.launches).toEqual([]);
    expect((await f.state()).supervision).toEqual({ kind: "idle", nextAttemptAt: null });
  } finally { await supervisor.stop(); evidence.mockRestore(); }
});

it.each([LEGACY_AUTOMATIC_READ_SUSPENSION, "doctor required"])("reconciles an interrupted reservation without clearing a deliberate suspension: %s", async reason => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), current = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, current.version, { ...current.value, intent: { ...intent, suspended: reason },
    supervision: { kind: "launching", operationId: "reserved-launch", phase: "reserved" } });
  const supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    const automatic = reason === LEGACY_AUTOMATIC_READ_SUSPENSION;
    expect(f.launches).toHaveLength(automatic ? 1 : 0);
    expect(await f.state()).toMatchObject({ intent: { suspended: automatic ? null : reason },
      supervision: { kind: automatic ? "live" : "launching" } });
  } finally { await supervisor.stop(); }
});

it("a stop received after a failed observation prevents the reserved launch", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), inspect = f.ports.inspect, current = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, current.version, { ...current.value,
    supervision: { kind: "launching", operationId: "reserved-launch", phase: "reserved" } });
  let fail = true;
  f.ports.inspect = async id => { if (fail) { fail = false; throw new Error("read interrupted"); } return inspect(id); };
  const evidence = vi.spyOn(console, "error").mockImplementation(() => {});
  const supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    f.setAuthoritative({ ...intent, desired: "stopped" });
    await supervisor.reconcile();
    expect(f.launches).toEqual([]);
    expect((await f.state()).intent.desired).toBe("stopped");
  } finally { await supervisor.stop(); evidence.mockRestore(); }
});

it.each(["absent", "live", "uncertain", "launching", "frozen"] as const)("a returned home replaces old supervision only with proved absence: %s", async proof => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), current = (await f.intents.get(intent.sessionId))!;
  const previous = { bootId: "old-boot", pid: 99, startTime: "old-start" };
  await f.intents.update(intent.sessionId, current.version, { intent: { ...intent, suspended: "An unfinished freeze needs review" }, failures: [5],
    supervision: proof === "launching" ? { kind: "launching", operationId: "old-launch", phase: "invoking" } : { kind: "live", identity: previous, stableSince: 5 } });
  const next = { ...intent, epoch: 3, moveId: "return-move" };
  f.setAuthoritative(next);
  f.setHome({ sessionId: intent.sessionId, machineId: local, epoch: 3, moveId: next.moveId, updatedAt: 3 });
  f.setStates([{ ...active, epoch: 3, moveId: next.moveId }]);
  f.setOwner(proof === "live" ? { kind: "live", identity: previous } : proof === "uncertain" ? { kind: "uncertain" } : { kind: "absent" });
  f.setFreeze(proof === "frozen");
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(proof === "absent" ? 1 : 0);
  if (proof === "absent") {
    expect(f.launches[0].intent).toEqual(next);
    expect(await f.state()).toMatchObject({ intent: next, failures: [], supervision: { kind: "live" } });
  } else {
    expect((await f.state()).supervision).toMatchObject({ kind: proof === "launching" ? "launching" : "live" });
  }
}, 5000);

it("launch requires local home and active state in every store", async () => {
  const module = await supervisorModule(); if (!module) return;
  const good = fixture(); await module.createSupervisor(good.ports).reconcile();
  expect(good.launches).toHaveLength(1);
  for (const mode of ["foreign", "retired", "wrong-epoch", "no-stores", "conflict", "unknown"] as const) {
    const f = fixture();
    if (mode === "foreign") f.setHome({ sessionId: intent.sessionId, machineId: remote, epoch: 1, moveId: null, updatedAt: 1 });
    if (mode === "retired") f.setStates([active, { ...active, state: "retired" }]);
    if (mode === "wrong-epoch") f.setStates([active, { ...active, epoch: 2 }]);
    if (mode === "no-stores") f.setStates([]);
    if (mode === "conflict") f.setHome("conflict");
    if (mode === "unknown") f.setHome("unknown");
    await module.createSupervisor(f.ports).reconcile();
    expect(f.launches, mode).toHaveLength(0);
  }
}, 5000);

it("never launches when authoritative intent is stopped but its local view is stale", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); f.setAuthoritative({ ...intent, desired: "stopped" });
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(0);
  expect((await f.state()).intent.desired).toBe("stopped");
}, 5000);

it("clears stop escalation state when the owner is absent or intent resumes", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), cancelled: string[] = [];
  (f.ports as SupervisorPorts & { cancelStop(id: string): void }).cancelStop = id => { cancelled.push(id); };
  const supervisor = module.createSupervisor(f.ports);
  f.setAuthoritative({ ...intent, desired: "stopped" }); await supervisor.reconcile();
  expect(cancelled).toEqual([intent.sessionId]);
  f.setAuthoritative({ ...intent }); await supervisor.reconcile();
  expect(cancelled).toEqual([intent.sessionId, intent.sessionId]);
}, 5000);

it("reconciles other sessions when one authoritative intent is unreadable", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), get = f.ports.runningIntents.get;
  f.ports.runningIntents.list = async () => ["unreadable", intent.sessionId];
  f.ports.runningIntents.get = async id => { if (id === "unreadable") throw new Error("fixture read failed"); return get(id); };
  await expect(module.createSupervisor(f.ports).reconcile()).resolves.toBeUndefined();
  expect(f.launches).toHaveLength(1);
}, 5000);

it("does not launch if authority becomes suspended during admission", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); let reads = 0;
  f.ports.runningIntents.get = async () => ++reads === 1 ? { ...intent } : { ...intent, suspended: "doctor required" };
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(0);
}, 5000);

it("rebuilds a missing supervisor view only from authoritative intent", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); f.deleteView();
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(1);
  expect((await f.state()).intent).toEqual(intent);
}, 5000);

it("does not launch a local view whose authoritative intent is missing", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); f.setAuthoritative(null);
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(0);
}, 5000);

it("reconciles an invoking reservation on restart without creating a fresh one", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), row = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, row.version, { ...row.value, supervision: { kind: "launching", operationId: "launch-1", phase: "invoking" } });
  const modes: string[] = [];
  f.ports.launch = async request => { modes.push(`${request.mode}:${request.mode === "reconcile" ? request.reservation.operationId : ""}`);
    return { code: 2, reason: "launch-pending", operationId: "launch-1", home: null, epoch: 1, repairCommand: null, value: null }; };
  await module.createSupervisor(f.ports).reconcile();
  expect(modes).toEqual(["reconcile:launch-1"]);
  expect((await f.state()).supervision).toEqual({ kind: "launching", operationId: "launch-1", phase: "invoking" });
}, 5000);

it("checks adoption of the reserved operation before accepting a live owner", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), row = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, row.version, { ...row.value, supervision: { kind: "launching", operationId: "launch-1", phase: "invoking" } });
  const identity = { bootId: "boot-1", pid: 101, startTime: "child" }; f.setOwner({ kind: "live", identity });
  const modes: string[] = [];
  f.ports.launch = async request => { modes.push(request.mode); return { code: 0, reason: "ready", operationId: "launch-1",
    home: null, epoch: 1, repairCommand: null, value: ready }; };
  await module.createSupervisor(f.ports).reconcile();
  expect(modes).toEqual(["reconcile"]);
  expect((await f.state()).supervision).toEqual({ kind: "live", identity, stableSince: f.now() });
  expect(f.launches).toHaveLength(0);
}, 5000);

it("new box origin restarts before first sync with hub offline", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); f.setHome(null);
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(1);
  const foreign = fixture(); foreign.setHome(null); foreign.setOrigin(remote);
  await module.createSupervisor(foreign.ports).reconcile();
  expect(foreign.launches).toHaveLength(0);
}, 5000);

it("unfinished freeze and uncertain owner suspend without launching", async () => {
  const module = await supervisorModule(); if (!module) return;
  for (const kind of ["freeze", "owner"] as const) {
    const f = fixture();
    if (kind === "freeze") f.setFreeze(true); else f.setOwner({ kind: "uncertain" });
    await module.createSupervisor(f.ports).reconcile();
    expect(f.launches).toHaveLength(0);
    expect((await f.state()).intent.suspended).not.toBeNull();
    expect(f.notices).toHaveLength(1);
  }
}, 5000);

it("crash backoff suspends at five in ten minutes", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), supervisor = module.createSupervisor(f.ports);
  f.setOwner({ kind: "live", identity: { bootId: "boot-1", pid: 91, startTime: "original" } });
  await supervisor.reconcile();
  const restartDelays: number[] = [];
  for (let failure = 0; failure < 5; failure++) {
    f.setOwner({ kind: "absent" });
    await supervisor.reconcile();
    const state = await f.state();
    if (failure === 4) {
      expect(state.intent.suspended).not.toBeNull();
      break;
    }
    expect(state.supervision.kind).toBe("idle");
    if (state.supervision.kind !== "idle" || state.supervision.nextAttemptAt === null) throw new Error("Missing restart deadline");
    const delay = state.supervision.nextAttemptAt - f.now(); restartDelays.push(delay);
    f.advance(delay - 1); await supervisor.reconcile(); expect(f.launches).toHaveLength(failure);
    f.advance(1); await supervisor.reconcile(); expect(f.launches).toHaveLength(failure + 1);
  }
  expect(restartDelays).toEqual([5_000, 15_000, 60_000, 300_000]);
  expect(f.notices).toHaveLength(1);
  await supervisor.reconcile(); expect(f.launches).toHaveLength(4);
}, 5000);

it("counts owners that exit before readiness as crashes and suspends after five", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); let attempts = 0;
  f.ports.launch = createDurableLaunchPort({ intents: f.intents, operationId: () => `early-${++attempts}`, authorize: async () => true,
    async invoke({ intent: value, mode, reservation, beforeSpawn }) {
      if (mode === "initial") expect(await beforeSpawn()).toBe("admitted");
      return { code: mode === "initial" ? 3 : 1, reason: mode === "initial" ? "readiness-pending" : "adopted-exited",
        operationId: reservation.operationId, home: null, epoch: value.epoch, repairCommand: null, value: null };
    } });
  const supervisor = module.createSupervisor(f.ports), delays = [5_000, 15_000, 60_000, 300_000];
  for (let failure = 0; failure < 5; failure++) {
    await supervisor.reconcile();
    expect((await f.state()).supervision.kind).toBe("launching");
    await supervisor.reconcile();
    const state = await f.state();
    expect(state.failures).toHaveLength(failure + 1);
    if (failure < 4) {
      expect(state.supervision).toEqual({ kind: "idle", nextAttemptAt: f.now() + delays[failure] });
      f.advance(delays[failure]);
    } else expect(state.intent.suspended).toMatch(/repeated session crashes/i);
  }
  expect(attempts).toBe(5);
  expect(f.notices).toHaveLength(1);
}, 5000);

it("does not suspend for five short-lived owners whose crashes are eleven minutes apart", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), supervisor = module.createSupervisor(f.ports);
  f.setOwner({ kind: "live", identity: { bootId: "boot-1", pid: 91, startTime: "original" } });
  await supervisor.reconcile();
  for (let count = 0; count < 5; count++) {
    f.advance(60_000); f.setOwner({ kind: "absent" }); await supervisor.reconcile();
    const state = await f.state();
    expect(state.intent.suspended).toBeNull();
    expect(state.failures).toHaveLength(1);
    if (count < 4) { f.advance(600_000); await supervisor.reconcile(); }
  }
  expect(f.notices).toEqual([]);
  expect(f.launches).toHaveLength(4);
}, 5000);

it("ten stable minutes clear failures", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), supervisor = module.createSupervisor(f.ports);
  f.setOwner({ kind: "live", identity: { bootId: "boot-1", pid: 91, startTime: "original" } });
  await supervisor.reconcile(); f.setOwner({ kind: "absent" }); await supervisor.reconcile();
  f.advance(5_000); await supervisor.reconcile();
  expect((await f.state()).failures).toHaveLength(1);
  f.advance(600_000); await supervisor.reconcile();
  expect((await f.state()).failures).toEqual([]);
  f.setOwner({ kind: "absent" }); await supervisor.reconcile();
  const state = await f.state();
  expect(state.supervision).toEqual({ kind: "idle", nextAttemptAt: f.now() + 5_000 });
}, 5000);

it("deliberate stop survives restart", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), first = module.createSupervisor(f.ports);
  f.setOwner({ kind: "live", identity: { bootId: "boot-1", pid: 91, startTime: "original" } });
  await first.reconcile();
  const row = (await f.intents.get(intent.sessionId))!;
  expect(await f.intents.update(intent.sessionId, row.version, { ...row.value, intent: { ...row.value.intent, desired: "stopped" } })).toMatchObject({ kind: "updated" });
  f.setAuthoritative({ ...intent, desired: "stopped" });
  await first.reconcile(); await first.stop();
  expect(f.stops).toEqual([intent.sessionId]);
  await module.createSupervisor(f.ports).reconcile();
  expect((await f.state()).intent.desired).toBe("stopped");
  expect(f.launches).toHaveLength(0);
}, 5000);

it("reload preserves one terminal", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), first = module.createSupervisor(f.ports);
  await first.reconcile(); await first.stop();
  await module.createSupervisor(f.ports).reconcile();
  expect(f.launches).toHaveLength(1);
}, 5000);

it("missed, duplicate, and reordered hints converge and stop removes timers", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); f.setHome("unknown");
  let launched!: () => void;
  const launchedPromise = new Promise<void>(resolve => { launched = resolve; });
  const launch = f.ports.launch;
  f.ports.launch = async value => { const result = await launch(value); launched(); return result; };
  const supervisor = module.createSupervisor(f.ports);
  supervisor.start(); await supervisor.reconcile();
  expect(f.intentListeners.size).toBe(1);
  expect(f.launches).toHaveLength(0);
  f.setHome({ sessionId: intent.sessionId, machineId: local, epoch: 1, moveId: null, updatedAt: 1 });
  f.fire(10_000); await launchedPromise; await supervisor.reconcile();
  f.emit(); f.emit(); f.emitIntent();
  f.setHome("unknown"); f.emit();
  f.setHome({ sessionId: intent.sessionId, machineId: local, epoch: 1, moveId: null, updatedAt: 1 }); f.emit();
  await supervisor.reconcile();
  expect(f.launches).toHaveLength(1);
  await supervisor.stop();
  expect(f.listeners.size).toBe(0);
  expect(f.intentListeners.size).toBe(0);
  expect(f.timers.filter(timer => !timer.cancelled)).toEqual([]);
}, 5000);

it("releases an unused reservation when home changes before the launch call", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), supervisor = module.createSupervisor(f.ports), inspect = f.ports.inspect;
  let inspections = 0;
  f.ports.inspect = async id => { if (++inspections === 2) f.setHome("unknown"); return inspect(id); };
  await supervisor.reconcile();
  expect(f.launches).toHaveLength(0);
  f.ports.inspect = inspect;
  f.setHome({ sessionId: intent.sessionId, machineId: local, epoch: 1, moveId: null, updatedAt: 1 });
  await supervisor.reconcile();
  expect(f.launches).toHaveLength(1);
}, 5000);

it("missing authentication suspends immediately and never retries", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); let attempts = 0;
  f.ports.launch = createDurableLaunchPort({ intents: f.intents, operationId: () => "launch-1", authorize: async () => true,
    async invoke({ intent: value }) { attempts++; return { code: 1, reason: "missing-auth", operationId: "launch-1",
      home: null, epoch: value.epoch, repairCommand: null, value: null }; } });
  const supervisor = module.createSupervisor(f.ports);
  await supervisor.reconcile();
  expect((await f.state()).intent.suspended).not.toBeNull();
  f.advance(600_000); await supervisor.reconcile();
  expect(attempts).toBe(1);
  expect(f.notices).toHaveLength(1);
}, 5000);

it("retire-only reconnect prevents supervisor inspection and ordinary launch", async () => {
  const module = await supervisorModule(), f = fixture(), actions: string[] = [];
  f.ports.connection = {
    machineId: local,
    async handshake() { actions.push("handshake"); return { kind: "retire-only", reason: "machine-revoked", machineId: local }; },
    async stopSessions() { actions.push("stop-sessions"); }, async sync() { actions.push("sync"); },
  };
  const inspect = f.ports.inspect;
  f.ports.inspect = async id => { actions.push("inspect"); return inspect(id); };
  const service = module!.createSupervisor(f.ports);
  await service.reconcile();
  expect(actions).toEqual(["handshake", "stop-sessions"]);
  expect(f.launches).toEqual([]);
}, 5000);


it.each(["inspection", "running-intent", "restart", "launch"] as const)("reports a persistent %s failure once per streak without stopping intent", async check => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), inspect = f.ports.inspect, get = f.ports.runningIntents.get, launch = f.ports.launch;
  let broken = true;
  const fail = () => { throw new Error("secret file contents must not be copied"); };
  if (check === "inspection") f.ports.inspect = async id => broken ? fail() : inspect(id);
  if (check === "running-intent") f.ports.runningIntents.get = async id => broken ? fail() : get(id);
  if (check === "launch") f.ports.launch = async request => broken ? fail() : launch(request);
  if (check === "restart") {
    const row = (await f.intents.get(intent.sessionId))!;
    await f.intents.update(intent.sessionId, row.version, { ...row.value, supervision: { kind: "live", identity: { bootId: "boot", pid: 7, startTime: "start" }, stableSince: 1 } });
    f.ports.restart = async () => { if (broken) fail(); };
  }
  const original = await f.state(), log = vi.spyOn(console, "error").mockImplementation(() => {});
  const supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 1; pass <= 6; pass++) {
      await supervisor.reconcile();
      if (pass < 3) expect(f.warnings.filter(row => row.warning !== null)).toEqual([]);
    }
    expect(f.warnings.filter(row => row.warning !== null)).toEqual([{ sessionId: intent.sessionId,
      warning: { code: "supervisor-hosting-error", check, since: f.now(), count: 3,
        ...(check === "launch" ? { causeCode: "launch-unavailable" } : check === "inspection" ? { causeCode: "inspection-unavailable" } : {}) } }]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret file contents");
    expect(await f.state()).toEqual(original);
    expect(f.launches).toEqual([]);
    expect(f.notices).toEqual([]);
    broken = false;
    await supervisor.reconcile();
    expect(f.warnings.at(-1)).toEqual({ sessionId: intent.sessionId, warning: null });
    // A successful pass resets the streak, even when the next failure is at the same check.
    broken = true;
    if (check === "restart") {
      const row = (await f.intents.get(intent.sessionId))!;
      await f.intents.update(intent.sessionId, row.version, original);
    } else if (check === "launch") {
      f.setOwner({ kind: "absent" });
      const row = (await f.intents.get(intent.sessionId))!;
      await f.intents.update(intent.sessionId, row.version, original);
    }
    await supervisor.reconcile(); await supervisor.reconcile();
    expect(f.warnings.filter(row => row.warning !== null)).toHaveLength(1);
    await supervisor.reconcile();
    expect(f.warnings.filter(row => row.warning !== null)).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(2);
  } finally { await supervisor.stop(); log.mockRestore(); }
});

it.each([
  ["uncertain owner", "Cannot prove the session owner absent"],
  ["unfinished freeze", "An unfinished freeze needs review"],
  ["blocking diagnostic", "Hosting prerequisites need review"],
  ["home moved", null],
  ["crashed owner", null],
] as const)("a cleared automatic suspension still refuses a launch for %s", async (condition, suspended) => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), row = (await f.intents.get(intent.sessionId))!;
  const previous = { bootId: "boot", pid: 7, startTime: "start" };
  await f.intents.update(intent.sessionId, row.version, { ...row.value, failures: [f.now() - 1],
    intent: { ...intent, suspended: LEGACY_AUTOMATIC_READ_SUSPENSION },
    supervision: condition === "crashed owner" ? { kind: "live", identity: previous, stableSince: 1 }
      : { kind: "launching", operationId: "reserved-launch", phase: "reserved" } });
  if (condition === "uncertain owner") f.setOwner({ kind: "uncertain" });
  if (condition === "unfinished freeze") f.setFreeze(true);
  if (condition === "blocking diagnostic") f.setDiagnostics([{ severity: "block", reason: "prerequisite unavailable", repairCommand: null }]);
  if (condition === "home moved") f.setHome({ sessionId: intent.sessionId, machineId: remote, epoch: 2, moveId: "returned", updatedAt: 1 });
  const restarted: unknown[] = [];
  f.ports.restart = async (_intent, previous) => { restarted.push(previous); };
  const supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    expect(f.launches).toEqual([]);
    const state = await f.state();
    expect(state.intent.suspended).toBe(suspended);
    if (condition === "crashed owner") {
      expect(state.failures).toEqual([f.now() - 1, f.now()]);
      expect(state.supervision).toEqual({ kind: "idle", nextAttemptAt: f.now() + 15_000 });
      expect(restarted).toEqual([{ kind: "live", identity: previous, stableSince: 1 }]);
    } else {
      expect(state.failures).toEqual([f.now() - 1]);
      expect(state.supervision).toEqual({ kind: "launching", operationId: "reserved-launch", phase: "reserved" });
    }
  } finally { await supervisor.stop(); }
});


it.each([
  ["ENOENT", "ENOENT"],
  ["provisioned-pi-unavailable", "provisioned-pi-unavailable"],
  ["launch-pending", "launch-pending"],
  ["untrusted-detail", "launch-unavailable"],
  [undefined, "launch-unavailable"],
])("retains only the safe cause for a launch exception: %s", async (code, causeCode) => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), launch = f.ports.launch, publish = f.ports.hostingWarning!;
  const root = mkdtempSync(join(dirname(scratchDbPath("supervisor-warning")), "supervisor-warning-"));
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: local, globalRoot: root });
  f.ports.hostingWarning = async (id, warning) => {
    writeLocal(db, "supervisor-hosting-error", id, warning ?? undefined);
    await publish(id, warning);
  };
  f.ports.launch = async () => { throw Object.assign(new Error("private detail /home/fixture/session"), { code }); };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    const warning = readLocal(db, "supervisor-hosting-error", intent.sessionId);
    expect(warning).toEqual({ code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 3, causeCode });
    const doctor = localHostingWarningDiagnostics(root);
    expect(doctor).toEqual([expect.objectContaining({ code: "supervisor-hosting-error", severity: "warning",
      reason: expect.stringContaining(causeCode) })]);
    expect(JSON.stringify({ warning, doctor, log: log.mock.calls })).not.toContain("private detail");
    expect(JSON.stringify({ warning, doctor, log: log.mock.calls })).not.toContain("untrusted-detail");
    f.ports.launch = launch;
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toBeUndefined();
    expect(localHostingWarningDiagnostics(root)).toEqual([]);
  } finally { await supervisor.stop(); log.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each([
  [{ exitCode: 127 }, "exit code 127"],
  [{ signal: 15 }, "signal 15"],
  [{ exitStatus: "exit-status-unavailable" as const }, "exit-status-unavailable"],
])("reports terminal status from a thrown launch error: %s", async (launchExit, detail) => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), publish = f.ports.hostingWarning!;
  const root = mkdtempSync(join(dirname(scratchDbPath("supervisor-error-exit")), "supervisor-error-exit-"));
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: local, globalRoot: root });
  f.ports.hostingWarning = async (id, warning) => {
    writeLocal(db, "supervisor-hosting-error", id, warning ?? undefined);
    await publish(id, warning);
  };
  f.ports.launch = async () => { throw Object.assign(new Error("private detail"), { code: "launch-pending", launchExit }); };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    const warning = readLocal(db, "supervisor-hosting-error", intent.sessionId);
    expect(warning).toEqual({ code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 3,
      causeCode: "launch-pending", ...launchExit });
    const doctor = localHostingWarningDiagnostics(root);
    expect(doctor).toEqual([expect.objectContaining({ reason: expect.stringMatching(new RegExp(`launch-pending.*${detail}`)) })]);
    expect(JSON.stringify({ warning, doctor, log: log.mock.calls })).not.toContain("private detail");
  } finally { await supervisor.stop(); log.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it("updates the cause of a persistent launch failure without repeating its log or notifying", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(); let code = "ENOENT";
  f.ports.launch = async () => { throw Object.assign(new Error("private detail"), { code }); };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    expect(f.warnings.filter(row => row.warning !== null)).toEqual([{ sessionId: intent.sessionId,
      warning: { code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 3, causeCode: "ENOENT" } }]);
    code = "EACCES";
    await supervisor.reconcile();
    expect(f.warnings.at(-1)).toEqual({ sessionId: intent.sessionId,
      warning: { code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 3, causeCode: "EACCES" } });
    expect(log).toHaveBeenCalledTimes(1);
    expect(f.notices).toEqual([]);
  } finally { await supervisor.stop(); log.mockRestore(); }
});

it.each([false, true])("keeps a published launch cause through later inspection failures until launch succeeds, restart=%s", async restart => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), launch = f.ports.launch, inspect = f.ports.inspect, publish = f.ports.hostingWarning!;
  const root = mkdtempSync(join(dirname(scratchDbPath("supervisor-preserve")), "supervisor-preserve-"));
  const db = openDb(join(root, "spider.db")); migrate(db, "global", { machineId: local, globalRoot: root });
  f.ports.hostingWarning = async (id, warning) => { writeLocal(db, "supervisor-hosting-error", id, warning ?? undefined); await publish(id, warning); };
  f.ports.readHostingWarning = async id => readLocal<HostingWarning>(db, "supervisor-hosting-error", id);
  f.ports.launch = async () => { throw Object.assign(new Error("private launch detail"), { code: "EACCES" }); };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    const warning = readLocal(db, "supervisor-hosting-error", intent.sessionId);
    expect(warning).toMatchObject({ check: "launch", causeCode: "EACCES", count: 3 });
    if (restart) { await supervisor.stop(); supervisor = module.createSupervisor(f.ports); }
    f.ports.inspect = async () => { throw new Error("private inspection detail"); };
    for (let pass = 0; pass < 4; pass++) await supervisor.reconcile();
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toEqual(warning);
    expect(localHostingWarningDiagnostics(root)).toEqual([expect.objectContaining({ reason: expect.stringContaining("EACCES") })]);
    f.ports.inspect = inspect; f.ports.launch = launch;
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1); expect(f.notices).toEqual([]);
  } finally { await supervisor.stop(); log.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it("does not publish an exited-launch warning after a concurrent stop wins the state update", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), current = (await f.intents.get(intent.sessionId))!;
  await f.intents.update(intent.sessionId, current.version, { ...current.value,
    supervision: { kind: "launching", operationId: "reserved-launch", phase: "reserved" } });
  f.ports.launch = async () => ({ code: 1, reason: "adopted-exited", operationId: "reserved-launch", home: null,
    epoch: intent.epoch, repairCommand: null, value: null, launchExit: { exitCode: 23 } });
  f.ports.restart = async () => {
    const latest = (await f.intents.get(intent.sessionId))!, stopped = { ...intent, desired: "stopped" as const };
    await f.intents.update(intent.sessionId, latest.version, { ...latest.value, intent: stopped });
    f.setAuthoritative(stopped);
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    expect((await f.state()).intent.desired).toBe("stopped");
    expect(f.warnings.filter(row => row.warning !== null)).toEqual([]);
    expect(f.notices).toEqual([]); expect(log).not.toHaveBeenCalled();
  } finally { await supervisor.stop(); log.mockRestore(); }
});

it.each([
  [{ exitCode: 23 }, "exit code 23"],
  [{ signal: 9 }, "signal 9"],
  [{ exitStatus: "exit-status-unavailable" as const }, "exit-status-unavailable"],
])("reports an early participant exit and clears it after a successful launch: %s", async (launchExit, detail) => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), launch = f.ports.launch, publish = f.ports.hostingWarning!;
  const root = mkdtempSync(join(dirname(scratchDbPath("supervisor-exit")), "supervisor-exit-"));
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: local, globalRoot: root });
  f.ports.hostingWarning = async (id, warning) => {
    writeLocal(db, "supervisor-hosting-error", id, warning ?? undefined);
    await publish(id, warning);
  };
  f.ports.readHostingWarning = async id => readLocal<HostingWarning>(db, "supervisor-hosting-error", id);
  f.ports.launch = createDurableLaunchPort({ intents: f.intents, operationId: () => "early-launch", authorize: async () => true,
    async invoke({ intent: value, mode, reservation }) {
      return { code: mode === "initial" ? 3 : 1, reason: mode === "initial" ? "readiness-pending" : "adopted-exited",
        operationId: reservation.operationId, home: null, epoch: value.epoch, repairCommand: null, value: null,
        ...(mode === "reconcile" ? { launchExit } : {}) };
    } });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    await supervisor.reconcile();
    expect((await f.state()).supervision).toEqual({ kind: "idle", nextAttemptAt: f.now() + 5_000 });
    const warning = { code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 1,
      causeCode: "participant-exited-before-readiness", ...launchExit };
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toEqual(warning);
    expect(localHostingWarningDiagnostics(root)).toEqual([expect.objectContaining({ severity: "warning",
      reason: expect.stringMatching(new RegExp(`participant-exited-before-readiness.*${detail}`)) })]);
    await supervisor.stop();
    supervisor = module.createSupervisor(f.ports);
    await supervisor.reconcile();
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toEqual(warning);
    const inspect = f.ports.inspect;
    f.ports.inspect = async () => { throw new Error("transient inspection failure"); };
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    f.ports.inspect = inspect;
    await supervisor.reconcile();
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toEqual(warning);
    expect(f.notices).toEqual([]);
    f.ports.launch = launch;
    f.advance(5_000);
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(readLocal(db, "supervisor-hosting-error", intent.sessionId)).toBeUndefined();
    expect(localHostingWarningDiagnostics(root)).toEqual([]);
  } finally { await supervisor.stop(); log.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each(["backoff", "inspection failure"] as const)("retries a failed early-exit warning write after %s", async next => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), publish = f.ports.hostingWarning!; let reject = true;
  f.ports.hostingWarning = async (id, warning) => {
    if (warning && reject) { reject = false; throw new Error("warning write failed"); }
    await publish(id, warning);
  };
  f.ports.launch = createDurableLaunchPort({ intents: f.intents, operationId: () => "early-launch", authorize: async () => true,
    async invoke({ intent: value, mode, reservation }) {
      return { code: mode === "initial" ? 3 : 1, reason: mode === "initial" ? "readiness-pending" : "adopted-exited",
        operationId: reservation.operationId, home: null, epoch: value.epoch, repairCommand: null, value: null,
        ...(mode === "reconcile" ? { launchExit: { exitCode: 23 } } : {}) };
    } });
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile();
    await expect(supervisor.reconcile()).rejects.toThrow("warning write failed");
    expect((await f.state()).supervision).toEqual({ kind: "idle", nextAttemptAt: f.now() + 5_000 });
    if (next === "inspection failure") f.ports.inspect = async () => { throw new Error("transient inspection failure"); };
    await supervisor.reconcile();
    expect(f.warnings.filter(row => row.warning !== null)).toEqual([{ sessionId: intent.sessionId, warning: {
      code: "supervisor-hosting-error", check: "launch", since: f.now(), count: 1,
      causeCode: "participant-exited-before-readiness", exitCode: 23,
    } }]);
    expect(f.notices).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  } finally { await supervisor.stop(); log.mockRestore(); }
});

it("accepts legacy hosting warnings but rejects unsafe remote launch details", () => {
  const legacy = { sessionId: "session-1", code: "supervisor-hosting-error", check: "launch", since: 1, count: 3 };
  expect(validHostingWarnings([legacy])).toBe(true);
  expect(validHostingWarnings([{ ...legacy, causeCode: "ENOENT", exitCode: 23 }])).toBe(true);
  expect(validHostingWarnings([{ ...legacy, count: 1, causeCode: "participant-exited-before-readiness", signal: 9 }])).toBe(true);
  for (const invalid of [
    { causeCode: "private detail" }, { causeCode: "/home/fixture/secret" },
    { causeCode: "ENOENT", exitCode: -1 }, { causeCode: "ENOENT", exitCode: 256 },
    { causeCode: "ENOENT", signal: 0 }, { causeCode: "ENOENT", signal: 256 },
    { causeCode: "ENOENT", signal: "9" }, { causeCode: "ENOENT", check: "restart" },
    { causeCode: "ENOENT", exitStatus: "private detail" }, { exitStatus: "exit-status-unavailable" },
    { causeCode: "ENOENT", exitStatus: "exit-status-unavailable", exitCode: 23 },
    { causeCode: "ENOENT", exitStatus: "exit-status-unavailable", check: "inspection" },
    { count: 1, causeCode: "ENOENT" }, { exitCode: 23 },
  ]) expect(validHostingWarnings([{ ...legacy, ...invalid }]), JSON.stringify(invalid)).toBe(false);
});

it("retries a warning write that failed before it became visible", async () => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), publish = f.ports.hostingWarning!;
  f.ports.inspect = async () => { throw new Error("unreadable"); };
  let reject = true;
  f.ports.hostingWarning = async (id, warning) => {
    if (warning && reject) { reject = false; throw new Error("warning write failed"); }
    await publish(id, warning);
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    await supervisor.reconcile(); await supervisor.reconcile();
    await expect(supervisor.reconcile()).rejects.toThrow("warning write failed");
    await supervisor.reconcile();
    expect(f.warnings).toEqual([{ sessionId: intent.sessionId,
      warning: { code: "supervisor-hosting-error", check: "inspection", since: f.now(), count: 3, causeCode: "inspection-unavailable" } }]);
    expect(f.launches).toEqual([]);
    expect((await f.state()).intent.suspended).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  } finally { await supervisor.stop(); log.mockRestore(); }
});


it.each([["ENOENT", "ENOENT"], ["private-code", "inspection-unavailable"], [undefined, "inspection-unavailable"]])(
  "preserves a safe inspection cause in the record, journal and doctor: %s", async (code, causeCode) => {
  const module = await supervisorModule(); if (!module) return;
  const f = fixture(), inspect = f.ports.inspect;
  const root = mkdtempSync(join(dirname(scratchDbPath("inspection-warning")), "inspection-warning-"));
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: local, globalRoot: root });
  f.ports.hostingWarning = async (id, warning) => { writeLocal(db, "supervisor-hosting-error", id, warning ?? undefined); };
  f.ports.inspect = async () => { throw Object.assign(new Error("private contents /private/session.jsonl"), { code }); };
  const log = vi.spyOn(console, "error").mockImplementation(() => {}), supervisor = module.createSupervisor(f.ports);
  try {
    for (let pass = 0; pass < 3; pass++) await supervisor.reconcile();
    const warning = readLocal(db, "supervisor-hosting-error", intent.sessionId);
    expect(warning).toEqual({ code: "supervisor-hosting-error", check: "inspection", since: f.now(), count: 3, causeCode });
    expect(validHostingWarnings([{ sessionId: intent.sessionId, ...warning as HostingWarning }])).toBe(true);
    expect(log.mock.calls.map(args => JSON.parse(String(args[0])))).toEqual([{
      event: "supervisor-hosting-error", sessionId: intent.sessionId, code: "supervisor-hosting-error", check: "inspection", causeCode,
    }]);
    const doctor = localHostingWarningDiagnostics(root);
    expect(doctor).toEqual([expect.objectContaining({ severity: "warning", reason: expect.stringContaining(causeCode!),
      repairCommand: "spider roam doctor" })]);
    expect(doctor[0].reason).toContain("roaming-upgrade.md#settle-old-work-only-after-approval");
    expect(JSON.stringify({ warning, doctor, journal: log.mock.calls })).not.toMatch(/private contents|private-code|\/private\//);
    expect(f.launches).toEqual([]);
    f.ports.inspect = inspect;
    await supervisor.reconcile();
    expect(f.launches).toHaveLength(1);
    expect(localHostingWarningDiagnostics(root)).toEqual([]);
  } finally { await supervisor.stop(); log.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true }); }
});
