import { installLedgerDb } from "./fixtures/ledger-db";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  openDb,
  openDbAt,
  paths,
  registerProject,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
  type Db,
} from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import * as sessions from "../decisions/session";
import { openDecisionStore } from "../decisions/store";
import * as intro from "../intro/index";
import * as runtime from "../ledger/parent";
import * as history from "../session-run-db";
import { commitChange, requestReport } from "@spider/ledger";
import { searchSession } from "../../../context/src/search";
import { clearActions } from "../dispatch";
import spiderExtension from "../extension";
import * as admission from "../roam/admission";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

vi.mock("../../../subagents/src/spawn-default", () => ({ defaultSpawner: () => { throw Error("Unexpected launch"); } }));

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "parent";
const add = { action: "ledger", op: "add", goal: "Ship", doneWhen: "Verified", next: "Check" } as const;

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "pulse-")));
  const previous = paths.globalRoot;
  const handles: Db[] = [];
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await stop?.(); }
    finally {
      clearActions();
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      for (const db of handles.reverse()) if (db.raw.open) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  paths.globalRoot = join(root, "global");
  mkdirSync(paths.globalRoot);
  setGlobalDbPathForTests(join(paths.globalRoot, "registry.db"));
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.stubEnv("PI_REDUCED_MOTION", "1");
  vi.spyOn(childProcess, "execFile").mockImplementation((...args: any[]) => {
    if (args[0] !== "git") throw Error("Unexpected subprocess");
    args.at(-1)(null, "", "");
    return {} as never;
  });
  vi.spyOn(childProcess, "execFileSync").mockImplementation((...args: any[]) => {
    if (args[0] === "git" && args[1]?.[0] === "rev-parse") {
      if (args[1][1] === "--show-toplevel") return cwd as never;
      if (args[1][1] === "--git-common-dir") return join(cwd, ".git") as never;
    }
    throw Error("Unexpected subprocess");
  });
  syncBuiltinESMExports();
  function open(file: string) {
    const db = openDb(file);
    handles.push(db);
    return db;
  }
  const globalDb = open(join(root, "catalog.db"));
  installLedgerDb(globalDb, machine, "global");
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const db = open(project.dbPath);
  installLedgerDb(db, machine);
  handles.push(openDbAt(project.repoDbPath, "repo"));
  registerProject(project);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const owner = { project: project.projectKey, sessionId } as const;
  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    pi.on("before_agent_start", () => {});
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  const { pi, hooks, ctx, sent } = createHostSessionFixture({ cwd, sessionId });
  const requestRender = vi.fn();
  const tui = { terminal: { rows: 40, columns: 160 }, requestRender } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text,
    colors: { customMessageBg: parseColor("#202022") } } as unknown as Theme;
  let header: Component | undefined, overlay: Component | undefined;
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    overlay = factory(tui, theme, {} as never, value => { overlay = undefined; resolve(value); }) as Component;
  });
  Object.assign(ctx.sessionManager, { getHeader: () => undefined });
  Object.assign(ctx, { model: undefined });
  Object.assign(ctx.ui, { custom, setHeader(factory: (tui: TUI, theme: Theme) => Component) { header = factory(tui, theme); } });
  let command!: (args: string, ctx: unknown) => Promise<void>;
  Object.assign(pi, { registerCommand(name: string, def: { handler: typeof command }) {
    if (name === "ledger") command = def.handler;
  } });
  const historyReads = vi.spyOn(history, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));
  const create = vi.spyOn(runtime, "createParentLedger");
  // Run only admission, the Ledger lifetime, the native store and the header.
  const store = openDecisionStore(db, sessionId);
  const needsStamp = vi.spyOn(store, "needsStamp");
  const extra = new Map<string, NonNullable<ReturnType<typeof hooks.get>>>();
  function capture<T>(register: () => T) {
    const sizes = new Map(Array.from(hooks, ([name, list]) => [name, list.length] as const));
    const result = register();
    for (const [name, list] of hooks) extra.set(name, [...extra.get(name) ?? [], ...list.slice(sizes.get(name) ?? 0)]);
    return result;
  }
  const register = intro.registerIntro, decisions = sessions.registerDecisionSessions;
  vi.spyOn(intro, "registerIntro").mockImplementation((...args) => capture(() => register(...args)));
  vi.spyOn(sessions, "registerDecisionSessions").mockImplementation((...args) => capture(() => decisions(...args)));
  spiderExtension(pi, { ...hostUnitPorts, decisions: { openStore: () => ({ store, close() {} }) }, ledger: {
    open: () => ({ db: open(project.dbPath), project }),
    schedule() {},
  } });
  async function lifecycle(name: string, reason: string) {
    const handlers = hooks.get(name)!;
    for (const handler of [handlers[0], handlers[name === "before_agent_start" ? 1 : 2], ...extra.get(name) ?? []]) {
      await handler({ type: name, reason }, ctx);
    }
  }
  stop = async () => { stop = undefined; await lifecycle("session_shutdown", "new"); };
  const text = (component?: Component) => stripTerminalSequences(component?.render(160).join("\n") ?? "");
  return { db, globalDb, gate, owner, sent, historyReads, requestRender, needsStamp, ctx, ledger: create.mock.results[0].value as runtime.ParentLedger,
    render: () => text(header), panel: () => text(overlay), show: () => command("", ctx), close: () => overlay?.handleInput?.("\x1b"),
    start: async () => { await lifecycle("session_start", "new"); await nextTurn(); }, stop };
}

