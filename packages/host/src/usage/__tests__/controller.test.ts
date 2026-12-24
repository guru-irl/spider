import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { paths } from "@spider/db-core";
import { controlConfig } from "../../control.js";
import { registerUsage } from "../mount.js";
import { registerSlashCommands } from "../../slash.js";
import { applyConfigEdit, applyConfigUnset } from "../../control/config-cmd.js";
const watcher = vi.hoisted(() => ({ callback: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(),
  watchFile: vi.fn((_file, _options, callback) => { watcher.callback = callback; }),
  unwatchFile: vi.fn(() => { watcher.callback = undefined; }),
}));
const workers = vi.hoisted(() => ({ instances: [] as any[] }));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return { Worker: class extends EventEmitter {
    options: any; commands: any[] = [];
    constructor(_url: URL, options: any) { super(); this.options = options; workers.instances.push(this); }
    unref() {} postMessage(command: any) { this.commands.push(command); if (command.type === "stop") this.emit("message", { type: "stopped" }); }
    terminate = vi.fn(async () => 0);
  } };
});
vi.mock("../ledger.js", () => ({ openUsageLedger: () => { throw new Error("main-thread ledger forbidden"); } }));
let root: string, previous: string;
let registration: ReturnType<typeof registerUsage>;
let handlers: Map<string, Set<Function>>;
let pi: ExtensionAPI, ctx: ExtensionContext;
const footer = vi.fn();
beforeEach(() => {
  vi.useFakeTimers(); workers.instances.length = 0; footer.mockReset();
  let component: (Component & { dispose?(): void }) | undefined;
  footer.mockImplementation((factory: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) => {
    component?.dispose?.();
    component = factory?.({ requestRender() {} } as unknown as TUI, {} as Theme, {
      getGitBranch: () => null, getExtensionStatuses: () => new Map(),
      getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
    });
  });
  root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-controller-")); previous = paths.globalRoot; paths.globalRoot = root;
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  mkdirSync(join(root, ".spider"));
  handlers = new Map();
  pi = { on: (name: string, handler: Function) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(handler); return () => handlers.get(name)?.delete(handler); }, getThinkingLevel: () => "high", getSessionName: () => undefined } as unknown as ExtensionAPI;
  ctx = { cwd: root, mode: "tui", hasUI: true, ui: { setFooter: footer, notify: vi.fn() }, sessionManager: { getEntries: () => [], getSessionFile: () => "fixture.jsonl", getSessionId: () => "fixture" }, getContextUsage: () => undefined } as unknown as ExtensionContext;
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden"); }));
});
afterEach(async () => { await emit("session_shutdown"); paths.globalRoot = previous; vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
async function emit(name: string) { for (const handler of [...handlers.get(name) ?? []]) await handler({}, ctx); }
it("registration is inert and parent session_start lazily starts worker with public roots", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js"); expect(workers.instances).toHaveLength(0); expect(footer).not.toHaveBeenCalled();
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  expect(workers.instances).toHaveLength(1);
  expect(workers.instances[0].options.workerData.command).toMatchObject({ poll: true, child: false, roots: { ledgerFile: join(root, "usage.db"), registryDb: join(root, "spider.db"), sessionsDir: join(process.env.PI_CODING_AGENT_DIR!, "sessions"), authPath: join(process.env.PI_CODING_AGENT_DIR!, "auth.json"), leaseDir: join(root, "usage-leases") } });
  expect(footer).toHaveBeenCalledTimes(1);
  await emit("session_shutdown"); expect(workers.instances[0].terminate).toHaveBeenCalledTimes(1); expect(footer).toHaveBeenLastCalledWith(undefined);
});
it("pauses the usage producer and restores exactly one worker on resume", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js");
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  expect(workers.instances).toHaveLength(1);
  await registration.pause(); await registration.pause();
  expect(workers.instances[0].commands).toContainEqual({ type: "stop" });
  expect(workers.instances[0].terminate).toHaveBeenCalledOnce();
  registration.reload(); await vi.advanceTimersByTimeAsync(5000);
  expect(workers.instances).toHaveLength(1);
  await registration.resume(); await registration.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(workers.instances).toHaveLength(2);
});

