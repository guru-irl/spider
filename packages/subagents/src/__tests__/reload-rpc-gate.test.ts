import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { freshDb, testScratchPath } from "./helpers/testutil";
import { RunStore } from "../run-store";
import { RunEventTailer } from "../event-tailer";
import type { ExitInfo } from "../child-registry";

const teardown: Array<() => void> = [];
afterEach(() => {
  for (const close of teardown.splice(0).reverse()) close();
  vi.doUnmock("../usage");
  vi.doUnmock("../rpc-event-gate");
  vi.resetModules();
});

function rpcPipe() {
  const pipe = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  for (const stream of [pipe.stdin, pipe.stdout, pipe.stderr]) teardown.push(() => { stream.destroy(); });
  return {
    child: pipe as unknown as ChildProcess,
    report: (event: Record<string, unknown>) => pipe.stdout.write(`${JSON.stringify(event)}\n`),
  };
}

it("drops an oversized event without throwing when lane byte accounting has drifted", async () => {
  const { newEventGateState, unbindEventSink, reportEvent, bindEventSink, MAX_BUFFERED_BYTES } = await import("../rpc-event-gate");
  const state = newEventGateState();
  unbindEventSink(state);
  // Model accounting drift that remains even after the only queued event is evicted.
  state.other.bytes = MAX_BUFFERED_BYTES + 1;

  expect(() => reportEvent(state, { type: "tool_execution_end", message: "large".repeat(MAX_BUFFERED_BYTES) })).not.toThrow();
  const replay: Record<string, any>[] = [];
  bindEventSink(state, event => replay.push(event));
  reportEvent(state, { type: "warning", message: "after reload" });
  expect(replay).toEqual([
    expect.objectContaining({ type: "warning", message: expect.stringContaining("1 non-persisted") }),
    { type: "warning", message: "after reload" },
  ]);
});

it.each(["reportEvent", "unbindEventSink", "bindEventSink", "whole slot"]) (
  "falls back to the original gate when %s is malformed", async broken => {
    const { createEventGate } = await import("../rpc-child");
    const key = Symbol.for("spider.rpcEventGate.v1");
    const globals = globalThis as Record<symbol, unknown>;
    const original = globals[key] as Record<string, unknown>;
    const seen: string[] = [];
    const gate = createEventGate(event => seen.push(event.message));
    globals[key] = broken === "whole slot" ? null : { ...original, [broken]: 42 };
    try {
      gate.report({ type: "warning", message: "before" });
      gate.unbind();
      gate.report({ type: "warning", message: "during" });
      expect(seen).toEqual(["before"]);
      gate.bind(event => seen.push(event.message));
      gate.report({ type: "warning", message: "after" });
      expect(seen).toEqual(["before", "during", "after"]);
    } finally { globals[key] = original; }
  },
);

it("reports RPC events with the latest gate while replaying the old buffer in order", async () => {
  function tagToolUsage(model: string) {
    vi.doMock("../usage", async importOriginal => {
      const usage = await importOriginal<typeof import("../usage")>();
      return { ...usage, TOOL_USAGE_BUCKET: { ...usage.TOOL_USAGE_BUCKET, model } };
    });
  }
  function tagReplay(tag: string) {
    vi.doMock("../rpc-event-gate", async importOriginal => {
      const gate = await importOriginal<typeof import("../rpc-event-gate")>();
      return { ...gate, bindEventSink: (state: import("../rpc-event-gate").EventGateState, sink: (event: Record<string, any>) => void) =>
        gate.bindEventSink(state, event => sink({ ...event, replayCode: tag })),
      };
    });
  }
  tagToolUsage("first");
  tagReplay("first");
  const first = await import("../rpc-child");
  (await import("../index")).registerSubagentActions({ registerAction() {} }, { on() {} });
  const { child, report } = rpcPipe();
  const rpc = first.ownRpcChild(child, "fixture task");
  const toolResult = (toolCallId: string) => ({ type: "message_end", message: { role: "toolResult", toolCallId, usage: { input: 1 } } });
  rpc.unbindEvents();
  report(toolResult("one"));
  report({ type: "warning", message: "between tool results" });

  vi.resetModules();
  tagToolUsage("second");
  tagReplay("second");
  (await import("../index")).registerSubagentActions({ registerAction() {} }, { on() {} });
  report(toolResult("two"));
  const replay: unknown[] = [];
  const replayCode: unknown[] = [];
  rpc.bindEvents(event => {
    replayCode.push(event.replayCode);
    replay.push(event.model ?? event.message?.toolCallId ?? event.message);
  });

  expect.soft(replay).toEqual(["first", "one", "between tool results", "second", "two"]);
  expect.soft(new Set(replayCode)).toEqual(new Set(["second"]));
  report(toolResult("one"));
  expect(replay.at(-1)).toBe("one");
  expect(replay).toHaveLength(6); // The prior gate's usage dedupe state also survives.
});

