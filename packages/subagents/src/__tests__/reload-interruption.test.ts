import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDbAt, paths } from "@spider/db-core";
import { RunStore } from "../run-store.js";
import { PipelineCoordinator } from "../pipeline.js";
import { makeRunHandler } from "../actions/run.js";
import * as coordinators from "../coordinators.js";
import * as runEvents from "../run-events.js";
import {
  CHILD_REGISTRY_KEY, parkSession, registerShared, resetSharedRegistryForTests, setSink, sharedRegistry,
} from "../child-registry.js";
import { freshDb } from "./helpers/testutil.js";

const wouldInterrupt = coordinators.reloadWouldInterrupt;
const databases: ReturnType<typeof freshDb>[] = [];
const dbFixture = () => { const db = freshDb(); databases.push(db); return db; };

function chainFixture(sessionId: string) {
  const scratch = paths.scratch("global");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "reload-chain-"));
  const priorPi = process.env.PI_SUBAGENT_PI_BINARY;
  process.env.PI_SUBAGENT_PI_BINARY = join(root, "pi-not-installed");
  let db: ReturnType<typeof openDbAt> | undefined;
  type Exit = { exitCode: number; result?: string };
  type Child = { id: string; finish(exit: Exit): void; fail(error: Error): void; notified: Promise<void>; kills: number };
  const children: Child[] = [];
  const listeners = new Map<number, (child: Child) => void>();
  const handoffStates: boolean[] = [];
  onTestFinished(async () => {
    try {
      for (const child of children) child.finish({ exitCode: 1 });
      await new Promise<void>(resolve => setImmediate(resolve));
      await coordinators.teardownSessionAsync(sessionId, { graceMs: 0 });
      await new Promise<void>(resolve => setImmediate(resolve));
      db?.close();
    } finally {
      if (priorPi === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
      else process.env.PI_SUBAGENT_PI_BINARY = priorPi;
      rmSync(root, { recursive: true, force: true });
    }
  });
  db = openDbAt(join(root, "project.db"), "project");
  const store = new RunStore(db);
  const notifications = new Map<string, () => void>();
  const ctx = { db, sessionId, cwd: process.cwd(), runDbPath: db.raw.name,
    runScratchProject: { stateRoot: root, storage: "worktree" },
    pi: { sendMessage: (message: any) => notifications.get(message.details?.runId)?.() } };
  const handler = makeRunHandler({ spawner: spec => {
    handoffStates.push(wouldInterrupt(sessionId));
    let finish!: (exit: Exit) => void, fail!: (error: Error) => void, notified!: () => void;
    const exit = new Promise<Exit>((resolve, reject) => { finish = resolve; fail = reject; });
    const notice = new Promise<void>(resolve => { notified = resolve; });
    const child: Child = { id: spec.env.PI_SUBAGENT_RUN_ID, finish, fail, notified: notice, kills: 0 };
    notifications.set(child.id, notified);
    const index = children.push(child) - 1;
    listeners.get(index)?.(child);
    return { wait: () => exit, kill: () => { child.kills++; finish({ exitCode: 143 }); }, detach() {} };
  } });
  const whenLaunched = (index: number) => children[index] ? Promise.resolve(children[index]) : new Promise<Child>(resolve => listeners.set(index, resolve));
  return { db, store, ctx, handler, children, handoffStates, whenLaunched };
}

afterEach(async () => {
  await coordinators.teardownAllAsync({ graceMs: 1 });
  resetSharedRegistryForTests();
  for (const db of databases.splice(0)) db.close();
});

function child(sessionId: string, runId: string, survivable: boolean, durable: boolean) {
  const kill = vi.fn();
  const unbindEvents = vi.fn();
  const handle = { durable, wait: () => new Promise<{ exitCode: number }>(() => {}), kill, unbindEvents };
  const db = dbFixture();
  const entry = registerShared({ sessionId, runId, survivable, handle, mode: "rpc", dbPath: db.raw.name });
  const sink = vi.fn();
  setSink(runId, sink);
  return { entry, kill, unbindEvents, sink };
}

it.each([
  ["foreground", false, false, true],
  ["non-survivable durable", false, true, true],
  ["background", true, false, false],
  ["durable background", true, true, false],
] as const)("reports whether a %s child would be removed by reload", (_label, survivable, durable, expected) => {
  const f = child("query-session", "run-1", survivable, durable);
  const registry = sharedRegistry();
  const before = { state: f.entry.state, timer: f.entry.timer, sink: f.entry.sink,
    detachedAt: f.entry.detachedAt, claimed: f.entry.claimed, keys: [...registry.entries.keys()] };
  expect(wouldInterrupt("query-session")).toBe(expected);
  expect(wouldInterrupt("another-session")).toBe(false);
  expect({ state: f.entry.state, timer: f.entry.timer, sink: f.entry.sink,
    detachedAt: f.entry.detachedAt, claimed: f.entry.claimed, keys: [...registry.entries.keys()] }).toEqual(before);
  expect(f.kill).not.toHaveBeenCalled();
  expect(f.unbindEvents).not.toHaveBeenCalled();
  expect(f.sink).not.toHaveBeenCalled();
  // Check reload's real selection separately, after proving the query left the registry untouched.
  expect(parkSession("query-session").map(entry => entry.runId)).toEqual(expected ? ["run-1"] : []);
});

