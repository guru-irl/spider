import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, Theme, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { parseColor, stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  installLedgerSchema,
  openDb,
  paths,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerReviewSchema,
  installLedgerPublicationSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { commitChange, type Owner } from "@spider/ledger";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { coerce, getField, TabbedReader, type IntroTheme } from "@spider/ui";
import { configValues } from "../control.js";
import { testScratchPath } from "./testutil.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

import { readIntroStats, registerIntro } from "../intro/index.js";
import { resourcesDocument } from "../intro/resources.js";
import { countVisitCompactions, readIntroLedger } from "../intro/stats.js";
import * as introStats from "../intro/stats.js";
import { readVisitUsage } from "../intro/visit-usage.js";
import { billedAssistant, billingTime, windowedHistory } from "./fixtures/windowed-session.js";
const theme: IntroTheme = {
  fg: (_role, text) => text, bold: text => text, style: text => text,
  colors: { customMessageBg: parseColor("#202022") },
};
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temporaryCwd() {
  const cwd = mkdtempSync(testScratchPath("intro-"));
  dirs.push(cwd);
  return cwd;
}
function addTurn(session: SessionManager, content: string) {
  return session.appendMessage({ role: "user", content, timestamp: Date.now() });
}

it("counts the current branch and only this session's runs", () => {
  const cwd = temporaryCwd(), session = SessionManager.inMemory(cwd);
  const first = addTurn(session, "First question");
  session.appendCompaction("First summary", first, 20);
  const fork = addTurn(session, "Follow-up");
  const discarded = addTurn(session, "Discarded question");
  session.appendCompaction("Discarded summary", discarded, 10);
  session.branch(fork);
  addTurn(session, "Current question");
  const now = Date.parse(session.getHeader()!.timestamp) + 6_120_000;
  const db = openDb(join(cwd, "fixture.db"));
  try {
    db.exec(WORKTREE_SCHEMA);
    const id = session.getSessionId(), other = "another-session";
    const run = db.prepare("INSERT INTO runs (id, session_id, agent, status) VALUES (?, ?, 'worker', ?)");
    ["running", "queued", "paused", "done", "failed"].forEach((status, i) => run.run(`our-${i}`, id, status));
    run.run("other", other, "running");
    expect(readIntroStats(session, now, db)).toEqual({ compactions: 1, turns: 3, ageMs: 6_120_000,
      runs: { total: 5, active: 3 }, ledger: undefined });
  } finally { db.close(); }
});

it("shows zero for a fresh session and unknown DB counts for a resumed session without history", () => {
  const session = SessionManager.inMemory(temporaryCwd());
  const now = Date.parse(session.getHeader()!.timestamp);
  expect(readIntroStats(session, now)).toEqual({ compactions: 0, turns: 0, ageMs: 0,
    runs: { total: 0, active: 0 }, ledger: undefined });
  addTurn(session, "Previously started");
  expect(readIntroStats(session, now)).toMatchObject({ turns: 1, runs: undefined, ledger: undefined });
});

function visitHistory() {
  const session = SessionManager.inMemory(temporaryCwd());
  const first = addTurn(session, "Before this visit");
  const oldCompaction = session.appendCompaction("Earlier summary", first, 20);
  const older = billedAssistant("older", oldCompaction, 100_000).message;
  session.appendMessage(older);
  const oldTime = "2026-10-03T12:00:00.000Z";
  const previousRows = session.getEntries();
  for (const row of previousRows) row.timestamp = oldTime;
  const sibling = billedAssistant("sibling", null, 10_000, "virtual-selection", "claude-opus-5-5").message;
  session.appendMessage(sibling);
  const abandoned = addTurn(session, "Abandoned line");
  session.appendCompaction("Summary made on the abandoned path", abandoned, 10);
  session.branch(oldCompaction);
  addTurn(session, "Current line");
  const current = billedAssistant("current", null, 20_000, "unpriced").message;
  session.appendMessage(current);
  for (const row of session.getEntries().slice(previousRows.length)) row.timestamp = billingTime;
  return session;
}

it.each(["stock", "windowed"] as const)("reads intro and visit stats at their original history scopes (%s)", mode => {
  const session = visitHistory();
  const history = windowedHistory(session.getEntries.bind(session), session.getLeafId.bind(session));
  const getBranch = vi.spyOn(session, "getBranch");
  const getEntries = vi.spyOn(session, "getEntries");
  const iterateHistory = vi.fn(history.iterateHistory);
  if (mode === "windowed") Object.assign(session, history, { iterateHistory });
  const now = Date.parse(session.getHeader()!.timestamp) + 5000;
  const since = Date.parse(billingTime);
  expect(readIntroStats(session, now)).toEqual({ compactions: 1, turns: 2, ageMs: 5000, runs: undefined, ledger: undefined });
  expect(countVisitCompactions(session, since)).toBe(1);
  expect(readVisitUsage(session, since)).toMatchObject({ calls: 2, credits: 4, unpricedCalls: 1, input: 30_000, output: 0 });
  expect(getBranch).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
  expect(getEntries).toHaveBeenCalledTimes(mode === "stock" ? 2 : 0);
  expect(iterateHistory).not.toHaveBeenCalled();
});

it("does not infer an empty branch when the windowed metadata snapshot is unreadable", () => {
  const session = visitHistory();
  const history = windowedHistory(session.getEntries.bind(session), session.getLeafId.bind(session));
  const getBranch = vi.spyOn(session, "getBranch");
  const getEntries = vi.spyOn(session, "getEntries");
  Object.assign(session, history, { iterateHistoryMetadata: () => ({
    *[Symbol.iterator]() { throw Error("history snapshot is stale"); },
  }) });
  expect(() => readIntroStats(session, Date.parse(billingTime))).toThrow("Session history is unavailable");
  expect(() => countVisitCompactions(session, Date.parse(billingTime))).toThrow("Session history is unavailable");
  expect(readVisitUsage(session, Date.parse(billingTime))).toBeUndefined();
  expect(getBranch).not.toHaveBeenCalled();
  expect(getEntries).not.toHaveBeenCalled();
});

it.each(["stock", "windowed"] as const)("counts a visit with an assistant usage row missing cost (%s)", mode => {
  const session = visitHistory();
  const rawRows = session.getEntries.bind(session);
  const last = rawRows().at(-1);
  if (last?.type !== "message" || last.message.role !== "assistant") throw Error("Expected an assistant row");
  Reflect.deleteProperty(last.message.usage, "cost");
  const history = windowedHistory(rawRows, session.getLeafId.bind(session));
  if (mode === "windowed") Object.assign(session, history);
  expect(readVisitUsage(session, Date.parse(billingTime))).toMatchObject({
    calls: 2, credits: 4, unpricedCalls: 1, input: 30_000, output: 0,
  });
});

it.each(["stock", "windowed"] as const)("does not report a partial visit with an assistant missing billing facts (%s)", mode => {
  const session = visitHistory();
  const rawRows = session.getEntries.bind(session);
  const last = rawRows().at(-1);
  if (last?.type !== "message" || last.message.role !== "assistant") throw Error("Expected an assistant row");
  // Old or hand-edited Pi rows may lack usage. rv34 omits them from billing
  // facts but still indexes their role in metadata.
  Reflect.deleteProperty(last.message, "usage");
  const history = windowedHistory(rawRows, session.getLeafId.bind(session));
  const getEntries = vi.spyOn(session, "getEntries");
  if (mode === "windowed") Object.assign(session, history);
  expect(readVisitUsage(session, Date.parse(billingTime))).toBeUndefined();
  expect(getEntries).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
function introProject() {
  const cwd = temporaryCwd();
  execFileSync("git", ["init", "-q", cwd]);
  return cwd;
}
function fixture(options: { cwd?: string; session?: SessionManager; mode?: ExtensionContext["mode"]; admitted?: boolean;
  ledgerGrant?: () => { db: Db; owner: Owner } | undefined; subscribeLedger?: (refresh: () => void) => () => void } = {}) {
  const cwd = options.cwd ?? introProject();
  const session = options.session ?? SessionManager.inMemory(cwd);
  const handlers = new Map<string, Handler>(), printed: string[] = [];
  const commands = new Map<string, Handler>(), shortcuts = new Map<string, (ctx: ExtensionContext) => unknown>();
  const tui = { terminal: { columns: 120, rows: 24, reducedMotion: true }, requestRender() {} };
  const source = (path: string) => ({ path, source: "local", scope: "project", origin: "top-level", baseDir: cwd });
  let overlay: { reader: TabbedReader; options: unknown } | undefined;
  let prompt = "Fixture prompt";
  let contributedSkills = false, contributedPrompts = false;
  let component: ReturnType<NonNullable<Parameters<ExtensionUIContext["setHeader"]>[0]>> | undefined;
  const pi = {
    on: (name: string, handler: Handler) => { handlers.set(name, handler); },
    getCommands: () => [
      { name: "resources", source: "extension", sourceInfo: source(join(cwd, "ext.ts")) },
      { name: "other-command", source: "extension", sourceInfo: source(join(cwd, "ext.ts")) },
      { name: "skill:example", source: "skill", sourceInfo: source(join(cwd, "skills/example/SKILL.md")) },
      { name: "template", source: "prompt", sourceInfo: source(join(cwd, "prompts/template.md")) },
      ...(contributedSkills ? [{ name: "skill:contributed", source: "skill", sourceInfo: source(join(cwd, "skills/contributed/SKILL.md")) }] : []),
      ...(contributedPrompts ? [{ name: "contributed", source: "prompt", sourceInfo: source(join(cwd, "prompts/contributed.md")) }] : []),
    ],
    getAllTools: () => [
      { sourceInfo: source(join(cwd, "tools-only.ts")) }, { sourceInfo: source("builtin:read") },
    ],
    registerCommand: (name: string, value: { handler: Handler }) => commands.set(name, value.handler),
    registerShortcut: (key: string, value: { handler: (ctx: ExtensionContext) => unknown }) => shortcuts.set(key, value.handler),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: options.mode ?? "tui", cwd, hasUI: options.mode !== "print" && options.mode !== "json", sessionManager: session,
    thinkingLevel: "high", getSystemPrompt: () => prompt,
    ui: {
      setHeader: (factory: (tui: unknown, theme: IntroTheme) => NonNullable<typeof component>) => { component = factory(tui, theme); },
      custom: (factory: (tui: unknown, theme: IntroTheme, keys: unknown, done: () => void) => TabbedReader, options: unknown) =>
        new Promise<void>(resolve => { overlay = { reader: factory(tui, theme, {}, () => { overlay?.reader.dispose(); overlay = undefined; resolve(); }), options }; }),
    },
  } as unknown as ExtensionContext;
  const terminal = { restored: false, width: () => 120, isRestored: () => terminal.restored, write: (text: string) => printed.push(text) };
  registerIntro(pi, { admitted: () => options.admitted ?? true, piVersion: "1.5.2", terminal,
    ledgerGrant: options.ledgerGrant, subscribeLedger: options.subscribeLedger });
  const emitAs = (type: string, details: object, context: ExtensionContext) => handlers.get(type)?.({ type, ...details }, context);
  const emit = (type: string, details: object) => emitAs(type, details, ctx);
  const start = (reason = "startup") => emit("session_start", { reason });
  const shutdown = (reason = "quit") => emit("session_shutdown", { reason });
  async function change(toolName: string, toolCallId: string, path: string, content: string, isError = false) {
    const input = { path, content };
    await emit("tool_call", { toolName, toolCallId, input });
    if (!isError) writeFileSync(join(cwd, path), content);
    await emit("tool_result", { toolName, toolCallId, input, isError });
  }
  return { cwd, session, ctx, terminal, printed, commands, shortcuts, emit, emitAs,
    get header() { return component; }, get overlay() { return overlay; }, start, shutdown, change,
    setPrompt(value: string) { prompt = value; },
    discoverSkill() { contributedSkills = true; prompt += "\nPlugin skill details."; },
    discoverTemplate() { contributedPrompts = true; },
    runResources: () => commands.get("resources")?.("", ctx),
    pressResources: () => shortcuts.get("alt+o")?.(ctx),
  };
}

function ledgerFixture(withReviewSchema = true, subscribeLedger?: (refresh: () => void) => () => void, withPublicationSchema = true) {
  const cwd = temporaryCwd(), session = SessionManager.inMemory(cwd);
  mkdirSync(join(cwd, ".git"));
  const exec = vi.spyOn(childProcess, "execFile").mockImplementation((...args: any[]) => {
    args.at(-1)(null, "", "");
    return {} as never;
  });
  const execSync = vi.spyOn(childProcess, "execFileSync").mockImplementation((...args: any[]) => {
    if (args[0] === "git" && args[1]?.[0] === "rev-parse") {
      if (args[1][1] === "--show-toplevel") return cwd as never;
      if (args[1][1] === "--git-common-dir") return join(cwd, ".git") as never;
    }
    throw new Error("Unexpected subprocess in Ledger fixture");
  });
  syncBuiltinESMExports();
  onTestFinished(() => { exec.mockRestore(); execSync.mockRestore(); syncBuiltinESMExports(); });
  const projectRoot = vi.spyOn(paths, "projectRoot").mockReturnValue(join(cwd, "project-state"));
  onTestFinished(() => projectRoot.mockRestore());
  const db = openDb(join(cwd, "ledger.db"));
  onTestFinished(() => { if (db.raw.open) db.close(); });
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  const owner: Owner = { project: "example", sessionId: session.getSessionId() };
  const other: Owner = { ...owner, sessionId: "another-session" };
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  const insert = db.prepare("INSERT INTO sessions(id,parent_session_id,started_at,origin_machine) VALUES (?,NULL,1,'local')");
  insert.run(owner.sessionId); insert.run(other.sessionId);
  installLedgerSchema(db);
  if (withReviewSchema) installLedgerReviewSchema(db);
  if (withPublicationSchema) installLedgerPublicationSchema(db);
  let grant: { db: Db; owner: Owner } | undefined = { db, owner };
  const ledgerGrant = vi.fn(() => grant);
  const f = fixture({ cwd, session, ledgerGrant, subscribeLedger });
  onTestFinished(async () => { await f.shutdown("new"); f.header?.dispose?.(); });
  const add = (who: Owner, goal: string) => commitChange(db, who, {
    op: "add", operationId: `add-${goal}`, goal, doneWhen: "Verified", next: "Check",
  });
  const render = () => stripTerminalSequences(f.header!.render(160).join("\n"));
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  return { ...f, db, owner, other, add, render, settle, ledgerGrant,
    grant(value: typeof grant) { grant = value; } };
}

function ledgerEvents() {
  const active = new Set<() => void>(), captured: Array<() => void> = [];
  return {
    active, captured,
    subscribe(refresh: () => void) {
      active.add(refresh); captured.push(refresh);
      return () => { active.delete(refresh); };
    },
    emit() { for (const refresh of active) refresh(); },
  };
}

it("refreshes the visible Ledger after external changes without a turn or deadline", async () => {
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  f.add(f.owner, "first");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.add(f.owner, "external change");
  const reads = f.ledgerGrant.mock.calls.length;
  events.emit(); events.emit(); events.emit();
  await f.settle();
  expect(f.render()).toMatch(/Ledger\s+2 active/);
  expect(f.ledgerGrant.mock.calls.length - reads).toBe(1);
  expect(JSON.stringify(f.session.getEntries())).not.toContain("external change");
});

it("clears visible counts on a permission or session loss signaled by the source", async () => {
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  f.add(f.owner, "one");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.db.prepare("UPDATE sessions SET parent_session_id=? WHERE id=?").run(f.other.sessionId, f.owner.sessionId);
  events.emit();
  expect(f.render()).toMatch(/Ledger\s+—/);
  await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  f.db.prepare("UPDATE sessions SET parent_session_id=NULL WHERE id=?").run(f.owner.sessionId);
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.grant(undefined);
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  f.grant({ db: f.db, owner: f.owner });
  events.emit(); await f.settle();
  const id = vi.spyOn(f.session, "getSessionId").mockReturnValue(f.other.sessionId);
  onTestFinished(() => id.mockRestore());
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("keeps counts unavailable after a different session context is observed", async () => {
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  f.add(f.owner, "one");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  const otherSession = SessionManager.inMemory(f.cwd);
  f.emitAs("turn_end", {}, { ...f.ctx, sessionManager: otherSession });
  expect(f.render()).toMatch(/Ledger\s+—/);
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
});

it("does not publish a grant invalidated during its own resolution", async () => {
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  f.add(f.owner, "one");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.ledgerGrant.mockImplementationOnce(() => {
    const stale = { db: f.db, owner: f.owner };
    f.grant(undefined);
    events.emit();
    return stale;
  });
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("does not leave a due timer when shutdown occurs during grant resolution", async () => {
  const start = Date.parse("2026-01-01T12:00:00.000Z");
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  const item = f.add(f.owner, "timed");
  commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
    operationId: "pause-timed", reason: "Waiting", resumeWhen: new Date(start + 1_000).toISOString() });
  await f.start(); await f.settle();
  expect(vi.getTimerCount()).toBe(1);
  f.ledgerGrant.mockImplementationOnce(() => {
    void f.shutdown("new");
    return { db: f.db, owner: f.owner };
  });
  events.emit(); await f.settle();
  expect(events.active.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("replaces the due timer when an external change adds an earlier pause", async () => {
  const start = Date.parse("2026-01-01T12:00:00.000Z");
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  const pause = (name: string, offset: number) => {
    const item = f.add(f.owner, name);
    commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
      operationId: `pause-${name}`, reason: "Waiting", resumeWhen: new Date(start + offset).toISOString() });
  };
  pause("later", 1_000);
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Attention\s+0 due/);
  expect(vi.getTimerCount()).toBe(1);
  pause("earlier", 500);
  events.emit(); await f.settle();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(500); await f.settle();
  expect(f.render()).toMatch(/Attention\s+1 due/);
  vi.advanceTimersByTime(500); await f.settle();
  expect(f.render()).toMatch(/Attention\s+2 due/);
  expect(vi.getTimerCount()).toBe(0);
});

it("handles notifications during subscribe and unsubscribe without reviving a retired mount", async () => {
  const events = ledgerEvents();
  const subscribe = (refresh: () => void) => {
    const unsubscribe = events.subscribe(refresh);
    refresh();
    return () => { refresh(); unsubscribe(); };
  };
  const f = ledgerFixture(true, subscribe);
  f.add(f.owner, "one");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  expect(f.ledgerGrant).toHaveBeenCalledTimes(1);
  const reads = f.ledgerGrant.mock.calls.length;
  await f.shutdown("new"); await f.settle();
  expect(events.active.size).toBe(0);
  expect(f.ledgerGrant).toHaveBeenCalledTimes(reads);
});

it("releases a subscription if shutdown happens before subscribe returns", async () => {
  const events = ledgerEvents();
  let shutdown = () => {};
  const subscribe = (refresh: () => void) => {
    const unsubscribe = events.subscribe(refresh);
    shutdown();
    return unsubscribe;
  };
  const f = ledgerFixture(true, subscribe);
  shutdown = () => { void f.shutdown("new"); };
  await f.start(); await f.settle();
  expect(events.active.size).toBe(0);
  expect(f.ledgerGrant).not.toHaveBeenCalled();
});

it("unsubscribes on session switch and shutdown and ignores late callbacks", async () => {
  const events = ledgerEvents(), f = ledgerFixture(true, events.subscribe);
  f.add(f.owner, "old owner");
  f.add(f.other, "new owner");
  await f.start(); await f.settle();
  expect(events.active.size).toBe(1);
  const oldCallback = events.captured[0]!;
  events.emit(); // A pending refresh belongs to the old mount.
  const id = vi.spyOn(f.session, "getSessionId").mockReturnValue(f.other.sessionId);
  onTestFinished(() => id.mockRestore());
  f.grant({ db: f.db, owner: f.other });
  await f.start("resume"); await f.settle();
  expect(events.active.size).toBe(1);
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.add(f.other, "second new owner item");
  const reads = f.ledgerGrant.mock.calls.length;
  oldCallback(); await f.settle();
  expect(f.ledgerGrant).toHaveBeenCalledTimes(reads);
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  events.emit(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+2 active/);
  const currentCallback = events.captured[1]!;
  await f.shutdown("new");
  expect(events.active.size).toBe(0);
  const afterShutdown = f.ledgerGrant.mock.calls.length;
  currentCallback(); await f.settle();
  expect(f.ledgerGrant).toHaveBeenCalledTimes(afterShutdown);
});

it("shows owner-scoped Ledger totals beyond the first page without disclosing work text", async () => {
  const f = ledgerFixture();
  const active = Array.from({ length: 7 }, (_, i) => f.add(f.owner, `private goal ${i}`));
  commitChange(f.db, f.owner, { op: "record", id: active[0]!.id, expectedRevision: 1,
    operationId: "ongoing", checkpoint: "Started" });
  commitChange(f.db, f.owner, { op: "record", id: active[1]!.id, expectedRevision: 1,
    operationId: "start-blocked", checkpoint: "Started" });
  commitChange(f.db, f.owner, { op: "block", id: active[1]!.id, expectedRevision: 2,
    operationId: "blocked", reason: "Waiting", waitingFor: "Approval", next: "Follow up" });
  const paused = ["2000-01-01", "2999-01-01", "after approval"];
  for (const [i, when] of paused.entries()) {
    const item = f.add(f.owner, `paused ${i}`);
    commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
      operationId: `pause-${i}`, reason: "Waiting", resumeWhen: when });
  }
  const ended = f.add(f.owner, "ended");
  commitChange(f.db, f.owner, { op: "abandon", id: ended.id, expectedRevision: 1,
    operationId: "abandon", reason: "Replaced" });
  const delivered = f.add(f.owner, "delivered");
  commitChange(f.db, f.owner, { op: "record", id: delivered.id, expectedRevision: 1,
    operationId: "start-delivery", checkpoint: "Done" });
  commitChange(f.db, f.owner, { op: "deliver", id: delivered.id, expectedRevision: 2,
    operationId: "deliver", outcome: "Verified", verification: { kind: "check", label: "Test", destination: "check" } });
  f.add(f.other, "another owner's private goal");
  await f.start(); await f.settle();
  const text = f.render();
  expect(text).toMatch(/Ledger\s+7 active · 3 paused · 2 ended/);
  expect(text).toMatch(/Attention\s+1 due · report stale/);
  expect(text).not.toMatch(/private goal|after approval|archive/u);
  expect(JSON.stringify(f.session.getEntries())).not.toMatch(/private goal|1 due|report stale/u);
  f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(f.owner.project, f.owner.sessionId);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Attention\s+1 due · report stale/);
});

it("clears stale attention only when this owner's latest report covers its work", async () => {
  const f = ledgerFixture();
  const work = f.add(f.owner, "One");
  f.add(f.other, "Foreign one");
  await f.start(); await f.settle();
  f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(f.owner.project, f.owner.sessionId);
  const refresh = async () => { f.emit("turn_end", {}); await f.settle(); return f.render(); };
  expect(await refresh()).toContain("report stale");
  const publish = f.db.prepare(`INSERT INTO ledger_publications
    (publication_id,project,session_id,version,group_id,covered_revision,published_at,headline,unresolved,paused_count)
    VALUES (?,?,?,?,?,?,'2026-01-01T00:00:00Z','Published',0,0)`);
  publish.run("foreign-1", f.other.project, f.other.sessionId, 1, "foreign-1", 1);
  f.add(f.other, "Foreign two");
  publish.run("foreign-2", f.other.project, f.other.sessionId, 2, "foreign-2", 2);
  expect(await refresh()).toContain("report stale");
  publish.run("own-1", f.owner.project, f.owner.sessionId, 1, "own-1", 1);
  const firstCovered = await refresh();
  expect(firstCovered).toMatch(/Ledger\s+1 active/);
  expect(firstCovered).toMatch(/Attention\s+0 due/);
  expect(firstCovered).not.toContain("report stale");
  commitChange(f.db, f.owner, { op: "update", operationId: "revise", id: work.id, expectedRevision: 1, next: "Ship", reason: "Ready" });
  expect(f.db.prepare("SELECT count(*) FROM ledger_pending WHERE project=? AND session_id=?")
    .pluck().get(f.owner.project, f.owner.sessionId)).toBe(0);
  expect(await refresh()).toContain("report stale");
  publish.run("own-2", f.owner.project, f.owner.sessionId, 2, "own-2", 2);
  const latestCovered = await refresh();
  expect(latestCovered).toMatch(/Ledger\s+1 active/);
  expect(latestCovered).toMatch(/Attention\s+0 due/);
  expect(latestCovered).not.toContain("report stale");
});

it("refreshes due attention at the pause deadline and rechecks authorization", async () => {
  const start = Date.parse("2026-01-01T12:00:00.000Z");
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = ledgerFixture();
  for (const [i, offset] of [1_000, 2_000].entries()) {
    const item = f.add(f.owner, `timed ${i}`);
    commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
      operationId: `timed-pause-${i}`, reason: "Waiting", resumeWhen: new Date(start + offset).toISOString() });
  }
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Attention\s+0 due/);
  vi.advanceTimersByTime(1_000); await f.settle();
  expect(f.render()).toMatch(/Attention\s+1 due/);
  f.grant(undefined);
  vi.advanceTimersByTime(1_000); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("cancels the pending due refresh when the header is retired", async () => {
  const start = Date.parse("2026-01-01T12:00:00.000Z");
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = ledgerFixture();
  const item = f.add(f.owner, "timed pause");
  commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
    operationId: "pending-pause", reason: "Waiting", resumeWhen: new Date(start + 1_000).toISOString() });
  await f.start(); await f.settle();
  expect(vi.getTimerCount()).toBe(1);
  await f.shutdown("new");
  expect(vi.getTimerCount()).toBe(0);
});

