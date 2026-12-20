import fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { paths } from "@spider/db-core";
import { beginPause, endPause, readPause, withAdmission } from "@spider/roam/maintenance";
import * as processIdentity from "../../../subagents/src/process-identity";
import { registerAutoReload } from "../auto-reload.js";
import { boxReloadFiles, publishFile } from "./fixtures/box-reload.js";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const initial = { sha: "aaaaaaa", dirty: false, builtAt: "2026-01-01T00:00:00.000Z", version: "0.1.0" };
const updated = { ...initial, sha: "bbbbbbb" };
const newer = { ...initial, sha: "ccccccc" };
const banner = (identity: typeof initial) => `// SPIDER_BUILD_ID=${identity.sha}@${identity.builtAt} v${identity.version}\n`;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function watchLock(waiting: ReturnType<typeof deferred>) {
  const original = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
    if (ms === 5000) waiting.release();
    return original(fn, ms, ...args);
  }) as typeof globalThis.setTimeout);
}

function fixture(isBox = false, standalone = false) {
  const base = join(realpathSync(process.cwd()), ".spider", "scratch");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "maintenance-reload-"));
  const prior = paths.globalRoot;
  paths.globalRoot = root;
  if (!standalone) {
    mkdirSync(join(root, "roam"), { mode: 0o700 });
    writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  }
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  vi.useFakeTimers();
  const key = Symbol.for("spider.auto-reload.v1");
  delete (globalThis as Record<symbol, unknown>)[key];
  const box = isBox ? boxReloadFiles(root) : undefined;
  if (box) writeFileSync(join(box.globalRoot, "roam", "config.json"), "{}", { mode: 0o600 });
  if (box) { box.install("a", banner(initial)); box.install("b", banner(updated)); box.activate("a"); }
  const file = box?.bundle("a") ?? join(root, "extension.js");
  const install = (identity: typeof initial) => { publishFile(file, banner(identity)); publishFile(`${file}.ready`, banner(identity)); };
  if (!box) install(initial);
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const hooks = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const sent: string[] = [];
  const notify = vi.fn();
  const reload = vi.fn(async () => {});
  const ctx = { mode: "tui", hasUI: true, cwd: root, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "test", getEntries: () => [] },
    ui: { notify, getEditorText: () => "", onTerminalInput: () => () => {} }, reload };
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    registerCommand(name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) { commands.set(name, command); },
    sendUserMessage(text: string) { sent.push(text); },
  };
  const activation = registerAutoReload(pi as never, { identity: initial, url: `${pathToFileURL(file).href}?build=fixture` },
    () => true, () => true, () => false, undefined, undefined, () => ({ kind: "ok" }));
  const emit = async (name: string, event: unknown) => { for (const hook of hooks.get(name) ?? []) await hook(event, ctx); };
  const command = (args = "") => commands.get("spider-reload")!.handler(args, ctx);
  const queued = (index: number) => command(sent[index].slice("/spider-reload ".length));
  onTestFinished(async () => {
    await emit("session_shutdown", { reason: "quit" });
    vi.restoreAllMocks(); vi.useRealTimers(); syncBuiltinESMExports(); vi.unstubAllEnvs(); paths.globalRoot = prior;
    delete (globalThis as Record<symbol, unknown>)[key];
    rmSync(root, { recursive: true, force: true });
  });
  return { root: paths.globalRoot, box, file, install, sent, reload, notify, ctx, emit, command, queued, activation };
}
it("reloads manually and automatically on a standalone install without a roam directory", async () => {
  const f = fixture(false, true);
  await f.command();
  expect(f.reload).toHaveBeenCalledOnce();
  mkdirSync(join(f.root, "roam"), { mode: 0o700 });
  writeFileSync(join(f.root, "roam", "config.json"), "{}", { mode: 0o600 });
  await beginPause(f.root, run);
  await f.command();
  expect(f.reload).toHaveBeenCalledOnce();
  await endPause(f.root, run);
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  await f.queued(0);
  expect(f.reload).toHaveBeenCalledTimes(2);
});