it("warns once per session when the worker needs an upgrade", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js");
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  const failure = { type: "error", code: "usage-upgrade-required" };
  workers.instances[0].emit("message", failure);
  workers.instances[0].emit("message", failure);
  await registration.pause(); await registration.resume(); await vi.advanceTimersByTimeAsync(1);
  workers.instances[1].emit("message", failure);
  const warning = readFileSync(join(root, "logs", "warnings", "fixture.log"), "utf8").trimEnd().split("\n");
  expect(warning).toHaveLength(1);
  expect(warning[0]).toMatch(/usage data needs an upgrade.*\/doctor/i);
  vi.spyOn(ctx.sessionManager, "getSessionId").mockReturnValue("second");
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  workers.instances[2].emit("message", failure);
  expect(readFileSync(join(root, "logs", "warnings", "second.log"), "utf8")).toMatch(/usage data needs an upgrade/i);
});

it("shows the upgrade warning inline when the footer is disabled", async () => {
  controlConfig("set", root, "usage.footer", false, "global");
  registration = registerUsage(pi, "file:///fixture/extension.js");
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  workers.instances[0].emit("message", { type: "error", code: "usage-upgrade-required" });
  workers.instances[0].emit("message", { type: "error", code: "usage-upgrade-required" });
  expect(ctx.ui.notify).toHaveBeenCalledOnce();
  expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/usage data needs an upgrade.*\/doctor/i), "warning");
});

it("published worker snapshot supplies ledger diagnostics without main-thread opens", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js"); expect((await registration.doctor()).lines.join("\n")).toMatch(/not published/);
  await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  workers.instances[0].emit("message", { type: "snapshot", backfill: "running", progress: { sourcesCompleted: 2, sourcesTotal: 4 }, health: { schemaVersion: 1, calls: 123, sources: 4, parseErrors: 0, sourceErrors: 0, aggregateCalls: 0, unpricedModels: [], lastIngestAt: 1 }, counter: { availability: "disabled", role: "inactive", latest: null }, reconciliation: null, sourceErrorDiagnostics: { rows: [{ sourceLabel: "source.jsonl", projectLabel: "project", code: "EACCES", count: 1, lastCheckedAt: 1 }], truncated: false } });
  expect((await registration.doctor()).lines).toContain("- usage source diagnostic: code=EACCES count=1 source=source.jsonl project=project");
  expect((await registration.doctor()).lines.join("\n")).toMatch(/calls=123/); expect((await registration.doctor()).lines.join("\n")).toMatch(/2\/4/);
});
it("config reload hot-applies footer/poll and ignores manual local overrides", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js"); await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "usage.footer": true, "usage.counter.poll": true }));
  controlConfig("set", root, "usage.footer", false, "global"); controlConfig("set", root, "usage.counter.poll", false, "global"); registration.reload();
  expect(footer).toHaveBeenLastCalledWith(undefined); expect(workers.instances[0].commands).toContainEqual({ type: "configure", poll: false });
  expect((await registration.doctor()).lines.join("\n")).toMatch(/footer=disabled poll=disabled/);
});
it("leaves usage and the footer alone when the global accent default changes", async () => {
  registration = registerUsage(pi, "file:///fixture/extension.js"); await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  const worker = workers.instances[0];
  const before = [...worker.commands];
  const history = vi.spyOn(ctx.sessionManager, "getEntries");

  // Deliver the notification for a global config edit.
  controlConfig("set", root, "ui.accent", "pink", "global");
  watcher.callback!();
  expect(worker.commands).toEqual(before);
  expect(history).not.toHaveBeenCalled();
  expect(footer).toHaveBeenCalledTimes(1);
});