it("marks a dated pause due at its exact instant without resuming it", () => {
  const f = ledgerFixture();
  const item = f.add(f.owner, "timed pause");
  const when = "2026-01-01T12:00:00.500Z";
  commitChange(f.db, f.owner, { op: "pause", id: item.id, expectedRevision: 1,
    operationId: "pause-timed", reason: "Waiting", resumeWhen: when });
  const now = Date.parse(when), grant = { db: f.db, owner: f.owner };
  expect(readIntroLedger(grant, f.owner.sessionId, now - 1)).toMatchObject({ counts: { active: 0, paused: 1, due: 0 }, nextDue: now });
  expect(readIntroLedger(grant, f.owner.sessionId, now)).toMatchObject({ counts: { active: 0, paused: 1, due: 1 }, nextDue: null });
  expect(f.db.prepare("SELECT state FROM ledger_work WHERE id=?").get(item.id)).toEqual({ state: "paused" });
});

it("shows authorized empty counts, then clears them when the grant is denied or mismatched", async () => {
  const f = ledgerFixture();
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+0 active · 0 paused · 0 ended/);
  expect(f.render()).toMatch(/Attention\s+0 due/);
  f.grant(undefined);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  expect(f.render()).not.toMatch(/Ledger\s+0 active/);
  f.grant({ db: f.db, owner: f.other });
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  f.add(f.owner, "owned work");
  f.grant({ db: f.db, owner: { ...f.owner, project: "wrong-project" } });
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("clears old Ledger counts if the displayed session changes before or after a deferred read", async () => {
  const f = ledgerFixture();
  f.add(f.owner, "one");
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  f.emit("turn_end", {});
  const sessionId = vi.spyOn(f.session, "getSessionId").mockReturnValue(f.other.sessionId);
  onTestFinished(() => sessionId.mockRestore());
  await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  sessionId.mockRestore();
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+1 active/);
  const changedSession = vi.spyOn(f.session, "getSessionId").mockReturnValue(f.other.sessionId);
  onTestFinished(() => changedSession.mockRestore());
  f.emit("turn_end", {});
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("treats a missing publication schema as unavailable until the store is complete", async () => {
  const f = ledgerFixture(true, undefined, false);
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  installLedgerPublicationSchema(f.db);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+0 active/);
});

it("treats a missing Ledger review schema or a child owner as unavailable", async () => {
  const f = ledgerFixture(false);
  await f.start(); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
  installLedgerReviewSchema(f.db);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+0 active/);
  f.db.prepare("UPDATE sessions SET parent_session_id=? WHERE id=?").run(f.other.sessionId, f.owner.sessionId);
  f.emit("turn_end", {}); await f.settle();
  expect(f.render()).toMatch(/Ledger\s+—/);
});

