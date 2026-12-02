import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerConversations, type ConversationWorker, type ConversationRuntimeOptions } from "../runtime.js";

class FakeWorker extends EventEmitter {
  postMessage = vi.fn();
  terminate = vi.fn(() => new Promise<number>(() => {}));
  unref = vi.fn();

  holdExit(): () => void {
    let resolveExit!: (code: number) => void;
    this.terminate.mockReturnValueOnce(new Promise<number>(resolve => { resolveExit = resolve; }));
    return () => { this.emit("exit", 1); resolveExit(1); };
  }
}
function harness(overrides: Partial<ConversationRuntimeOptions> = {}, sessionId = randomUUID()) {
  const hooks = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const pi = { on: (name: string, fn: (event: any, ctx: ExtensionContext) => unknown) => { hooks.set(name, fn); } } as unknown as ExtensionAPI;
  const workers: FakeWorker[] = [];
  const factory = vi.fn(() => { const worker = new FakeWorker(); workers.push(worker); return worker as unknown as ConversationWorker; });
  const warn = vi.fn();
  const options: ConversationRuntimeOptions = { bundleUrl: "file:///bundle.js", admitted: () => true, machineRole: () => "hub", enabled: () => true, workerFactory: factory, warn, ...overrides };
  const ctx = { cwd: "/project", sessionManager: { getSessionId: () => sessionId, getSessionFile: () => "/sessions/one.jsonl", getSessionDir: () => "/sessions" } } as unknown as ExtensionContext;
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
  it.each(["file:///bundle.ts", "https://example.test/bundle.js", "not a URL"])("silently declines an unsupported worker bundle: %s", (bundleUrl) => {
    const h = harness({ bundleUrl });
    expect(registerConversations(h.pi, h.options)).toBe(false);
    h.fire("session_start", { reason: "startup" });
    h.fire("session_compact");
    vi.advanceTimersByTime(60_000);
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();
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
    first.emit("message", { type: "idle", received: 1 }); vi.advanceTimersByTime(59999); expect(first.terminate).not.toHaveBeenCalled(); vi.advanceTimersByTime(1); expect(first.terminate).toHaveBeenCalledOnce();
    h.fire("session_compact"); expect(h.workers).toHaveLength(2); expect(h.workers[1]!.postMessage).toHaveBeenCalledOnce();
  });
  it("ignores an idle report that predates a newer post", () => {
    const h = harness(); registerConversations(h.pi, h.options);
    h.fire("session_compact"); h.fire("session_compact");
    const worker = h.workers[0]!;
    worker.emit("message", { type: "idle", received: 1 });
    vi.advanceTimersByTime(60_000);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit("message", { type: "idle", received: 2 });
    vi.advanceTimersByTime(60_000);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
  it("clears the idle timer when posting another job", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact");
    const worker = h.workers[0]!;
    worker.emit("message", { type: "idle", received: 1 });
    vi.advanceTimersByTime(30_000);
    h.fire("session_compact");
    vi.advanceTimersByTime(90_000);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    expect(worker.terminate).not.toHaveBeenCalled();
  });
  it("waits for the worker to exit on both pause calls and resumes without posting", async () => {
    const h = harness({ pauseLimitMs: 120_000 }); const producer = registerConversations(h.pi, h.options);
    expect(producer).toMatchObject({ pause: expect.any(Function), resume: expect.any(Function) });
    if (!producer) throw new Error("Runtime did not register");
    h.fire("session_start", { reason: "startup" }); h.fire("session_compact");
    const worker = h.workers[0]!;
    const finishExit = worker.holdExit();
    const paused = vi.fn();
    const pausing = [producer.pause(), producer.pause()].map(p => Promise.resolve(p).then(paused));
    h.fire("session_compact");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(paused).not.toHaveBeenCalled();
    expect(h.factory).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledOnce();
    finishExit();
    await Promise.all(pausing);
    expect(paused).toHaveBeenCalledTimes(2);
    await producer.resume(); await producer.resume();
    vi.advanceTimersByTime(60_000);
    expect(h.factory).toHaveBeenCalledOnce();
    h.fire("session_compact");
    expect(h.workers[1]!.postMessage).toHaveBeenCalledOnce();
  });
  it("waits for a worker that is already terminating when paused", async () => {
    const h = harness(); const producer = registerConversations(h.pi, h.options);
    expect(producer).not.toBe(false);
    if (!producer) throw new Error("Runtime did not register");
    h.fire("session_compact");
    const worker = h.workers[0]!;
    const finishExit = worker.holdExit();
    worker.emit("message", { type: "idle", received: 1 });
    vi.advanceTimersByTime(60_000);
    expect(worker.terminate).toHaveBeenCalledOnce();
    const paused = vi.fn();
    const pausing = Promise.resolve(producer.pause()).then(paused);
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).not.toHaveBeenCalled();
    finishExit();
    await pausing;
    expect(paused).toHaveBeenCalledOnce();
  });
  it("rejects a pause that can't show the worker stopped, and pauses again once it has", async () => {
    const h = harness(); const producer = registerConversations(h.pi, h.options);
    if (!producer) throw new Error("Runtime did not register");
    h.fire("session_compact");
    const finishExit = h.workers[0]!.holdExit();
    const first = Promise.resolve(producer.pause()).then(() => "stopped", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(9_999);
    const pending = vi.fn(); void first.then(pending); await vi.advanceTimersByTimeAsync(0);
    expect(pending).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBe("conversation indexer did not stop");
    await producer.resume();
    const second = Promise.resolve(producer.pause()).then(() => "stopped", (error: Error) => error.message);
    finishExit();
    expect(await second).toBe("stopped");
    await producer.resume();
    h.fire("session_compact");
    expect(h.factory).toHaveBeenCalledTimes(2);
    expect(h.workers[1]!.postMessage).toHaveBeenCalledOnce();
  });
  it("cancels a pending sweep even if the runtime resumes before it is due", async () => {
    const h = harness(); const producer = registerConversations(h.pi, h.options);
    expect(producer).not.toBe(false);
    if (!producer) throw new Error("Runtime did not register");
    h.fire("session_start", { reason: "startup" });
    await producer.pause(); await producer.resume();
    vi.advanceTimersByTime(5_000);
    expect(h.factory).not.toHaveBeenCalled();
  });
  it("warns once per session and reason and stops after a stop warning", () => {
    const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact"); const worker = h.workers[0]!;
    worker.emit("message", { type: "warning", reason: "database is busy" }); worker.emit("message", { type: "warning", reason: "database is busy" });
    worker.emit("message", { type: "warning", reason: "disk is full", stop: true }); h.fire("session_compact");
    expect(h.warn.mock.calls.map(call => call[1])).toEqual(["Conversation index: database is busy", "Conversation index: disk is full"]); expect(worker.postMessage).toHaveBeenCalledOnce();
  });
  it.each([false, true])("keeps warning history across reload (stop: %s)", (stop) => {
    const sessionId = randomUUID();
    const first = harness({}, sessionId);
    registerConversations(first.pi, first.options); first.fire("session_compact");
    const event = stop ? { type: "warning", reason: "disk is full", stop: true } : { type: "warning", reason: "database is busy" };
    first.workers[0]!.emit("message", event);
    expect(first.warn).toHaveBeenCalledOnce();
    first.fire("session_shutdown");

    const reloaded = harness({}, sessionId);
    registerConversations(reloaded.pi, reloaded.options); reloaded.fire("session_start", { reason: "reload" });
    reloaded.fire("session_compact");
    if (stop) expect(reloaded.factory).not.toHaveBeenCalled();
    else reloaded.workers[0]!.emit("message", event);
    expect(reloaded.warn).not.toHaveBeenCalled();
  });
  it("starts from the running bundle with the marker, memory limits and a clean environment", () => {
    vi.stubEnv("NODE_OPTIONS", "--inspect"); const h = harness(); registerConversations(h.pi, h.options); h.fire("session_compact");
    expect(h.factory).toHaveBeenCalledOnce(); const [url, options] = h.factory.mock.calls[0] as unknown as [URL, { workerData: unknown; execArgv: unknown; env: NodeJS.ProcessEnv; resourceLimits: unknown }];
    expect(options.resourceLimits).toEqual({ maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
    expect(url.href).toBe("file:///bundle.js"); expect(options.workerData).toEqual({ spiderConversationWorker: 1 }); expect(options.execArgv).toEqual([]); expect(options.env).not.toHaveProperty("NODE_OPTIONS"); expect(h.workers[0]!.unref).toHaveBeenCalledOnce();
  });
});
