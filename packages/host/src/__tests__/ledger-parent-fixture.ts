import { GENERATED_TRIGGERS } from "@spider/db-core/roam/generated";
import { installLedgerDb } from "./fixtures/ledger-db";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { expect, onTestFinished, vi } from "vitest";
import { openDb, paths, resolveProjectReadOnlyIn, setGlobalDbPathForTests, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import * as core from "@spider/db-core";
import * as native from "../../../db-core/src/native-paths";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import * as sessions from "../decisions/session";
import * as screens from "../decisions/screens";
import { openDecisionStore } from "../decisions/store";
import * as mount from "../herdr/mount";
import * as history from "../session-run-db";
import * as models from "@spider/models";
import type { Owner, ToolReply } from "@spider/ledger";
import { clearActions, type SpiderArgs, type ActionCtx } from "../dispatch";
import spiderExtension from "../extension";
import * as admission from "../roam/admission";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

vi.mock("../../../subagents/src/spawn-default", () => ({ defaultSpawner: () => { throw Error("Unexpected launch"); } }));

export const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const sessionId = "parent";
export const add = { action: "ledger", op: "add", goal: "Ship", doneWhen: "Verified", next: "Check" } as const;

type Command = { description: string; handler(args: string, ctx: unknown): Promise<void> };
type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
type Host = ReturnType<typeof createHostSessionFixture>;
interface ParentFixture {
  db: Db;
  globalDb: Db;
  opened: Db[];
  owner: Owner;
  gate: admission.Admission;
  ctx: Host["ctx"];
  sent: Host["sent"];
  actionCtx: ActionCtx & { pi: Host["pi"] };
  commands: Map<string, Command>;
  store: ReturnType<typeof openDecisionStore>;
  fetchPullRequest: () => Promise<{ kind: "unavailable" }>;
  herdr: Parameters<typeof mount.mountHerdr>[1];
  tool: Tool;
  execute(args: SpiderArgs, id?: string, signal?: AbortSignal, caller?: unknown): Promise<ToolReply>;
  prepare(args: ToolCall["arguments"], id?: string): SpiderArgs;
  executePrepared(args: ToolCall["arguments"], id?: string, signal?: AbortSignal, caller?: unknown): Promise<ToolReply>;
  text(...keys: string[]): string;
  drain(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  beforeTurn(): Promise<void>;
}

export function fixture(version = 15, child = false, human = false, freshParent = false): ParentFixture {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "registration-")));
  const previous = paths.globalRoot;
  const handles: Db[] = [];
  const pending: (() => void)[] = [];
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await stop?.(); }
    finally {
      clearActions();
      vi.restoreAllMocks();
      if (human) vi.useRealTimers();
      vi.unstubAllEnvs();
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      for (const db of handles.reverse()) if (db.raw.open) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", child ? "1" : "");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  paths.globalRoot = join(root, "global");
  mkdirSync(paths.globalRoot);
  setGlobalDbPathForTests(join(paths.globalRoot, "registry.db"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  function open(file: string) {
    const db = openDb(file);
    handles.push(db);
    return db;
  }
  const globalDb = open(join(root, "catalog.db"));
  installLedgerDb(globalDb, machine, "global");
  vi.spyOn(native, "discoverGit").mockReturnValue({ checkedAt: 0, fingerprint: "" });
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const db = open(project.dbPath);
  if (version === 15) {
    installLedgerDb(db, machine);
  } else {
    db.exec(WORKTREE_SCHEMA);
    addRoamSchema(db, "worktree", machine);
    for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
    db.exec(`PRAGMA user_version=${version}`);
  }
  if (!freshParent) db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const owner = { project: project.projectKey, sessionId } as const;
  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    pi.on("before_agent_start", () => {});
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  const { pi, hooks, ctx, sent } = createHostSessionFixture({ cwd, sessionId, hasUI: human });
  const commands = new Map<string, Command>();
  let overlay: Component | undefined;
  const store = openDecisionStore(db, sessionId);
  const fetchPullRequest = vi.fn(async () => ({ kind: "unavailable" } as const));
  let herdr!: Parameters<typeof mount.mountHerdr>[1];
  const extra = new Map<string, NonNullable<ReturnType<typeof hooks.get>>>();
  if (human) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
      const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
      const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
      overlay = factory(tui, theme, {} as never, value => { overlay = undefined; resolve(value); }) as Component;
    });
    Object.assign(ctx.ui, { custom });
    pi.appendEntry = vi.fn();
    Object.assign(pi, { registerCommand(name: string, def: Command) {
      commands.set(name, def);
    } });
    // Capture just the two decision registrations, not delivery, reminders or other producers.
    function capture<T>(register: () => T) {
      const sizes = new Map(Array.from(hooks, ([name, list]) => [name, list.length] as const));
      const value = register();
      for (const [name, list] of hooks) extra.set(name, [...extra.get(name) ?? [], ...list.slice(sizes.get(name) ?? 0)]);
      return value;
    }
    const register = sessions.registerDecisionSessions, install = screens.registerDecisionScreens;
    vi.spyOn(sessions, "registerDecisionSessions").mockImplementation((...args) => capture(() => register(...args)));
    vi.spyOn(screens, "registerDecisionScreens").mockImplementation((...args) => capture(() => install(...args)));
    vi.spyOn(mount, "mountHerdr").mockImplementation((_, options) => {
      herdr = options;
      return { execution: () => ({ environmentPolicy: env => env }) } as mount.HerdrMount;
    });
    vi.spyOn(history, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));
  }
  const opened: Db[] = [];
  const ledger = {
    open(sessionCwd: string, id: string) {
      if (sessionCwd !== cwd || id !== sessionId) throw Error("Unexpected project");
      const store = open(project.dbPath);
      opened.push(store);
      return { db: store, project, globalDb: open(globalDb.raw.name) };
    },
    schedule(task: () => void) { pending.push(task); },
  };
  if (freshParent) {
    // Run normal startup without a Ledger port. Only redirect the ordinary file openers.
    vi.spyOn(core, "openGlobal").mockImplementation(() => open(globalDb.raw.name));
    const openSessionRunDb = history.openSessionRunDb;
    vi.spyOn(history, "openSessionRunDb").mockImplementation((...args) => {
      if (args[0] !== cwd || args[1] !== sessionId) throw Error("Unexpected project");
      const result = openSessionRunDb(...args);
      handles.push(result.db);
      opened.push(result.db);
      return result;
    });
    vi.spyOn(history, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));
  }
  const ports = { ...hostUnitPorts, ledger: freshParent ? undefined : ledger, decisions: { openStore: () => ({ store, close() {} }), fetchPullRequest } };
  spiderExtension(pi, ports);
  // Only run the admission and Ledger hooks. Do not start unrelated producers.
  async function lifecycle(name: string, reason: string) {
    const handlers = hooks.get(name)!;
    const selected = child ? [handlers[0]] : [handlers[0], handlers[name === "before_agent_start" ? 1 : 2]];
    for (const handler of [...selected, ...extra.get(name) ?? []]) await handler({ type: name, reason }, ctx);
  }
  stop = async () => { stop = undefined; await lifecycle("session_shutdown", "reload"); };
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(t => t.name === "spider")!;
  const execute = (args: SpiderArgs, id = "call", signal?: AbortSignal, caller: unknown = ctx) =>
    tool.execute(id, args, signal, undefined, caller) as Promise<ToolReply>;
  const prepare = (args: ToolCall["arguments"], id = "call") => {
    if (!tool.prepareArguments) throw Error("Registered tool did not prepare arguments");
    const prepared = tool.prepareArguments(args) as ToolCall["arguments"];
    return validateToolArguments(tool as Parameters<typeof validateToolArguments>[0],
      { type: "toolCall", id, name: tool.name, arguments: prepared }) as SpiderArgs;
  };
  const executePrepared = async (args: ToolCall["arguments"], id = "call", signal?: AbortSignal, caller: unknown = ctx) =>
    execute(prepare(args, id), id, signal, caller);
  const drain = () => {
    for (let i = 0; pending.length && i < 10; i++) pending.shift()!();
    expect(pending).toHaveLength(0);
  };
  const text = (...keys: string[]) => {
    for (const key of keys) overlay?.handleInput?.(key);
    return stripTerminalSequences(overlay?.render(120).join("\n") ?? "");
  };
  return { commands, text, store, sent, fetchPullRequest, herdr, db, globalDb, owner, gate, ctx, opened, tool, execute, prepare, executePrepared, drain, start: () => lifecycle("session_start", "startup"), stop,
    beforeTurn: () => lifecycle("before_agent_start", ""),
    actionCtx: { db, globalDb, repoDb: db, project, sessionId, cwd, pi, models } };
}
