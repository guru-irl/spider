import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  bindSession,
  migrate,
  openDb,
  openDbAt,
  openGlobal,
  paths,
  resolveProjectReadOnlyIn,
  type Db,
} from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import * as admission from "../roam/admission";
import spiderExtension from "../extension";
import { createHostSessionFixture, hostUnitPorts } from "../__tests__/fixtures/pi-events";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme";
import { renderSpiderResult } from "../render-result";
import { executeDecisionAction } from "./actions";
import { openDecisionStore } from "./store";

const options = [
  { label: "Write-through", effect: "Update the cache on each write." },
  { label: "No cache", effect: "Read the current value on every request." },
];
const validWhy = "The cache choice changes the write path and what clients see.";
const post = { action: "ask", op: "post", title: "Cache strategy", why: validWhy, question: "Which strategy?", options };
const list = { action: "ask", op: "list" };
const status = { action: "status", op: "set", headline: "Cache planning", done: [], now: ["Measure writes"], next: ["Choose a strategy"] } as const;
const view = { action: "status", op: "view" } as const;
const pr = { action: "status", op: "pr" } as const;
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
  function ledgerFixture(sessionId: string) {
    const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const globalDb = openDb(join(cwd, "catalog.db"));
    handles.push(globalDb);
    migrate(globalDb, "global", { machineId: machine, globalRoot: cwd });
    const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
    const db = openDb(project.dbPath);
    handles.push(db);
    migrate(db, "worktree", { machineId: machine, globalRoot: cwd });
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
    const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
    vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
      pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
      pi.on("session_shutdown", () => ports.setContext?.(undefined));
      return {
        inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
        close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
    });
    return { db, ports: { open: () => ({ db, project, globalDb }), schedule() {} } };
  }
  function mounted(mode = "tui", answerController = true, canPost = true, setupLedger?: typeof ledgerFixture) {
    const manager = SessionManager.inMemory(cwd);
    const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager, hasUI: mode !== "print" });
    const ctx = { ...fixture.ctx, mode, model: undefined, getContextUsage: () => undefined,
      sessionManager: { ...fixture.ctx.sessionManager, getCwd: () => manager.getCwd() },
      ui: { ...fixture.ctx.ui, custom: async () => undefined,
      theme: accentFixtureTheme(), setTheme: () => ({ success: true }), setWidget() {}, setFooter() {}, getEditorText: () => "" } };
    let tool!: Tool;
    let call = 0;
    fixture.pi.registerTool = ((definition: Tool & { name: string }) => {
      if (definition.name === "spider") tool = definition;
    }) as typeof fixture.pi.registerTool;
    const openStore = vi.fn((_cwd: string, sessionId: string) => {
      const db = openDbAt(projectDbPath(), "worktree");
      return { store: openDecisionStore(db, sessionId), close: () => db.close() };
    });
    const ledger = setupLedger?.(manager.getSessionId());
    spiderExtension(fixture.pi as never, { ...hostUnitPorts, ledger: ledger?.ports,
      decisions: answerController ? { openStore, canPost: () => canPost } : undefined });
    const emit = async (type: string, reason: string) => {
      // The switched store runs admission, compaction delivery, and Ledger only.
      const hooks = fixture.hooks.get(type) ?? [];
      for (const handler of ledger ? hooks.slice(0, 3) : hooks) await handler({ type, reason }, ctx);
    };
    shutdown.push(() => emit("session_shutdown", "quit"));
    return {
      tool, openStore, ctx, ledger, id: manager.getSessionId(), start: () => emit("session_start", "startup"),
      run: (args: Record<string, unknown>, context: unknown = ctx) => tool.execute(`decision-call-${++call}`, args, undefined, undefined, context),
    };
  }
  function openProjectStore(id: string) {
    const db = openDbAt(projectDbPath(), "worktree");
    handles.push(db);
    return openDecisionStore(db, id);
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
    for (const db of handles.splice(0)) if (db.raw.open) db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  });

  it("registers both actions and delivers their model text and cards", async () => {
    const h = mounted();
    const schema = h.tool.parameters.properties;
    expect(schema.action.enum).toEqual(expect.arrayContaining(["ask", "status"]));
    expect(schema.op.enum).toEqual(expect.arrayContaining(["post", "update", "withdraw", "set", "list", "view", "history", "refresh", "pr"]));
    for (const [field, rule] of [["title", /60/], ["why", /40/], ["options", /2 to 4/], ["reason", /withdraw/i]] as const) {
      expect(schema[field].description).toMatch(rule);
    }
    const validatedTool = { name: "spider", description: "Session decisions", parameters: h.tool.parameters } as Parameters<typeof validateToolArguments>[0];
    for (const payload of [post, view, { ...update, recommended: null }]) {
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
    openProjectStore(h.id).answer({ id: "D1", revision: 2, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." });
    expect((await h.run(list)).details).toEqual({ open: [], closed: [{ id: "D1", title: "Cache strategy", state: "answered", answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." }] });
    expect((await h.run(post)).details).toMatchObject({ id: "D2" });
    expect((await h.run({ ...withdraw, id: "D2" })).details).toEqual({ id: "D2", state: "withdrawn" });
    const history = await h.run(list);
    expect(history.details).toMatchObject({ open: [], closed: [{ id: "D2", state: "withdrawn", withdrawReason: "No longer needed." }, { id: "D1" }] });
    expect(text(history)).toContain("Keep counts fresh.");
    expect(text(await h.run(pr))).toContain("No pull requests.");
    expect(await h.run(view)).toMatchObject({ isError: false, details: { rows: [] }, content: [{ text: "No matching published report." }] });
  });

  it("refuses every report operation at the decision boundary without touching historical rows", () => {
    const store = openProjectStore("parent");
    const onChange = vi.fn();
    for (const args of [status, view, { ...view, op: "history" }, { ...view, op: "refresh" }]) {
      expect(executeDecisionAction(args, { store, canPost: true, onChange })).toMatchObject({ field: "op", error: expect.any(String) });
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(store.viewStatus()).toBeNull();
  });

  it("refuses report reads while native conversion readback is unfinished", async () => {
    const h = mounted("tui", true, true, ledgerFixture);
    await h.start();
    expect(await h.run(view)).toMatchObject({ isError: false, details: { rows: [] } });
    h.ledger!.db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run('["native-readback"]');
    h.ledger!.db.prepare("INSERT OR REPLACE INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run('["native-source"]', '{}');
    for (const args of [view, { ...view, op: "history" }, { ...view, op: "refresh" }]) {
      expect(await h.run(args)).toMatchObject({ isError: true, details: { rows: [] } });
    }
  });

  it.each(["tui", "rpc", "print"])("publishes and renders Ledger status independently of decisions in %s", async mode => {
    const h = mounted(mode, mode === "tui", true, ledgerFixture);
    const { db } = h.ledger!;
    const historical = { headline: "Earlier plan", done: [], now: ["Archive"], next: ["Review"] };
    db.prepare("INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, 7, ?, 1)")
      .run(h.id, JSON.stringify(historical));
    await h.start();
    expect(await h.run(view)).toMatchObject({ details: { rows: [] }, content: [{ text: "No matching published report." }] });
    for (const bad of [status, { ...view, extra: true }, { ...view, on: "other.invalid" }, { action: "status" }]) {
      expect(await h.run(bad)).toMatchObject({ isError: true, details: { rows: [] } });
    }
    const added = await h.run({ action: "ledger", op: "add", goal: "Plan caching", doneWhen: "Chosen", next: "Measure writes" });
    expect(added.details).toMatchObject({ rows: [expect.any(Object)] });
    const id = db.prepare("SELECT id FROM ledger_work").pluck().get();
    expect(id).toEqual(expect.any(String));
    const draft = { action: "status", op: "set", ownerRevision: 1, parts: [
      { kind: "overview", text: "Cache planning", unresolvedReviewCount: 0 },
      { kind: "section", id, sourceRevision: 1, text: "Measure writes", referenceIds: [] },
    ] };
    const saved = await h.run(draft);
    expect(saved.details).toEqual({ rows: [], requested: true });
    expect(text(saved)).not.toMatch(/saved|published/i);
    const card = (result: Result, args: unknown) => plain(h.tool.renderResult(result, { expanded: true }, theme, { args }).render(120));
    expect(card(saved, draft)).toContain("Report requested.");
    const viewed = await h.run(view);
    expect(viewed.details).toMatchObject({ rows: [{ id: "overview", info: { version: 1, newerFacts: false } }, { id }] });
    expect(text(viewed)).toContain("Cache planning");
    expect(text(viewed)).toContain("Measure writes");
    const rendered = card(viewed, view).replace(/\s+/gu, " ");
    expect(rendered).toContain("Cache planning");
    expect(rendered).toContain("Measure writes");
    expect(rendered).toMatch(/v1 published .*Z, newer facts: no/);
    expect(rendered).not.toContain(historical.headline);
    expect(openDecisionStore(db, h.id).viewStatus()).toEqual({ version: 7, createdAt: 1, report: historical });
    expect(h.openStore).not.toHaveBeenCalled();
  });

  it("renders historical status at the detail column and wraps expanded bullets under their text", () => {
    vi.spyOn(Date, "now").mockReturnValue(3_600_000);
    try {
      const args = { ...status, done: ["Collected a sample"], now: ["Measure cache reads across every region"], risks: ["Cold start"] };
      const { headline, done, now, next, risks } = args;
      const saved = { content: [], details: { version: 1, createdAt: 3_600_000, report: { headline, done, now, next, risks } }, isError: false };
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
      expect(plain(body(saved, view, false))).toBe("    report 1 · Cache planning · 12m ago\n    1 done · 1 now · 1 next");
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
    for (const args of [post, list, status, view, pr]) expect(text(await child.run(args))).toMatch(/report.*parent/i);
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
    expect(openProjectStore(h.id).list()).toEqual([]);
  });

  it("explains when a TUI has no ready decision answer controller", async () => {
    const h = mounted("tui", true, false);
    await h.start();
    const refused = text(await h.run(post));
    expect(refused).toMatch(/decisions are not available yet.*final reply/i);
    expect(refused).not.toContain("Nobody can answer");
    expect(openProjectStore(h.id).list()).toEqual([]);
  });

  it.each(["rpc", "print"])("keeps posting refused and native Ledger status available in %s", async mode => {
    const h = mounted(mode, false);
    await h.start();
    expect(text(await h.run(post))).toMatch(/nobody can answer.*final reply/i);
    expect(text(await h.run(pr))).toContain("No pull requests.");
    expect(await h.run(status)).toMatchObject({ isError: true, details: { rows: [] } });
    expect(await h.run(view)).toMatchObject({ isError: false, details: { rows: [] }, content: [{ text: "No matching published report." }] });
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
    expect(openProjectStore(h.id).list()).toHaveLength(8);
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
    const [row] = openProjectStore(h.id).list();
    expect(row).toMatchObject({ title: post.title, options, multiSelect: false, waiting: false, revision: 3 });
    expect(row.recommended).toBeUndefined();
    expect(text(await h.run({ ...pr, add: null, remove: undefined }))).toContain("No pull requests.");
  });

  it("refuses invalid fields before saving", async () => {
    const h = mounted();
    await h.start();
    const store = openProjectStore(h.id);
    await h.run(post);
    await h.run(post);
    await h.run({ ...withdraw, id: "D2" });
    const before = store.list();
    const opt = (patch: Record<string, unknown>) => [options[0], { ...options[1], ...patch }];
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...post, op: "bogus" }, "op"], [{ ...pr, add: "42" }, "add"],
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
      [{ ...pr, add: ["not a link"] }, "add[0]"], [{ ...pr, remove: [" "] }, "remove[0]"],
      [{ ...pr, headline: "not a report" }, "headline"],
      [{ ...post, cwd }, "cwd"], [{ ...pr, on: "other.invalid" }, "on"], [{ ...list, session: "other" }, "session"],
      [{ ...list, scope: "global" }, "scope"], [{ ...pr, extra: true }, "extra"],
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
    expect((await h.run({ ...pr, add: [], remove: [] })).isError).toBe(false);
  });

  it("does not give database advice for an unexpected action error", async () => {
    const h = mounted("print", false);
    openProjectStore(h.id).post({ title: post.title, why: validWhy, question: post.question, options, multiSelect: false, waiting: false });
    const db = openDbAt(projectDbPath(), "worktree");
    try { db.exec(`UPDATE decisions SET options_json = '{}'`); } finally { db.close(); }
    await expect(h.run(list)).rejects.toThrow(/options\.map is not a function/);
  });

  it("keeps a native project resolution error distinct from a database-open failure", async () => {
    const h = mounted("print", false);
    const ctx = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getCwd: () => join(cwd, "missing-project") } };
    await expect(h.run(pr, ctx)).rejects.toThrow(/ENOENT|no such file or directory/i);
  });

  it("points to /doctor when the project database cannot be opened", async () => {
    const h = mounted("print", false);
    mkdirSync(projectDbPath());
    expect(text(await h.run(pr))).toContain("Session database unavailable. Run /doctor.");
  });

  it("points to /doctor for a SQLite read error on an open connection", () => {
    const db = openDbAt(projectDbPath(), "worktree");
    try {
      db.exec("DROP TABLE status_pull_requests");
      const access = { store: openDecisionStore(db, "sqlite-error"), canPost: false, onChange: () => {} };
      expect(executeDecisionAction(pr, access)).toEqual({ error: "Session database unavailable. Run /doctor." });
    } finally { db.close(); }
  });

  it("uses native scope even after a binding, and maps storage failures to /doctor", async () => {
    const h = mounted("print", false);
    expect(text(await h.run(pr, { cwd, mode: "print" }))).toMatch(/session/i);
    const bound = join(cwd, "bound");
    mkdirSync(bound);
    execFileSync("git", ["init", "-q", bound]);
    const global = openGlobal();
    try { bindSession(global, h.id, bound); } finally { global.close(); }
    const url = "https://github.com/example/repo/pull/42";
    expect(text(await h.run({ ...pr, add: [url] }))).toContain("#42 title pending");
    const store = openProjectStore(h.id);
    expect(store.listPullRequests()).toMatchObject([{ ref: { url } }]);
    store.post({ title: post.title, why: validWhy, question: post.question, options, multiSelect: false, waiting: false });
    expect(existsSync(join(bound, ".spider", "project.db"))).toBe(false);
    const db = openDbAt(projectDbPath(), "worktree");
    try { db.exec("UPDATE decisions SET options_json = 'not-json'"); } finally { db.close(); }
    expect(text(await h.run(list))).toContain("/doctor");
    expect(text(await h.run(pr))).toContain("#42 title pending");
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
