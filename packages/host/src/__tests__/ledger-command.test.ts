import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import {
  GLOBAL_SCHEMA,
  installLedgerSchema,
  openDb,
  resolveProjectReadOnlyIn,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { createHerdrViews } from "../herdr/views";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { registerLedgerCommand } from "../ledger/command";

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const esc = "\x1b", right = "\x1b[C";
const add = (goal: string) => ({ op: "add", operationId: goal, goal, doneWhen: `Verified ${goal}`, next: "Check" } as const);

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "ledger-command-")));
  const handles: Db[] = [];
  onTestFinished(() => {
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) if (db.raw.open) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_COUNT", "0");
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) vi.stubEnv(key, undefined);
  const open = (file: string) => { const db = openDb(file); handles.push(db); return db; };
  const globalDb = open(join(root, "catalog.db"));
  globalDb.exec(GLOBAL_SCHEMA);
  addRoamSchema(globalDb, "global", machine);
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const selected = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  const db = open(selected.dbPath);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?),('other',1,?)").run(machine, machine);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerPublicationSchema(db);
  let session = "parent";
  const host: LedgerHostSession = { kind: "parent", ctx: { cwd, sessionManager: { getSessionId: () => session } }, db, globalDb,
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host);
  const owner = current()!.owner;
  const foreign = { ...owner, sessionId: "other" };
  return { db, host, current, owner, foreign, select(id: string) { session = id; } };
}

function harness(current: ReturnType<typeof createLedgerAuthority>) {
  let component: Component | undefined;
  let listener: (() => void) | undefined;
  let mounted = 0, unsubscribed = 0, messages = 0;
  const terminal = { rows: 36, columns: 100 };
  const tui = { terminal, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const ui: Pick<ExtensionUIContext, "custom"> = {
    custom: (factory, options) => new Promise(resolve => {
      mounted++;
      expect(options?.overlay).toBe(true);
      component = factory(tui, theme, {} as never, value => resolve(value)) as Component;
    }),
  };
  let registered: { handler(args: string, ctx: ExtensionContext): void | Promise<void> } | undefined;
  const pi = { registerCommand(name: string, definition: typeof registered) {
    expect(name).toBe("ledger");
    registered = definition;
  }, sendMessage() { messages++; } } as unknown as Pick<ExtensionAPI, "registerCommand">;
  const command = registerLedgerCommand(pi, { current, subscribe(refresh) {
    listener = refresh;
    return () => { listener = undefined; unsubscribed++; };
  } });
  expect(registered).toBe(command);
  const ctx = { mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "parent" }, ui,
    notify() { messages++; } } as unknown as ExtensionContext;
  function text() {
    if (!component) throw new Error("No overlay");
    return stripTerminalSequences(component.render(terminal.columns).join("\n"));
  }
  function press(...keys: string[]) { for (const key of keys) component!.handleInput?.(key); return text(); }
  function open(args = "") { return Promise.resolve(registered!.handler(args, ctx)); }
  function herdr() {
    return createHerdrViews({ agents: { open() {} }, ledger: command, usage: command, memory() {}, loop: command }).ledger(ctx);
  }
  return { ctx, command, open, herdr, text, press, refresh: () => listener?.(),
    get mounted() { return mounted; }, get unsubscribed() { return unsubscribed; }, get messages() { return messages; } };
}

it("registers the command and shows only the current parent's work without writing or messaging", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("Visible"));
  commitChange(f.db, f.foreign, add("Private work"));
  const before = f.db.prepare("SELECT total_changes() AS n").get();
  const h = harness(f.current);
  const done = h.open("--session other --project /private");
  expect(h.text()).toContain("Visible");
  expect(h.text()).toContain("Active 1");
  expect(h.text()).toContain("Report stale");
  expect(h.text()).not.toMatch(/Private work|\/private/);
  h.press(esc);
  await done;
  expect(h.unsubscribed).toBe(1);
  expect(h.messages).toBe(0);
  expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});

it("shows the owner total while paging at most five active summaries", async () => {
  const f = fixture();
  for (let n = 1; n <= 6; n++) commitChange(f.db, f.owner, add(`Item ${n}`));
  const h = harness(f.current);
  const done = h.open();
  expect(h.text()).toContain("Active 6");
  for (let n = 2; n <= 6; n++) expect(h.text()).toContain(`Item ${n}`);
  expect(h.text()).not.toContain("Item 1");
  expect(h.press(right)).toContain("Item 1");
  expect(h.text()).not.toContain("Item 2");
  h.press(esc);
  await done;
});

it("opens the same screen through Herdr and reauthorizes refresh and close", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("First"));
  const h = harness(f.current);
  const done = h.herdr();
  expect(h.text()).toContain("First");
  commitChange(f.db, f.owner, add("Second"));
  h.refresh();
  expect(h.text()).toContain("Second");
  f.host.admission.kind = "blocked";
  h.refresh();
  expect(h.text()).toMatch(/unavailable/i);
  expect(h.text()).not.toMatch(/First|Second/);
  h.press(esc);
  await done;
  expect(h.unsubscribed).toBe(1);
  expect(h.messages).toBe(0);
});