it("adopts a single live pipe, replays its events, and delivers its result once to the new runner", async () => {
  const sessionId = "owner";
  const db = freshDb();
  teardown.push(() => db.close());
  const store = new RunStore(db);
  const tailer = new RunEventTailer(db);
  teardown.push(() => tailer.stop());
  const first = await import("../runner");
  const { ownRpcChild } = await import("../rpc-child");
  const { detachForReload, teardownAll } = await import("../coordinators");
  teardown.push(teardownAll);
  const pipe = rpcPipe();
  let finish!: (exit: ExitInfo) => void;
  const exit = new Promise<ExitInfo>(resolve => { finish = resolve; });
  const oldCompletion = vi.fn();
  const kill = vi.fn();
  const deps = { store, tailer, dbPath: db.raw.name, scratchRoot: testScratchPath("rpc-gate") };
  const cwd = testScratchPath("cwd");
  const runner = new first.Runner(db, sessionId, cwd, {
    ...deps,
    spawn: spec => {
      const rpc = ownRpcChild(pipe.child, spec.prompt ?? "fixture task", spec.onRpcEvent);
      return { wait: () => exit, kill, detach() {}, bindEvents: rpc.bindEvents, unbindEvents: rpc.unbindEvents };
    },
    onComplete: oldCompletion,
  });
  const run = runner.runAsync({ agent: "worker", task: "fixture task", context: "fresh" });
  pipe.report({ type: "agent_start" });
  await detachForReload(sessionId);
  pipe.report({ type: "warning", message: "during the gap" });
  pipe.report({ type: "tool_execution_end" });

  vi.resetModules();
  const next = await import("../runner");
  const registry = await import("../child-registry");
  const live = await import("../live-events");
  const nextTailer = new RunEventTailer(db);
  teardown.push(() => nextTailer.stop());
  teardown.push((await import("../coordinators")).teardownAll);
  teardown.push(registry.resetSharedRegistryForTests);
  const preview: string[] = [];
  teardown.push(live.subscribeLiveRunEvents(run.id, event => preview.push(event.type)));
  expect(live.liveRunWorking(run.id)).toBe(true);
  const newCompletion = vi.fn();
  const adopted = new next.Runner(db, sessionId, cwd, {
    ...deps, tailer: nextTailer,
    spawn: () => { throw new Error("adoption may not spawn a new child"); },
    onComplete: newCompletion,
  });
  expect(registry.adoptShared(sessionId, entry => adopted.adopt(entry)).adopted).toEqual([run.id]);
  pipe.report({ type: "agent_end" });
  finish({ exitCode: 0, result: "finished after reload" });
  await setImmediate();

  expect(kill).not.toHaveBeenCalled();
  expect(preview).toEqual(["tool_execution_end", "agent_end"]);
  expect(live.liveRunWorking(run.id)).toBe(false);
  expect(db.prepare("SELECT summary FROM run_events WHERE run_id=? AND type='warning'").all(run.id)).toContainEqual({ summary: "during the gap" });
  expect(store.get(run.id)).toMatchObject({ status: "done", result: "finished after reload" });
  expect(oldCompletion).not.toHaveBeenCalled();
  expect(newCompletion.mock.calls).toEqual([[expect.objectContaining({ id: run.id }), "done", "finished after reload"]]);
  expect(registry.getShared(run.id)).toBeUndefined();
});