it("shows unavailable history in the intro without repeated errors or prices", async () => {
  const exec = vi.spyOn(childProcess, "execFile").mockImplementation((...args: any[]) => {
    args.at(-1)(null, "", "");
    return {} as never;
  });
  syncBuiltinESMExports();
  onTestFinished(() => { exec.mockRestore(); syncBuiltinESMExports(); });
  const cwd = temporaryCwd(), session = SessionManager.inMemory(cwd);
  const projectRoot = vi.spyOn(paths, "projectRoot").mockReturnValue(join(cwd, "project-state"));
  onTestFinished(() => { projectRoot.mockRestore(); });
  const getBranch = vi.spyOn(session, "getBranch");
  const readStats = vi.spyOn(introStats, "readIntroStats");
  onTestFinished(() => { readStats.mockRestore(); });
  Object.assign(session, { getEntryOrdinal: () => undefined });
  const f = fixture({ cwd, session });
  let stopped = false;
  onTestFinished(async () => { try { if (!stopped) await f.shutdown("reload"); } finally { f.header?.dispose?.(); } });
  expect(() => f.start()).not.toThrow();
  expect(f.header).toBeDefined();
  for (const event of ["turn_end", "session_compact", "session_tree", "model_select", "thinking_level_select"]) {
    expect(() => f.emit(event, {})).not.toThrow();
  }
  expect(stripTerminalSequences(f.header!.render(140).join("\n")).toLowerCase()).toContain("history unavailable");
  expect(readStats).not.toHaveBeenCalled();
  f.terminal.restored = true;
  await expect(f.shutdown()).resolves.toBeUndefined();
  stopped = true;
  expect(stripTerminalSequences(f.printed.join("\n")).toLowerCase()).toContain("history unavailable");
  expect(f.printed.join("\n")).not.toContain("AIC");
  expect(getBranch).not.toHaveBeenCalled();
});