it("cleans up a parked background child without opening a non-fixture database", async () => {
  const warning = vi.spyOn(console, "warn");
  try {
    child("cleanup-session", "run-1", true, false);
    parkSession("cleanup-session");
    await coordinators.teardownAllAsync({ graceMs: 1 });
    expect(warning).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

it("does not block multiple ordinary background runs", () => {
  const first = child("background-session", "first", true, false);
  const second = child("background-session", "second", true, true);
  expect(wouldInterrupt("background-session")).toBe(false);
  expect(first.entry.state).toBe("attached");
  expect(second.entry.state).toBe("attached");
  expect(first.kill).not.toHaveBeenCalled();
  expect(second.kill).not.toHaveBeenCalled();
});

it("does not create a registry when queried before any child exists", () => {
  resetSharedRegistryForTests();
  expect((globalThis as Record<symbol, unknown>)[CHILD_REGISTRY_KEY]).toBeUndefined();
  expect(wouldInterrupt("empty-session")).toBe(false);
  expect((globalThis as Record<symbol, unknown>)[CHILD_REGISTRY_KEY]).toBeUndefined();
});

it("tracks a chain across its steps without blocking an earlier background run after completion", async () => {
  const sessionId = "chain-session";
  const f = chainFixture(sessionId);
  const background = await f.handler({ agent: "worker", name: "background", task: "background" }, f.ctx);
  expect(wouldInterrupt(sessionId)).toBe(false);
  await f.handler({ chain: [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }] }, f.ctx);
  expect(f.children).toHaveLength(2);
  expect(wouldInterrupt(sessionId)).toBe(true);
  f.children[1].finish({ exitCode: 0, result: "first" });
  const second = await f.whenLaunched(2);
  expect(f.handoffStates[2]).toBe(true);
  expect(wouldInterrupt(sessionId)).toBe(true);
  second.finish({ exitCode: 0, result: "second" });
  await second.notified;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(wouldInterrupt(sessionId)).toBe(false);
  expect(f.store.get(background.details.run.id)?.status).toBe("running");
  expect(f.children[0].kills).toBe(0);
});

it("blocks until every concurrent chain completes", async () => {
  const sessionId = "concurrent-chains";
  const f = chainFixture(sessionId);
  await f.handler({ chain: [{ name: "first", task: "first" }] }, f.ctx);
  await f.handler({ chain: [{ name: "second", task: "second" }] }, f.ctx);
  expect(f.children).toHaveLength(2);
  expect(wouldInterrupt(sessionId)).toBe(true);
  f.children[0].finish({ exitCode: 0, result: "first" });
  await f.children[0].notified;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(wouldInterrupt(sessionId)).toBe(true);
  f.children[1].finish({ exitCode: 0, result: "second" });
  await f.children[1].notified;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(wouldInterrupt(sessionId)).toBe(false);
});

it("unblocks reload when a chain step's child wait fails", async () => {
  const sessionId = "chain-failure";
  const f = chainFixture(sessionId);
  await f.handler({ chain: [{ agent: "worker" }, { agent: "worker" }] }, f.ctx);
  expect(wouldInterrupt(sessionId)).toBe(true);
  f.children[0].fail(new Error("step failed"));
  await f.children[0].notified;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(wouldInterrupt(sessionId)).toBe(false);
  expect(f.store.get(f.children[0].id)?.status).toBe("failed");
  expect(f.children).toHaveLength(1);
});

it("tracks an active pipeline across the handoff between stages", () => {
  const db = dbFixture();
  const sessionId = "pipeline-session";
  const store = new RunStore(db);
  const duringHandoff: Array<boolean | undefined> = [];
  const ids: string[] = [];
  const runner = { runAsync(options: { agent: string; task: string }) {
    if (ids.length) duringHandoff.push(wouldInterrupt(sessionId));
    const { id } = store.create({ sessionId, agent: options.agent, task: options.task });
    store.start(id); ids.push(id);
    return store.get(id);
  } };
  const pipeline = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: {}, sessionId });
  const owned = coordinators.getCoordinators(sessionId, () => ({ tailer: { stop() {} } as never, pipelines: [], children: new Map() }));
  owned.pipelines.push(pipeline);
  pipeline.start({ pipeline: [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }], handoff: "intercom" });
  expect(wouldInterrupt(sessionId)).toBe(true);
  expect(wouldInterrupt("another-session")).toBe(false);
  store.finish(ids[0], { status: "done", result: "first" });
  pipeline.onRunTerminal(ids[0]);
  expect(duringHandoff).toEqual([true]);
  expect(wouldInterrupt(sessionId)).toBe(true);
  store.finish(ids[1], { status: "done", result: "second" });
  pipeline.onRunTerminal(ids[1]);
  expect(wouldInterrupt(sessionId)).toBe(false);
});

