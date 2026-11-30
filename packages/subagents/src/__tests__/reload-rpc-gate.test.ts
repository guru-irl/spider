import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

const teardown: Array<() => void> = [];
afterEach(() => {
  for (const close of teardown.splice(0).reverse()) close();
  vi.doUnmock("../usage");
  vi.doUnmock("../rpc-event-gate");
  vi.resetModules();
});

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
  const pipe = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const rpc = first.ownRpcChild(pipe as unknown as ChildProcess, "fixture task");
  for (const stream of [pipe.stdin, pipe.stdout, pipe.stderr]) teardown.push(() => { stream.destroy(); });
  const report = (event: Record<string, unknown>) => pipe.stdout.write(`${JSON.stringify(event)}\n`);
  const toolResult = (toolCallId: string) => ({ type: "message_end", message: { role: "toolResult", toolCallId, usage: { input: 1 } } });
  rpc.unbindEvents();
  report(toolResult("one"));
  report({ type: "warning", message: "between tool results" });

  vi.resetModules();
  tagToolUsage("second");
  tagReplay("second");
  await import("../rpc-child");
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