function addAssistant(session: SessionManager, model: string, input: number, output: number) {
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fixture" }], api: "openai-responses",
    provider: "github-copilot", model, usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
}

it("prints only this visit's assistant usage without relying on cached totals", async () => {
  const f = fixture();
  addAssistant(f.session, "gpt-6.1-sol", 100_000, 0);
  for (const entry of f.session.getEntries()) entry.timestamp = "2000-01-01T00:00:00.000Z";
  f.session.appendSessionInfo("Visit title");
  await f.start("resume");
  addAssistant(f.session, "gpt-6.1-sol", 10_000, 0); // 2 AIC at the public rate.
  addAssistant(f.session, "unknown-model", 500, 20);
  f.terminal.restored = true;
  await f.shutdown();
  const text = stripTerminalSequences(f.printed[0]!);
  expect(text).toContain("Visit title");
  expect(text).toMatch(/AI credits\s+2\.0 AIC/);
  expect(text).not.toMatch(/[~≥]\S* AIC/u);
  expect(text).toMatch(/Tokens in\s+10\.5k/);
  expect(text).toMatch(/Tokens out\s+20/);
  expect(text).not.toMatch(/Docked|unavailable|\?/u);
});

it.each([
  [36_450, "7.3 AIC"], // 7.29 AIC with one unpriced call: the same compact value the footer shows.
  [1, "<0.1 AIC"], // A positive partial amount is not an invented zero.
])("shows a plain compact amount for a partly priced visit with %i priced input tokens", async (input, expected) => {
  const f = fixture();
  await f.start();
  addAssistant(f.session, "gpt-6.1-sol", input, 0);
  addAssistant(f.session, "unknown-model", 1, 0);
  f.terminal.restored = true; await f.shutdown();
  const text = stripTerminalSequences(f.printed[0]!);
  expect(text).toMatch(new RegExp(`AI credits\\s+${expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
  expect(text).not.toMatch(/[~≥]\S* AIC/u);
});

it("counts compactions and assistant calls on branches visited before tree navigation", async () => {
  const f = fixture();
  await f.start();
  const root = addTurn(f.session, "Before branching");
  addAssistant(f.session, "gpt-6.1-sol", 10_000, 0);
  f.session.appendCompaction("An abandoned summary", root, 10);
  f.session.branch(root);
  addAssistant(f.session, "gpt-6.1-sol", 10_000, 0);
  f.terminal.restored = true; await f.shutdown();
  const text = stripTerminalSequences(f.printed[0]!);
  expect(text).toMatch(/AI credits\s+4\.0 AIC/);
  expect(text).toMatch(/Tokens in\s+20\.0k/);
  expect(text).toMatch(/Compactions\s+1/);
});

it("keeps observed token counts but omits credits for entirely unpriced calls", async () => {
  const f = fixture();
  await f.start(); addAssistant(f.session, "unknown-model", 500, 20);
  f.terminal.restored = true; await f.shutdown();
  const text = stripTerminalSequences(f.printed[0]!);
  expect(text).not.toMatch(/AI credits|unavailable|\?/u);
  expect(text).toMatch(/Tokens in\s+500/);
  expect(text).toMatch(/Tokens out\s+20/);
});

it("omits usage and compactions for a zero-call visit", async () => {
  const f = fixture();
  await f.start(); f.terminal.restored = true; await f.shutdown();
  const text = stripTerminalSequences(f.printed[0]!);
  expect(text).toContain("Session ended");
  expect(text).toMatch(/Changes\s+\+0 −0/);
  expect(text).not.toMatch(/AI credits|Tokens in|Tokens out|Compactions|Docked|unavailable|\?/u);
});

it("offers spin, counterweight and weave in the config picker and defaults to spin", () => {
  const field = getField("ui.intro");
  expect(field).toMatchObject({ type: "enum", default: "spin", enum: ["spin", "counterweight", "weave"] });
  for (const style of ["spin", "counterweight", "weave"]) expect(coerce(field!, style)).toEqual({ ok: true, value: style });
  expect(coerce(field!, "typo").ok).toBe(false);
});

it("renders the system prompt without a gutter and wraps at the full width", () => {
  const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
  const realTheme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
  const doc = resourcesDocument({ prompt: "abcdefghijkl\nsecond line", skills: [], extensions: [], prompts: [] }, realTheme);
  const rendered = doc.tabs[0]!.content.render(12);
  expect(rendered.at(-1)).toContain("\x1b[48;");
  const rows = rendered.map(stripTerminalSequences);
  expect(rows.slice(rows.lastIndexOf("") + 1)).toEqual(["abcdefghijkl", "second line "]);
});

describe("interactive intro lifecycle", () => {
  it("keeps Hinge selectable and falls back to the spun web for an unknown stored value", async () => {
    const cwd = introProject();
    const root = paths.projectRoot(cwd);
    mkdirSync(root, { recursive: true });
    const f = fixture({ cwd });
    const render = async (value?: string) => {
      if (value) writeFileSync(join(root, "config.json"), JSON.stringify({ "ui.intro": value }));
      await f.start();
      try { return f.header!.render(80).slice(0, -3).map(stripTerminalSequences).join("\n"); }
      finally { await f.shutdown("new"); }
    };
    const defaultHeader = await render();
    expect(defaultHeader).toMatch(/[\u2801-\u28ff]/u);
    expect(defaultHeader).not.toMatch(/[▀▄]/u);
    expect(await render("counterweight")).toMatch(/[▀▄]/u);
    expect(await render("typo")).toBe(defaultHeader);
    expect(configValues(cwd).config["ui.intro"]).toBe("spin");
  });

  it.each(["startup", "new", "resume", "reload", "fork"])("mounts through setHeader on %s", async reason => {
    const f = fixture();
    await f.start(reason);
    expect(f.header?.render(80).map(stripTerminalSequences).join("\n")).toContain("pi v1.5.2");
    await f.shutdown("new");
  });

  it.each(["startup", "reload"])("shows resources discovered after %s without opening the reader", async reason => {
    const f = fixture();
    await f.start(reason);
    const resourceRow = () => f.header?.render(120).map(stripTerminalSequences).find(line => line.includes("Loaded resources"));
    try {
      expect(resourceRow()).toMatch(/Skills 1 .*Prompts 1 .*~4 tokens/);
      f.discoverSkill();
      expect(resourceRow()).toMatch(/Skills 2 .*Prompts 1 .*~9 tokens/);
      // Adding a template need not change the system prompt. The count still updates.
      f.discoverTemplate();
      expect(resourceRow()).toMatch(/Skills 2 .*Prompts 2 .*~9 tokens/);
    } finally { await f.shutdown("new"); }
  });

  it.each(["print", "rpc", "json", "child", "unadmitted"] as const)("keeps the header and receipt quiet for %s", async kind => {
    if (kind === "child") vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const ledgerGrant = vi.fn(() => undefined);
    const subscribeLedger = vi.fn(() => () => {});
    const f = fixture({ mode: kind === "child" || kind === "unadmitted" ? "tui" : kind,
      admitted: kind !== "unadmitted", ledgerGrant, subscribeLedger });
    await f.start(); f.terminal.restored = true; await f.shutdown();
    expect(ledgerGrant).not.toHaveBeenCalled();
    expect(subscribeLedger).not.toHaveBeenCalled();
    expect(f.header).toBeUndefined();
    await f.runResources(); await f.pressResources();
    expect(f.overlay).toBeUndefined();
    if (kind === "child") { expect(f.commands.has("resources")).toBe(false); expect(f.shortcuts.has("alt+o")).toBe(false); }
    expect(f.printed).toEqual([]);
  });

  it("opens the shared reader from the box, Alt+O and /resources without taking Ctrl+O", async () => {
    const f = fixture();
    f.setPrompt(`Original prompt\n<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${join(f.cwd, "AGENTS.md")}">\nProject text\n</project_instructions>\n</project_context>\n`);
    await f.start();
    const header = f.header!, rows = header.render(120).map(stripTerminalSequences);
    const y = rows.findIndex(row => row.includes("Loaded resources"));
    expect(rows[y]).toMatch(/Context 1 · Skills 1 · Extensions ≥2 · Prompts 1 · System prompt ~\d+ tokens/);
    const click: TuiMouseEvent = { type: "click", button: "left", x: 5, y, screenX: 5, screenY: y,
      width: 120, height: rows.length, shift: false, alt: false, ctrl: false };
    expect(header.handleMouse?.({ ...click, y: 1 })).toBeUndefined();
    expect(f.overlay).toBeUndefined();
    expect(header.handleMouse?.(click)).toEqual({ handled: true });
    const first = f.overlay!;
    expect(first?.reader).toBeInstanceOf(TabbedReader);
    expect(first.options).toMatchObject({ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } });
    const render = (reader: TabbedReader, width = 120) => {
      const rows = reader.render(width);
      expect(rows).toHaveLength(24);
      expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
      return rows.map(stripTerminalSequences).join("\n");
    };
    expect(render(first.reader)).toContain("Original prompt");
    for (const [tab, body] of [["Context files", "AGENTS.md"], ["Skills", "skills/example/SKILL.md"],
      ["Extensions", "tools-only.ts"], ["Prompt templates", "prompts/template.md"]]) {
      first.reader.handleInput("\t");
      expect(render(first.reader)).toContain(`Loaded resources / ${tab}`);
      expect(render(first.reader)).toContain(body);
    }
    await f.runResources(); // A second entry point does not stack a reader over the first.
    expect(f.overlay).toBe(first);
    first.reader.handleInput("\x1b");
    expect(f.overlay).toBeUndefined();
    await Promise.resolve();
    f.setPrompt("**Literal** \x1b[31mred\x1b[0m\x07 text");
    const shortcut = f.pressResources();
    const second = f.overlay?.reader;
    expect(second).toBeInstanceOf(TabbedReader);
    const ansi = second!.render(60).join("\n");
    expect(ansi).toContain("**Literal** red text");
    expect(ansi).not.toContain("\x1b[31m");
    expect(ansi).not.toContain("\x07");
    second!.handleInput("\x1b"); await shortcut;
    const command = f.runResources();
    const third = f.overlay?.reader;
    expect(third).toBeInstanceOf(TabbedReader);
    expect(render(third!)).toContain("**Literal** red text");
    third!.handleInput("\x1b"); await command;
    expect(f.overlay).toBeUndefined();
    expect(f.shortcuts.has("ctrl+o")).toBe(false);
    await f.shutdown("new");
  });

  it.each(["signal", "new", "resume", "reload", "fork"])("does not print or query usage for %s shutdown", async reason => {
    const f = fixture();
    await f.start(); f.terminal.restored = reason !== "signal";
    await f.shutdown(reason === "signal" ? "quit" : reason);
    expect(f.printed).toEqual([]);
    if (reason === "reload") { await f.start("reload"); await f.shutdown("new"); }
  });

  it("prints one normal-quit receipt with net successful edit and write changes for this visit", async () => {
    const f = fixture();
    const first = addTurn(f.session, "Before this visit");
    f.session.appendCompaction("Earlier compaction", first, 200);
    // Give the historical entries an earlier timestamp even on a clock with ms precision.
    for (const entry of f.session.getBranch()) entry.timestamp = "2000-01-01T00:00:00.000Z";
    await f.start("resume");
    f.session.appendCompaction("This visit", first, 100);
    writeFileSync(join(f.cwd, "one.txt"), "one\n--- old\nthree\n");
    await f.change("edit", "a", "one.txt", "one\n+++ in a diff\nthree\nfour\n");
    await f.change("write", "b", "one.txt", "one\n+++ new\nthree\n");
    await f.change("write", "c", "new.txt", "two\nmore\n");
    await f.change("write", "d", "failed.txt", "ignored\n", true);
    await f.change("bash", "e", "shell.txt", "ignored\n");
    addAssistant(f.session, "gpt-6.1-sol", 60, 9);
    f.terminal.restored = true;
    await f.shutdown(); await f.shutdown();
    expect(f.printed).toHaveLength(1);
    const text = stripTerminalSequences(f.printed[0]!);
    expect(text).toMatch(/Changes\s+\+3 −1/);
    expect(text).toMatch(/AI credits\s+<0\.1 AIC/);
    expect(text).toMatch(/Tokens in\s+60 \(0 cached, 0 written\)/);
    expect(text).toMatch(/Tokens out\s+9/);
    expect(text).not.toMatch(/[↑↓]/u);
    expect(text).not.toContain("reasoning");
    expect(text).toMatch(/Compactions\s+1/);
    expect(text).not.toMatch(/pi --session/);
  });

  it("continues the visit across reload and excludes a file edited outside the tracked tools", async () => {
    const before = fixture();
    await before.start();
    await before.change("write", "a", "retained.txt", "one\n");
    await before.change("write", "b", "outside.txt", "before external\n");
    await before.shutdown("reload");
    const after = fixture({ cwd: before.cwd, session: before.session });
    await after.start("reload");
    writeFileSync(join(after.cwd, "outside.txt"), "external change\n");
    await after.change("write", "c", "outside.txt", "now changed\n");
    await after.change("write", "d", "retained.txt", "one\ntwo\n");
    after.terminal.restored = true;
    await after.shutdown();
    expect(before.printed).toEqual([]);
    expect(stripTerminalSequences(after.printed[0]!)).toMatch(/Changes\s+\+2 −0 \(partial\)/);
  });
});


