import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { bindSession, openDbAt, openGlobal, paths, type Db } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import spiderExtension from "../extension";
import { createHostSessionFixture, hostUnitPorts } from "../__tests__/fixtures/pi-events";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme";
import { renderSpiderResult } from "../render-result";
import { executeDecisionAction } from "./actions";
import { openDecisionStore, type DecisionReceiptHistory } from "./store";

const options = [
  { label: "Write-through", effect: "Update the cache on each write." },
  { label: "No cache", effect: "Read the current value on every request." },
];
const validWhy = "The cache choice changes the write path and what clients see.";
const post = { action: "ask", op: "post", title: "Cache strategy", why: validWhy, question: "Which strategy?", options };
const list = { action: "ask", op: "list" };
const status = { action: "status", op: "set", headline: "Cache planning", done: [], now: ["Measure writes"], next: ["Choose a strategy"] };
const view = { action: "status", op: "view" };
const withdraw = { action: "ask", op: "withdraw", id: "D1", reason: "No longer needed." };
const update = { action: "ask", op: "update", id: "D1" };
const plain = (rows: string[]) => stripVTControlCharacters(rows.join("\n"));
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type Result = { content: { text: string }[]; details: unknown; isError: boolean };
const text = (result: Result) => result.content.map(block => block.text).join("\n");
type Tool = {
  parameters: { properties: Record<string, { enum?: readonly string[]; description?: string }> };
  execute(id: string, args: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<Result>;
  renderCall(args: unknown, theme: unknown, context: unknown): { render(width: number): string[] };
  renderResult(result: Result, options: unknown, theme: unknown, context: unknown): { render(width: number): string[] };
};

describe("registered decision actions", () => {
  let cwd: string;
  const shutdown: (() => Promise<void>)[] = [];
  const handles: Db[] = [];
  const projectDbPath = () => join(cwd, ".spider", "project.db");
  function mounted(mode = "tui", answerController = true, canPost = true) {
    const manager = SessionManager.inMemory(cwd);
    const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager, hasUI: mode !== "print" });
    const ctx = { ...fixture.ctx, mode, model: undefined, getContextUsage: () => undefined,
      sessionManager: { ...fixture.ctx.sessionManager, getCwd: () => manager.getCwd() },
      ui: { ...fixture.ctx.ui, custom: async () => undefined,
      theme: accentFixtureTheme(), setTheme: () => ({ success: true }), setWidget() {}, setFooter() {}, getEditorText: () => "" } };
    let tool!: Tool;
    const commands = new Map<string, () => unknown>();
    fixture.pi.registerCommand = ((name: string, definition: { handler(args: string, context: unknown): unknown }) => {
      commands.set(name, () => definition.handler("", ctx));
    }) as unknown as typeof fixture.pi.registerCommand;
    fixture.pi.registerTool = ((definition: Tool & { name: string }) => {
      if (definition.name === "spider") tool = definition;
    }) as typeof fixture.pi.registerTool;
    const openStore = vi.fn((_cwd: string, sessionId: string, history: DecisionReceiptHistory) => {
      const db = openDbAt(projectDbPath(), "worktree");
      return { store: openDecisionStore(db, sessionId, history), close: () => db.close() };
    });
    spiderExtension(fixture.pi as never, answerController ? { ...hostUnitPorts, decisions: { openStore, canPost: () => canPost } } : hostUnitPorts);
    const emit = async (type: string, reason: string) => {
      for (const handler of fixture.hooks.get(type) ?? []) await handler({ type, reason }, ctx);
    };
    shutdown.push(() => emit("session_shutdown", "quit"));
    return {
      tool, commands, openStore, ctx, manager, id: manager.getSessionId(), start: () => emit("session_start", "startup"),
      run: (args: Record<string, unknown>, context: unknown = ctx) => tool.execute("decision-call", args, undefined, undefined, context),
    };
  }
  function openProjectStore(manager: SessionManager) {
    const db = openDbAt(projectDbPath(), "worktree");
    handles.push(db);
    return openDecisionStore(db, manager.getSessionId(), manager);
  }
  beforeEach(() => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "");
    cwd = mkdtempSync(join(paths.globalRoot, "decisions-host-"));
    execFileSync("git", ["init", "-q", cwd]);
    mkdirSync(join(cwd, ".spider"));
    writeFileSync(join(cwd, ".spider", "config.json"), JSON.stringify({ "organism.enabled": false, "reload.auto": false }));
  });
  afterEach(async () => {
    for (const stop of shutdown.splice(0).reverse()) await stop();
    for (const db of handles.splice(0)) db.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  });

  it("registers both actions and delivers their model text and cards", async () => {
    const h = mounted();
    const schema = h.tool.parameters.properties;
    expect(schema.action.enum).toEqual(expect.arrayContaining(["ask", "status"]));
    expect(schema.op.enum).toEqual(expect.arrayContaining(["post", "update", "withdraw", "set", "list", "view", "pr"]));
    for (const [field, rule] of [["title", /60/], ["why", /40/], ["options", /2 to 4/], ["headline", /one line/i], ["reason", /withdraw/i]] as const) {
      expect(schema[field].description).toMatch(rule);
    }
    const validatedTool = { name: "spider", description: "Session decisions", parameters: h.tool.parameters } as Parameters<typeof validateToolArguments>[0];
    for (const payload of [post, status, { ...update, recommended: null }]) {
      expect(validateToolArguments(validatedTool, { type: "toolCall", id: "schema", name: "spider", arguments: payload })).toEqual(payload);
    }
    const prEdit = { action: "status", op: "pr", add: ["42"], remove: ["23"] };
    expect(validateToolArguments(validatedTool, { type: "toolCall", id: "schema", name: "spider", arguments: prEdit })).toEqual(prEdit);
    await h.start();
    const posted = await h.run(post);
    expect(posted.details).toMatchObject({ id: "D1", state: "open" });
    expect(text(posted)).toContain("Posted D1");
    expect(text(posted)).not.toContain("\x1b");
    expect(plain(h.tool.renderCall(post, theme, {}).render(90))).toMatch(/ask.*post/);
    expect(plain(h.tool.renderResult(posted, { expanded: true }, theme, { args: post }).render(90))).toContain("D1 posted · Cache strategy");
    const listed = await h.run(list);
    expect(listed.details).toMatchObject({ open: [{ id: "D1", why: validWhy, options }], closed: [] });
    expect(text(listed)).toContain(validWhy);
    expect((await h.run({ ...update, question: "Use a cache?" })).details).toMatchObject({ id: "D1", state: "open" });
    openProjectStore(h.manager).answer({ id: "D1", revision: 2, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." });
    expect((await h.run(list)).details).toEqual({ open: [], closed: [{ id: "D1", title: "Cache strategy", state: "answered", answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." }] });
    expect((await h.run(post)).details).toMatchObject({ id: "D2" });
    expect((await h.run({ ...withdraw, id: "D2" })).details).toEqual({ id: "D2", state: "withdrawn" });
    const history = await h.run(list);
    expect(history.details).toMatchObject({ open: [], closed: [{ id: "D2", state: "withdrawn", withdrawReason: "No longer needed." }, { id: "D1" }] });
    expect(text(history)).toContain("Keep counts fresh.");
    expect(await h.run(view)).toMatchObject({ details: null, content: [{ text: "No status report yet." }] });
    expect((await h.run(status)).details).toMatchObject({ version: 1 });
    const viewed = await h.run(view);
    expect(text(viewed)).toContain("Measure writes");
    expect(plain(h.tool.renderResult(viewed, { expanded: true }, theme, { args: view }).render(90))).toContain("Cache planning");
  });

  it("posts above the moved transcript's receipt and the current store maximum", async () => {
    const h = mounted();
    h.manager.appendCustomMessageEntry("spider.decision", "Earlier answer", true, {
      sessionId: h.id, id: "D8", answerSeq: 4, title: "Earlier decision",
      answer: { kind: "custom", text: "Use another strategy." },
    });
    await h.start();
    expect((await h.run(list)).details).toEqual({ open: [], closed: [] });
    expect((await h.run(post)).details).toMatchObject({ id: "D9" });
    expect((await h.run(post)).details).toMatchObject({ id: "D10" });
  });

  it("renders status set and view at the detail column and wraps expanded bullets under their text", async () => {
    const h = mounted();
    await h.start();
    vi.spyOn(Date, "now").mockReturnValue(3_600_000);
    try {
      const args = { ...status, done: ["Collected a sample"], now: ["Measure cache reads across every region"], risks: ["Cold start"] };
      const saved = await h.run(args);
      expect(text(saved)).toMatch(/^Saved status report 1\.\nCache planning\nDone:/u);
      const body = (result: Result, args: Record<string, unknown>, expanded: boolean, width = 90) =>
        renderSpiderResult(result, { expanded }, accentFixtureTheme(), { args, iconStyle: "nerd" }).render(width);
      expect(plain(body(saved, args, false))).toBe("    report 1 · Cache planning\n    1 done · 1 now · 1 next");
      const expanded = body(saved, args, true, 36);
      expect(plain(expanded)).toBe([
        "    report 1 · Cache planning", "    1 done · 1 now · 1 next", "    Done", "    · Collected a sample", "    Now",
        "    · Measure cache reads across", "      every region", "    Next", "    · Choose a strategy", "    Risks", "    · Cold start",
      ].join("\n"));
      const colors = accentFixtureTheme();
      expect(expanded[1]).toContain(colors.fg("muted", "1 done · 1 now · 1 next"));
      expect(expanded[2]).toContain(colors.fg("muted", "Done"));
      vi.mocked(Date.now).mockReturnValue(3_600_000 + 720_000);
      expect(plain(body(await h.run(view), view, false))).toBe("    report 1 · Cache planning · 12m ago\n    1 done · 1 now · 1 next");
    } finally { vi.mocked(Date.now).mockRestore(); }
  });

  it("renders decision receipts, the stored recommendation, and one row per listed decision", async () => {
    const h = mounted();
    await h.start();
    const args = { ...post, recommended: { label: "Write-through", reason: "Fresher counts." }, waiting: true };
    const body = (result: Result, args: Record<string, unknown>, expanded = false) =>
      plain(renderSpiderResult(result, { expanded }, theme, { args, iconStyle: "text" }).render(90));
    const posted = await h.run(args);
    expect(body(posted, args)).toBe("    D1 posted · Cache strategy · waiting");
    expect(body(posted, args, true)).toBe([
      "    D1 posted · Cache strategy · waiting", "    · Write-through (recommended): Update the cache on each write.",
      "    · No cache: Read the current value on every request.",
    ].join("\n"));
    const revised = { ...update, title: "Revised strategy" };
    expect(body(await h.run(revised), revised, true)).toContain("D1 updated · Revised strategy · waiting\n    · Write-through (recommended)");
    await h.run({ ...post, title: "Separate decision" });
    expect(body(await h.run({ ...withdraw, id: "D2" }), withdraw, true)).toBe("    D2 withdrawn");
    expect(body(await h.run(list), list, true)).toBe("    D1 open · Revised strategy · waiting\n    D2 withdrawn · Separate decision");
  });

  it("refuses child and no-answer UI without writing", async () => {
    for (const mode of ["rpc", "print", "tui"]) {
      const h = mounted(mode, mode !== "tui");
      const refused = await h.run(post);
      expect(text(refused)).toMatch(/nobody can answer.*final reply/i);
      expect(existsSync(projectDbPath())).toBe(false);
      expect(h.openStore).not.toHaveBeenCalled();
    }
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const child = mounted("print");
    for (const args of [post, list, status, view]) expect(text(await child.run(args))).toMatch(/report.*parent/i);
    expect(existsSync(projectDbPath())).toBe(false);
  });

  it("refuses an active RPC client with dialog UI and a ready answer controller", async () => {
    const h = mounted("rpc", true);
    await h.start();
    expect(h.ctx.hasUI).toBe(true);
    expect(h.openStore).toHaveBeenCalledOnce();
    const refused = await h.run(post);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/nobody can answer.*final reply/i);
    expect(openProjectStore(h.manager).list()).toEqual([]);
  });

  it("explains when a TUI has no ready decision answer controller", async () => {
    const h = mounted("tui", true, false);
    await h.start();
    const refused = text(await h.run(post));
    expect(refused).toMatch(/decisions are not available yet.*final reply/i);
    expect(refused).not.toContain("Nobody can answer");
    expect(openProjectStore(h.manager).list()).toEqual([]);
  });

  it.each(["rpc", "print"])("keeps posting refused and still saves and reads status in a production %s activation", async mode => {
    const h = mounted(mode, false);
    await h.start();
    expect(text(await h.run(post))).toMatch(/nobody can answer.*final reply/i);
    expect((await h.run(status)).details).toMatchObject({ version: 1 });
    expect((await h.run(view)).details).toMatchObject({ version: 1, report: { headline: status.headline } });
    expect((await h.run(list)).details).toEqual({ open: [], closed: [] });
  });

  it("names the decision queue instead of the options when eight decisions are open", async () => {
    const h = mounted();
    await h.start();
    for (let number = 1; number <= 8; number++) expect((await h.run(post)).details).toMatchObject({ id: `D${number}` });
    const refused = await h.run(post);
    expect(refused.isError).toBe(true);
    expect(refused.details).toMatchObject({ field: "decisions" });
    expect(text(refused)).toMatch(/8 open.*withdraw.*wait/i);
    expect(openProjectStore(h.manager).list()).toHaveLength(8);
  });

  it("treats nullish scope placeholders as absent", async () => {
    const h = mounted();
    await h.start();
    expect((await h.run({ ...post, cwd: undefined, on: null, session: undefined, scope: null, extra: null })).details)
      .toMatchObject({ id: "D1" });
    expect((await h.run({ ...list, recommended: null, title: undefined })).details)
      .toMatchObject({ open: [{ id: "D1" }], closed: [] });
  });

  it("treats nullish optional values as omitted except for clearing a recommendation on update", async () => {
    const h = mounted();
    await h.start();
    expect((await h.run({ ...post, recommended: null, multiSelect: null, waiting: undefined })).details)
      .toMatchObject({ id: "D1" });
    expect((await h.run({ ...update, recommended: { label: "Write-through", reason: "Fresher counts." } })).isError).toBe(false);
    expect((await h.run({ ...update, title: null, options: undefined, recommended: null })).isError).toBe(false);
    const [row] = openProjectStore(h.manager).list();
    expect(row).toMatchObject({ title: post.title, options, multiSelect: false, waiting: false, revision: 3 });
    expect(row.recommended).toBeUndefined();
    expect((await h.run({ ...status, risks: null })).details).toMatchObject({ version: 1 });
    expect(openProjectStore(h.manager).viewStatus()?.report).not.toHaveProperty("risks");
  });

  it("refuses invalid fields before saving", async () => {
    const h = mounted();
    await h.start();
    const store = openProjectStore(h.manager);
    await h.run(post);
    await h.run(post);
    await h.run({ ...withdraw, id: "D2" });
    const before = store.list();
    const opt = (patch: Record<string, unknown>) => [options[0], { ...options[1], ...patch }];
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...post, op: "bogus" }, "op"], [{ action: "status" }, "op"],
      [{ ...post, title: undefined }, "title"], [{ ...post, title: "😀".repeat(61) }, "title"],
      [{ ...post, title: "two\nlines" }, "title"], [{ ...post, why: "x".repeat(39) }, "why"],
      [{ ...post, question: "  " }, "question"], [{ ...post, question: "\x1b[0m?" }, "question"],
      [{ ...post, options: opt({ effect: "x".repeat(19) }) }, "options[1].effect"],
      [{ ...post, options: options.slice(0, 1) }, "options"],
      [{ ...post, options: [...options, ...options, options[0]] }, "options"],
      [{ ...post, options: opt({ label: " Write-THROUGH " }) }, "options[1].label"],
      ...[" other ", "Type something.", "Next", "x".repeat(61)].map(label => [{ ...post, options: opt({ label }) }, "options[1].label"] as [Record<string, unknown>, string]),
      [{ ...post, recommended: { label: "write-through", reason: "Fresh." } }, "recommended.label"],
      [{ ...post, recommended: { label: "Write-through", reason: " " } }, "recommended.reason"],
      [{ ...post, multiSelect: "true" }, "multiSelect"], [{ ...post, waiting: 1 }, "waiting"],
      [{ ...update, id: "D42", waiting: false }, "id"], [{ ...update, id: "D2", waiting: false }, "id"],
      [update, "update"], [{ ...update, options: [] }, "options"], [{ ...withdraw, reason: " " }, "reason"],
      [{ ...status, done: undefined }, "done"], [{ ...status, now: [] }, "now"], [{ ...status, next: [] }, "next"],
      [{ ...status, done: [" "] }, "done[0]"], [{ ...status, risks: ["two\nlines"] }, "risks[0]"],
      [{ ...status, headline: "two\nlines" }, "headline"], [{ ...status, waitingOnYou: [] }, "waitingOnYou"],
      [{ ...post, cwd }, "cwd"], [{ ...status, on: "other.invalid" }, "on"], [{ ...list, session: "other" }, "session"],
      [{ ...list, scope: "global" }, "scope"], [{ ...view, extra: true }, "extra"],
    ];
    for (const [args, field] of cases) {
      const result = await h.run(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.details).toMatchObject({ field });
      expect(text(result)).toContain(field);
      if (field === "options[1].effect") expect(text(result)).toMatch(/options\[1\]\.effect.*20/);
    }
    expect(store.list()).toEqual(before);
    expect(store.viewStatus()).toBeNull();
    const boundary = await h.run({ ...post, title: ` ${"😀".repeat(60)} `, why: "x".repeat(40), question: "?",
      recommended: { label: "Write-through", reason: "X" }, options: [...opt({ effect: "x".repeat(20) }),
        { label: "C", effect: "x".repeat(20) }, { label: "D", effect: "x".repeat(20) }] });
    expect(boundary.details).toMatchObject({ id: "D3" });
    expect((await h.run({ ...update, id: "D3", recommended: null })).isError).toBe(false);
    expect(store.list()[2]).toMatchObject({ title: "😀".repeat(60), revision: 2 });
    expect(store.list()[2].recommended).toBeUndefined();
    expect((await h.run({ ...status, risks: [] })).isError).toBe(false);
  });

  it("holds both tool posts and pane answers with actionable unreadable-history advice", async () => {
    const h = mounted();
    await h.start();
    expect((await h.run(post)).details).toMatchObject({ id: "D1" });
    type Pane = { render(width: number): string[]; handleInput(data: string): void };
    const view: { overlay?: Pane } = {};
    const custom = (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => unknown) => new Promise<void>(resolve => {
      view.overlay = factory({ terminal: { rows: 38 }, requestRender() {} }, accentFixtureTheme(), {}, resolve) as Pane;
    });
    h.ctx.ui.custom = custom as unknown as typeof h.ctx.ui.custom;
    h.commands.get("decisions")!();
    const overlay = view.overlay;
    if (!overlay) throw new Error("Decision pane did not open");
    const unreadable = vi.spyOn(h.ctx.sessionManager, "getEntries").mockImplementation(() => { throw new Error("Fixture history unavailable"); });
    try {
      overlay.handleInput("1");
      overlay.handleInput("\r");
      const pane = plain(overlay.render(120));
      const refused = await h.run(post);
      expect(refused.isError).toBe(true);
      for (const message of [pane, text(refused)]) {
        expect(message).toMatch(/can't read[\s\S]*earlier history/i);
        expect(message).toMatch(/decisions[\s\S]*hold[\s\S]*protect[\s\S]*numbers/i);
        expect(message).toMatch(/reopen[\s\S]*session/i);
        expect(message).not.toContain("/doctor");
      }
      expect(openProjectStore(h.manager).list()).toMatchObject([{ id: "D1", state: "open" }]);
    } finally { unreadable.mockRestore(); overlay.handleInput("\x1b"); }
  });

  it("returns input errors for oversized and hidden-format tool writes", async () => {
    const h = mounted();
    await h.start();
    const over = `${"é".repeat(4096)}x`;
    for (const [args, field] of [
      [{ ...post, why: over }, "why"],
      [{ ...post, title: "Cache\u202estrategy" }, "title"],
      [{ ...post, options: [{ ...options[0], label: "Write\u200bthrough" }, options[1]] }, "options[0].label"],
      [{ ...status, headline: "Cache\u2066planning" }, "headline"],
      [{ ...status, now: ["Measure\u2060writes"] }, "now[0]"],
    ] as const) {
      const refused = await h.run(args);
      expect(refused.isError, field).toBe(true);
      expect(refused.details).toMatchObject({ field });
    }
    const store = openProjectStore(h.manager);
    expect(store.list()).toEqual([]);
    expect(store.viewStatus()).toBeNull();
  });

  it("does not give database advice for an unexpected action error", async () => {
    const h = mounted("print", false);
    expect((await h.run(status)).details).toMatchObject({ version: 1 });
    const db = openDbAt(projectDbPath(), "worktree");
    try {
      db.prepare("UPDATE status_reports SET report_json = ?").run(JSON.stringify({ headline: "Cache planning", done: { length: 1 } }));
    } finally { db.close(); }
    await expect(h.run(view)).rejects.toThrow(/items\.map is not a function/);
  });

  it("keeps a native project resolution error distinct from a database-open failure", async () => {
    const h = mounted("print", false);
    const ctx = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getCwd: () => join(cwd, "missing-project") } };
    await expect(h.run(view, ctx)).rejects.toThrow(/ENOENT|no such file or directory/i);
  });

  it("points to /doctor when the project database cannot be opened", async () => {
    const h = mounted("print", false);
    mkdirSync(projectDbPath());
    expect(text(await h.run(view))).toContain("Session database unavailable. Run /doctor.");
  });

  it("points to /doctor for a SQLite read error on an open connection", () => {
    const db = openDbAt(projectDbPath(), "worktree");
    try {
      db.exec("DROP TABLE status_reports");
      const access = { store: openDecisionStore(db, "sqlite-error", { getSessionId: () => "sqlite-error", getEntries: () => [] }), canPost: false, onChange: () => {} };
      expect(executeDecisionAction({ action: "status", op: "view" }, access)).toEqual({ error: "Session database unavailable. Run /doctor." });
    } finally { db.close(); }
  });

  it("uses native scope even after a binding, and maps storage failures to /doctor", async () => {
    const h = mounted("print", false);
    expect(text(await h.run(view, { cwd, mode: "print" }))).toMatch(/session/i);
    const bound = join(cwd, "bound");
    mkdirSync(bound);
    execFileSync("git", ["init", "-q", bound]);
    const global = openGlobal();
    try { bindSession(global, h.id, bound); } finally { global.close(); }
    expect((await h.run(status)).details).toMatchObject({ version: 1 });
    expect(openProjectStore(h.manager).viewStatus()?.report.headline).toBe(status.headline);
    expect(existsSync(join(bound, ".spider", "project.db"))).toBe(false);
    const db = openDbAt(projectDbPath(), "worktree");
    try { db.exec("UPDATE status_reports SET report_json = 'not-json'"); } finally { db.close(); }
    expect(text(await h.run(view))).toContain("/doctor");
  });
});