it("refuses noninteractive, child, wrong-session and revoked contexts even when arguments request access", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("Secret"));
  const h = harness(f.current);
  h.ctx.hasUI = false;
  await h.open("parent");
  h.ctx.hasUI = true;
  h.ctx.mode = "rpc";
  await h.open("parent");
  h.ctx.mode = "tui";
  h.ctx.sessionManager.getSessionId = () => "other";
  await h.open("parent");
  h.ctx.sessionManager.getSessionId = () => "parent";
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  await h.open("parent");
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  f.host.kind = "worker";
  await h.open("parent");
  expect(h.mounted).toBe(0);
  expect(h.messages).toBe(0);
});

it("blocks a child Herdr view even if passed a retained parent grant", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("Secret"));
  const grant = f.current()!;
  const h = harness(() => grant);
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  await h.herdr();
  expect(h.mounted).toBe(0);
  expect(h.messages).toBe(0);
});

it("clears content on the next load when the live parent changes without a refresh event", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("Original"));
  commitChange(f.db, f.foreign, add("Other parent"));
  const h = harness(f.current);
  const done = h.open();
  expect(h.text()).toContain("Original");
  f.select("other");
  expect(h.press("\r")).toMatch(/unavailable/i);
  expect(h.text()).not.toMatch(/Original|Other parent/);
  f.select("parent");
  expect(h.press("\r")).toContain("Original");
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  expect(h.press("\r")).toMatch(/unavailable/i);
  expect(h.text()).not.toMatch(/Original|Other parent/);
  h.press(esc);
  await done;
  expect(h.unsubscribed).toBe(1);
});

it("shows pending or newer facts until the latest publication covers them", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, add("Freshness"));
  const h = harness(f.current);
  const done = h.open();
  expect(h.text()).toContain("Report stale");
  f.db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
    published_at,headline,unresolved,paused_count) VALUES ('report',?,?,1,'group',1,'2001-01-01T00:00:00Z','Done',0,0)`)
    .run(f.owner.project, f.owner.sessionId);
  h.refresh();
  expect(h.text()).toContain("Report stale");
  f.db.exec("DELETE FROM ledger_pending");
  h.refresh();
  expect(h.text()).not.toContain("Report stale");
  commitChange(f.db, f.owner, { op: "record", id: f.db.prepare("SELECT id FROM ledger_work WHERE goal='Freshness'").pluck().get() as string,
    operationId: "later", expectedRevision: 1, checkpoint: "Later" });
  f.db.exec("DELETE FROM ledger_pending");
  h.refresh();
  expect(h.text()).toContain("Report stale");
  h.press(esc);
  await done;
});

it("shows the original public history URL without opening or publishing it", async () => {
  const f = fixture();
  const work = commitChange(f.db, f.owner, { ...add("Link"), references: [
    { kind: "issue", label: "Receipt", destination: "https://example.org/receipt/1" },
  ] });
  f.db.prepare("UPDATE ledger_references SET destination='/private/changed' WHERE work_id=?").run(work.id);
  const before = f.db.prepare("SELECT total_changes() AS n").get();
  const h = harness(f.current);
  const done = h.open();
  h.press("\r");
  expect(h.press("h")).toContain("https://example.org/receipt/1");
  expect(h.text()).not.toContain("/private/");
  h.press(esc, esc, esc);
  await done;
  expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  expect(h.messages).toBe(0);
});

it("omits an unsafe oversized history URL without losing the history view", async () => {
  const f = fixture();
  commitChange(f.db, f.owner, { ...add("Unsafe link"), references: [
    { kind: "issue", label: "Bad link", destination: `http://a/${"\x01".repeat(220)}` },
  ] });
  const h = harness(f.current);
  const done = h.open();
  h.press("\r");
  expect(h.press("h")).toContain("History");
  expect(h.text()).not.toMatch(/unavailable|http:\/\/a\//i);
  h.press(esc, esc, esc);
  await done;
});

it("opens only same-owner historical work links and hides private destinations", async () => {
  const f = fixture();
  const old = commitChange(f.db, f.owner, add("Old"));
  const foreign = commitChange(f.db, f.foreign, add("Hidden"));
  const now = commitChange(f.db, f.owner, { ...add("Now"), references: [
    { kind: "file", label: "Private", destination: "/private/archive" },
    { kind: "work", label: "Foreign", destination: foreign.id },
    { kind: "work", label: "Previous", destination: old.id },
  ] });
  f.db.prepare("UPDATE ledger_references SET destination=? WHERE work_id=? AND destination=?")
    .run(foreign.id, now.id, old.id);
  const h = harness(f.current);
  const done = h.open();
  h.press("\r");
  expect(h.press("h")).toContain("Work L1");
  expect(h.text()).not.toMatch(/\/private|Hidden/);
  expect(h.press("\r")).toContain("Verified Old");
  h.press(esc, esc, esc, esc);
  await done;
});