it.each(["rpc", "print", "json"] as const)("parent %s starts ledger worker without a terminal footer", async mode => {
  ctx = { ...ctx, mode, hasUI: mode === "rpc" }; registration = registerUsage(pi, "file:///fixture/extension.js"); await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  expect(workers.instances).toHaveLength(1); expect(footer).not.toHaveBeenCalled();
});
it("child session_start starts neither footer nor worker", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1"); registration = registerUsage(pi, "file:///fixture/extension.js"); await emit("session_start"); await vi.advanceTimersByTimeAsync(1);
  expect(workers.instances).toHaveLength(0); expect(footer).not.toHaveBeenCalled();
  expect(await registration.doctor()).toMatchObject({ ok: true, lines: ["- usage worker: not started (child session)"] });
});
it.each(["set usage.footer false"])("slash config %s rejects local edits and accepts explicit global", async args => {
  const commands = new Map<string, Function>(), messages: any[] = [];
  registerSlashCommands({ registerCommand: (name, definition) => commands.set(name, definition.handler), sendMessage: message => messages.push(message) }, {
    alreadyRegistered: new Set(), run: async a => {
      const r = a.op === "unset" ? applyConfigUnset(root, String(a.key), a.scope === "global" ? "global" : "local") : applyConfigEdit(root, String(a.key), String(a.value), a.scope === "global" ? "global" : "local");
      return r.ok ? { details: r } : { error: r.error };
    },
  });
  await commands.get("spider")!(`config ${args}`, ctx); expect(messages.at(-1).details.result.error).toMatch(/global/);
  await commands.get("spider")!(`config ${args} --global`, ctx); expect(messages.at(-1).details.result.details).toMatchObject({ ok: true, scope: "global", key: "usage.footer" });
});

it.each([["usage.counter.poll", "false", false, true]] as const)("slash set/get/unset round trips three-part %s", async (key, raw, value, fallback) => {
  const commands = new Map<string, Function>(), messages: any[] = [];
  registerSlashCommands({ registerCommand: (name, definition) => commands.set(name, definition.handler), sendMessage: message => messages.push(message) }, {
    alreadyRegistered: new Set(), run: async a => {
      if (a.op === "get") return { details: { value: controlConfig("get", root, String(a.key)) } };
      const r = a.op === "unset" ? applyConfigUnset(root, String(a.key), a.scope === "global" ? "global" : "local") : applyConfigEdit(root, String(a.key), String(a.value), a.scope === "global" ? "global" : "local");
      return r.ok ? { details: r } : { error: r.error };
    },
  });
  const command = commands.get("spider")!;
  await command(`config set ${key} ${raw} --global`, ctx);
  expect(messages.at(-1).details.result.details).toMatchObject({ ok: true, key });
  await command(`config get ${key}`, ctx); expect(messages.at(-1).details.result.details.value).toBe(value);
  writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ [key]: "ignored" }));
  await command(`config unset ${key} --local`, ctx);
  expect(messages.at(-1).details.result.details).toMatchObject({ ok: true, scope: "local", notice: `removed the ignored local value; the global value is unchanged: ${value}` });
  expect(controlConfig("get", root, key)).toBe(value);
  await command(`config unset ${key} --global`, ctx);
  await command(`config get ${key}`, ctx); expect(messages.at(-1).details.result.details.value).toBe(fallback);
});

it("config watcher catches a throwing footer dependency, notifies once without console output, and recovers", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  registration = registerUsage(pi, "file:///fixture/extension.js"); await emit("session_start");
  const getter = vi.spyOn(ctx.sessionManager, "getEntries").mockImplementation(() => { throw new Error("fixture dependency failed"); });
  controlConfig("set", root, "usage.monthlyBudget", 100, "global");
  expect(() => watcher.callback!()).not.toThrow(); expect(() => watcher.callback!()).not.toThrow();
  expect(ctx.ui.notify).not.toHaveBeenCalled();
  expect(readFileSync(join(root, "logs", "warnings", "fixture.log"), "utf8").trimEnd().split("\n"))
    .toEqual([expect.stringContaining("[usage] [spider usage] config reload failed; will retry")]);
  expect(warning).not.toHaveBeenCalled(); expect(footer).toHaveBeenCalledTimes(1);
  getter.mockRestore();
  controlConfig("set", root, "usage.footer", false, "global");
  watcher.callback!(); expect(footer).toHaveBeenLastCalledWith(undefined);
  controlConfig("set", root, "usage.footer", true, "global");
  watcher.callback!(); expect(footer).toHaveBeenCalledTimes(3);
});
