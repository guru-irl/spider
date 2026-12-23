import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveEmbedder, getReadyEmbedder, isEmbedderLoaded, stopEmbedder, getEmbedderState, startEmbedderSession, queryVector } from "../embeddings/embedder";

const fixture = vi.hoisted(() => ({ worker: undefined as any, failStart: false, inits: 0, sends: 0, silent: false, live: new Set<any>() }));
vi.mock("fastembed", () => ({ FlagEmbedding: { init() { fixture.inits++; throw new Error("main-thread provider init is forbidden"); } }, EmbeddingModel: { BGESmallENV15: "fixture" } }));
vi.mock("@huggingface/transformers", () => ({ pipeline() { throw new Error("main-thread fallback is forbidden"); } }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  class Process extends EventEmitter {
    pid = 1;
    connected = true;
    unreferenced = false;
    channelUnreferenced = false;
    channel = { ref: () => { this.channelUnreferenced = false; }, unref: () => { this.channelUnreferenced = true; } };
    constructor() {
      super(); if (fixture.failStart) throw new Error("worker start fixture");
      fixture.worker = this; fixture.live.add(this);
      this.on("exit", () => fixture.live.delete(this));
    }
    ref() { return this; }
    unref() { this.unreferenced = true; return this; }
    send(msg: { modelsDir?: string; id?: number; texts?: string[] }, callback?: (error: Error | null) => void) {
      callback?.(null);
      if (msg.modelsDir) queueMicrotask(() => this.emit("message", { type: "ready" }));
      else { fixture.sends++; if (!fixture.silent) queueMicrotask(() => this.emit("message", { type: "result", id: msg.id, vectors: msg.texts!.map(() => new Float32Array(384)) })); }
      return true;
    }
    kill() { this.emit("exit", null, "SIGKILL"); return true; }
  }
  return { ...actual, spawn: () => new Process() };
});
const cache = globalThis as typeof globalThis & Record<symbol, unknown>;
const key = Symbol.for("spider.embedder.v3:BGE-small-en-v1.5");
beforeEach(() => startEmbedderSession());
afterEach(async () => { await stopEmbedder(); delete cache[key]; fixture.worker = undefined; fixture.failStart = false; fixture.inits = 0; fixture.sends = 0; fixture.silent = false; fixture.live.clear(); vi.useRealTimers(); });

it("loads and embeds only through a subprocess and returns typed vectors", async () => {
  const embedder = await resolveEmbedder();
  expect(fixture.inits).toBe(0);
  expect(embedder).not.toBeNull();
  expect(fixture.worker.unreferenced).toBe(true);
  expect(fixture.worker.channelUnreferenced).toBe(true);
  const vectors = await embedder!.embed(["query", "content"]);
  expect(vectors).toHaveLength(2); expect(vectors[0]).toBeInstanceOf(Float32Array);
});

it("invalidates a crashed worker instead of running inference on the main thread", async () => {
  const embedder = await resolveEmbedder();
  expect(embedder).not.toBeNull();
  fixture.worker.emit("error", new Error("fixture crash"));
  expect(isEmbedderLoaded()).toBe(false);
  expect(getEmbedderState()).toMatchObject({ state: "unavailable", lastError: "fixture crash" });
  expect(getReadyEmbedder()).toBeNull();
  expect(await resolveEmbedder()).toBeNull();
  await expect(embedder!.embed(["query"])).rejects.toThrow("fixture crash");
  expect(fixture.inits).toBe(0);
});

it("returns null from every getter once worker shutdown begins", async () => {
  const ready = await resolveEmbedder(); expect(ready).not.toBeNull();
  const worker = fixture.worker;
  const stopped = stopEmbedder();
  expect(getReadyEmbedder()).toBeNull();
  expect(await resolveEmbedder()).toBeNull();
  await stopped;
  expect(isEmbedderLoaded()).toBe(false);
  expect(fixture.worker).toBe(worker);
});

