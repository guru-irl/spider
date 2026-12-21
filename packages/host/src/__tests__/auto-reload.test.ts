import { installLedgerDb } from "./fixtures/ledger-db";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi as vitest } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { boxReloadFiles, publishBoxShim, publishFile } from "./fixtures/box-reload.js";
import {
  openDb,
  paths,
  preflightNativeReload,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
  type Db,
  type NativeReloadCheck,
} from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import * as dbCore from "@spider/db-core";
import { macNativeShim } from "./fixtures/mac-native-shim";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { billingTime, windowedHistory } from "./fixtures/windowed-session.js";
import { activeChildCount, registerChild, registerShared, releaseShared, reloadWouldInterrupt, unregisterChild } from "@spider/subagents";
import { withPiEvents, hostUnitPorts } from "./fixtures/pi-events.js";
import { agentsHostFixture } from "./fixtures/agents-host.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";
import { clearActions } from "../dispatch.js";
import { registerAutoReload } from "../auto-reload.js";
import * as reloadModule from "../auto-reload.js";
import * as slashModule from "../slash.js";
import * as intercomModule from "@spider/intercom";
import * as loopModule from "../loop/index.js";
import * as admissionModule from "../roam/admission.js";
import { HostOrganismRuntime } from "../organism-runtime.js";
import { openSessionRunDb } from "../session-run-db.js";
import * as sessionHistory from "../session-run-db.js";
import type { ParentLedgerPorts } from "../ledger/parent.js";
import { setup as setupScheduler } from "../loop/__tests__/harness.js";
import spiderExtension from "../extension.js";

beforeEach(() => { mkdirSync(join(paths.globalRoot, "roam"), { recursive: true, mode: 0o700 }); });

// Pi awaits command handlers; retain the fake dispatch until its real admission settles.
const reloadDispatches = new Set<Promise<void>>();
const vi = { ...vitest, async advanceTimersByTimeAsync(ms: number) {
  const result = await vitest.advanceTimersByTimeAsync(ms);
  await Promise.all([...reloadDispatches]);
  return result;
} };
const shutdowns: Array<() => Promise<void>> = [];
const hostDirectories: string[] = [];
function hostDirectory(): string {
  const root = join(paths.scratch("worktree", process.cwd()), "reload-host-tests");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "session-"));
  hostDirectories.push(directory);
  execFileSync("git", ["init", "-q"], { cwd: directory });
  return directory;
}
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  for (const directory of hostDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  clearActions();
  vi.unstubAllEnvs();
});

