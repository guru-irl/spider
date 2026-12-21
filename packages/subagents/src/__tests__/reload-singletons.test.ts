import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { openForWrite, resolveProject, type Db } from "@spider/db-core";
import type { ChildRegistryV1, ExitInfo, SharedChildEntry } from "../child-registry";
import { RunStore } from "../run-store";
import { testScratchPath } from "./helpers/testutil";

const registryKey = Symbol.for("spider.childRegistry.v1");
const exitKey = Symbol.for("spider.childRegistry.v1.exitHook");
const gateKey = Symbol.for("spider.rpcEventGate.v1");
const publisherKey = Symbol.for("spider.liveRunPublisher.v1");
const globals = globalThis as Record<symbol, unknown>;
const rawExitListeners = () => process.rawListeners("exit") as Array<(code: number) => void>;
const originalExitListeners = new Set(rawExitListeners());
const testExitListeners = () => rawExitListeners().filter(listener => !originalExitListeners.has(listener));
const runExitListeners = () => { for (const listener of testExitListeners()) listener.call(process, 0); };
const teardown: Array<() => void> = [];
afterEach(async () => {
  const { resetSharedRegistryForTests } = await import("../child-registry");
  resetSharedRegistryForTests();
  for (const listener of testExitListeners()) process.removeListener("exit", listener);
  delete globals[exitKey];
  for (const close of teardown.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  vi.doUnmock("@spider/db-core");
  vi.doUnmock("../completion-delivery");
  vi.doUnmock("../process-identity");
  vi.resetModules();
});

function runDb() {
  const cwd = mkdtempSync(testScratchPath("reload-singletons-"));
  teardown.push(() => rmSync(cwd, { recursive: true, force: true }));
  vi.stubEnv("GIT_CEILING_DIRECTORIES", testScratchPath("."));
  const project = resolveProject(cwd, { mode: "read-only" }), path = project.dbPath;
  const db = openForWrite(project, "worktree");
  teardown.push(() => db.close());
  return { path, db, store: new RunStore(db) };
}
function startRun({ store }: ReturnType<typeof runDb>, sessionId: string) {
  const { id } = store.create({ sessionId, agent: "worker", task: "fixture task" });
  store.start(id);
  return id;
}
function child(runId: string, dbPath: string, sessionId = "owner") {
  let finish!: (exit: ExitInfo) => void;
  const exit = new Promise<ExitInfo>(resolve => { finish = resolve; });
  const handle = { kill: vi.fn(), wait: vi.fn(() => exit) };
  return { init: { runId, sessionId, dbPath, mode: "rpc" as const, handle, survivable: true }, finish };
}
function tagDbOpen(file: string, tag: string, openedBy: string[]) {
  vi.doMock("@spider/db-core", async importOriginal => {
    const db = await importOriginal<typeof import("@spider/db-core")>();
    return { ...db, openDbReadOnlyAt: (...args: Parameters<typeof db.openDbReadOnlyAt>) => {
      if (args[0] === file) openedBy.push(tag);
      return db.openDbReadOnlyAt(...args);
    } };
  });
}

async function loadSubagents() {
  const subagents = await import("../index");
  subagents.registerSubagentActions({ registerAction() {} }, { on() {} });
  return subagents;
}

it("refreshes the registry at activation and keeps the new code when an older callback runs", async () => {
  const db = runDb();
  const openedBy: string[] = [];
  tagDbOpen(db.path, "first", openedBy);
  const first = await loadSubagents();
  const before = startRun(db, "before-activation");
  const after = startRun(db, "after-activation");
  const again = startRun(db, "first-again");
  first.registerShared(child(before, db.path, "before-activation").init);
  first.registerShared(child(after, db.path, "after-activation").init);
  first.registerShared(child(again, db.path, "first-again").init);
  first.parkSession("before-activation");
  const registry = first.sharedRegistry();
  const exitHook = globals[exitKey] as { sweep: unknown };
  const slots = () => ({ completion: registry.deliverCompletion, expire: registry.expire, sweep: exitHook.sweep,
    gate: globals[gateKey], publisher: globals[publisherKey] });
  const firstSlots = slots();
  const dispose = (sessionId: string) => registry.disposeSession(sessionId, "owner stopped");
  openedBy.length = 0;

  vi.resetModules();
  tagDbOpen(db.path, "second", openedBy);
  await import("../index");
  for (const key of Object.keys(firstSlots) as Array<keyof typeof firstSlots>) expect.soft(slots()[key], `import changed ${key}`).toBe(firstSlots[key]);
  await dispose("before-activation");
  expect.soft(openedBy).toEqual(["first"]);

  await loadSubagents();
  const secondSlots = slots();
  for (const key of Object.keys(firstSlots) as Array<keyof typeof firstSlots>) expect.soft(secondSlots[key]).not.toBe(firstSlots[key]);
  first.parkSession("after-activation");
  openedBy.length = 0;
  await dispose("after-activation");
  expect(openedBy).toEqual(["second"]);

  first.registerSubagentActions({ registerAction() {} }, { on() {} });
  for (const key of Object.keys(firstSlots) as Array<keyof typeof firstSlots>) expect.soft(slots()[key], `first activation did not restore ${key}`).toBe(firstSlots[key]);
  first.parkSession("first-again");
  openedBy.length = 0;
  await dispose("first-again");
  expect(openedBy).toEqual(["first"]);
  expect(db.store.get(before)?.status).toBe("cancelled");
  expect(db.store.get(after)?.status).toBe("cancelled");
  expect(db.store.get(again)?.status).toBe("cancelled");
});

it("runs the latest session disposer on the old v1 registry without replacing its data", async () => {
  const db = runDb();
  const id = startRun(db, "owner");
  const otherId = startRun(db, "other");
  const openedBy: string[] = [];
  tagDbOpen(db.path, "first", openedBy);
  const first = await loadSubagents();
  const a = child(id, db.path), b = child(otherId, db.path, "other");
  first.registerShared(a.init);
  const other = first.registerShared(b.init);
  first.parkSession("owner");
  const registry = first.sharedRegistry();
  registry.tailCursors.set("owner", 11).set("other", 22);
  openedBy.length = 0;

  vi.resetModules();
  tagDbOpen(db.path, "second", openedBy);
  const second = await loadSubagents();
  expect(second.sharedRegistry()).toBe(registry);
  await registry.disposeSession("owner", "owner stopped");

  expect(openedBy).toEqual(["second"]);
  expect(a.init.handle.kill).toHaveBeenCalledOnce();
  expect(db.store.get(id)).toMatchObject({ status: "cancelled", result: "owner stopped" });
  expect(second.getShared(otherId)).toBe(other);
  expect(b.init.handle.kill).not.toHaveBeenCalled();
  expect([...registry.tailCursors]).toEqual([["other", 22]]);
});

it("runs the latest exit sweep through the same process listener", async () => {
  const db = runDb();
  const openedBy: string[] = [];
  tagDbOpen(db.path, "first", openedBy);
  const first = await loadSubagents();
  const id = startRun(db, "owner");
  first.registerShared(child(id, db.path).init);
  const fixtureListeners = new Set(testExitListeners());
  first.parkSession("owner");
  const listeners = testExitListeners().filter(listener => !fixtureListeners.has(listener));
  expect(listeners).toHaveLength(1);
  openedBy.length = 0;

  vi.resetModules();
  tagDbOpen(db.path, "second", openedBy);
  await loadSubagents();
  expect(testExitListeners().filter(listener => !fixtureListeners.has(listener))).toEqual(listeners);
  for (const listener of listeners) listener.call(process, 0);

  expect(openedBy).toEqual(["second"]);
  expect(db.store.get(id)?.status).toBe("cancelled");
});

// The pinned build accepts this exact v1 shape and never installs a second exit hook
// if the flag is truthy. Its sweep visits every detached non-durable entry.
function acceptsLegacyV1(value: unknown): value is ChildRegistryV1 {
  const v = value as Partial<ChildRegistryV1> | null | undefined;
  return !!v && v.version === 1 && v.entries instanceof Map
    && v.tailCursors instanceof Map && typeof v.disposeSession === "function";
}

it("upgrades the legacy boolean exit hook and leaves no detached child for the old sweep to reap twice", async () => {
  const db = runDb();
  const id = startRun(db, "owner");
  const otherId = startRun(db, "other");
  const pid = 2_000_000_001;
  const entry: SharedChildEntry = { ...child(id, db.path).init, state: "detached", claimed: false, pid, startTime: "fixture" };
  const independent: SharedChildEntry = { ...child(otherId, db.path, "other").init, state: "independent", claimed: false };
  const oldDispose = vi.fn(async () => {});
  const legacy: ChildRegistryV1 = { version: 1, entries: new Map([[id, entry], [otherId, independent]]), tailCursors: new Map([["owner", 11]]), disposeSession: oldDispose };
  globals[registryKey] = legacy;
  globals[exitKey] = true;
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const legacySaw: string[] = [];
  process.once("exit", () => {
    if (!acceptsLegacyV1(globals[registryKey])) return;
    for (const candidate of globals[registryKey].entries.values()) {
      if (candidate.state === "detached" && !candidate.handle.durable) legacySaw.push(candidate.runId);
    }
  });
  vi.doMock("../process-identity", async importOriginal => ({
    ...await importOriginal<typeof import("../process-identity")>(),
    checkProcessIdentity: () => ({ matches: true }),
  }));

  const next = await loadSubagents();
  const upgraded = next.sharedRegistry();
  expect(upgraded).toBe(legacy);
  expect(acceptsLegacyV1(upgraded)).toBe(true);
  expect(upgraded.tailCursors.get("owner")).toBe(11);
  runExitListeners();

  expect(legacySaw).toEqual([]);
  expect(kill.mock.calls).toEqual([[process.platform === "win32" ? pid : -pid, "SIGTERM"]]);
  expect(db.store.get(id)?.status).toBe("cancelled");
  expect(db.store.get(otherId)?.status).toBe("running");
  expect(next.getShared(otherId)).toBe(independent);
  await upgraded.disposeSession("other", "stopped using the v1 contract");
  expect(oldDispose).not.toHaveBeenCalled();
  expect(independent.handle.kill).toHaveBeenCalledOnce();
  expect(db.store.get(otherId)).toMatchObject({ status: "cancelled", result: "stopped using the v1 contract" });
});

it("replaces a malformed v1 registry without installing v1 code in a foreign registry", async () => {
  const foreignKey = Symbol.for("spider.childRegistry.v2");
  const dispose = vi.fn(async () => {});
  const foreign = { version: 2, entries: new Map(), tailCursors: new Map([["other", 8]]), disposeSession: dispose };
  const malformed = { version: 1, entries: new Map(), tailCursors: new Map(), disposeSession: false };
  globals[foreignKey] = foreign;
  teardown.push(() => { delete globals[foreignKey]; });
  globals[registryKey] = malformed;

  const next = await loadSubagents();
  expect(globals[registryKey]).not.toBe(malformed);
  expect(next.sharedRegistry()).toBe(globals[registryKey]);
  expect(globals[foreignKey]).toBe(foreign);
  expect(foreign.disposeSession).toBe(dispose);
  expect([...foreign.tailCursors]).toEqual([["other", 8]]);
  await next.disposeSessionRegistries("owner", "quit");
  expect(dispose).toHaveBeenCalledExactlyOnceWith("owner", "quit");
});

it("delivers an exit from the original wait observer through the latest completion code exactly once", async () => {
  const deliveredBy: string[] = [];
  function tagCompletion(tag: string) {
    vi.doMock("../completion-delivery", async importOriginal => {
      const completion = await importOriginal<typeof import("../completion-delivery")>();
      return { ...completion, deliverCompletion: (entry: SharedChildEntry) => {
        deliveredBy.push(tag);
        completion.deliverCompletion(entry);
      } };
    });
  }
  tagCompletion("first");
  const first = await loadSubagents();
  const { path } = runDb();
  const a = child("runs-across-reload", path);
  const entry = first.registerShared(a.init);
  const original = vi.fn();
  first.setSink(entry.runId, original);
  first.parkSession("owner");

  vi.resetModules();
  tagCompletion("second");
  const second = await loadSubagents();
  const sink = vi.fn();
  expect(second.adoptShared("owner", e => { e.sink = sink; }).adopted).toEqual([entry.runId]);
  deliveredBy.length = 0;
  a.finish({ exitCode: 0, result: "finished after reload" });
  await Promise.resolve();

  expect(deliveredBy).toEqual(["second"]);
  expect(original).not.toHaveBeenCalled();
  expect(a.init.handle.wait).toHaveBeenCalledOnce();
  expect(sink.mock.calls).toEqual([[entry, { exitCode: 0, result: "finished after reload" }]]);
  second.setSink(entry.runId, sink);
  expect(sink).toHaveBeenCalledOnce();
});

it("expires with the latest code at the original deadline even after refused adoption", async () => {
  vi.useFakeTimers();
  const db = runDb();
  const openedBy: string[] = [];
  tagDbOpen(db.path, "first", openedBy);
  const first = await loadSubagents();
  const id = startRun(db, "owner");
  const a = child(id, db.path);
  first.registerShared(a.init);
  first.parkSession("owner", { ttlMs: 1000 });
  await vi.advanceTimersByTimeAsync(600);
  openedBy.length = 0;

  vi.resetModules();
  tagDbOpen(db.path, "second", openedBy);
  const next = await loadSubagents();
  const bId = startRun(db, "refused");
  const b = child(bId, db.path, "refused");
  // Park via the retained first module too: it may not overwrite the latest slot.
  first.registerShared(b.init);
  first.parkSession("refused", { ttlMs: 400 });
  await vi.advanceTimersByTimeAsync(200);
  expect(next.adoptShared("refused", () => { throw new Error("not ready"); }).refused).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(199);
  expect(a.init.handle.kill).not.toHaveBeenCalled();
  expect(b.init.handle.kill).not.toHaveBeenCalled();
  openedBy.length = 0;
  await vi.advanceTimersByTimeAsync(1);

  expect(openedBy).toEqual(["second", "second"]);
  expect(a.init.handle.kill).toHaveBeenCalledOnce();
  expect(b.init.handle.kill).toHaveBeenCalledOnce();
  expect(db.store.get(id)?.status).toBe("cancelled");
  expect(db.store.get(bId)?.status).toBe("cancelled");
});

it("delivers an observed completion when the completion slot is malformed", async () => {
  const registry = await import("../child-registry");
  const { path } = runDb();
  const a = child("malformed-observer", path);
  const entry = registry.registerShared(a.init);
  const sink = vi.fn();
  registry.setSink(entry.runId, sink);
  (registry.sharedRegistry() as unknown as Record<string, unknown>).deliverCompletion = 42;
  a.finish({ exitCode: 0, result: "done" });
  await Promise.resolve();
  expect(sink.mock.calls).toEqual([[entry, { exitCode: 0, result: "done" }]]);
});

it("delivers an already finished child when setting a sink with a malformed completion slot", async () => {
  const registry = await import("../child-registry");
  const { path } = runDb();
  const a = child("malformed-sink", path);
  const entry = registry.registerShared(a.init);
  a.finish({ exitCode: 0, result: "done" });
  await Promise.resolve();
  (registry.sharedRegistry() as unknown as Record<string, unknown>).deliverCompletion = 42;
  const sink = vi.fn();
  registry.setSink(entry.runId, sink);
  expect(sink.mock.calls).toEqual([[entry, { exitCode: 0, result: "done" }]]);
});

it("delivers an already finished child on adoption with a malformed completion slot", async () => {
  const registry = await import("../child-registry");
  const { path } = runDb();
  const a = child("malformed-adoption", path);
  const entry = registry.registerShared(a.init);
  registry.parkSession("owner");
  a.finish({ exitCode: 0, result: "done" });
  await Promise.resolve();
  (registry.sharedRegistry() as unknown as Record<string, unknown>).deliverCompletion = 42;
  const sink = vi.fn();
  expect(registry.adoptShared("owner", e => { e.sink = sink; }).adopted).toEqual([entry.runId]);
  expect(sink.mock.calls).toEqual([[entry, { exitCode: 0, result: "done" }]]);
});

it("expires a detached child when the expiry slot is malformed", async () => {
  vi.useFakeTimers();
  const registry = await import("../child-registry");
  const { path } = runDb();
  const a = child("malformed-expiry", path);
  const entry = registry.registerShared(a.init);
  const expired = vi.fn();
  registry.parkSession("owner", { ttlMs: 100, onExpire: expired });
  (registry.sharedRegistry() as unknown as Record<string, unknown>).expire = 42;
  await vi.advanceTimersByTimeAsync(100);
  expect(a.init.handle.kill).toHaveBeenCalledOnce();
  expect(expired).toHaveBeenCalledExactlyOnceWith(entry);
  expect(registry.getShared(entry.runId)).toBeUndefined();
});

it("sweeps detached children on exit when the sweep slot is malformed", async () => {
  const db = runDb();
  const registry = await import("../child-registry");
  const id = startRun(db, "owner");
  registry.registerShared(child(id, db.path).init);
  registry.parkSession("owner");
  (globals[exitKey] as Record<string, unknown>).sweep = 42;
  runExitListeners();
  expect(registry.getShared(id)).toBeUndefined();
  expect(db.store.get(id)?.status).toBe("cancelled");
});