it("unblocks reload if the next pipeline stage cannot start", () => {
  const db = dbFixture();
  const sessionId = "pipeline-start-failure";
  const store = new RunStore(db);
  let firstId = "";
  const runner = { runAsync(options: { agent: string; task: string }) {
    if (firstId) throw new Error("cannot start next stage");
    firstId = store.create({ sessionId, agent: options.agent, task: options.task }).id;
    store.start(firstId);
    return store.get(firstId);
  } };
  const pipeline = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: {}, sessionId });
  const owned = coordinators.getCoordinators(sessionId, () => ({ tailer: { stop() {} } as never, pipelines: [], children: new Map() }));
  owned.pipelines.push(pipeline);
  pipeline.start({ pipeline: [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }], handoff: "intercom" });
  expect(wouldInterrupt(sessionId)).toBe(true);
  store.finish(firstId, { status: "done", result: "first" });
  expect(() => pipeline.onRunTerminal(firstId)).toThrow("cannot start next stage");
  expect(wouldInterrupt(sessionId)).toBe(false);
});

it("keeps coordinating if handoff recording fails after the next stage started", () => {
  const db = dbFixture();
  const sessionId = "pipeline-handoff-error";
  const store = new RunStore(db);
  const ids: string[] = [];
  const runner = { runAsync(options: { agent: string; task: string }) {
    const { id } = store.create({ sessionId, agent: options.agent, task: options.task });
    store.start(id); ids.push(id);
    return store.get(id);
  } };
  const pipeline = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: {}, sessionId });
  const owned = coordinators.getCoordinators(sessionId, () => ({ tailer: { stop() {} } as never, pipelines: [], children: new Map() }));
  owned.pipelines.push(pipeline);
  const handoff = vi.spyOn(runEvents, "emitHandoff").mockImplementation(() => { throw new Error("handoff write failed"); });
  try {
    pipeline.start({ pipeline: [{ agent: "worker" }, { agent: "worker" }, { agent: "worker" }], handoff: "intercom" });
    store.finish(ids[0], { status: "done", result: "first" });
    expect(() => pipeline.onRunTerminal(ids[0])).toThrow("handoff write failed");
    expect(ids).toHaveLength(2);
    expect(wouldInterrupt(sessionId)).toBe(true);
    handoff.mockRestore();
    store.finish(ids[1], { status: "done", result: "second" });
    pipeline.onRunTerminal(ids[1]);
    expect(ids).toHaveLength(3);
    expect(wouldInterrupt(sessionId)).toBe(true);
    store.finish(ids[2], { status: "done" });
    pipeline.onRunTerminal(ids[2]);
    expect(wouldInterrupt(sessionId)).toBe(false);
  } finally { handoff.mockRestore(); }
});

it("blocks until every concurrent pipeline completes", () => {
  const db = dbFixture();
  const sessionId = "concurrent-pipelines";
  const store = new RunStore(db);
  const ids: string[] = [];
  const runner = { runAsync(options: { agent: string; task: string }) {
    const { id } = store.create({ sessionId, agent: options.agent, task: options.task });
    store.start(id); ids.push(id);
    return store.get(id);
  } };
  const first = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: {}, sessionId });
  const second = new PipelineCoordinator({ db, globalDb: db, store, runner, pi: {}, sessionId });
  const owned = coordinators.getCoordinators(sessionId, () => ({ tailer: { stop() {} } as never, pipelines: [], children: new Map() }));
  owned.pipelines.push(first, second);
  first.start({ pipeline: [{ agent: "worker" }], handoff: "intercom" });
  second.start({ pipeline: [{ agent: "worker" }], handoff: "intercom" });
  expect(wouldInterrupt(sessionId)).toBe(true);
  store.finish(ids[0], { status: "done", result: "first" });
  first.onRunTerminal(ids[0]);
  expect(wouldInterrupt(sessionId)).toBe(true);
  store.finish(ids[1], { status: "done", result: "second" });
  second.onRunTerminal(ids[1]);
  expect(wouldInterrupt(sessionId)).toBe(false);
});