it("invalidates an already queued update across pause and requires fresh observations", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  await beginPause(f.root, run);
  await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  f.install(newer);
  await endPause(f.root, run);
  await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(2);
  await f.queued(1);
  expect(f.reload).toHaveBeenCalledOnce();
});

it.each(["paused", "malformed"])("holds manual and automatic reload for %s state", async state => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  if (state === "paused") await beginPause(f.root, run);
  else writeFileSync(join(f.root, "roam", "maintenance.json"), "not json", { mode: 0o600 });
  await f.command();
  await f.queued(0);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.sent).toHaveLength(1);
});
it("does not announce or reload a box release while paused", async () => {
  const f = fixture(true), box = f.box!;
  await f.emit("session_start", { reason: "startup" });
  await beginPause(f.root, run);
  await f.command();
  box.activate("b");
  await f.command();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledTimes(2);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await endPause(f.root, run);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenLastCalledWith("Spider update ready. Restart required.", "info");
});
it.each([false, true])("waits for an admitted manual reload to finish before publishing pause (box=%s)", async box => {
  const f = fixture(box), entered = deferred(), finish = deferred(), waiting = deferred();
  f.reload.mockImplementation(async () => { entered.release(); await finish.promise; });
  const loading = f.command();
  onTestFinished(async () => { finish.release(); await loading.catch(() => {}); });
  await entered.promise;
  watchLock(waiting);
  let paused = false;
  const pause = beginPause(f.root, run).then(() => { paused = true; });
  onTestFinished(async () => { finish.release(); await pause.catch(() => {}); });
  expect(await Promise.race([waiting.promise.then(() => "waiting"), pause.then(() => "paused")])).toBe("waiting");
  expect(paused).toBe(false);
  expect(readPause(f.root)).toBeNull();
  finish.release();
  await loading;
  await pause;
  expect(readPause(f.root)).toEqual({ version: 1, run });
});
it("holds on a maintenance lock timeout without marking the queued target adopted", async () => {
  const f = fixture(), entered = deferred(), finish = deferred(), waiting = deferred();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  const holder = withAdmission(f.root, async () => { entered.release(); await finish.promise; });
  onTestFinished(async () => { finish.release(); await holder.catch(() => {}); });
  await entered.promise;
  watchLock(waiting);
  const command = f.queued(0);
  onTestFinished(async () => { finish.release(); await command.catch(() => {}); });
  expect(await Promise.race([waiting.promise.then(() => "waiting"), command.then(() => "completed")])).toBe("waiting");
  await vi.advanceTimersByTimeAsync(5000);
  await command;
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  finish.release(); await holder;
  await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
});
it("does not run a manual command after its session shuts down while waiting for admission", async () => {
  const f = fixture(), entered = deferred(), finish = deferred(), waiting = deferred();
  await f.emit("session_start", { reason: "startup" });
  const holder = withAdmission(f.root, async () => { entered.release(); await finish.promise; });
  onTestFinished(async () => { finish.release(); await holder.catch(() => {}); });
  await entered.promise;
  watchLock(waiting);
  const command = f.command();
  onTestFinished(async () => { finish.release(); await command.catch(() => {}); });
  expect(await Promise.race([waiting.promise.then(() => "waiting"), command.then(() => "completed")])).toBe("waiting");
  await f.emit("session_shutdown", { reason: "quit" });
  finish.release(); await holder; await command;
  expect(f.reload).not.toHaveBeenCalled();
});
it("rechecks the queued target after waiting for admission", async () => {
  const f = fixture(), entered = deferred(), finish = deferred(), waiting = deferred();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  const holder = withAdmission(f.root, async () => { entered.release(); await finish.promise; });
  onTestFinished(async () => { finish.release(); await holder.catch(() => {}); });
  await entered.promise;
  watchLock(waiting);
  const command = f.queued(0);
  onTestFinished(async () => { finish.release(); await command.catch(() => {}); });
  expect(await Promise.race([waiting.promise.then(() => "waiting"), command.then(() => "completed")])).toBe("waiting");
  f.install(newer);
  finish.release(); await holder; await command;
  expect(f.reload).not.toHaveBeenCalled();
});
it("withdraws a previously announced box target as soon as pause is observed", async () => {
  const f = fixture(true), box = f.box!;
  await f.emit("session_start", { reason: "startup" });
  box.activate("b");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.activation.pendingBoxUpdate()).toMatchObject({ release: box.release("b") });
  await beginPause(f.root, run);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await endPause(f.root, run);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toMatchObject({ release: box.release("b") });
});

