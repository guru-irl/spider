import { expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { Db } from "@spider/db-core";
import type { HostIntent } from "../contracts";
import type { IntentState, IntentStore, VersionedIntent } from "../intent";
import { createSupervisor, type SupervisorPorts } from "../supervisor";
import { createHomeSupervisor, type StopSupervisorPorts } from "../relocate/supervisor";
import type { RunningHome, SessionId, SessionPlacement } from "../relocate/types";
import { beginPause, endPause, readPauseGeneration } from "../maintenance";

const mocks = vi.hoisted(() => ({ startLegacy: vi.fn(), catalogNotice: () => {} }));
vi.mock("../production-supervisor", () => ({ startProductionSupervisor: mocks.startLegacy }));
vi.mock("../supervisor-catalog", () => ({ watchSupervisorCatalog(_file: string, notice: () => void) { mocks.catalogNotice = notice; return () => {}; } }));
import { main } from "../supervisor-main";

const machine = "10e674f6-9567-4109-a66c-a6870586c3e1";
const run = "11111111-1111-4111-8111-111111111111";
const intent: HostIntent = { sessionId: "s", epoch: 1, desired: "running", suspended: null, file: "/fixture/session", cwd: "/fixture", moveId: null };
const identity = { bootId: "boot", pid: 12, startTime: "start" };

function legacy(initial: IntentState["supervision"]) {
  let row: VersionedIntent = { version: 1, value: { intent: { ...intent }, failures: [], supervision: initial } };
  let paused = false, notify = () => {}, pauseOnInspect = 0, inspections = 0;
  const timers: { fn(): void; cancelled: boolean }[] = [], spawns: string[] = [];
  const intents: IntentStore = {
    async list() { return [intent.sessionId]; }, async get() { return structuredClone(row); },
    async update(_id, version, value) { if (version !== row.version) return { kind: "stale", currentVersion: row.version }; row = { version: row.version + 1, value: structuredClone(value) }; return { kind: "updated", version: row.version }; },
  };
  const ports: SupervisorPorts & { paused(): boolean } = {
    paused: () => paused, intents,
    clock: { now: () => 1_000_000, later(_ms, fn) { const timer = { fn, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; } },
    journal: { begin() { return { kind: "new", result: null }; }, record() {}, read() { return []; } },
    runningIntents: { async list() { return ["s"]; }, async get() { return { ...intent }; }, subscribe(fn) { notify = fn; return () => {}; } },
    events: { subscribe() { return () => {}; } },
    async inspect() { if (++inspections === pauseOnInspect) paused = true; return { home: null, origin: machine, localMachine: machine,
      states: [{ sessionId: "s", epoch: 1, state: "active", moveId: null, freezeSeq: null }], unfinishedFreeze: false,
      intent: { ...intent }, owner: { kind: "absent" }, diagnostics: [] }; },
    async launch(request) { spawns.push(request.mode); return { code: 3, reason: "pending", operationId: "op", home: null, epoch: 1, repairCommand: null, value: null }; },
    async stop() { return { kind: "absent" }; }, async notify() {},
  };
  return { ports, spawns, state: () => structuredClone(row.value), setPaused(value: boolean) { paused = value; },
    pauseAtInspection(n: number) { pauseOnInspect = n; }, notify: () => notify(), fireTimers() { for (const timer of [...timers]) if (!timer.cancelled) { timer.cancelled = true; timer.fn(); } } };
}

it("does not count a drained live owner as repeated crashes", async () => {
  const f = legacy({ kind: "live", identity, stableSince: 1 });
  f.setPaused(true);
  const supervisor = createSupervisor(f.ports);
  onTestFinished(() => supervisor.stop());
  for (let i = 0; i < 5; i++) await supervisor.reconcile();
  expect(f.state()).toEqual({ intent, failures: [], supervision: { kind: "live", identity, stableSince: 1 } });
  expect(f.spawns).toEqual([]);
});

it.each(["idle", "launching"] as const)("skips a %s launch when pause arrives during inspection, then resumes", async kind => {
  const f = legacy(kind === "idle" ? { kind: "idle", nextAttemptAt: null } : { kind: "launching", operationId: "op", phase: "reserved" });
  f.pauseAtInspection(2);
  const supervisor = createSupervisor(f.ports);
  onTestFinished(() => supervisor.stop());
  supervisor.start();
  await supervisor.reconcile();
  f.fireTimers(); f.notify(); await supervisor.reconcile();
  expect(f.spawns).toEqual([]);
  expect(f.state().intent).toEqual(intent);
  f.setPaused(false); await supervisor.reconcile();
  expect(f.spawns).toEqual([kind === "idle" ? "fresh" : "reconcile"]);
});

it("does not launch if pause and resume cross a legacy owner check", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("maintenance-supervisor")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  const f = legacy({ kind: "idle", nextAttemptAt: null });
  const inspect = f.ports.inspect;
  let enter!: () => void, release!: () => void, count = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const ports = { ...f.ports, pauseGeneration: () => readPauseGeneration(root), async inspect(id: string) {
    if (++count === 2) { enter(); await held; }
    return inspect(id);
  } };
  const supervisor = createSupervisor(ports);
  onTestFinished(async () => { release(); await supervisor.stop(); rmSync(root, { recursive: true, force: true }); });
  const pending = supervisor.reconcile();
  await entered;
  await beginPause(root, run); await endPause(root, run);
  release(); await pending;
  expect(f.spawns).toEqual([]);
  await supervisor.reconcile();
  expect(f.spawns).toEqual(["fresh"]);
});

it("does not suspend intent when pause arrives during the post-launch state read", async () => {
  const f = legacy({ kind: "launching", operationId: "op", phase: "reserved" });
  let launched = false;
  const get = f.ports.intents.get;
  f.ports.intents.get = async id => { const row = await get(id); if (launched) f.setPaused(true); return row; };
  f.ports.launch = async () => { launched = true; return { code: 1, reason: "missing-auth", operationId: "op", home: null, epoch: 1, repairCommand: null, value: null }; };
  const supervisor = createSupervisor(f.ports);
  onTestFinished(() => supervisor.stop());
  await supervisor.reconcile();
  expect(f.state().intent).toEqual(intent);
  expect(f.state().failures).toEqual([]);
});

it("v0 skips a start if pause arrives during activation, then starts after resume", async () => {
  let paused = false;
  const id = "s" as SessionId;
  const home: RunningHome = { sessionId: id, machineId: machine, epoch: 1, moveId: null, updatedAt: 1, state: "running", destination: null };
  const placement: SessionPlacement = { sessionId: id, machineId: machine, repoKey: "repo", workspaceId: "ws", repository: "/repo", cwd: "/repo", file: "/session", stores: [], historyMachine: machine };
  const spawns: string[] = [], timers: Array<{ fn(): void; cancelled: boolean }> = [];
  let version = 1;
  const catalog = { raw: { name: "/fixture/catalog", pragma: () => version },
    prepare: () => ({ all: () => version === 1 ? [] : [{ session_id: "stopped", epoch: 2 }] }) } as unknown as Db;
  const ports: StopSupervisorPorts & { paused(): boolean } = {
    machineId: machine, catalog, paused: () => paused, clock: { now: () => 0, later: (_ms, fn) => { const timer = { fn, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; } },
    async entries() { return [{ sessionId: id, home, placement }]; }, async owner() { return { kind: "free" }; },
    async activate() { paused = true; return { ok: true, value: undefined }; },
    async start() { spawns.push("start"); return { ok: true, value: { terminal: "core:terminal" } }; },
    async stop() { return { ok: true, value: undefined }; },
    async stopStopped(stopped) { return { sessionId: id, machineId: machine, home: stopped, bootId: "boot", observedAt: 1, evidence: { kind: "confirmed", owner: null } }; }, report() {},
  };
  const supervisor = createHomeSupervisor(ports, () => {});
  onTestFinished(() => supervisor.stop());
  await supervisor.tick(); expect(spawns).toEqual([]);
  supervisor.start(); await supervisor.tick();
  version++; mocks.catalogNotice(); if (!timers[0].cancelled) timers[0].fn(); await supervisor.tick();
  expect(spawns).toEqual([]);
  paused = false; ports.activate = async () => ({ ok: true, value: undefined });
  await supervisor.tick(); expect(spawns).toEqual(["start"]);
});

it("does not start if pause and resume cross a v0 owner check", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("maintenance-supervisor")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  const id = "s" as SessionId;
  const home: RunningHome = { sessionId: id, machineId: machine, epoch: 1, moveId: null, updatedAt: 1, state: "running", destination: null };
  const placement: SessionPlacement = { sessionId: id, machineId: machine, repoKey: "repo", workspaceId: "ws", repository: "/repo", cwd: "/repo", file: "/session", stores: [], historyMachine: machine };
  const spawns: string[] = [];
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const ports: StopSupervisorPorts & { pauseGeneration(): number | null } = {
    machineId: machine, paused: () => false, pauseGeneration: () => readPauseGeneration(root),
    clock: { now: () => 0, later: () => () => {} },
    async entries() { return [{ sessionId: id, home, placement }]; },
    async owner() { enter(); await held; return { kind: "free" }; },
    async activate() { return { ok: true, value: undefined }; },
    async start() { spawns.push("start"); return { ok: true, value: { terminal: "core:terminal" } }; },
    async stop() { return { ok: true, value: undefined }; },
    async stopStopped(stopped) { return { sessionId: id, machineId: machine, home: stopped, bootId: "boot", observedAt: 1, evidence: { kind: "confirmed", owner: null } }; }, report() {},
  };
  const supervisor = createHomeSupervisor(ports, () => {});
  onTestFinished(async () => { release(); await supervisor.stop(); rmSync(root, { recursive: true, force: true }); });
  const pending = supervisor.tick();
  await entered;
  await beginPause(root, run); await endPause(root, run);
  release(); await pending;
  expect(spawns).toEqual([]);
  await supervisor.tick();
  expect(spawns).toEqual(["start"]);
});

it.each(["legacy", "v0"] as const)("%s entry rejects an unsafe marker and a genuine start error", async mode => {
  const root = mkdtempSync(join(dirname(scratchDbPath("maintenance-supervisor")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });
  const marker = join(root, "roam", "maintenance.json");
  writeFileSync(marker, "invalid", { mode: 0o600 });
  let starts = 0;
  const fail = async () => { starts++; throw new Error("fixture start failure"); };
  mocks.startLegacy.mockImplementation(fail);
  const io = { out() {}, err() {} }, args = mode === "v0" ? ["--v0"] : [];
  const listeners=new Map<string,()=>void>(); let listening!:()=>void;
  const ready=new Promise<void>(resolve=>{listening=resolve;});
  const once=process.once.bind(process),off=process.off.bind(process);
  vi.spyOn(process,"once").mockImplementation(((event:string,fn:()=>void)=>{
    if(event==="SIGINT" || event==="SIGTERM") {listeners.set(event,fn);if(listeners.size===2) listening();return process;}
    return once(event,fn);
  }) as typeof process.once);
  vi.spyOn(process,"off").mockImplementation(((event:string,fn:()=>void)=>{
    if(event==="SIGINT" || event==="SIGTERM") {listeners.delete(event);return process;}
    return off(event,fn);
  }) as typeof process.off);
  const denied=main(args,io,{startV0:fail});
  onTestFinished(async()=>{listeners.get("SIGTERM")?.();await denied;});
  await ready; listeners.get("SIGTERM")?.(); expect(await denied).toBe(0);
  expect(starts).toBe(0);
  unlinkSync(marker);
  expect(await main(args, io, { startV0: fail })).toBe(1);
  expect(starts).toBe(1);
});

it.each(["legacy", "v0"] as const)("%s entry parks while paused and starts only on a fresh launch", async mode => {
  const root = mkdtempSync(join(dirname(scratchDbPath("maintenance-supervisor")), "supervisor-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });
  await beginPause(root, run);
  let spawns = 0, stopCount = 0;
  const listeners = new Map<string, () => void>();
  let listening!:()=>void, parking!:()=>void;
  const listeningReady=new Promise<void>(resolve=>{listening=resolve;}), parkReady=new Promise<void>(resolve=>{parking=resolve;});
  const realInterval=globalThis.setInterval;
  vi.spyOn(globalThis,"setInterval").mockImplementation(((fn:()=>void,ms?:number)=>{if(ms===2**30) parking();return realInterval(fn,ms);}) as typeof setInterval);
  const once = process.once.bind(process), off = process.off.bind(process);
  vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
    if (event === "SIGINT" || event === "SIGTERM") { listeners.set(event, fn); if(listeners.size===2) listening(); return process; }
    return once(event, fn);
  }) as typeof process.once);
  vi.spyOn(process, "off").mockImplementation(((event: string, fn: () => void) => {
    if (event === "SIGINT" || event === "SIGTERM") { listeners.delete(event); return process; }
    return off(event, fn);
  }) as typeof process.off);
  const stop = async () => { stopCount++; };
  mocks.startLegacy.mockImplementation(async () => { spawns++; return { stop, get failed() { listeners.get("SIGTERM")?.(); return new Promise(() => {}); } }; });
  const startV0 = async () => { spawns++; queueMicrotask(() => listeners.get("SIGTERM")?.()); return { stop }; };
  const io = { out() {}, err() {} }, args = mode === "v0" ? ["--v0"] : [];
  const paused=main(args,io,{startV0});
  onTestFinished(async()=>{listeners.get("SIGTERM")?.();await paused;});
  expect(await Promise.race([parkReady.then(()=>"parked"),paused.then(()=>"exited")])).toBe("parked");
  await listeningReady;
  expect(spawns).toBe(0);
  await endPause(root, run); expect(spawns).toBe(0);
  listeners.get("SIGTERM")?.(); expect(await paused).toBe(0); expect(listeners.size).toBe(0);
  expect(await main(args, io, { startV0 })).toBe(0);
  expect(spawns).toBe(1); expect(stopCount).toBe(1); expect(listeners.size).toBe(0);
});