function hostForCommand(options: { sendUserMessage?: (text: string) => void; onRegistration?: (name: string, handler: (...args: unknown[]) => unknown) => void; piVersion?: string; ledger?: ParentLedgerPorts } = {}) {
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const pi = withPiEvents({
    registerTool() {},
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
    registerShortcut() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    sendUserMessage(text: string) { options.sendUserMessage?.(text); },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      options.onRegistration?.(name, handler);
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => { hooks.set(name, (hooks.get(name) ?? []).filter(current => current !== handler)); };
    },
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  // These host cases isolate activity/admission. Native compatibility has separate real-shim cases.
  const preflight = vi.spyOn(dbCore, "preflightNativeReload").mockReturnValue({ kind: "ok" });
  onTestFinished(() => preflight.mockRestore());
  spiderExtension(pi as never, { ...hostUnitPorts, piVersion: options.piVersion, ledger: options.ledger });
  let stopping: Promise<void> | undefined;
  const shutdown = () => stopping ??= (async () => {
    for (const handler of [...(hooks.get("session_shutdown") ?? [])]) await handler({ reason: "quit" });
  })();
  shutdowns.push(shutdown);
  return { commands, hooks, shutdown };
}

// Like ledger-registration, use the real authority and v15 layout, but start
// only admission and Ledger so the reload checks cannot launch producers.
function ledgerHostForCommand(sessionId: string) {
  const base = join(paths.scratch("worktree", process.cwd()), "reload-ledger-tests");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "session-")));
  const previous = paths.globalRoot;
  const handles: Db[] = [];
  let host: ReturnType<typeof hostForCommand> | undefined;
  let restoreHistory: (() => void) | undefined;
  const pending: Array<() => void> = [];
  onTestFinished(async () => {
    try { await host?.shutdown(); }
    finally {
      restoreHistory?.();
      pending.length = 0;
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      for (const db of handles.reverse()) if (db.raw.open) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  paths.globalRoot = join(root, "global");
  mkdirSync(paths.globalRoot);
  mkdirSync(join(paths.globalRoot, "roam"), { mode: 0o700 });
  setGlobalDbPathForTests(join(paths.globalRoot, "registry.db"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const open = (file: string) => { const db = openDb(file); handles.push(db); return db; };
  const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const globalDb = open(join(root, "catalog.db"));
  installLedgerDb(globalDb, machine, "global");
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const db = open(project.dbPath);
  installLedgerDb(db, machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const owner = { project: project.projectKey, sessionId, home: "native" } as const;
  const gate: admissionModule.Admission = { kind: "ordinary", home: null, blockers: [] };
  const admission = vi.spyOn(admissionModule, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  onTestFinished(() => admission.mockRestore());
  const history = vi.spyOn(sessionHistory, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));
  restoreHistory = () => history.mockRestore();
  try {
    host = hostForCommand({ ledger: {
      open(sessionCwd, id) {
        if (sessionCwd !== cwd || id !== sessionId) throw Error("Unexpected project");
        return { db: open(project.dbPath), project, globalDb: open(globalDb.raw.name) };
      },
      schedule(task) { pending.push(task); },
    } });
  } finally { admission.mockRestore(); }
  const current = host;
  return { ...current, cwd, db, owner, gate, async start(ctx: unknown) {
    const handlers = current.hooks.get("session_start")!;
    for (const handler of [handlers[0], handlers[2]]) await handler({ reason: "startup" }, ctx);
  } };
}

it("refuses the reload command while a response is streaming", async () => {
  const { commands } = hostForCommand();
  const notify = vi.fn();
  const reload = vi.fn();
  const context = { mode: "tui", hasUI: true, isIdle: () => false, ui: { notify }, reload };

  await commands.get("spider-reload")?.handler("", context);

  expect(notify).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
});

it("retries quietly when admission closes after an automatic reload is queued", async () => {
  vi.useFakeTimers();
  let admitted = true;
  const gate = { inspect: () => ({ kind: admitted ? "ordinary" : "blocked", home: null,
    blockers: admitted ? [] : [{ kind: "admission", id: "test", detail: "blocked" }] }),
    whenSettled: async () => gate.inspect(), close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  const admission = vi.spyOn(admissionModule, "registerAdmission").mockReturnValue(gate as never);
  let recording = false;
  let start!: (...args: unknown[]) => unknown;
  const actual = reloadModule.registerAutoReload;
  const directory = hostDirectory();
  const file = join(directory, "extension.js");
  installReadyBuild(file, updated);
  const registration = vi.spyOn(reloadModule, "registerAutoReload").mockImplementation((...args) => {
    args[1] = { identity: initial, url: `${pathToFileURL(file).href}?build=fixture` };
    recording = true;
    try { return actual(...args); } finally { recording = false; }
  });
  const sent: string[] = [];
  try {
    const { commands } = hostForCommand({
      sendUserMessage: text => sent.push(text),
      onRegistration: (name, handler) => { if (recording && name === "session_start") start = handler; },
    });
    const notify = vi.fn();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: directory, isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "admission-race", getEntries: () => [] },
      ui: { getEditorText: () => "", notify, onTerminalInput: () => () => {} }, reload };
    await start({ reason: "startup" }, context);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    admitted = false;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith("blocked", "warning");
    notify.mockClear();
    await commands.get("spider-reload")!.handler("--spider-auto=forged", context);
    expect(reload).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    await commands.get("spider-reload")!.handler(sent[0].slice("/spider-reload".length).trim(), context);
    expect(reload).not.toHaveBeenCalled();
    admitted = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    await commands.get("spider-reload")!.handler(sent[1].slice("/spider-reload".length).trim(), context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { admission.mockRestore(); registration.mockRestore(); vi.useRealTimers(); }
});

it("waits for in-flight organism work before reloading", async () => {
  const proto = HostOrganismRuntime.prototype as unknown as { blocksReload?: () => boolean };
  const original = proto.blocksReload;
  let busy = true;
  proto.blocksReload = () => busy;
  try {
    const { commands } = hostForCommand();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: hostDirectory(), isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "organism-test", getEntries: () => [] },
      ui: { getEditorText: () => "", notify: vi.fn() }, reload };
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    busy = false;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    if (original) proto.blocksReload = original;
    else delete proto.blocksReload;
  }
});

it("waits for the real /ledger overlay until the user closes it", async () => {
  const f = ledgerHostForCommand("ledger-overlay");
  const { commands } = f;
  const reload = vi.fn(async () => {});
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let overlay!: { render(width: number): string[]; handleInput(key: string): void };
  const custom = vi.fn((factory: (...args: any[]) => typeof overlay) => new Promise<void>(resolve => {
    overlay = factory({ requestRender() {}, terminal: { rows: 24 } },
      { fg: (_name: string, value: string) => value, bold: (value: string) => value }, {}, resolve);
  }));
  const context = { mode: "tui", hasUI: true, cwd: f.cwd, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "ledger-overlay", getEntries: () => [] },
    ui: { getEditorText: () => "", notify: vi.fn(), custom }, reload };
  await f.start(context);
  await commands.get("ledger")!.handler("", { ...context, cwd: dirname(f.cwd) });
  expect(custom).not.toHaveBeenCalled();
  commitChange(f.db, f.owner, { op: "add", goal: "Ship", doneWhen: "Verified", next: "Check", operationId: "ship" });
  const timers = vi.getTimerCount();
  const open = commands.get("ledger")!.handler("", context);
  try {
    expect(custom).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(timers + 1);
    expect(overlay!.render(80).join("\n")).toContain("Ship");
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    overlay!.handleInput("\x1b");
    await open;
    expect(vi.getTimerCount()).toBe(timers);
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    overlay?.handleInput("\x1b");
    await open;
  }
});

it("waits for the real /agents table until escape closes it", async () => {
  const { commands, hooks } = hostForCommand({ piVersion: "1.2.0" });
  const cwd = hostDirectory();
  const { db } = openSessionRunDb(cwd, "agents-overlay", undefined, "write");
  try {
    db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at)
                VALUES ('agents-run','agents-overlay','worker','running',1,0,0)`).run();
  } finally { db.close(); }
  const reload = vi.fn(async () => {});
  const terminal = agentsHostFixture();
  const context = { mode: "tui", hasUI: true, cwd, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "agents-overlay", getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
    getContextUsage: () => null,
    ui: { ...terminal.ui, theme: { ...terminal.ui.theme, colors: accentFixtureTheme().colors }, getEditorText: () => "", setFooter: vi.fn() }, reload };
  try {
    for (const handler of [...(hooks.get("session_start") ?? [])]) await handler({ reason: "startup" }, context);
    const open = commands.get("agents")!.handler("", context);
    await terminal.settle();
    expect(terminal.ui.custom).toHaveBeenCalledOnce();
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    await terminal.send(String.fromCharCode(27));
    await open;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { terminal.close(); }
});

it("releases reload after the real /ledger overlay throws", async () => {
  const f = ledgerHostForCommand("ledger-error");
  const { commands } = f;
  const reload = vi.fn(async () => {});
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let mountedTimers: number | undefined;
  const custom = vi.fn(async (factory: (...args: any[]) => unknown) => {
    factory({ requestRender() {}, terminal: { rows: 24 } },
      { fg: (_name: string, value: string) => value, bold: (value: string) => value }, {}, () => {});
    mountedTimers = vi.getTimerCount();
    throw new Error("overlay failed");
  });
  const context = { mode: "tui", hasUI: true, cwd: f.cwd, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "ledger-error", getEntries: () => [] },
    ui: { getEditorText: () => "", notify: vi.fn(), custom }, reload };
  await f.start(context);
  const timers = vi.getTimerCount();
  await expect(commands.get("ledger")!.handler("", context)).rejects.toThrow("overlay failed");
  expect(custom).toHaveBeenCalledOnce();
  expect(mountedTimers).toBe(timers + 1);
  expect(vi.getTimerCount()).toBe(timers);
  await commands.get("spider-reload")!.handler("", context);
  expect(reload).toHaveBeenCalledOnce();
});

it.each(["resolve", "reject"] as const)("waits for a running spider command and releases it on %s", async outcome => {
  const original = slashModule.registerSlashCommands;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  const registration = vi.spyOn(slashModule, "registerSlashCommands").mockImplementation((pi, deps) => {
    original(pi, deps);
    pi.registerCommand("test-held", { description: "Test command", handler: () => pending });
  });
  try {
    const { commands } = hostForCommand();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: hostDirectory(), isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "command-test", getEntries: () => [] },
      ui: { getEditorText: () => "", notify: vi.fn() }, reload };
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
    reload.mockClear();
    const running = commands.get("test-held")!.handler("", context);
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    if (outcome === "reject") { fail(new Error("command failed")); await expect(running).rejects.toThrow("command failed"); }
    else { finish(); await running; }
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { registration.mockRestore(); }
});

it.each(["resolve", "reject"] as const)("waits for a spider custom overlay after its command ends and releases it on %s", async outcome => {
  const original = slashModule.registerSlashCommands;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  let overlay: Promise<void> | undefined;
  const registration = vi.spyOn(slashModule, "registerSlashCommands").mockImplementation((pi, deps) => {
    original(pi, deps);
    pi.registerCommand("test-overlay", { description: "Test overlay", handler: (_args, ctx) => {
      overlay = (ctx as { ui: { custom: () => Promise<void> } }).ui.custom();
    } });
  });
  try {
    const { commands } = hostForCommand();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: hostDirectory(), isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "overlay-test", getEntries: () => [] },
      ui: { getEditorText: () => "", notify: vi.fn(), custom: () => pending }, reload };
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
    reload.mockClear();
    await commands.get("test-overlay")!.handler("", context);
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    if (outcome === "reject") { fail(new Error("overlay failed")); await expect(overlay).rejects.toThrow("overlay failed"); }
    else { finish(); await overlay; }
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { registration.mockRestore(); }
});

it("waits for unanswered intercom asks in the host activation", async () => {
  let pendingAsk = false;
  const intercom = vi.spyOn(intercomModule, "registerIntercomOnce").mockImplementation(() => ({
    hasPendingInboundAsks: () => pendingAsk,
  }) as never);
  try {
    const { commands } = hostForCommand();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: hostDirectory(), isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "intercom-host-test", getEntries: () => [] },
      ui: { getEditorText: () => "", notify: vi.fn() }, reload };
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
    reload.mockClear();
    pendingAsk = true;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    pendingAsk = false;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { intercom.mockRestore(); }
});

it("consults the host's session scheduler before reloading", async () => {
  const original = loopModule.registerLoopSchedule;
  let blocked = false;
  const registration = vi.spyOn(loopModule, "registerLoopSchedule").mockImplementation((...args) => {
    const result = original(...args);
    (result.scheduler as unknown as { blocksReload: () => boolean }).blocksReload = () => blocked;
    return result;
  });
  try {
    const { commands } = hostForCommand();
    const reload = vi.fn(async () => {});
    const context = { mode: "tui", hasUI: true, cwd: hostDirectory(), isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "scheduled-host-test", getEntries: () => [] },
      ui: { getEditorText: () => "", notify: vi.fn() }, reload };
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
    reload.mockClear();
    blocked = true;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).not.toHaveBeenCalled();
    blocked = false;
    await commands.get("spider-reload")!.handler("", context);
    expect(reload).toHaveBeenCalledOnce();
  } finally { registration.mockRestore(); }
});

it("host consults the session's reload interruption query", () => {
  const registration = vi.spyOn(reloadModule, "registerAutoReload");
  const handle = { wait: () => new Promise<{ exitCode: number }>(() => {}), kill() {} };
  registerShared({ sessionId: "host-session", runId: "host-foreground", mode: "rpc", dbPath: "", handle, survivable: false });
  try {
    hostForCommand();
    const query = registration.mock.calls[0]?.[4];
    expect(query).toBeTypeOf("function");
    expect(query("host-session")).toBe(true);
    expect(query("different-session")).toBe(false);
    releaseShared("host-foreground");
    expect(query("host-session")).toBe(false);
  } finally {
    releaseShared("host-foreground");
    registration.mockRestore();
  }
});

const initial = { sha: "aaaaaaa", dirty: false, builtAt: "2026-01-01T00:00:00.000Z", version: "0.1.0" };
const updated = { sha: "bbbbbbb", dirty: false, builtAt: "2026-01-02T00:00:00.000Z", version: "0.1.0" };
const newer = { sha: "ccccccc", dirty: false, builtAt: "2026-01-03T00:00:00.000Z", version: "0.1.0" };
const banner = (identity: typeof initial) => `// SPIDER_BUILD_ID=${identity.sha}${identity.dirty ? "-dirty" : ""}@${identity.builtAt} v${identity.version}\n`;
const installReadyBuild = (file: string, identity: typeof initial) => {
  writeFileSync(file, banner(identity));
  writeFileSync(`${file}.ready`, banner(identity));
};

type ExtensionMode = ExtensionContext["mode"];
type Command = { handler: (args: string, context: ExtensionCommandContext) => Promise<void> };
type Hook = (event: unknown, context: ExtensionContext) => unknown;

function fixtureHarness(directory: string, loaded: typeof initial = initial, query = "?build=fixture", busy: () => boolean = () => false, boxBundle?: string, nativeReload: (expected?: string) => NativeReloadCheck = () => ({ kind: "ok" })) {
  const file = boxBundle ?? join(directory, "extension.js");
  if (!boxBundle) installReadyBuild(file, loaded);
  const hooks = new Map<string, Hook[]>();
  const commands = new Map<string, Command>();
  const listeners = new Set<(data: string) => unknown>();
  const entries: SessionEntry[] = [];
  const finishBash = (command: string, excludeFromContext = false, parentId: string | null = null) => {
    const id = `bash-${entries.length}`;
    entries.push({ type: "message", id, parentId, timestamp: new Date().toISOString(),
      message: { role: "bashExecution", command, output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now(), excludeFromContext } });
    return id;
  };
  const getEntries = vi.fn(() => structuredClone(entries));
  const sent: Array<{ text: string; options: unknown }> = [];
  const errors: unknown[] = [];
  const state = { mode: "tui" as ExtensionMode, hasUI: true, streaming: false, compacting: false,
    pending: false, editor: "", enabled: true, admitted: true, dispatch: true };
  const notify = vi.fn();
  const reload = vi.fn(async () => {});
  const context = {
    get mode() { return state.mode; }, get hasUI() { return state.hasUI; }, cwd: directory,
    isIdle: () => !state.streaming && !state.compacting,
    hasPendingMessages: () => state.pending,
    sessionManager: { getSessionId: () => "auto-reload-test", getEntries },
    ui: { notify, getEditorText: () => state.editor,
      onTerminalInput(listener: (data: string) => unknown) { listeners.add(listener); return () => listeners.delete(listener); } },
    reload,
  } as unknown as ExtensionCommandContext;
  const pi = {
    on(name: string, handler: Hook) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    registerCommand(name: string, command: Command) { commands.set(name, command); },
    sendUserMessage(text: string, options: unknown) {
      sent.push({ text, options });
      const [name, ...args] = text.slice(1).split(" ");
      if (state.dispatch) {
        const task = commands.get(name)?.handler(args.join(" "), context).catch(error => { errors.push(error); });
        if (task) { reloadDispatches.add(task); void task.finally(() => reloadDispatches.delete(task)); }
      }
    },
  } as unknown as ExtensionAPI;
  const bundle = { identity: loaded, url: `${pathToFileURL(file).href}${query}` };
  const registration = registerAutoReload(pi, bundle, () => state.enabled, () => state.admitted, reloadWouldInterrupt, busy, undefined, nativeReload);
  const emit = async (name: string, event: unknown = { type: name }) => {
    for (const handler of hooks.get(name) ?? []) await handler(event, context);
  };
  const dispatchQueued = (index = sent.length - 1) => commands.get("spider-reload")!.handler(sent[index].text.slice("/spider-reload".length).trim(), context);
  return { file, hooks, commands, context, state, sent, errors, listeners, notify, reload, emit, entries, getEntries, finishBash, registration, dispatchQueued };
}

describe("automatic reload", () => {
  let directory: string;
  let harness: ReturnType<typeof fixtureHarness>;

  beforeEach(() => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
    const root = join(paths.scratch("worktree", process.cwd()), "auto-reload-tests");
    mkdirSync(root, { recursive: true });
    directory = mkdtempSync(join(root, "session-"));
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("spider.auto-reload.v1")];
    harness = fixtureHarness(directory);
  });
  afterEach(async () => {
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("spider.auto-reload.v1")];
  });

  it("asks for a restart on a manual reload with no update and no SQLite proof", async () => {
    harness = fixtureHarness(directory, initial, "?build=fixture", () => false, undefined, preflightNativeReload);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledExactlyOnceWith("Spider could not verify its SQLite library. Restart Pi.", "info");
  });

  it("skips five watcher checks after a refusal until the proof files change", async () => {
    const mac = macNativeShim(directory, harness.file);
    const preflight = vi.fn(mac.preflight);
    harness = fixtureHarness(directory, initial, "?build=fixture", () => false, undefined, preflight);
    await mac.activate({ on() {} } as never, async () => ({ default() {} }));
    await harness.emit("session_start", { reason: "startup" });
    const proved = readFileSync(mac.addon);
    publishFile(mac.addon, Buffer.concat([proved, Buffer.from("changed")]));
    publishFile(harness.file, banner(updated));
    publishFile(`${harness.file}.ready`, banner(updated));
    harness.state.dispatch = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(preflight).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(preflight).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledExactlyOnceWith("Spider update ready. Restart required.", "info");
    expect(harness.sent).toEqual([]);

    publishFile(mac.addon, proved);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(harness.sent).toHaveLength(1);
    await harness.dispatchQueued();
    expect(preflight).toHaveBeenCalledTimes(3);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("rechecks an unavailable SQLite inventory even with unchanged proof files", async () => {
    const mac = macNativeShim(directory, harness.file);
    harness = fixtureHarness(directory, initial, "?build=fixture", () => false, undefined, mac.preflight);
    await mac.activate({ on() {} } as never, async () => ({ default() {} }));
    await harness.emit("session_start", { reason: "startup" });
    installReadyBuild(harness.file, updated);
    mac.raw.reportThrows = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toEqual([]);
    expect(harness.notify).toHaveBeenCalledOnce();

    mac.raw.reportThrows = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each(["missing", "malformed", "mismatched"] as const)("waits for a %s ready stamp and restarts the two-read confirmation", async state => {
    installReadyBuild(harness.file, updated);
    const stamp = `${harness.file}.ready`;
    if (state === "missing") unlinkSync(stamp);
    if (state === "malformed") writeFileSync(stamp, "not ready");
    if (state === "mismatched") writeFileSync(stamp, banner(initial));
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.sent).toEqual([]);
    writeFileSync(stamp, banner(updated));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("rechecks the ready stamp after queuing the reload", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    writeFileSync(`${harness.file}.ready`, banner(updated));
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    writeFileSync(`${harness.file}.ready`, banner(newer));
    await harness.dispatchQueued();
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it("reloads only after the installed build is observed twice", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.sent).toEqual([]);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.sent).toEqual([{ text: expect.stringMatching(/^\/spider-reload --spider-auto=[0-9a-f-]+$/), options: { expandPromptTemplates: true } }]);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each([
    ["the loaded build", banner(initial)],
    ["a malformed marker", "// SPIDER_BUILD_ID=broken\n"],
    ["a valid marker on the second line", `// no marker\n${banner(updated)}`],
  ])("ignores %s", async (_name, content) => {
    writeFileSync(harness.file, content);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("starts the two-read count again after an unreadable or malformed header", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(30_000);
    unlinkSync(harness.file);
    await vi.advanceTimersByTimeAsync(30_000);
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).not.toHaveBeenCalled();
    writeFileSync(harness.file, "// invalid\n");
    await vi.advanceTimersByTimeAsync(30_000);
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("requires two consecutive reads of the same new identity", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(30_000);
    installReadyBuild(harness.file, newer);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each(["missing", "malformed"] as const)("does not reload when the queued bundle becomes %s", async failure => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    if (failure === "missing") unlinkSync(harness.file); else writeFileSync(harness.file, "partial write");
    await harness.dispatchQueued();
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["build time", { ...initial, builtAt: "2026-01-02T00:00:00.000Z" }],
    ["dirty state", { ...initial, dirty: true }],
    ["version", { ...initial, version: "0.2.0" }],
  ])("detects a changed %s even when the commit matches", async (_name, identity) => {
    installReadyBuild(harness.file, identity);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each([["starting", undefined], ["queued", "queued"], ["running", "running"]] as const)(
    "does not block a %s subagent", async (_name, runStatus) => {
      const handle = { runStatus, wait: () => new Promise<{ exitCode: number }>(() => {}), kill() {}, detach() {} };
      registerChild("auto-reload-test", "child-1", handle);
      registerShared({ sessionId: "auto-reload-test", runId: "child-1", mode: "rpc", dbPath: "", handle, survivable: true });
      try {
        expect(activeChildCount("auto-reload-test")).toBe(1);
        installReadyBuild(harness.file, updated);
        await harness.emit("session_start", { type: "session_start", reason: "startup" });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(harness.reload).toHaveBeenCalledOnce();
      } finally { unregisterChild("auto-reload-test", "child-1"); releaseShared("child-1"); }
    },
  );

  it("waits for a child that reload would stop", async () => {
    const handle = { wait: () => new Promise<{ exitCode: number }>(() => {}), kill() {} };
    registerShared({ sessionId: "auto-reload-test", runId: "foreground", mode: "rpc", dbPath: "", handle, survivable: false });
    try {
      installReadyBuild(harness.file, updated);
      await harness.emit("session_start", { type: "session_start", reason: "startup" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(harness.reload).not.toHaveBeenCalled();
      releaseShared("foreground");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(harness.reload).toHaveBeenCalledOnce();
    } finally { releaseShared("foreground"); }
  });

  it("rechecks for an interruptible child in the command handler", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    const handle = { wait: () => new Promise<{ exitCode: number }>(() => {}), kill() {} };
    registerShared({ sessionId: "auto-reload-test", runId: "foreground", mode: "rpc", dbPath: "", handle, survivable: false });
    try {
      await harness.dispatchQueued();
      expect(harness.reload).not.toHaveBeenCalled();
      releaseShared("foreground");
      harness.state.dispatch = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(harness.reload).toHaveBeenCalledOnce();
    } finally { releaseShared("foreground"); }
  });

  it.each(["", "?other=fixture", "?build="])("does not automatically reload without a build query value (%s)", async query => {
    harness = fixtureHarness(directory, initial, query);
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.sent).toEqual([]);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each(["rpc", "json", "print"] as const)("never reloads in %s mode", async mode => {
    harness.state.mode = mode;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(harness.sent).toEqual([]);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it("registers no reload command or lifecycle hooks in a child process", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const child = fixtureHarness(directory);
    expect(child.commands.size).toBe(0);
    expect(child.hooks.size).toBe(0);
  });

  it("never reloads a child session", async () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(harness.sent).toEqual([]);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it("never reloads without a UI", async () => {
    harness.state.hasUI = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(harness.sent).toEqual([]);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it.each(["streaming", "compacting", "pending", "editor", "enabled", "admitted"] as const)(
    "waits while %s blocks reload, then tries when the session is ready", async blocked => {
      if (blocked === "editor") harness.state.editor = " draft ";
      else if (blocked === "enabled" || blocked === "admitted") harness.state[blocked] = false;
      else harness.state[blocked] = true;
      installReadyBuild(harness.file, updated);
      await harness.emit("session_start", { type: "session_start", reason: "startup" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(harness.sent).toEqual([]);
      expect(harness.reload).not.toHaveBeenCalled();
      if (blocked === "editor") harness.state.editor = "  ";
      else if (blocked === "enabled" || blocked === "admitted") harness.state[blocked] = true;
      else harness.state[blocked] = false;
      await vi.advanceTimersByTimeAsync(blocked === "enabled" || blocked === "admitted" ? 60_000 : 30_000);
      expect(harness.reload).toHaveBeenCalledOnce();
    },
  );

  it("waits for all open pi prompts and ignores an unmatched prompt end", async () => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    const start = { type: "ui_prompt_start", reason: "ui_prompt", kind: "select" };
    const end = { type: "ui_prompt_end", reason: "ui_prompt", kind: "select" };
    await harness.emit("ui_prompt_end", end);
    await harness.emit("ui_prompt_start", start);
    await harness.emit("ui_prompt_start", { ...start, kind: "custom" });
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.emit("ui_prompt_end", end);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.emit("ui_prompt_end", { ...end, kind: "custom" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("warns and performs a manual reload while a bash result is missing", async () => {
    await harness.emit("user_bash", { type: "user_bash", command: "sleep 100", excludeFromContext: false, cwd: directory });
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledWith(expect.stringMatching(/bash.*running/i), "warning");
  });

  it("releases a missing bash result after 30 minutes and warns once", async () => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await harness.emit("user_bash", { command: "sleep 100", excludeFromContext: false });
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledWith(expect.stringMatching(/bash.*30 minutes/i), "warning");
    expect(harness.registration.activity.bashRunning(harness.context)).toBe(true);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledTimes(2);
    expect(harness.notify).toHaveBeenCalledWith(expect.stringMatching(/bash.*running/i), "warning");
  });

  it("keeps moves fenced through a same-session reload until the shell result arrives", async () => {
    const old = harness;
    await old.emit("session_start", { reason: "startup" });
    await old.emit("user_bash", { command: "sleep 100", excludeFromContext: false });
    await old.emit("session_shutdown", { reason: "reload" });
    harness = fixtureHarness(directory);
    Object.assign(harness.context, { sessionManager: old.context.sessionManager });
    await harness.emit("session_start", { reason: "reload" });
    expect(harness.registration.activity.bashRunning(harness.context)).toBe(true);
    old.finishBash("sleep 100");
    expect(harness.registration.activity.bashRunning(harness.context)).toBe(false);
  });

  it.each(["input", "agent_start"] as const)("still waits for a bash result after %s", async event => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await harness.emit("user_bash", { command: "sleep 100", excludeFromContext: false });
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.emit(event, event === "input" ? { type: "input", source: "interactive", text: "continue" } : { type: "agent_start" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalledWith(expect.stringMatching(/bash.*new turn/i), "warning");
  });

  it.each([false, true])("waits for a matching new user bash result, excluded=%s", async excluded => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    harness.finishBash("npm test", excluded);
    await harness.emit("user_bash", { type: "user_bash", command: "npm test", excludeFromContext: excluded, cwd: directory });
    harness.finishBash("other command", excluded);
    harness.finishBash("npm test", !excluded);
    installReadyBuild(harness.file, updated);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.registration.activity.bashRunning(harness.context)).toBe(true);
    harness.finishBash("npm test", excluded);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("waits until each concurrent user bash command has a distinct result", async () => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    const event = { type: "user_bash", command: "echo same", excludeFromContext: false, cwd: directory };
    await harness.emit("user_bash", event);
    await harness.emit("user_bash", event);
    installReadyBuild(harness.file, updated);
    harness.finishBash("echo same");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(harness.reload).not.toHaveBeenCalled();
    harness.finishBash("echo same");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it.each(["stock", "windowed"] as const)("matches new off-branch results for concurrent windowed bash commands (%s)", async mode => {
    const bodies: string[] = [];
    const h = harness;
    const old = h.finishBash("echo first", true);
    h.entries.push({ type: "custom", customType: "selected", id: "selected", parentId: old, timestamp: billingTime });
    if (mode === "windowed") Object.assign(h.context.sessionManager,
      windowedHistory(() => h.entries, () => "selected", { readBody: row => bodies.push(row.id) }));
    await h.emit("session_start", { type: "session_start", reason: "startup" });
    const bashRunning = () => h.registration.activity.bashRunning(h.context);
    await h.emit("user_bash", { command: "echo first", excludeFromContext: true });
    expect(bashRunning()).toBe(true);
    const staleSecond = h.finishBash("echo second", true, old);
    await h.emit("user_bash", { command: "echo second", excludeFromContext: true });
    const first = h.finishBash("echo first", true, staleSecond);
    const mismatch = h.finishBash("echo second", false, first);
    expect(bashRunning()).toBe(true);
    const second = h.finishBash("echo second", true, mismatch);
    expect(bashRunning()).toBe(false);
    expect(h.getEntries).toHaveBeenCalledTimes(mode === "stock" ? 5 : 0);
    if (mode === "windowed") {
      expect(bodies).toContain(first);
      expect(bodies).toContain(second);
      expect(bodies).not.toContain(old);
      expect(bodies).not.toContain("selected");
    }
  });

  it("keeps reload blocked when the windowed bash baseline is unreadable", async () => {
    const h = harness;
    let baselineFailed = true;
    const manager = windowedHistory(() => h.entries, () => null);
    Object.assign(h.context.sessionManager, manager, { getEntryCount() {
      if (baselineFailed) throw Error("Unreadable physical cursor");
      return manager.getEntryCount();
    } });
    await h.emit("user_bash", { command: "echo fixture", excludeFromContext: false });
    baselineFailed = false;
    h.finishBash("echo fixture");
    expect(h.registration.activity.bashRunning(h.context)).toBe(true);
    expect(h.getEntries).not.toHaveBeenCalled();
  });

  it("keeps reload blocked when the session manager changes after bash starts", async () => {
    const h = harness;
    Object.assign(h.context.sessionManager, windowedHistory(() => h.entries, () => null));
    await h.emit("user_bash", { command: "echo fixture", excludeFromContext: false });
    h.context.sessionManager = { ...h.context.sessionManager, ...windowedHistory(() => h.entries, () => null) };
    h.finishBash("echo fixture");
    expect(h.registration.activity.bashRunning(h.context)).toBe(true);
    expect(h.getEntries).not.toHaveBeenCalled();
  });

  it("rejects windowed bash evidence after the captured physical prefix changes", async () => {
    const h = harness;
    h.finishBash("other command");
    Object.assign(h.context.sessionManager, windowedHistory(() => h.entries, () => null));
    await h.emit("user_bash", { command: "echo fixture", excludeFromContext: false });
    h.entries[0] = { ...h.entries[0], id: "different-prefix" };
    h.finishBash("echo fixture");
    expect(h.registration.activity.bashRunning(h.context)).toBe(true);
    expect(h.getEntries).not.toHaveBeenCalled();
  });

  it("does not consume a partial match from an unreadable bash suffix", async () => {
    const h = harness;
    let fail = true;
    Object.assign(h.context.sessionManager, windowedHistory(() => h.entries, () => null, { readBody(row) {
      if (fail && row.id === "bash-1") throw Error("Unreadable cold bash body");
    } }));
    await h.emit("user_bash", { command: "echo match", excludeFromContext: false });
    h.finishBash("echo match");
    h.finishBash("echo other");
    expect(h.registration.activity.bashRunning(h.context)).toBe(true);
    fail = false;
    expect(h.registration.activity.bashRunning(h.context)).toBe(false);
    expect(h.getEntries).not.toHaveBeenCalled();
  });

  it("waits for a due trigger and its in-flight delivery to settle", async () => {
    const scheduler = setupScheduler();
    harness = fixtureHarness(directory, initial, "?build=fixture", () =>
      (scheduler.runtime as unknown as { blocksReload?: () => boolean }).blocksReload?.() ?? false);
    await scheduler.runtime.schedule({ delaySeconds: 120, prompt: "check" }, scheduler.ctx);
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduler.prompts()).toEqual(["check"]);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
    await scheduler.emit("agent_start");
    await scheduler.emit("agent_settled");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("reloads when the next trigger is more than 60 seconds away", async () => {
    const scheduler = setupScheduler();
    harness = fixtureHarness(directory, initial, "?build=fixture", () =>
      (scheduler.runtime as unknown as { blocksReload?: () => boolean }).blocksReload?.() ?? false);
    await scheduler.runtime.schedule({ delaySeconds: 121, prompt: "later" }, scheduler.ctx);
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("waits 20 seconds after a turn ends", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(55_000);
    await harness.emit("turn_end");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("waits 20 seconds after a message finishes", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(55_000);
    await harness.emit("message_end");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("waits 20 seconds after terminal activity even if the editor is empty", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(55_000);
    for (const listener of harness.listeners) listener("x");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("allows a manually typed reload without waiting for silence", async () => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    for (const key of "/spider-reload\r") for (const listener of harness.listeners) listener(key);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it.each(["streaming", "compacting", "pending", "editor", "enabled", "admitted"] as const)(
    "still blocks a manual reload while %s blocks the session", async blocked => {
      await harness.emit("session_start", { type: "session_start", reason: "startup" });
      if (blocked === "editor") harness.state.editor = "draft";
      else if (blocked === "enabled" || blocked === "admitted") harness.state[blocked] = false;
      else harness.state[blocked] = true;
      await harness.commands.get("spider-reload")!.handler("", harness.context);
      expect(harness.reload).not.toHaveBeenCalled();
      expect(harness.notify).toHaveBeenCalledOnce();
    },
  );

  it("rechecks a live disablement after dispatch", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    harness.state.enabled = false;
    await harness.dispatchQueued();
    expect(harness.reload).not.toHaveBeenCalled();
    harness.state.enabled = true;
    harness.state.dispatch = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("does not let a queued automatic command bypass the quiet period after a manual refusal", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    harness.state.streaming = true;
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    harness.state.streaming = false;
    for (const listener of harness.listeners) listener("x");
    const queuedArgs = harness.sent[0].text.slice('/spider-reload'.length).trim();
    await harness.commands.get("spider-reload")!.handler(queuedArgs, harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it("lets a manual reload skip the quiet period even when an automatic attempt is queued", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    for (const listener of harness.listeners) listener("x");
    const observed: boolean[] = [];
    harness.reload.mockImplementationOnce(async () => { observed.push(harness.registration?.isAutomaticReload?.() ?? false); });
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(observed).toEqual([false]);
  });

  it("ignores a queued automatic command after a successful manual reload", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    const queuedArgs = harness.sent[0].text.slice('/spider-reload'.length).trim();
    harness.reload.mockImplementationOnce(async () => { await harness.emit("session_shutdown", { reason: "reload" }); });
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
    await harness.commands.get("spider-reload")!.handler(queuedArgs, harness.context);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("ignores a stale automatic token without consuming a newer attempt", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    const stale = harness.sent[0].text.slice('/spider-reload'.length).trim();
    installReadyBuild(harness.file, newer);
    await harness.dispatchQueued();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(2);
    await harness.commands.get("spider-reload")!.handler(stale, harness.context);
    expect(harness.reload).not.toHaveBeenCalled();
    await harness.dispatchQueued();
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("rechecks the gate in the command handler after dispatch", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    harness.state.pending = true;
    await harness.dispatchQueued();
    expect(harness.reload).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
    harness.state.pending = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.sent).toHaveLength(2);
    await harness.dispatchQueued();
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("attempts one reload for a build even when the reload fails", async () => {
    harness.reload.mockRejectedValueOnce(new Error("reload failed"));
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.reload).toHaveBeenCalledOnce();

    installReadyBuild(harness.file, newer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledTimes(2);
  });

  it("does not try the same target again when the next activation still has the old build", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });

    harness = fixtureHarness(directory);
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.sent).toEqual([]);
    expect(harness.reload).not.toHaveBeenCalled();

    installReadyBuild(harness.file, newer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("marks only the automatic shutdown as automatic", async () => {
    const observed: boolean[] = [];
    harness.reload.mockImplementation(async () => { observed.push(harness.registration?.isAutomaticReload?.() ?? false); });
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(observed).toEqual([true]);
    expect(harness.registration?.isAutomaticReload?.()).toBe(false);
    await harness.commands.get("spider-reload")!.handler("", harness.context);
    expect(observed).toEqual([true, false]);
  });

  it("notifies once in the new runtime after an automatic reload", async () => {
    const old = harness;
    old.reload.mockImplementationOnce(async () => {
      await old.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      harness = fixtureHarness(directory, updated);
      await harness.emit("session_start", { type: "session_start", reason: "reload" });
    });
    installReadyBuild(old.file, updated);
    await old.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(old.reload).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledExactlyOnceWith("Spider updated to bbbbbbb.", "info");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.notify).toHaveBeenCalledOnce();
  });

  it.each([initial, newer])("does not announce success when the reloaded identity is not the target", async loaded => {
    const old = harness;
    old.reload.mockImplementationOnce(async () => {
      await old.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      harness = fixtureHarness(directory, loaded);
      await harness.emit("session_start", { type: "session_start", reason: "reload" });
    });
    installReadyBuild(old.file, updated);
    await old.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(old.reload).toHaveBeenCalledOnce();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("does not show an update notification after a manual reload", async () => {
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    harness = fixtureHarness(directory, updated);
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("does not mistake a later manual reload for a failed automatic reload", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    harness = fixtureHarness(directory, updated);
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("does not show an update after a synchronous reload error and a later manual reload", async () => {
    harness.reload.mockImplementationOnce(() => { throw new Error("reload failed"); });
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledOnce();
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    harness = fixtureHarness(directory, updated);
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("requires two reads of a replacement that arrives after dispatch", async () => {
    harness.state.dispatch = false;
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sent).toHaveLength(1);
    installReadyBuild(harness.file, newer);
    await harness.dispatchQueued();
    expect(harness.reload).not.toHaveBeenCalled();
    harness.state.dispatch = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.sent).toHaveLength(1);
    expect(harness.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.sent).toHaveLength(2);
    expect(harness.reload).toHaveBeenCalledOnce();
  });

  it("stops the previous activation's timer and input listener on a second load", async () => {
    const old = harness;
    await old.emit("session_start", { type: "session_start", reason: "startup" });
    expect(old.listeners.size).toBe(1);
    harness = fixtureHarness(directory);
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "reload" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(old.sent).toEqual([]);
    expect(old.listeners.size).toBe(0);
    expect(harness.reload).toHaveBeenCalledOnce();
    await old.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    installReadyBuild(harness.file, newer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.reload).toHaveBeenCalledTimes(2);
  });

  it("keeps using the loaded bundle for a linked install even when a box pointer exists", async () => {
    const box = boxReloadFiles(directory);
    box.install("b", banner(newer));
    box.activate("b");
    installReadyBuild(harness.file, updated);
    const old = harness;
    old.reload.mockImplementationOnce(async () => {
      harness = fixtureHarness(directory, updated);
      await harness.emit("session_start", { reason: "reload" });
    });
    await old.emit("session_start", { reason: "startup" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(old.reload).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledExactlyOnceWith("Spider updated to bbbbbbb.", "info");
  });

  it("does not keep the process alive for the polling timer", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      await harness.emit("session_start", { type: "session_start", reason: "startup" });
      const timer = intervals.mock.results[0].value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
    } finally { intervals.mockRestore(); }
  });

  it("stops its timer and input listener on shutdown", async () => {
    installReadyBuild(harness.file, updated);
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    expect(harness.listeners.size).toBe(1);
    await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect(harness.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(harness.sent).toEqual([]);
  });
});

describe("box update watcher", () => {
  function setup(writableAncestor = false) {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    vi.useFakeTimers();
    const root = join(process.cwd(), ".spider", "scratch", "auto-reload-tests");
    mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(join(realpathSync(root), "box-"));
    const activations: Array<ReturnType<typeof fixtureHarness>> = [];
    onTestFinished(async () => {
      for (const active of activations) await active.emit("session_shutdown", { reason: "quit" });
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("spider.auto-reload.v1")];
    });
    const ancestor = join(directory, "ancestor");
    let boxRoot = directory;
    if (writableAncestor) {
      chmodSync(directory, 0o755);
      mkdirSync(ancestor, { mode: 0o755 });
      boxRoot = join(ancestor, "private");
      mkdirSync(boxRoot, { mode: 0o700 });
    }
    const box = boxReloadFiles(boxRoot);
    box.install("a", banner(initial));
    box.install("b", banner(updated));
    box.install("c", banner(updated));
    box.activate("a");
    const loadedA = () => {
      const harness = fixtureHarness(directory, initial, "?build=fixture", () => false, box.bundle("a"));
      activations.push(harness);
      return harness;
    };
    return { ...box, ancestor, old: loadedA(), loadedA };
  }
  const poll = (count = 1) => vi.advanceTimersByTimeAsync(count * 30_000);
  const restart = "Spider update ready. Restart required.";
  const unverified = "Could not verify the installed Spider release.";
  const pending = (harness: ReturnType<typeof fixtureHarness>) => harness.registration.pendingBoxUpdate();
  function noReload(harness: ReturnType<typeof fixtureHarness>) {
    expect(harness.sent).toEqual([]);
    expect(harness.reload).not.toHaveBeenCalled();
  }

  it.each(["idle", "busy"] as const)("notices a verified target once without reloading: %s", async owner => {
    const box = setup(), { old } = box;
    old.state.streaming = owner === "busy";
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll();
    expect(old.notify).not.toHaveBeenCalled();
    expect(pending(old)).toBeUndefined();
    await poll();
    noReload(old);
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    expect(pending(old)).toEqual({ release: box.release("b"), digest: "b".repeat(64), identity: updated, key: expect.any(String) });
    old.state.streaming = false;
    await poll(2);
    expect(old.notify).toHaveBeenCalledTimes(1);
    noReload(old);
  });

  it("confirms a different archive or build generation even if its SHA stays the same", async () => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll();
    box.activate("c");
    await poll();
    expect(pending(old)).toBeUndefined();
    expect(old.notify).not.toHaveBeenCalled();
    await poll();
    const c = pending(old);
    expect(c).toMatchObject({ release: box.release("c"), digest: "c".repeat(64), identity: updated });
    box.activate("b");
    await poll();
    expect(pending(old)).toBeUndefined();
    await poll();
    expect(pending(old)).toMatchObject({ release: box.release("b"), digest: "b".repeat(64), identity: updated });
    expect(pending(old)?.key).not.toBe(c?.key);
    const b = pending(old);
    const rebuilt = { ...updated, builtAt: newer.builtAt };
    box.install("b", banner(rebuilt));
    await poll();
    expect(pending(old)).toBeUndefined();
    await poll();
    expect(pending(old)?.identity).toEqual(rebuilt);
    expect(pending(old)?.key).not.toBe(b?.key);
    expect(old.notify.mock.calls).toEqual(Array(3).fill([restart, "info"]));
    noReload(old);
  });

  it.each(["pointer", "shim", "stamp", "bundle"] as const)("clears pending on rollback or incoherence: %s", async changed => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll(2);
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    const observed = pending(old);
    expect(observed?.release).toBe(box.release("b"));
    if (changed === "pointer") box.writePointer("c");
    else if (changed === "shim") box.writeShim("c");
    else if (changed === "stamp") publishFile(box.ready("b"), banner(initial));
    else publishFile(box.bundle("b"), banner(newer));
    await poll();
    expect(pending(old)).toBeUndefined();
    box.install("b", banner(updated));
    box.activate("b");
    await poll();
    expect(pending(old)).toBeUndefined();
    await poll();
    expect(pending(old)).toEqual(observed);
    expect(old.notify).toHaveBeenCalledTimes(1);
    box.activate("a");
    await poll();
    expect(pending(old)).toBeUndefined();
    box.activate("b");
    await poll(2);
    expect(pending(old)).toEqual(observed);
    expect(old.notify.mock.calls).toEqual([[restart, "info"], [restart, "info"]]);
    noReload(old);
  });

  it.each(["enabled", "admitted"] as const)("clears pending box evidence when %s is false", async gate => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll(2);
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    old.state[gate] = false;
    await poll(3);
    expect(pending(old)).toBeUndefined();
    old.state[gate] = true;
    await poll();
    expect(pending(old)).toBeUndefined();
    await poll();
    expect(pending(old)?.release).toBe(box.release("b"));
    expect(old.notify).toHaveBeenCalledTimes(1);
    noReload(old);
  });

  it("does not repeat a pending notice when A rebinds without a verified rollback", async () => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll(2);
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    await old.emit("session_shutdown", { reason: "reload" });
    expect(pending(old)).toBeUndefined();
    const rebound = box.loadedA();
    await rebound.emit("session_start", { reason: "reload" });
    await poll(2);
    expect(pending(rebound)?.release).toBe(box.release("b"));
    expect(rebound.notify).not.toHaveBeenCalled();
    noReload(old);
    noReload(rebound);
  });

  it.each(["disabled", "rpc"] as const)("does not detect a box switch while %s", async gate => {
    const box = setup(), { old } = box;
    if (gate === "disabled") old.state.enabled = false;
    else old.state.mode = "rpc";
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll(3);
    expect(pending(old)).toBeUndefined();
    expect(old.notify).not.toHaveBeenCalled();
    old.state.enabled = true;
    old.state.mode = "tui";
    await old.emit("session_start", { reason: "startup" });
    await poll(2);
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    noReload(old);
  });

  it.each([
    "missing pointer", "malformed pointer", "oversized pointer", "public pointer", "relative path", "noncanonical path",
    "wrong prefix", "linked pointer", "linked release", "missing stamp", "wrong stamp", "incomplete stamp", "old shim", "public shim",
    "hard-linked bundle", "writable bundle", "writable stamp", "writable ancestor", "fifo pointer", "oversized shim",
  ] as const)("requires two valid observations after rejecting: %s", async failure => {
    const box = setup(failure === "writable ancestor");
    const { old, pointer, shim, release, writeShim, bundle, activate } = box;
    await old.emit("session_start", { reason: "startup" });
    activate("b");
    await poll();
    const stamp = box.ready("b");
    switch (failure) {
      case "missing pointer": unlinkSync(pointer); break;
      case "malformed pointer": publishFile(pointer, "{broken"); break;
      case "oversized pointer": publishFile(pointer, JSON.stringify(release("b")) + " ".repeat(16_384)); break;
      case "public pointer": publishFile(pointer, JSON.stringify(release("b")), 0o644); break;
      case "relative path": publishFile(pointer, JSON.stringify("spider-releases/b")); break;
      case "noncanonical path": publishFile(pointer, JSON.stringify(`${release("b")}/.`)); break;
      case "wrong prefix": {
        const outside = release("b", dirname(pointer));
        const file = join(outside, "dist", "extension.js");
        mkdirSync(dirname(file), { recursive: true });
        publishFile(file, banner(updated));
        publishFile(`${file}.ready`, banner(updated));
        publishBoxShim(shim, file);
        publishFile(pointer, JSON.stringify(outside));
        break;
      }
      case "linked pointer":
        renameSync(pointer, `${pointer}.real`);
        symlinkSync(`${pointer}.real`, pointer);
        break;
      case "linked release":
        renameSync(release("b"), `${release("b")}.real`);
        symlinkSync(`${release("b")}.real`, release("b"));
        break;
      case "missing stamp": unlinkSync(stamp); break;
      case "wrong stamp": publishFile(stamp, banner(initial)); break;
      case "incomplete stamp": publishFile(stamp, banner(updated).trimEnd()); break;
      case "old shim": writeShim("a"); break;
      case "public shim": publishBoxShim(shim, bundle("b"), 0o644); break;
      case "hard-linked bundle": linkSync(bundle("b"), `${bundle("b")}.link`); break;
      case "writable bundle": chmodSync(bundle("b"), 0o664); break;
      case "writable stamp": chmodSync(stamp, 0o664); break;
      case "writable ancestor": chmodSync(box.ancestor, 0o775); break;
      case "fifo pointer":
        unlinkSync(pointer);
        execFileSync("mkfifo", [pointer]);
        chmodSync(pointer, 0o600);
        break;
      case "oversized shim": publishFile(shim, readFileSync(shim, "utf8") + "\n" + " ".repeat(65_536)); break;
    }
    await poll(2);
    expect(pending(old)).toBeUndefined();
    expect(old.notify).not.toHaveBeenCalled();
    noReload(old);
    if (failure === "linked release") {
      unlinkSync(release("b"));
      renameSync(`${release("b")}.real`, release("b"));
    }
    if (failure === "hard-linked bundle") unlinkSync(`${bundle("b")}.link`);
    if (failure === "writable bundle") chmodSync(bundle("b"), 0o644);
    if (failure === "writable ancestor") chmodSync(box.ancestor, 0o755);
    publishFile(stamp, banner(updated));
    activate("b");
    await poll();
    expect(pending(old)).toBeUndefined();
    expect(old.notify).not.toHaveBeenCalled();
    await poll();
    expect(pending(old)?.release).toBe(release("b"));
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    noReload(old);
  });

  it("requires two fresh polls when a manual observation sees another target", async () => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await poll();
    box.activate("c");
    await old.commands.get("spider-reload")!.handler("", old.context);
    expect(pending(old)?.release).toBe(box.release("c"));
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    box.activate("b");
    await poll();
    expect(pending(old)).toBeUndefined();
    expect(old.notify).toHaveBeenCalledTimes(1);
    await poll();
    expect(pending(old)?.release).toBe(box.release("b"));
    expect(old.notify.mock.calls).toEqual([[restart, "info"], [restart, "info"]]);
    noReload(old);
  });

  it("spider-reload checks the release again after testing idleness", async () => {
    const box = setup(), { old } = box;
    await old.emit("session_start", { reason: "startup" });
    old.context.isIdle = () => { box.activate("b"); return true; };
    await old.commands.get("spider-reload")!.handler("", old.context);
    expect(pending(old)?.release).toBe(box.release("b"));
    expect(old.notify).toHaveBeenCalledExactlyOnceWith(restart, "info");
    noReload(old);
  });

  it("spider-reload reloads only a verified same release", async () => {
    const box = setup(), { old } = box;
    const command = (args = "") => old.commands.get("spider-reload")!.handler(args, old.context);
    old.state.enabled = false;
    old.state.streaming = true;
    await old.emit("session_start", { reason: "startup" });
    box.activate("b");
    await command("--spider-auto=stale");
    expect(old.notify).not.toHaveBeenCalled();
    await command();
    expect(old.notify).toHaveBeenLastCalledWith(restart, "info");
    expect(pending(old)?.release).toBe(box.release("b"));
    noReload(old);
    box.writePointer("a");
    await command();
    expect(old.notify).toHaveBeenLastCalledWith(unverified, "warning");
    expect(pending(old)).toBeUndefined();
    noReload(old);

    box.install("a", banner(newer));
    box.activate("a");
    old.state.streaming = false;
    await command();
    expect(old.notify).toHaveBeenLastCalledWith(unverified, "warning");
    noReload(old);

    box.install("a", banner(initial));
    old.state.streaming = true;
    await command();
    expect(old.notify).toHaveBeenLastCalledWith("Wait for the session to become idle before reloading.", "info");
    noReload(old);
    old.state.streaming = false;
    old.state.admitted = false;
    await command();
    noReload(old);
    old.state.admitted = true;
    const notices = old.notify.mock.calls.length;
    await command("--spider-auto=stale");
    expect(old.notify).toHaveBeenCalledTimes(notices);
    noReload(old);
    await command();
    expect(old.reload).toHaveBeenCalledOnce();
    expect(old.sent).toEqual([]);
    expect(old.notify).toHaveBeenCalledTimes(notices);
    expect(pending(old)).toBeUndefined();
  });
});

it.each(["addon", "wrapper", "after queue", "changed declaration", "missing proof"] as const)(
  "skips a Mac reload when the addon or wrapper changed: %s", async change => {
    const scratch = join(process.cwd(), ".spider", "scratch");
    mkdirSync(scratch, { recursive: true });
    const directory = realpathSync(mkdtempSync(join(scratch, "native-reload-")));
    let harness: ReturnType<typeof fixtureHarness> | undefined;
    onTestFinished(async () => {
      try { await harness?.emit("session_shutdown"); }
      finally {
        rmSync(directory, { recursive: true, force: true });
        vi.useRealTimers();
        delete (globalThis as Record<symbol, unknown>)[Symbol.for("spider.auto-reload.v1")];
      }
    });
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    vi.useFakeTimers();
    const file = join(directory, "extension.js");
    const mac = macNativeShim(directory, file);
    const old = harness = fixtureHarness(directory, initial, "?build=fixture", () => false, undefined, change === "missing proof" ? preflightNativeReload : mac.preflight);
    await mac.activate({ on() {} } as never, async () => ({ default() {} }));
    await old.emit("session_start", { reason: "startup" });
    publishFile(file, banner(updated));
    publishFile(`${file}.ready`, banner(updated));
    const fileToChange = change === "addon" ? mac.addon : mac.wrapper;
    const unchanged = readFileSync(fileToChange);
    if (change === "after queue") {
      old.state.dispatch = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(old.sent).toHaveLength(1);
      publishFile(fileToChange, Buffer.concat([unchanged, Buffer.from("\n// changed\n")]));
      await old.dispatchQueued();
    } else {
      if (change === "changed declaration") {
        const other = join(directory, "other.js");
        publishFile(other, banner(updated));
        mac.declare(other);
      } else if (change !== "missing proof") publishFile(fileToChange, Buffer.concat([unchanged, Buffer.from("\n// changed\n")]));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(old.notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const notice = ["Spider update ready. Restart required.", "info"];
    expect(old.notify.mock.calls).toEqual([notice]);
    expect(old.reload).not.toHaveBeenCalled();
    expect(old.sent).toHaveLength(change === "after queue" ? 1 : 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(old.notify.mock.calls).toEqual([notice]);
    expect(old.sent).toHaveLength(change === "after queue" ? 1 : 0);
    if (change !== "changed declaration") {
      await old.commands.get("spider-reload")!.handler("", old.context);
      expect(old.reload).not.toHaveBeenCalled();
      expect(old.notify.mock.calls).toEqual([notice, notice]);
      if (change === "missing proof") return;
      publishFile(fileToChange, unchanged);
      old.state.dispatch = true;
      await vi.advanceTimersByTimeAsync(30_000);
      // Refusal did not consume this generation or replace the loaded selection.
      expect(old.reload).toHaveBeenCalledOnce();
    }
    expect(old.errors).toEqual([]);
  },
);