it("rejects a queued token if a pause cycle happens unseen", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  await beginPause(f.root, run);
  await endPause(f.root, run);
  await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(2);
  await f.queued(1);
  expect(f.reload).toHaveBeenCalledOnce();
});

it("does not queue while pause publication is between generation and marker", async () => {
  const f = fixture(), entered = deferred(), finish = deferred();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(30_000);
  const rename = fsPromises.rename;
  vi.spyOn(fsPromises, "rename").mockImplementation(async (source, target) => {
    if (target === join(f.root, "roam", "maintenance.json")) { entered.release(); await finish.promise; }
    return rename(source, target);
  });
  syncBuiltinESMExports();
  const pause = beginPause(f.root, run);
  onTestFinished(async () => { finish.release(); await pause.catch(() => {}); });
  await entered.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(0);
  finish.release(); await pause; await endPause(f.root, run);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(1);
});

it("holds manual and queued reloads when the generation is unreadable", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  publishFile(join(f.root, "roam", "maintenance-generation.json"), "not json");
  await f.command(); await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledOnce();
});

it("does not announce adoption while generation state is unreadable", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  const shared = (globalThis as Record<symbol, any>)[Symbol.for("spider.auto-reload.v1")];
  shared.notice = { key: `${initial.sha}@${initial.builtAt} v${initial.version}`, identity: initial };
  publishFile(join(f.root, "roam", "maintenance-generation.json"), "not json");
  await f.emit("session_start", { reason: "reload" });
  expect(f.notify).not.toHaveBeenCalled();
});

it("reobserves after an unseen pause even if the old queued command never arrives", async () => {
  const f = fixture();
  await f.emit("session_start", { reason: "startup" });
  f.install(updated); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sent).toHaveLength(1);
  await beginPause(f.root, run); await endPause(f.root, run);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sent).toHaveLength(2);
  await f.queued(0);
  expect(f.reload).not.toHaveBeenCalled();
  await f.queued(1);
  expect(f.reload).toHaveBeenCalledOnce();
});

it("withdraws a cached box target after an unseen pause cycle", async () => {
  const f = fixture(true), box = f.box!;
  await f.emit("session_start", { reason: "startup" });
  box.activate("b"); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.activation.pendingBoxUpdate()).toMatchObject({ release: box.release("b") });
  await beginPause(f.root, run); await endPause(f.root, run);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toMatchObject({ release: box.release("b") });
});

it("restarts box confirmation when the generation changes during observation", async () => {
  const f = fixture(true), box = f.box!;
  await f.emit("session_start", { reason: "startup" });
  box.activate("b"); await vi.advanceTimersByTimeAsync(30_000);
  const open = fs.openSync; let changed = false;
  vi.spyOn(fs, "openSync").mockImplementation(((path: any, ...args: any[]) => {
    if (path === box.pointer && !changed) {
      changed = true;
      publishFile(join(f.root, "roam", "maintenance-generation.json"), JSON.stringify({ version: 1, generation: 1 }));
    }
    return (open as any)(path, ...args);
  }) as typeof fs.openSync);
  syncBuiltinESMExports();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(changed).toBe(true);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  expect(f.notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.activation.pendingBoxUpdate()).toMatchObject({ release: box.release("b") });
});

it("tells a user when a manual reload times out waiting for maintenance", async () => {
  const f = fixture(), entered = deferred(), finish = deferred(), waiting = deferred();
  const holder = withAdmission(f.root, async () => { entered.release(); await finish.promise; });
  onTestFinished(async () => { finish.release(); await holder.catch(() => {}); });
  await entered.promise; watchLock(waiting);
  const command = f.command();
  onTestFinished(async () => { finish.release(); await command.catch(() => {}); });
  await waiting.promise;
  await vi.advanceTimersByTimeAsync(5000);
  await command;
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith("Reload unavailable during maintenance.", "info");
  finish.release(); await holder;
});
