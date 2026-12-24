import { expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { shareTurnEnd } from "../turn-end.js";

type Handler = (event: TurnEndEvent, ctx: ExtensionContext) => unknown;
function fixture() {
  const handlers: Handler[] = [];
  const pi = { on(name: string, handler: Handler) {
    if (name === "turn_end") handlers.push(handler);
    return () => { const index = handlers.indexOf(handler); if (index >= 0) handlers.splice(index, 1); };
  } } as unknown as ExtensionAPI;
  const shared = shareTurnEnd(pi);
  const event = { type: "turn_end", entries: [] } as unknown as TurnEndEvent;
  const notify = vi.fn();
  const ctx = { hasUI: true, ui: { notify } } as unknown as ExtensionContext;
  return { shared, handlers, event, ctx, notify };
}

it("runs subscribers in registration order with the original event and context", async () => {
  const f = fixture();
  const seen: string[] = [];
  const result = { entries: [{ type: "custom_message", customType: "checkpoint", content: "save", display: false }] } as const;
  f.shared.on("turn_end", async (event, ctx) => { expect(event).toBe(f.event); expect(ctx).toBe(f.ctx); seen.push("first"); });
  f.shared.on("turn_end", () => { seen.push("compaction"); return result as never; });
  f.shared.on("turn_end", () => { seen.push("last"); });
  expect(f.handlers).toHaveLength(1);
  expect(await f.handlers[0]!(f.event, f.ctx)).toEqual(result);
  expect(seen).toEqual(["first", "compaction", "last"]);
});

it("runs the remaining subscribers and throws the first error when there is no result", async () => {
  const f = fixture();
  const first = new Error("first failure");
  const seen: string[] = [];
  f.shared.on("turn_end", () => { seen.push("first"); throw first; });
  f.shared.on("turn_end", async () => { seen.push("second"); throw Error("second failure"); });
  f.shared.on("turn_end", () => { seen.push("last"); });
  await expect(f.handlers[0]!(f.event, f.ctx)).rejects.toBe(first);
  expect(seen).toEqual(["first", "second", "last"]);
  expect(f.notify).not.toHaveBeenCalled();
});

it("keeps the result and shows the first subscriber error", async () => {
  const f = fixture();
  const result = { entries: [{ type: "custom_message", customType: "checkpoint", content: "save", display: false }] } as const;
  const seen: string[] = [];
  f.shared.on("turn_end", () => { seen.push("first"); throw Error("broken"); });
  f.shared.on("turn_end", () => { seen.push("compaction"); return result as never; });
  f.shared.on("turn_end", () => { seen.push("last"); });
  expect(await f.handlers[0]!(f.event, f.ctx)).toEqual(result);
  expect(seen).toEqual(["first", "compaction", "last"]);
  expect(f.notify).toHaveBeenCalledWith("Spider turn_end: broken", "error");
});

it("keeps a compaction result when a later subscriber or notification fails", async () => {
  const f = fixture();
  const result = { entries: [] };
  f.notify.mockImplementation(() => { throw Error("UI unavailable"); });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    f.shared.on("turn_end", () => result);
    f.shared.on("turn_end", () => { throw Error("late failure"); });
    expect(await f.handlers[0]!(f.event, f.ctx)).toEqual(result);
    expect(f.notify).toHaveBeenCalledWith("Spider turn_end: late failure", "error");
    expect(stderr).toHaveBeenCalledWith("Spider turn_end: late failure\n");
  } finally { stderr.mockRestore(); }
});

it("unsubscribes independently, including while a dispatch is in progress", async () => {
  const f = fixture(), other = fixture();
  const seen: string[] = [];
  let offSecond = () => {};
  const offFirst = f.shared.on("turn_end", () => { seen.push("first"); offSecond(); });
  offSecond = f.shared.on("turn_end", () => { seen.push("second"); });
  other.shared.on("turn_end", () => { seen.push("other"); });
  const dispatch = f.handlers[0]!;
  await dispatch(f.event, f.ctx);
  expect(seen).toEqual(["first", "second"]);
  await dispatch(f.event, f.ctx);
  expect(seen).toEqual(["first", "second", "first"]);
  offFirst(); offFirst();
  expect(f.handlers).toHaveLength(0);
  await dispatch(f.event, f.ctx);
  expect(seen).toEqual(["first", "second", "first"]);
  await other.handlers[0]!(other.event, other.ctx);
  expect(seen).toEqual(["first", "second", "first", "other"]);
  const offNew = f.shared.on("turn_end", () => { seen.push("new"); });
  offFirst();
  expect(f.handlers).toHaveLength(1);
  await f.handlers[0]!(f.event, f.ctx);
  expect(seen).toEqual(["first", "second", "first", "other", "new"]);
  offNew();
});

it("writes a headless error when a result must be kept", async () => {
  const f = fixture();
  f.ctx.hasUI = false;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    f.shared.on("turn_end", () => { throw "broken"; });
    const result = { entries: [] };
    f.shared.on("turn_end", () => result);
    expect(await f.handlers[0]!(f.event, f.ctx)).toEqual(result);
    expect(stderr).toHaveBeenCalledWith("Spider turn_end: broken\n");
  } finally { stderr.mockRestore(); }
});

it("combines results the way Pi does for separate handlers", async () => {
  const f = fixture();
  f.shared.on("turn_end", event => ({ entries: [...event.entries, "first"] }) as never);
  f.shared.on("turn_end", event => ({ entries: [...event.entries, "second"] }) as never);
  f.shared.on("turn_end", () => ({ continue: true }));
  expect(await f.handlers[0]!(f.event, f.ctx)).toEqual({ entries: ["first", "second"], continue: true });
});