it("excludes both remote edit and write events from the interactive visit receipt", async () => {
  const exec = vi.spyOn(childProcess, "execFile").mockImplementation((...args: any[]) => {
    args.at(-1)(null, "", "");
    return {} as never;
  });
  const open = vi.spyOn(fsPromises, "open");
  const realpath = vi.spyOn(fsPromises, "realpath");
  syncBuiltinESMExports();
  onTestFinished(() => { exec.mockRestore(); open.mockRestore(); realpath.mockRestore(); syncBuiltinESMExports(); });
  const cwd = temporaryCwd();
  const projectRoot = vi.spyOn(paths, "projectRoot").mockReturnValue(join(cwd, "project-state"));
  onTestFinished(() => projectRoot.mockRestore());
  const f = fixture({ cwd, mode: "tui" });
  const path = join(f.cwd, "local-twin.txt");
  writeFileSync(path, "original\n");
  await f.start();
  try {
    for (const toolName of ["edit", "write"]) {
      const input = { path, on: "workbench.invalid" };
      await f.emit("tool_call", { toolName, toolCallId: toolName, input });
      // An unrelated local change while the remote tool was running.
      writeFileSync(`${path}.new`, `${toolName}\nchanged outside the tool\n`);
      renameSync(`${path}.new`, path);
      await f.emit("tool_result", { toolName, toolCallId: toolName, input, isError: false });
    }
  } finally { f.terminal.restored = true; await f.shutdown(); }
  const receipt = stripTerminalSequences(f.printed[0]!);
  expect.soft(open.mock.calls.filter(([file]) => file === path)).toEqual([]);
  expect.soft(realpath.mock.calls.filter(([file]) => file === path)).toEqual([]);
  expect(receipt).toMatch(/Changes\s+\+0 −0/);
  expect(receipt).not.toContain("partial");
});