it("rejects pending requests and becomes unavailable on a worker exit", async () => {
  const embedder = await resolveEmbedder(); fixture.silent = true;
  const pending = embedder!.embed(["exit fixture"]);
  fixture.worker.emit("exit", 9);
  await expect(pending).rejects.toThrow("embedding worker exited (9)");
  expect(getEmbedderState()).toMatchObject({ state: "unavailable", lastError: expect.stringContaining("exited (9)") });
  expect(fixture.live.size).toBe(0);
});

it("terminates an unresponsive worker after two minutes and settles all requests", async () => {
  const embedder = await resolveEmbedder(); fixture.silent = true;
  vi.useFakeTimers();
  const pending = embedder!.embed(["hang fixture"]);
  const rejection = pending.then(() => null, error => error);
  await vi.advanceTimersByTimeAsync(120001);
  expect(getEmbedderState()).toMatchObject({ state: "unavailable", lastError: expect.stringContaining("timed out") });
  expect((await rejection)?.message).toMatch(/timed out/);
  expect(fixture.live.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a timed-out request occupied across reloads until worker shutdown settles it", async () => {
  const embedder = (await resolveEmbedder())!; fixture.silent = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const first = queryVector(embedder, "blocked");
  await vi.advanceTimersByTimeAsync(901);
  expect(await first).toBeNull();
  expect(fixture.sends).toBe(1);
  vi.resetModules();
  const reloaded = await import("../embeddings/embedder");
  expect(await reloaded.queryVector(embedder, "another")).toBeNull();
  expect(fixture.sends).toBe(1);
  await stopEmbedder();
  const embed = vi.spyOn(embedder, "embed");
  expect(await reloaded.queryVector(embedder, "after stop")).toBeNull();
  expect(embed).toHaveBeenCalledOnce();
  embed.mockRestore();
});

it("does not keep the process alive for the interactive deadline and clears it on success", async () => {
  let finish!: (vectors: Float32Array[]) => void;
  const embedder = { model: "fixture", dim: 384, embed: () => new Promise<Float32Array[]>(resolve => { finish = resolve; }) };
  const set = vi.spyOn(globalThis, "setTimeout");
  const clear = vi.spyOn(globalThis, "clearTimeout");
  const pending = queryVector(embedder, "fixture");
  const timer = set.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>;
  expect(timer.hasRef()).toBe(false);
  await Promise.resolve();
  const vector = new Float32Array(384);
  finish([vector]);
  expect(await pending).toBe(vector);
  expect(clear).toHaveBeenCalledWith(timer);
  set.mockRestore(); clear.mockRestore();
});

it("releases a timed-out query after the worker's two-minute watchdog fires", async () => {
  const embedder = (await resolveEmbedder())!; fixture.silent = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const first = queryVector(embedder, "blocked");
  await vi.advanceTimersByTimeAsync(901);
  expect(await first).toBeNull();
  expect(await queryVector(embedder, "skipped")).toBeNull();
  expect(fixture.sends).toBe(1);
  await vi.advanceTimersByTimeAsync(120000);
  expect(fixture.live.size).toBe(0);
  const embed = vi.spyOn(embedder, "embed");
  expect(await queryVector(embedder, "after kill")).toBeNull();
  expect(embed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  embed.mockRestore();
});

it("keeps a successful worker ready after its cleared request deadline", async () => {
  const embedder = await resolveEmbedder();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  expect(await embedder!.embed(["completed fixture"])).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(120001);
  expect(getEmbedderState().state).toBe("ready");
  expect(fixture.live.size).toBe(1);
  expect(await embedder!.embed(["still ready fixture"])).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("physically terminates the worker on stopEmbedder", async () => {
  await resolveEmbedder(); expect(fixture.live.size).toBe(1);
  await stopEmbedder(); expect(fixture.live.size).toBe(0);
});

it("falls back to FTS availability when a subprocess cannot be spawned", async () => {
  fixture.failStart = true;
  expect(await resolveEmbedder()).toBeNull();
  expect(getEmbedderState()).toMatchObject({ state: "unavailable", lastError: "worker start fixture" });
  expect(fixture.inits).toBe(0);
});