describe("older decision and status tool results", () => {
  const body = (args: unknown, text: string, details?: unknown, expanded = false) => plain(renderSpiderResult({
    content: [{ type: "text", text }], details,
  }, { expanded }, theme, { args, iconStyle: "nerd" }).render(100));

  it("parses known receipts and reports without inventing timestamps or fields", () => {
    expect(body(post, "Posted D9: Choose a cache", { id: "D9", state: "open" }, true)).toBe("    D9 posted · Choose a cache");
    expect(body(withdraw, "Withdrew D9: Choose a cache\nReason: Moved to a new branch.")).toBe("    D9 withdrawn");
    expect(body(status, "Saved status report 7.\nCache planning\nNow:\n- Measure writes\nNext:\n- Compare options"))
      .toBe("    report 7 · Cache planning\n    0 done · 1 now · 1 next");
    expect(body(view, "Cache planning\nNow:\n- Measure writes\nNext:\n- Compare options"))
      .toBe("    report · Cache planning\n    0 done · 1 now · 1 next");
    expect(body(list, "Open decisions (1)\n\nD1: Choose a cache\nWhy: Compare approaches.\nQuestion: Which strategy?\n- A: Try cache.\nMulti-select: no. Waiting: yes.\n\nClosed decisions\n\nD2: Older decision (withdrawn)\nReason: No longer needed."))
      .toBe("    D1 open · Choose a cache · waiting\n    D2 withdrawn · Older decision");
  });

  it("keeps unfamiliar text readable and indented without terminal controls", () => {
    expect(body(status, "Unknown format\n\x1b]0;ignored title\x07Still shown.", { report: { now: null } }, true))
      .toBe("    Unknown format\n    Still shown.");
    expect(body(post, "Posted D9: Unexpected extra line\nNot a trusted receipt.", { id: "D8", state: "open" }))
      .toBe("    Posted D9: Unexpected extra line\n    Not a trusted receipt.");
  });
});