it("keeps the start reason visible in session search after refresh and move resume", async () => {
  const f = fixture();
  await f.start();
  const snippets = (query: string) => searchSession(f.db, sessionId, { query, kinds: ["session"], localMachineId: machine })
    .map(hit => hit.snippet);
  await f.ledger.resume("resume");
  expect(snippets("resume")).toEqual(["resume"]);
  await f.ledger.refresh();
  expect(snippets("resume")).toEqual(["resume"]);
  await f.ledger.resume("fork");
  await f.ledger.pause();
  await f.ledger.resume();
  expect(snippets("fork")).toEqual(["fork"]);
});

it("shares one clock with the Ledger overlay and ignores unrelated commits in the header", async () => {
  const f = fixture();
  await f.start();
  expect(f.render()).toMatch(/Ledger\s+0 active/);
  const timers = vi.getTimerCount();
  const opened = f.show();
  expect(vi.getTimerCount()).toBe(timers);
  commitChange(f.db, f.owner, { ...add, operationId: "external" });
  vi.advanceTimersByTime(1000);
  await nextTurn();
  expect(f.panel()).toContain("Ship");
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  const second = 59 - new Date().getSeconds();
  vi.advanceTimersByTime(second * 1000);
  f.requestRender.mockClear();
  vi.advanceTimersByTime(1000);
  expect(f.requestRender).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(30_000);
  expect(f.requestRender).toHaveBeenCalledTimes(1);
  f.close();
  await opened;
  expect(f.needsStamp).not.toHaveBeenCalled();
  f.needsStamp.mockClear();
  f.historyReads.mockClear();
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(machine);
  commitChange(f.db, { ...f.owner, sessionId: "other" }, { ...add, operationId: "foreign" });
  vi.advanceTimersByTime(2000);
  await nextTurn();
  expect(f.historyReads).not.toHaveBeenCalled();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  expect(f.render()).toContain("report stale");
  const clear = () => f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(f.owner.project, sessionId);
  const tick = async () => {
    vi.advanceTimersByTime(1000);
    await nextTurn();
    const text = f.render();
    expect(text).toMatch(/Ledger\s+1 active/);
    expect(text).toMatch(/Attention\s+0 due/);
    return text;
  };
  clear();
  expect(await tick()).toContain("report stale");
  f.db.prepare(`INSERT INTO ledger_publications
    (publication_id,project,session_id,version,group_id,covered_revision,published_at,headline,unresolved,paused_count)
    VALUES ('own-1',?,?,1,'own-1',1,'2026-01-01T00:00:00Z','Published',0,0)`).run(f.owner.project, sessionId);
  expect(await tick()).not.toContain("report stale");
  requestReport(f.db, f.owner, { eventId: "refresh-covered-report", ready: false });
  expect(await tick()).toContain("report stale");
  clear();
  expect(await tick()).not.toContain("report stale");
  expect(f.needsStamp).not.toHaveBeenCalled();
  expect(f.sent).toEqual([]);
  await f.stop();
  expect(f.render()).toMatch(/Ledger\s+—/);
  expect(vi.getTimerCount()).toBe(0);
});

it("hides counts synchronously before drain and restores them on rebind without a tick", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, { ...add, operationId: "existing" });
  await f.start();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  const original = f.ledger.current()!.db;
  const refresh = f.ledger.refresh();
  expect(original.raw.open).toBe(true);
  expect(f.render()).toMatch(/Ledger\s+—/);
  await refresh;
  expect(original.raw.open).toBe(false);
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  await f.ledger.pause();
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+—/);
  await f.ledger.resume();
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
});

it("does not revive revoked counts until the admitted session regains a grant", async () => {
  const f = fixture();
  await f.start();
  expect(f.render()).toMatch(/Ledger\s+0 active/);
  f.gate.kind = "blocked";
  vi.advanceTimersByTime(1000);
  expect(f.render()).toMatch(/Ledger\s+—/);
  f.gate.kind = "ordinary";
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+—/);
  await f.ledger.recover();
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+0 active/);
  f.ctx.cwd = "elsewhere";
  vi.advanceTimersByTime(1000);
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("keeps the other view live if a repaint fails during reconciliation", async () => {
  const f = fixture();
  await f.start();
  const opened = f.show();
  commitChange(f.db, f.owner, { ...add, operationId: "external" });
  f.requestRender.mockImplementationOnce(() => { throw Error("Header detached"); });
  vi.advanceTimersByTime(1000);
  expect(f.panel()).toContain("Ship");
  f.close();
  await opened;
  vi.advanceTimersByTime(1000);
  await nextTurn();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
});
