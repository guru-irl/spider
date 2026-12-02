import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerConversations, type ConversationWorker, type ConversationRuntimeOptions } from "../runtime.js";

class FakeWorker extends EventEmitter {
  postMessage = vi.fn();
  terminate = vi.fn(() => new Promise<number>(() => {}));
  unref = vi.fn();
}
function harness(overrides: Partial<ConversationRuntimeOptions> = {}) {
  const hooks = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const pi = { on: (name: string, fn: (event: any, ctx: ExtensionContext) => unknown) => { hooks.set(name, fn); } } as unknown as ExtensionAPI;
  const workers: FakeWorker[] = [];
  const factory = vi.fn(() => { const worker = new FakeWorker(); workers.push(worker); return worker as unknown as ConversationWorker; });
  const warn = vi.fn();
  const options: ConversationRuntimeOptions = { bundleUrl: "file:///bundle.js", admitted: () => true, machineRole: () => "hub", enabled: () => true, workerFactory: factory, warn, ...overrides };
  const ctx = { cwd: "/project", sessionManager: { getSessionId: () => "session-one", getSessionFile: () => "/sessions/one.jsonl", getSessionDir: () => "/sessions" } } as unknown as ExtensionContext;
  const fire = (name: string, event: object = {}, context = ctx) => hooks.get(name)?.(event, context);
  return { pi, hooks, workers, factory, warn, options, ctx, fire };
}

beforeEach(() => { vi.stubEnv("PI_SUBAGENT_CHILD", "0"); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("conversation runtime", () => {
  it("registers no hooks in a subagent child", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const h = harness(); expect(registerConversations(h.pi, h.options)).toBe(false); expect(h.hooks.size).toBe(0);
  });
  it("registers no hooks on a roaming box or when the role fails", () => {
    for (const machineRole of [() => "box" as const, () => { throw new Error("unavailable"); }]) {
      const h = harness({ machineRole }); expect(registerConversations(h.pi, h.options)).toBe(false); expect(h.hooks.size).toBe(0);
    }
  });
  it("posts one catch-up for the session file at compaction", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact");
    expect(h.workers[0]!.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "catch-up", cwd: "/project", file: "/sessions/one.jsonl" });
  });
  it("posts nothing without a file, or when disabled or not admitted", () => {
    const h = harness(); registerConversations(h.pi, h.options);
    const noFile = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getSessionFile: () => undefined } } as ExtensionContext;
    h.fire("session_compact", {}, noFile); expect(h.factory).not.toHaveBeenCalled();
    for (const overrides of [{ enabled: () => false }, { admitted: () => false }]) {
      const other = harness(overrides); registerConversations(other.pi, other.options); other.fire("session_compact"); other.fire("session_start", { reason: "startup" }); vi.advanceTimersByTime(5000); expect(other.factory).not.toHaveBeenCalled();
    }
  });
  it("sweeps five seconds after session start except on reload", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_start", { reason: "reload" }); vi.advanceTimersByTime(5000); expect(h.factory).not.toHaveBeenCalled();
    h.fire("session_start", { reason: "startup" }); vi.advanceTimersByTime(4999); expect(h.factory).not.toHaveBeenCalled(); vi.advanceTimersByTime(1);
    expect(h.workers[0]!.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "sweep", cwd: "/project", sessionDirectory: "/sessions" });
  });
  it("terminates on shutdown without waiting", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact");
    expect(h.fire("session_shutdown")).toBeUndefined(); expect(h.workers[0]!.terminate).toHaveBeenCalledOnce();
  });
  it("stops an idle worker after 60 seconds and starts a new one on demand", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact"); const first = h.workers[0]!;
    first.emit("message", { type: "idle" }); vi.advanceTimersByTime(59999); expect(first.terminate).not.toHaveBeenCalled(); vi.advanceTimersByTime(1); expect(first.terminate).toHaveBeenCalledOnce();
    h.fire("session_compact"); expect(h.workers).toHaveLength(2); expect(h.workers[1]!.postMessage).toHaveBeenCalledOnce();
  });
  it("warns once per session and reason and stops after a stop warning", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact"); const worker = h.workers[0]!;
    worker.emit("message", { type: "warning", reason: "database is busy" }); worker.emit("message", { type: "warning", reason: "database is busy" });
    worker.emit("message", { type: "warning", reason: "disk is full", stop: true }); h.fire("session_compact");
    expect(h.warn.mock.calls.map(call => call[1])).toEqual(["Conversation index: database is busy", "Conversation index: disk is full"]); expect(worker.postMessage).toHaveBeenCalledOnce();
  });
  it("starts from the running bundle with the marker and a clean environment", () => {
    vi.stubEnv("NODE_OPTIONS", "--inspect"); const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact");
    expect(h.factory).toHaveBeenCalledOnce(); const [url, options] = h.factory.mock.calls[0] as unknown as [URL, { workerData: unknown; execArgv: unknown; env: NodeJS.ProcessEnv }];
    expect(url.href).toBe("file:///bundle.js"); expect(options.workerData).toEqual({ spiderConversationWorker: 1 }); expect(options.execArgv).toEqual([]); expect(options.env).not.toHaveProperty("NODE_OPTIONS"); expect(h.workers[0]!.unref).toHaveBeenCalledOnce();
  });
});
