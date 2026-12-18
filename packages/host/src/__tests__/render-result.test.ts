import { describe, it, expect } from "vitest";
import { Theme } from "@earendil-works/pi-coding-agent";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { Box, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { flushLeft } from "@spider/ui";
import { renderSpiderResult, renderSpiderCall, renderSubagentDone, renderCommandOutput, renderEscalationMessage } from "../render-result";
import { toToolResult } from "../result";
import type { StageResult } from "@spider/memory";

// Minimal fakes for pi's renderResult call shape. We only exercise the fields the
// dispatcher reads: result.content (model text), result.details (structured payload),
// context.args ({ action, sub/command }).
const opts = {} as any;
const theme = {} as any;
const mkCtx = (args: any) => ({ args }) as any;
const mkResult = (details: unknown, text = "") =>
  ({ content: text ? [{ type: "text", text }] : [], details }) as any;

/** Every renderer must return a valid pi Component: render(width) AND invalidate(). */
function assertComponent(c: any) {
  expect(c).toBeTruthy();
  expect(typeof c.render).toBe("function");
  expect(typeof c.invalidate).toBe("function");
  const lines = c.render(80);
  expect(Array.isArray(lines)).toBe(true);
}

describe("renderSpiderResult dispatcher", () => {
  it("remember → shows saved content + status, no duplicate glyph/rule header", () => {
    const details = { status: "active", uuid: "abc-123", content: "remember to hydrate", category: "reminder" } as StageResult;
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "remember" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).toContain("remember to hydrate");
    expect(text).toContain("stored");
    expect(text).not.toMatch(/─{3,}/);
  });

  it("recall → list of matches with a count, no duplicate glyph header", () => {
    const recs = [
      { uuid: "u1", category: "fact", content: "the sky is blue", link: null },
      { uuid: "u2", category: "fact", content: "grass is green", link: null },
    ];
    const c = renderSpiderResult(mkResult(recs), opts, theme, mkCtx({ action: "recall" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).not.toContain("🕸 recall"); // the tool title already carries the glyph
    expect(text).toContain("the sky is blue");
    expect(text).toContain("2 matches");
  });

  it("control sub=pending → pending panel", () => {
    const recs = [{ uuid: "p1", category: "fact", content: "pending item", link: null }];
    const c = renderSpiderResult(
      mkResult(recs),
      opts,
      theme,
      mkCtx({ action: "control", sub: "pending" }),
    );
    assertComponent(c);
    expect(c.render(80).join("\n")).toContain("pending item");
  });

  it("search → per-row view with count, title, kind and snippet", () => {
    const rows = [
      { key: "k1", kind: "memory", id: "1", title: "fact", snippet: "hello world" },
      { key: "k2", kind: "content", id: "2", title: "files", snippet: "learning.ts\nrun-memory.ts\nmore.ts", source: "pkg/x" },
    ];
    const c = renderSpiderResult(mkResult(rows), opts, theme, mkCtx({ action: "search" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).toMatch(/2 result/);
    expect(text).toContain("fact");
    expect(text).toContain("memory");
    expect(text).toContain("hello world");
    expect(text).not.toMatch(/🕸\s*🕸/); // no double glyph
    // multi-line snippet is flattened to a single content line (no bleed)
    const bleed = c.render(80).filter((l) => l.includes("run-memory.ts") && !l.includes("learning.ts"));
    expect(bleed).toHaveLength(0);
  });

  it("control models set shows shadowing ref and file; clear identifies its local scope", () => {
    const args = mkCtx({ action: "control", command: "models" });
    const set = renderSpiderResult(mkResult({ ok: true, role: "worker", ref: "prov/new", shadowedBy: { ref: "prov/old", file: "/fixture/.spider/config.json" } }), opts, theme, args);
    expect(set.render(140).join("\n")).toContain("prov/old");
    expect(set.render(140).join("\n")).toContain("/fixture/.spider/config.json");
    const clear = renderSpiderResult(mkResult({ ok: true, role: "worker", cleared: true }), opts, theme, args);
    expect(clear.render(140).join("\n")).toMatch(/clear.*worker.*local/i);
  });

  it("renders malformed local config warning beneath a successful global model set", () => {
    const c = renderSpiderResult(mkResult({ ok: true, role: "worker", ref: "prov/new", errors: ["cannot parse config file /fixture/.spider/config.json"] }), opts, theme, mkCtx({ action: "control", command: "models" }));
    const text = c.render(150).join("\n");
    expect(text).toContain("set worker");
    expect(text).toContain("/fixture/.spider/config.json");
  });

  it("control models clear without an override reports no local override", () => {
    const c = renderSpiderResult(mkResult({ ok: true, cleared: false, role: "worker" }), opts, theme, mkCtx({ action: "control", command: "models" }));
    expect(c.render(140).join("\n")).toMatch(/no local override.*worker/i);
  });

  it("shows malformed config paths in config and models views", () => {
    const errors = ["cannot parse config file /fixture/global/config.json: invalid JSON"];
    const config = renderSpiderResult(mkResult({ config: { "ui.footer": true }, errors }), opts, theme, mkCtx({ action: "control", command: "config" }));
    const models = renderSpiderResult(mkResult({ catalog: [], defaults: {}, errors }), opts, theme, mkCtx({ action: "control", command: "models" }));
    expect(config.render(150).join("\n")).toContain("/fixture/global/config.json");
    expect(models.render(150).join("\n")).toContain("/fixture/global/config.json");
  });

  it.each([
    { value: [], json: "[]" },
    { value: ["/a,one.ts", "/b.ts"], json: '["/a,one.ts","/b.ts"]' },
    { value: { worker: "provider/model" }, json: '{"worker":"provider/model"}' },
  ])("renders config get values as JSON: $json", ({ value, json }) => {
    const c = renderSpiderResult(mkResult({ key: "subagents.extensions", value, source: "global" }), opts, theme, mkCtx({ action: "control", command: "config" }));
    expect(c.render(160).join("\n")).toContain(json);
  });

  it.each([
    { value: [], json: "[]" },
    { value: ["/a,one.ts", "/b.ts"], json: '["/a,one.ts","/b.ts"]' },
    { value: { worker: "provider/model" }, json: '{"worker":"provider/model"}' },
  ])("renders config set confirmations as JSON: $json", ({ value, json }) => {
    const c = renderSpiderResult(mkResult({ ok: true, op: "set", key: "subagents.extensions", value, scope: "global" }), opts, theme, mkCtx({ action: "control", command: "config" }));
    expect(c.render(160).join("\n")).toContain(json);
  });

  it("control config set warns that footer changes from next session", () => {
    const c = renderSpiderResult(mkResult({ ok: true, key: "ui.footer", value: "false" }), opts, theme, mkCtx({ action: "control", command: "config" }));
    expect(c.render(140).join("\n")).toMatch(/next session/i);
  });

  it("control doctor → status line + aligned checks (no raw JSON, heading stripped)", () => {
    const details = {
      ok: true,
      lines: [
        "## spider doctor 🕸",
        "",
        "- better-sqlite3: loaded (journal_mode=wal)",
        "- sqlite-vec: loaded (vec0 vectors table ready)",
      ],
    };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "doctor" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).not.toMatch(/\{|"ok"|"lines"/); // NOT raw JSON
    expect(text).not.toContain("##");            // markdown heading dropped
    expect(text).toContain("✓");
    expect(text).toContain("better-sqlite3");
    expect(text).toContain("loaded");
  });

  it("control doctor → × status when ok is false", () => {
    const details = { ok: false, lines: ["- sqlite-vec: NOT loaded"] };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "doctor" }));
    assertComponent(c);
    expect(c.render(80).join("\n")).toContain("×");
  });

  it("control doctor does not invent success when ok evidence is absent (C-LOW)", () => {
    const c = renderSpiderResult(mkResult({ lines: [] }), opts, theme, mkCtx({ action: "control", command: "doctor" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toContain("○");
    expect(out).toContain("check status unknown");
    expect(out).not.toContain("all checks passed");
  });

  it("ledger list → work numbers, states and next actions instead of IDs or raw JSON", () => {
    const details = { rows: [
      { id: "work-a", text: "Write tests", info: { displayNumber: 1, state: "ongoing", revision: 2, next: "Run the suite" } },
      { id: "work-b", text: "Implement", info: { displayNumber: 2, state: "next", revision: 1, next: "Read the spec" } },
    ], cursor: "private-cursor" };
    const c = renderSpiderResult(mkResult(details, "work-a: Write tests\nwork-b: Implement\nCursor: private-cursor"),
      opts, theme, mkCtx({ action: "ledger", op: "list" }));
    assertComponent(c);
    expect(c.render(80)).toEqual([
      "    L1 · ongoing · Write tests", "    Next: Run the suite",
      "    L2 · next · Implement", "    Next: Read the spec", "    More available · use cursor",
    ]);
  });

  it("ledger add → receipt for only the affected work", () => {
    const details = { rows: [{ id: "work-c", text: "L3, revision 1", info: { displayNumber: 3, revision: 1, ownerRevision: 4 } }] };
    const c = renderSpiderResult(mkResult(details, "work-c: L3, revision 1"), opts, theme, mkCtx({ action: "ledger", op: "add" }));
    assertComponent(c);
    expect(c.render(80)).toEqual([" ✓  L3, revision 1"]);
  });

  it("ledger list distinguishes an empty page from incomplete coverage", () => {
    const list = (details: object) => renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "ledger", op: "list" })).render(80);
    expect(list({ rows: [] })).toEqual(["    No results."]);
    expect(list({ rows: [], incomplete: true })).toEqual([" ▲  Incomplete results.", "    No results in available coverage."]);
  });

  it("control stats → token-savings + rows + model table card (no raw JSON)", () => {
    const details = {
      tokenSavings: { indexedChunks: 100, estTokensSaved: 12000 },
      rowCounts: { memory: 42, todos: 8 },
      models: [{ model: "copilot/fast", calls: 2, okRate: 0.5, avgMs: 200, tokens: 1200 }],
    };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "stats" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toMatch(/token savings/);
    expect(out).toContain("12000");
    expect(out).toContain("memory");
    expect(out).toContain("copilot/fast");
    expect(out).not.toMatch(/\{|"tokenSavings"/); // NOT raw JSON
  });

  it("control models → tier-grouped catalog card with glyphs + defaults (no raw JSON)", () => {
    const E = (over: any) => ({ provider: "copilot", id: "m", tier: "standard", thinking: false, vision: false, ctx: 1, speed: 1, costHint: 1, available: true, ...over });
    const details = {
      catalog: [E({ id: "claude-sonnet-5", tier: "standard" }), E({ id: "gone", tier: "light", available: false })],
      defaults: { worker: "copilot/claude-sonnet-5" },
    };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "models" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toMatch(/light/);
    expect(out).toMatch(/standard/);
    expect(out).toContain("●");
    expect(out).toContain("○");
    expect(out).toContain("worker");
    expect(out).not.toMatch(/\{|"catalog"/); // NOT raw JSON
  });

  it("control config → group-labelled config view (no 🕸, no raw JSON)", () => {
    const details = { config: { "ui.footer": false } };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "config" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toMatch(/UI/);
    expect(out).toContain("false");
    expect(out).not.toContain("🕸");
    expect(out).not.toContain('"config":'); // Rows may contain JSON values, not a raw result envelope.
  });

  it("control insights → learning-graph card with nodes/edges/stats (no raw JSON)", () => {
    const details = {
      nodes: [{ id: "skill:tdd", label: "TDD", kind: "skill", category: "process" }, { id: "mem:u1", label: "prefers tabs", kind: "memory" }],
      edges: [{ source: "mem:u1", target: "skill:tdd" }],
      stats: { nodes: 2, edges: 1, linkedPct: 50 },
    };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "insights" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toMatch(/2 nodes/);
    expect(out).toContain("TDD");
    expect(out).toContain("prefers tabs → TDD");
    expect(out).not.toMatch(/mem:u1|skill:tdd/);
    expect(out).not.toMatch(/\{|"linkedPct"/); // NOT raw JSON
  });

  it("control migrate → migrate result panel (no raw JSON)", () => {
    const details = { dryRun: false, applied: true, moved: { memory: 3, skills: 1 }, ambiguous: [] };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "migrate" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toContain("3");
    expect(out).toMatch(/memory|skills/);
    expect(out).not.toMatch(/\{\s*"moved"/);
  });

  it("control memory status → active-memory list without internal identifiers or raw JSON", () => {
    const details = { entries: [{ uuid: "memory-to-review", category: "preference", content: "tabs over spaces" }], usage: 1234 };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "control", command: "memory", sub: "status" }));
    assertComponent(c);
    const out = c.render(80).join("\n");
    expect(out).toMatch(/1 active · 1234/);
    expect(out).toContain("preference");
    expect(out).toContain("tabs over spaces");
    expect(out).not.toContain("memory-to-review");
    expect(out).not.toMatch(/"entries"/);
  });

  it("fetch → index-style card with chunk count, url/source, no glyph, no raw JSON", () => {
    const details = { count: 2, chunks: 7, embedded: 7, urls: ["http://a", "http://b"], sources: ["a", "b"] };
    const c = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action: "fetch" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).toContain("7 chunks");
    expect(text).toMatch(/http:\/\/a|a source|2 source/);
    expect(text).not.toContain("🕸");
    expect(text).not.toMatch(/\{|"sources"/);
  });

  it("import → import summary panel", () => {
    const summary = { imported: 3, skipped: 1, staged: 5, committed: 2, perSession: [] };
    const c = renderSpiderResult(mkResult(summary), opts, theme, mkCtx({ action: "import" }));
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).toContain("import");
    expect(text).toContain("3");
  });

  it("DEFAULT (unmatched action) → text fallback from result.content", () => {
    const c = renderSpiderResult(
      mkResult({ anything: true }, "fallback output line 1\nfallback output line 2"),
      opts,
      theme,
      mkCtx({ action: "wait" }),
    );
    assertComponent(c);
    const text = c.render(80).join("\n");
    expect(text).toContain("fallback output line 1");
    expect(text).toContain("fallback output line 2");
  });

  it("always returns a Component (never undefined) even with no args", () => {
    const c = renderSpiderResult(mkResult(null, "plain"), opts, theme, mkCtx({}));
    assertComponent(c);
  });
});

const marker = { fg: (t: string, s: string) => `⟨${t}|${s}⟩`, bold: (s: string) => s, italic: (s: string) => s };

describe("saved todo receipts", () => {
  it.each([
    ["added", "Added #1: Check the manifest", "Check the manifest", true],
    ["duplicate", "Rejected as a duplicate of #1 in another session: Check the manifest", "Check the manifest", false],
    ["updated", "Merged into #1 in another session: Check the manifest", "Check the manifest\n\nValidate trailers", false],
    ["review_skipped", "Stored #1 (review skipped: reviewer unavailable): Check the manifest", "Check the manifest", true],
  ] as const)("shows the %s decision in collapsed and expanded cards", (status, label, text, current) => {
    const details = { status, seq: 1, text, done: false, current, session: current ? "current" : "other",
      ...(status === "review_skipped" ? { reviewSkipped: "reviewer unavailable" } : {}) };
    const receipt = label + (status === "updated" ? "\n\nValidate trailers" : "");
    const result = toToolResult({ text: receipt, display: receipt, details });
    expect(result.content).toEqual([{ type: "text", text: receipt }]);
    for (const expanded of [false, true]) {
      const out = renderSpiderResult(result, { expanded }, theme, mkCtx({ action: "todo", op: "add" })).render(120).join("\n");
      expect(out).toContain(label);
      if (expanded && status === "updated") expect(out).toContain("Validate trailers");
    }
  });

  const archived = { seq: 935, text: "Obsolete details", done: false, session: "session-id", name: "Release" };
  it.each([
    ["list", { todos: [archived], done: 31 }, "#935 Check the manifest\n31/32 completed"],
    ["list", { todos: [], done: 5 }, "(no open todos)\n5/5 completed"],
    ["list", { todos: [], done: 0 }, "(no todos)\n0/0 completed"],
    ["view", [{ name: "Release", current: false, todos: [archived], done: 2 }], "#935 Check the manifest\n2/3 completed · Release"],
    ["view", [{ name: "Release", current: true, todos: [archived] }], "#935 Check the manifest\n0/1 completed"],
    ["toggle", { ...archived, current: true }, "Reopened #935 Check the manifest"],
    ["remove", { ...archived, current: true }, "Removed #935 Check the manifest"],
  ] as const)("replays saved %s text without rebuilding a checklist (case %#)", (op, details, saved) => {
    for (const expanded of [false, true]) {
      const c = renderSpiderResult(mkResult(details, saved), { expanded }, theme, mkCtx({ action: "todo", op, session: "Release" }));
      expect(c.render(80)).toEqual(saved.split("\n").map(line => `    ${line}`));
    }
  });

  it("keeps historical JSON as text instead of interpreting its rows as live work", () => {
    const details = { todos: [{ seq: 1, text: "Archived", done: false }], done: 0 };
    const result = toToolResult({ details });
    const rows = renderSpiderResult(result, { expanded: true }, theme, mkCtx({ action: "todo", op: "list" })).render(100);
    expect(rows.map(line => line.trim())).toEqual(result.content[0].text.split("\n").map(line => line.trim()));
    expect(rows.join("")).toContain('"todos"');
  });

  it.each(["toggle", "remove"])("keeps a missing %s target an error rather than showing an empty list", op => {
    const error = 'todo: id "935" not found in session "beb58fc6-193f-4247-bb38-c59612f6985d"';
    const rows = renderSpiderResult(mkResult({ error }, error), opts, theme, mkCtx({ action: "todo", op })).render(80);
    expect(rows.join("\n")).toContain("the selected session");
    expect(rows.join("\n")).toContain('id "935" not found');
    expect(rows.join("\n")).not.toContain("beb58fc6");
    expect(rows.join("\n")).not.toContain("completed");
  });
});

describe("run block colors", () => {
  it.each([["running", "toolTitle", "●"], ["done", "success", "✓"], ["failed", "error", "×"], ["cancelled", "warning", "▲"]])("uses a distinct %s glyph without a status word", (status, color, glyph) => {
    const details = { runs: [{ name: "todo-hunt", agent: "worker", model: "openai/gpt-5", status }] };
    const out = renderSpiderResult({ details }, {}, marker, { args: { action: "run" } }).render(200)[0];
    expect(out).toContain(`⟨${color}|${glyph}⟩`);
    expect(out).not.toContain(status);
    expect(out).toContain("⟨accent|worker⟩");
  });
});

describe("run status rows", () => {
  const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
  const colorTheme = () => new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
  const layoutRun = { name: "audit", agent: "worker", model: "provider/Super Long Model", thinking: "high", token_count: 13616326, costText: "0.0 credits" };
  const renderRow = (status: string, width: number, expanded = false) =>
    stripTerminalSequences(renderSpiderResult({ details: { run: { ...layoutRun, status } } }, { expanded }, theme, mkCtx({ action: "run" })).render(width)[0]);

  it("uses the agent-row role palette with a real color-capable theme", () => {
    const render = (agent: string) => renderSpiderResult({ details: { run: { name: "audit", agent, status: "running" } } }, {}, colorTheme(), mkCtx({ action: "run" })).render(120)[0];
    expect(render("worker")).toContain("\x1b[38;2;130;170;255mworker");
    expect(render("reviewer")).toContain("\x1b[38;2;255;184;108mreviewer");
  });

  it("colors the role in the completion status row like the agent rows", () => {
    const row = (agent: string) => renderSubagentDone({ details: { name: "rcard", agent, status: "done" } }, {}, colorTheme())
      .render(120).find(line => stripTerminalSequences(line).includes("✓  rcard"))!;
    expect(row("worker")).toContain("\x1b[38;2;130;170;255mworker");
    expect(row("reviewer")).toContain("\x1b[38;2;255;184;108mreviewer");
    expect(stripTerminalSequences(row("worker"))).toContain("✓  rcard · worker");
  });

  it.each([73, 120])("right-aligns running and done metadata at %i columns", width => {
    const running = renderRow("running", width);
    const done = renderRow("done", width);
    expect(running).toMatch(/^ ●  audit · worker +Super Long Model · high$/u);
    expect(done).toMatch(/^ ✓  audit · worker · 13\.6M tokens · 0\.0 credits +Super Long Model · high$/u);
    expect(visibleWidth(running)).toBe(width);
    expect(visibleWidth(done)).toBe(width);
  });

  it.each([72, 120])("ends tool and completion metadata at the padded inner right edge at %i columns", width => {
    const run = { ...layoutRun, status: "done" };
    const box = new Box(1, 0);
    box.addChild(flushLeft(renderSpiderResult({ details: { run } }, {}, theme, mkCtx({ action: "run" })), true));
    const body = stripTerminalSequences(box.render(width)[0]).trimEnd();
    const notice = renderSubagentDone({ details: { ...run, tokenCount: run.token_count } }, {}, theme).render(width)
      .map(stripTerminalSequences).find(line => line.includes("Super Long Model"))!.trimEnd();
    for (const row of [body, notice]) {
      expect(row).toMatch(/Super Long Model · high$/u);
      expect(visibleWidth(row)).toBe(width - 1);
    }
  });

  it("drops usage, then thinking, then truncates the model as width shrinks", () => {
    expect(renderRow("done", 51)).toMatch(/^ ✓  audit · worker +Super Long Model · high$/u);
    expect(renderRow("done", 40)).toMatch(/^ ✓  audit · worker +Super Long Model$/u);
    expect(renderRow("done", 28)).toMatch(/^ ✓  audit · worker +Super Lo…$/u);
    expect(renderRow("running", 28)).toMatch(/^ ●  audit · worker +Super Lo…$/u);
    for (const width of [28, 40, 51]) expect(visibleWidth(renderRow("done", width))).toBe(width);
  });

  it("keeps expanded task and output wrapping without wrapping the metadata row", () => {
    const run = { ...layoutRun, status: "done", task: "An instruction that wraps over the available row width", result: "A result that also wraps over the available row width" };
    const lines = renderSpiderResult({ details: { run } }, { expanded: true }, theme, mkCtx({ action: "run" })).render(37);
    expect(lines[0]).toMatch(/^ ✓  audit · worker +Super Long Model$/u);
    expect(lines.slice(1).join(" ")).toContain("instruction that wraps");
    expect(lines.slice(1).join(" ")).toContain("result that also wraps");
    expect(lines.every(line => visibleWidth(line) <= 37)).toBe(true);
  });

  it("marks running work with a neutral glyph at the glyph column", () => {
    const details = { run: { name: "todo-hunt", agent: "worker", model: "openai/gpt-5", status: "running" } };
    const lines = renderSpiderResult({ details }, { expanded: false }, marker, mkCtx({ action: "run" })).render(120);
    expect(lines[0]).toMatch(/^ ⟨toolTitle\|●⟩\s*todo-hunt/u);
  });

  it("does not repeat the agent when the run has no name", () => {
    const details = { run: { agent: "worker", status: "running" } };
    const row = renderSpiderResult({ details }, {}, theme, mkCtx({ action: "run" })).render(120)[0];
    expect(row).toMatch(/^ ●  worker +—$/u);
    const msg = { details: { agent: "worker", status: "done", severity: "warning", summary: "Check the logs" } };
    expect(renderSubagentDone(msg, {}, theme).render(120).map(line => line.trimEnd()).join("\n")).toMatch(/\n ◆  run\n ✓  worker +—\n/u);
    expect(renderEscalationMessage(msg, {}, theme).render(120).map(line => line.trimEnd()).join("\n")).toContain("escalation · worker\n");
  });

  it("shows reply instructions in the waiting escalation card", () => {
    const runId = "2fa25ec1-45d4-4700-876f-14b73e783007";
    const rows = renderEscalationMessage({ details: { runId, severity: "question", summary: "Which option?", waiting: true } }, {}, theme).render(120);
    expect(rows.join("\n")).toContain("Waiting for your reply.");
    expect(rows.join("\n")).toContain(runId);
  });

  it("does not render a task or expansion hint for ANSI-only task text", () => {
    const details = { run: { agent: "worker", status: "running", task: "\x1b[31m  \x1b[0m" } };
    const text = renderSpiderResult({ details }, {}, theme, mkCtx({ action: "run" })).render(120).join("\n");
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("ctrl+o");
    expect(text).not.toContain("→");
  });

  it("marks the first output line separately from an expanded task continuation", () => {
    const details = { run: { name: "audit", agent: "worker", status: "done", task: "Check manifest\nRead logs", result: "Build failed\nManifest missing" } };
    const rows = renderSpiderResult({ details }, { expanded: true }, theme, mkCtx({ action: "run" })).render(120);
    expect(rows.slice(1)).toEqual([" ↳  Check manifest", "    Read logs", " ↑  Build failed", "    Manifest missing"]);
  });

  it("shows one named status row per run, with a blank line between runs", () => {
    const details = { runs: [
      { name: "tia-2", agent: "worker", model: "github-copilot/gpt-6.2-sol", status: "failed", thinking: "high", token_count: 13616326, costText: "0.0 credits", task: "Check the manifest\nRead the build logs" },
      { name: "audit", agent: "reviewer", model: "github-copilot/claude-opus-5.5", status: "running" },
    ] };
    const args = { action: "run", tasks: [{ agent: "worker" }, { agent: "reviewer" }] };
    const lines = renderSpiderResult({ details }, { expanded: true }, theme, mkCtx(args)).render(120);
    expect(lines[0]).toMatch(/^ ×  tia-2 · worker · 13\.6M tokens · 0\.0 credits +gpt-6\.2-sol · high$/u);
    expect(lines.slice(1, 4)).toEqual([" ↳  Check the manifest", "    Read the build logs", ""]);
    expect(lines[4]).toMatch(/^ ●  audit · reviewer +opus-5\.5$/u);
    expect(lines[0].length).toBe(120);
    expect(lines[4].length).toBe(120);
  });
});

  it("run block shows the thinking level after the model when present", () => {
    const details = { run: { name: "a", agent: "worker", model: "openai/gpt-5", thinking: "high", status: "running", task: "" } };
    const out = renderSpiderResult({ details }, { expanded: false }, marker, { args: { action: "run" } }).render(200).join("\n");
    expect(out).toContain("high");
  });

describe("exec: command shown on the call, output on the result", () => {
  const ith = { fg: (_t: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s };
  const call = (args: any, expanded = false) => renderSpiderCall(args, ith, { expanded }).render(200).join("\n");
  const body = (args: any, details: any, expanded: boolean) =>
    renderSpiderResult(mkResult(details), { expanded } as any, theme, mkCtx(args)).render(200).join("\n");

  // Reversed deliberately. The call renders when the tool is INVOKED, the result only when
  // the command EXITS — so keeping the command off the call made a long-running command
  // show as a bare "spider · exec" with no indication of what was running.
  it("puts the command ON the call, so it is visible while the command runs", () => {
    expect(call({ action: "exec", language: "shell", code: "echo hi; seq 1 20" })).toContain("echo hi");
    expect(call({ action: "exec_file", path: "packages/x/y.ts", code: "x" })).toContain("packages/x/y.ts");
    expect(call({ action: "batch", commands: [{ code: "echo one" }, { code: "echo two" }] })).toContain("echo one");
  });

  it("collapsed result carries the OUTPUT only — the call header already showed the command", () => {
    const out = body({ action: "exec", code: "cd /x\nnpm test\necho done" }, { stdout: "ok\n", exitCode: 0 }, false);
    expect(out).toContain("ok");
    // Mutation this catches: re-add the collapsed command block -> duplicates the call header.
    expect(out).not.toContain("cd /x");
    expect(out).not.toContain("echo done");
  });

  it("ctrl+o expands the full command (all lines)", () => {
    const out = call({ action: "exec", code: "cd /x\nnpm test\necho done" }, true);
    expect(out).toContain("cd /x");
    expect(out).toContain("npm test");
    expect(out).toContain("echo done");
  });

  it("exec_file path and batch labels appear when expanded", () => {
    expect(call({ action: "exec_file", path: "packages/x/y.ts", code: "x" }, true)).toContain("packages/x/y.ts");
    const b = call({ action: "batch", commands: [{ label: "one", code: "echo one" }, { label: "two", code: "echo two" }] }, true);
    expect(b).toContain("one");
    expect(b).toContain("two");
  });

  it("a genuinely null exitCode with NO backgrounded/backgroundJob (e.g. a resolved spawn-error, not a still-running detach) never renders as exit 0 / success either (M1)", () => {
    const out = body({ action: "exec", language: "shell", code: "/no/such/binary" }, { stdout: "", stderr: "spawn error", exitCode: null, timedOut: false }, false);
    expect(out).not.toMatch(/exit 0/);
    expect(out).not.toContain("✓");
  });

  it("a detached (backgrounded, exitCode:null) result never renders as exit 0 / success — it renders as detached/exit unknown", () => {
    const details = {
      stdout: "partial output so far\n", stderr: "", exitCode: null, timedOut: true, backgrounded: true,
      pid: 23161,
      backgroundJob: {
        id: "20260916T112055Z-a1b2c3d4",
        dir: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4",
        manifest: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/job.json",
        receipt: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/exit.json",
        logs: { stdout: "/p/.../stdout.log", stderr: "/p/.../stderr.log" },
      },
    };
    const out = body({ action: "exec", language: "shell", code: "npm run build" }, details, false);
    expect(out).not.toMatch(/exit 0/);
    expect(out).not.toContain("✓");
    expect(out).toMatch(/detached/i);
    expect(out).toMatch(/exit unknown|not known/i);
    expect(out).toContain("exit.json");
  });

  it("I-3: a verified-finished command with retained descendants renders the REAL exit code plus a retention disclosure, never the detached/unknown wording (`backgrounded` no longer overloaded)", () => {
    const details = {
      stdout: "PARENT_DONE\n", stderr: "", exitCode: 0, timedOut: false,
      retained: true, retainedReason: "process group may still have live members",
      backgroundJob: {
        id: "20260916T112055Z-a1b2c3d4",
        dir: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4",
        manifest: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/job.json",
        receipt: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/exit.json",
        logs: { stdout: "/p/.../stdout.log", stderr: "/p/.../stderr.log" },
      },
    };
    const out = body({ action: "exec", language: "shell", code: "(loop) & echo PARENT_DONE" }, details, false);
    expect(out).toContain("✓");
    expect(out).toMatch(/exit 0/);
    expect(out).not.toMatch(/detached/i);
    expect(out).not.toMatch(/exit unknown/i);
    expect(out).toMatch(/retained/i);
  });

  it("m-3: a retained result whose exitCode field is entirely ABSENT (not explicitly null — an executor-unreachable edge case) must never be coerced into a fabricated 'exit 0'", () => {
    const details: any = {
      stdout: "", stderr: "", timedOut: false,
      retained: true, retainedReason: "process group may still have live members",
      backgroundJob: {
        id: "20260916T112055Z-a1b2c3d4", dir: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4",
        manifest: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/job.json",
        receipt: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/exit.json",
        logs: { stdout: "/p/.../stdout.log", stderr: "/p/.../stderr.log" },
      },
    };
    // deliberately no `exitCode` key at all on `details`
    const out = body({ action: "exec", language: "shell", code: "x" }, details, false);
    expect(out).not.toMatch(/✓/);
    expect(out).not.toMatch(/exit 0\b/);
  });

  it("M-c: a genuinely unknown batch outcome (a null exitCode among the batch entries) never gets laundered into a fabricated definite failure (exit 1) — it renders as unknown", () => {
    const out = body(
      { action: "batch", commands: [{ code: "echo a" }, { code: "echo b" }] },
      [{ stdout: "a", exitCode: 0 }, { stdout: "", exitCode: null }],
      false,
    );
    expect(out).not.toMatch(/exit 1\b/);
    expect(out).toMatch(/unknown/i);
  });

  it("M-c: a batch outcome with a REAL nonzero failure still renders as a genuine failure (exit 1 preserved, not laundered into unknown)", () => {
    const out = body(
      { action: "batch", commands: [{ code: "echo a" }, { code: "false" }] },
      [{ stdout: "a", exitCode: 0 }, { stdout: "", exitCode: 1 }],
      false,
    );
    expect(out).toMatch(/exit 1\b/);
    expect(out).not.toMatch(/unknown/i);
  });

  it("F-1: a batch entry that died by signal is a KNOWN failure — never laundered into 'exit unknown', and the signal is named", () => {
    const out = body(
      { action: "batch", commands: [{ code: "echo a" }, { code: "kill -TERM $$" }] },
      [{ stdout: "a", exitCode: 0, outcome: "exited" }, { stdout: "", exitCode: null, outcome: "signal", signal: "SIGTERM" }],
      false,
    );
    expect(out).toContain("×");
    expect(out).toMatch(/signal/i);
    expect(out).not.toMatch(/exit unknown/i);
  });

  it("F-1: a batch entry that failed to spawn is a KNOWN failure, named 'spawn error', never 'exit unknown'", () => {
    const out = body(
      { action: "batch", commands: [{ code: "echo a" }, { code: "/no/such/binary" }] },
      [{ stdout: "a", exitCode: 0, outcome: "exited" }, { stdout: "", exitCode: null, outcome: "spawn-error" }],
      false,
    );
    expect(out).toContain("×");
    expect(out).toMatch(/spawn error/i);
    expect(out).not.toMatch(/exit unknown/i);
  });

  it("F-1 control: a genuinely unknown entry (outcome:'unknown', no signal/spawn-error anywhere in the batch) still renders neutrally, never a fabricated failure", () => {
    const out = body(
      { action: "batch", commands: [{ code: "echo a" }, { code: "b" }] },
      [{ stdout: "a", exitCode: 0, outcome: "exited" }, { stdout: "", exitCode: null, outcome: "unknown" }],
      false,
    );
    expect(out).not.toContain("×");
    expect(out).toMatch(/unknown/i);
  });

  it("F-1 mixed: a signal death AND a genuinely-unknown entry in the same batch disclose BOTH — fail+signal named, plus the unknown fact — never collapsed to one", () => {
    const out = body(
      { action: "batch", commands: [{ code: "a" }, { code: "b" }, { code: "c" }] },
      [
        { stdout: "", exitCode: null, outcome: "signal", signal: "SIGKILL" },
        { stdout: "", exitCode: null, outcome: "unknown" },
        { stdout: "a", exitCode: 0, outcome: "exited" },
      ],
      false,
    );
    expect(out).toContain("×");
    expect(out).toMatch(/signal/i);
    expect(out).toMatch(/unknown/i);
  });

  it("F-1: single-result signal-death path is unaffected by the batch aggregation fix", () => {
    const out = body(
      { action: "exec", language: "shell", code: "kill -TERM $$" },
      { stdout: "", stderr: "", exitCode: null, outcome: "signal", signal: "SIGTERM" },
      false,
    );
    expect(out).toContain("×");
    expect(out).toMatch(/signal/i);
  });

  // C-truthfulness.md H2 (also branch-review C-H2): the batch status line must never
  // fabricate an exit code no command in the batch produced, and must name every distinct
  // failure kind present — not just the first. Mirrors C-probe's P1/P2/P3e exactly.
  it("H-2: a numeric failure + a signal death in the SAME batch never fabricates 'exit 1' and names BOTH real failures", () => {
    const out = body(
      { action: "batch", commands: [{ code: "exit 2" }, { code: "kill -KILL $$" }] },
      [{ stdout: "x", exitCode: 2, outcome: "exited" }, { stdout: "", exitCode: null, outcome: "signal", signal: "SIGKILL" }],
      false,
    );
    expect(out).not.toMatch(/exit 1 /); // the old bug: fabricated "exit 1" (neither entry exited 1)
    expect(out).toMatch(/exit 2/);       // the REAL numeric failure
    expect(out).toMatch(/signal SIGKILL/); // AND the signal death — not silently dropped
  });

  it("H-2: a SINGLE-command batch that exits 127 forwards its OWN real code — no aggregation excuse for fabricating 'exit 1'", () => {
    const out = body(
      { action: "batch", commands: [{ code: "exit 127" }] },
      [{ stdout: "", exitCode: 127, outcome: "exited" }],
      false,
    );
    expect(out).toMatch(/exit 127\b/);
    expect(out).not.toMatch(/exit 1 /);
  });

  it("H-2: two DIFFERENT signal deaths in the same batch are BOTH named — not just the first", () => {
    const out = body(
      { action: "batch", commands: [{ code: "a" }, { code: "b" }] },
      [{ stdout: "", exitCode: null, outcome: "signal", signal: "SIGSEGV" }, { stdout: "", exitCode: null, outcome: "signal", signal: "SIGKILL" }],
      false,
    );
    expect(out).toMatch(/SIGSEGV/);
    expect(out).toMatch(/SIGKILL/);
  });

  it("H-2: multiple entries that all exit with the SAME real numeric code still honestly report that shared code (not null, not a different fabricated one)", () => {
    const out = body(
      { action: "batch", commands: [{ code: "exit 3" }, { code: "exit 3" }] },
      [{ stdout: "", exitCode: 3, outcome: "exited" }, { stdout: "", exitCode: 3, outcome: "exited" }],
      false,
    );
    expect(out).toMatch(/exit 3\b/);
  });

  // A-H1 (branch-review A-architecture.md): render-result.ts's OWN batch classification of
  // "known failure outcome" omitted `aborted`, diverging from runExec's set (signal |
  // spawn-error | aborted). Single-sourced against `@spider/context`'s `isKnownFailureOutcome`.
  it("A-H1: an ABORTED batch entry alongside a different failure kind is named 'aborted', not reduced to a bare exit code (matches runExec's own known-outcome set)", () => {
    const out = body(
      { action: "batch", commands: [{ code: "a" }, { code: "b" }] },
      [{ stdout: "", exitCode: 137, outcome: "aborted" }, { stdout: "", exitCode: null, outcome: "signal", signal: "SIGKILL" }],
      false,
    );
    expect(out).toMatch(/aborted/i);
    expect(out).toMatch(/signal SIGKILL/);
  });
});

describe("renderSpiderCall bold commands (UI standard)", () => {
  const ith = { fg: (_t: string, s: string) => s, bold: (s: string) => `«${s}»`, italic: (s: string) => `italic(${s})` };
  const call = (args: any) => renderSpiderCall(args, ith, {}).render(200).join("\n");
  it("identifies the memory subject and operation in control titles", () => {
    expect(call({ action: "control", command: "memory", sub: "status" })).toContain("«control» · memory · status");
    expect(call({ action: "control", command: "memory", sub: "pending" })).toContain("«control» · memory · pending");
    expect(call({ action: "control", command: "doctor" })).toContain("«control» · doctor");
  });

  it("bolds the action verb for every command", () => {
    expect(call({ action: "remember" })).toContain("«remember»");
    expect(call({ action: "recall" })).toContain("«recall»");
    expect(call({ action: "search" })).toContain("«search»");
    expect(call({ action: "run" })).toContain("«run»");           // single
    expect(call({ action: "run", tasks: [{}, {}], async: true })).toContain("«run» · parallel · 2 started");
    expect(call({ action: "control", command: "memory" })).toContain("«control»");
  });
});

describe("plain-text card alignment", () => {
  it("starts styled fallback text in column 4 while retaining its style", () => {
    const component = renderSpiderResult(mkResult({}, "\x1b[31m  red\x1b[0m\n  second"), { expanded: true }, theme, mkCtx({ action: "loop" }));
    const rows = component.render(80);
    expect(rows.map(stripTerminalSequences)).toEqual(["    red", "    second"]);
    expect(rows[0]).toContain("\x1b[31m");
  });

  it.each(["loop", "schedule", "other"])("starts each %s row in column 4", action => {
    const component = renderSpiderResult(mkResult({}, "\n  first line\n  second line"), opts, theme, mkCtx({ action }));
    expect(component.render(80)).toEqual(["    first line", "    second line"]);
  });
});

describe("run block output truncation (ctrl+o)", () => {
  it("collapses subagent output to 2 lines and shows all when expanded", () => {
    const details = { run: { name: "a", agent: "worker", status: "done", result: "line1\nline2\nline3\nline4" } };
    const collapsed = renderSpiderResult({ details }, { expanded: false }, marker, { args: { action: "run" } }).render(200).join("\n");
    expect(collapsed).toContain("line1");
    expect(collapsed).toContain("line2");
    expect(collapsed).not.toContain("line4");
    expect(collapsed).toContain("more lines");
    expect(collapsed).not.toContain("ctrl+o");
    const expanded = renderSpiderResult({ details }, { expanded: true }, marker, { args: { action: "run" } }).render(200).join("\n");
    expect(expanded).toContain("line4");
  });
});

describe("renderSubagentDone transcript renderer (ctrl+o)", () => {
  const th = { fg: (_t: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => `«${s}»`, bg: (tok: string, s: string) => `[${tok}]${s}` };
  const msg = { customType: "spider.subagent_done", details: { name: "bravo-worker", agent: "worker", model: "github-copilot/claude-opus-4.8", status: "done", output: "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8" } };
  it.each([
    ["done", "✓", undefined],
    ["failed", "×", undefined],
    ["done", "✓", { outcome: "complete", step: 3, total: 3, notStarted: [] }],
  ])("shows a %s completion status, subject, and model on one row", (status, glyph, chain) => {
    const details = { name: "build", agent: "worker", model: "github-copilot/gpt-6.2-sol", thinking: "high", status, output: "Package built successfully.", chain };
    const rows = renderSubagentDone({ details }, {}, theme).render(100).map(line => stripTerminalSequences(line).trimEnd());
    expect(rows).toContain(chain ? " ◆  run · step 3 of 3" : " ◆  run");
    expect(rows).not.toContain(" ◆  run · build · worker");
    expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^ ${chain ? " 3" : glyph}  build · worker +gpt-6\\.2-sol · high$`, "u")));
    expect(rows).not.toContain(`    ${glyph}`);
    expect(rows).toContain(chain ? "     ↑  Package built successfully." : " ↑  Package built successfully.");
    if (chain) expect(rows).toContain("     chain complete");
  });
  it("shows a completion title, status, and two hanging output lines", () => {
    const msg = { details: { name: "tia-2", agent: "worker", model: "github-copilot/gpt-6.2-sol", thinking: "high", status: "failed", tokenCount: 13616326, costText: "0.0 credits", output: "line one\nline two\nline three" } };
    const rows = renderSubagentDone(msg, {}, theme).render(120).map(line => line.trimEnd());
    expect(rows).toEqual([
      "", " ◆  run",
      expect.stringMatching(/^ ×  tia-2 · worker · 13\.6M tokens · 0\.0 credits +gpt-6\.2-sol · high$/u),
      " ↑  line one", "    line two", "    … 1 more line", "",
    ]);
    const expanded = renderSubagentDone(msg, { expanded: true }, theme).render(120).map(line => line.trimEnd());
    expect(expanded.slice(3, -1)).toEqual([" ↑  line one", "    line two", "    line three"]);
  });
  it.each([["done", "toolSuccessBg"], ["failed", "toolErrorBg"], ["cancelled", "toolPendingBg"]])("paints the %s shell", (status, background) => {
    const out = renderSubagentDone({ ...msg, details: { ...msg.details, status } }, {}, th).render(200).join("\n");
    expect(out).toContain(`[${background}]`);
  });
  it("does not invent done/success when status evidence is absent (C-LOW)", () => {
    const { status: _status, ...withoutStatus } = msg.details;
    const out = renderSubagentDone({ ...msg, details: withoutStatus }, { expanded: false }, th).render(200).join("\n");
    expect(out).toContain("○");
    expect(out).not.toContain("unknown");
    expect(out).toContain("[toolPendingBg]");
    expect(out).not.toContain("[toolSuccessBg]");
  });
  it("shows the COMPLETE output when expanded", () => {
    const out = renderSubagentDone(msg, { expanded: true }, th).render(200).join("\n");
    expect(out).toContain("l8");
    expect(out).not.toContain("ctrl+o to expand");
  });
  it.each([
    [{ outcome: "complete", step: 3, total: 3, notStarted: [] }, "chain complete"],
    [{ outcome: "stopped", step: 2, total: 3, notStarted: ["check"], cause: "provider failed" }, "chain stopped at step 2 of 3: provider failed"],
  ])("renders the chain outcome without expanding the step output", (chain, headline) => {
    const out = renderSubagentDone({ ...msg, details: { ...msg.details, chain } }, { expanded: false }, th).render(200).join("\n");
    expect(out).toContain(headline);
    expect(out).toContain("bravo-worker");
    expect(out).not.toContain("l8");
    expect(out).not.toContain("ctrl+o");
  });
});

describe("renderCommandOutput (slash-command transcript message)", () => {
  const th = { fg: (_t: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => `«${s}»`, bg: (tok: string, s: string) => `[${tok}]${s}` };
  it.each([
    ["string", "First line\nSecond line"],
    ["text blocks", [{ type: "text", text: "First line" }, { type: "text", text: "Second line" }]],
  ])("renders %s content without details instead of an empty object", (_kind, content) => {
    const output = renderCommandOutput({ customType: "spider.command", content }, { expanded: true }, {}).render(80).join("\n");
    expect(output).toContain("/  command");
    expect(output).toContain("First line");
    expect(output).toContain("Second line");
    expect(output).not.toContain("{}");
  });

  it.each([
    ["content-only", { content: "First line\nA long line of words that must wrap across the available width\nThird line\nFourth line\nFifth line\nSixth line\nFinal line" }, "command"],
    ["named command", { content: "First line\nA long line of words that must wrap across the available width\nThird line\nFourth line\nFifth line\nSixth line\nFinal line", details: { args: { command: "herdr-setup" }, result: { text: "First line\nA long line of words that must wrap across the available width\nThird line\nFourth line\nFifth line\nSixth line\nFinal line" } } }, "herdr-setup"],
  ])("collapses and expands %s output with hanging wrapped rows", (_kind, message, title) => {
    const collapsed = renderCommandOutput(message, { expanded: false }, {}).render(30).map(line => line.trimEnd());
    const expanded = renderCommandOutput(message, { expanded: true }, {}).render(30).map(line => line.trimEnd());
    expect(expanded.join("\n")).toContain(`/  ${title}`);
    expect(collapsed.join("\n")).toContain("more");
    expect(collapsed.join("\n")).not.toContain("Final line");
    expect(expanded.join("\n")).toContain("Final line");
    expect(expanded.some(line => /^ {4}\S/.test(line))).toBe(true); // continuation at column 4
    expect(expanded.every(line => line.length <= 30)).toBe(true);
  });

  it("renders themed through the tool renderers (doctor): slash header + tool shell + checks, no raw JSON", () => {
    const msg = { customType: "spider.command", content: "spider doctor", details: { args: { action: "control", command: "doctor" }, result: { ok: true, lines: ["## spider doctor", "- better-sqlite3: loaded (wal)"] } } };
    const out = (renderCommandOutput(msg, { expanded: false }, th).render(120) as string[]).join("\n");
    expect(out).toContain("/  control");
    expect(out).toContain("doctor");            // command in the header
    expect(out).toContain("better-sqlite3: loaded"); // themed doctor body (via renderSpiderResult)
    expect(out).toContain("[toolSuccessBg]");   // painted in the tool-success shell
    expect(out).not.toMatch(/\{\s*"/);          // no raw JSON
  });
});

// The call header is what the user sees WHILE the command runs; the result only
// arrives after it finishes. Putting the command in the result body meant a long
// command showed as a bare "spider · exec" spinner with no indication of what was
// running. The command belongs on the call.
describe("renderSpiderCall shows the command while it runs", () => {
  const titleTheme = {
    fg: (token: string, text: string) => `⟨${token}|${text}⟩`,
    bold: (text: string) => `**${text}**`,
    italic: (text: string) => `«${text}»`,
  };

  it.each(["exec", "exec_file", "batch"])("%s names the destination in the styled call title", (action) => {
    const args = { action, on: "Alpha.Build.invalid", code: "echo hello", path: "input.txt", commands: [{ code: "echo hello" }] };
    const title = renderSpiderCall(args, titleTheme, {}).render(200)[0];
    expect(title).toContain(`⟨toolTitle|**${action}**⟩ ⟨toolTitle|· on Alpha.Build.invalid⟩`);
  });

  it.each(["exec", "exec_file", "batch"])("local %s uses the right text icon", (action) => {
    const title = renderSpiderCall({ action }, titleTheme, {}).render(200)[0];
    expect(title).toBe(` ⟨toolTitle|◆ ⟩ ⟨toolTitle|**${action}**⟩`);
  });

  it("keeps local title behavior for shared arguments while naming a remote destination", () => {
    const local = renderSpiderCall({ action: "exec", command: "doctor" }, titleTheme, {}).render(200)[0];
    const remote = renderSpiderCall({ action: "exec", command: "doctor", on: "Alpha.Build.invalid" }, titleTheme, {}).render(200)[0];
    expect(local).toContain("⟨toolTitle|**exec**⟩ ⟨toolTitle|· doctor⟩");
    expect(remote).toContain("⟨toolTitle|**exec**⟩ ⟨toolTitle|· on Alpha.Build.invalid⟩");
  });

  it("does not add the destination to unrelated actions", () => {
    const title = renderSpiderCall({ action: "search", on: "Alpha.Build.invalid" }, titleTheme, {}).render(200)[0];
    expect(title).not.toContain("Alpha.Build.invalid");
  });

  it("keeps the destination in a completed remote command transcript without a duplicate header", () => {
    const args = { action: "exec", on: "Alpha.Build.invalid", code: "echo hello" };
    const msg = { details: { args, result: { details: { stdout: "hello", stderr: "", exitCode: 0 } } } };
    const output = renderCommandOutput(msg, { expanded: false }, {}).render(120).join("\n");
    expect(output).toContain("/  exec · on Alpha.Build.invalid");
    expect(output.match(/Alpha\.Build\.invalid/g)).toHaveLength(1);
    expect(output).toContain("hello");
  });

  it("exec → the call header carries the command text", () => {
    const c = renderSpiderCall({ action: "exec", language: "shell", code: "npm run build" }, theme, {});
    assertComponent(c);
    const text = c.render(80).join("\n");
    // Mutation this catches: revert renderCall to the bare verb -> fails.
    expect(text).toContain("npm run build");
  });

  it("exec_file → the call header carries the path", () => {
    const c = renderSpiderCall({ action: "exec_file", path: "scripts/migrate.ts" }, theme, {});
    const text = c.render(80).join("\n");
    expect(text).toContain("scripts/migrate.ts");
  });

  it("batch → the call header lists the commands", () => {
    const c = renderSpiderCall({ action: "batch", commands: [
      { language: "shell", code: "npm test" },
      { language: "shell", code: "npm run lint" },
    ] }, theme, {});
    const text = c.render(80).join("\n");
    expect(text).toContain("npm test");
    expect(text).toContain("npm run lint");
  });

  it("multi-line code → shows the first line, notes the rest, never floods the header", () => {
    const code = ["set -e", "npm ci", "npm run build", "npm test"].join("\n");
    const c = renderSpiderCall({ action: "exec", language: "shell", code }, theme, {});
    const lines = c.render(80);
    expect(lines.join("\n")).toContain("set -e");
    expect(lines.length).toBeLessThanOrEqual(4);
  });

  it("non-exec actions keep the bare verb (no regression)", () => {
    const c = renderSpiderCall({ action: "remember", content: "x" }, theme, {});
    const text = c.render(80).join("\n");
    expect(text).toContain("remember");
  });
});

describe("saved todo mutation results", () => {
  it("todo remove identifies the removed item and resolved session rather than a live checklist", () => {
    const details = { seq: 2, text: "obsolete", done: false, session: "previous-session", name: "Cleanup" };
    const c = renderSpiderResult(mkResult(details, "Removed #2 obsolete from Cleanup"), opts, theme,
      mkCtx({ action: "todo", op: "remove", session: "previous" }));
    const text = c.render(100).join("\n");
    expect(text).toMatch(/removed.*#2.*obsolete/i);
    expect(text).toContain("from Cleanup");
    expect(text).not.toContain("previous-session");
    expect(text).not.toContain("completed");
  });

  it("todo toggle shows the completed item without exposing its session id", () => {
    const details = { seq: 2, text: "leftover", done: true, session: "previous-session", name: "Cleanup" };
    const c = renderSpiderResult(mkResult(details, "Completed #2: leftover"), opts, theme,
      mkCtx({ action: "todo", op: "toggle", session: "previous" }));
    const text = c.render(100).join("\n");
    expect(text).toBe("    Completed #2: leftover");
  });

  it.each([{ removed: 1, kept: 2 }, { removed: 3, kept: 0 }])("todo clear displays counts %j", (details) => {
    const saved = `Removed ${details.removed} todos; kept ${details.kept} open todos`;
    const c = renderSpiderResult(mkResult(details, saved), opts, theme, mkCtx({ action: "todo", op: "clear" }));
    expect(c.render(100)).toEqual([`    ${saved}`]);
  });
});


it.each(["run", "remember"])("%s rendering shows a thinking cap plainly", action => {
  const notice = "thinking capped: requested max, model supports up to xhigh; using xhigh";
  const details = { run: { agent: "worker", thinking: "xhigh", status: "running" }, status: "active", uuid: "fixture", content: "fixture", category: "convention", thinkingDiagnostics: [{ requested: "max", effective: "xhigh", notice }] };
  const component = renderSpiderResult(mkResult(details), opts, theme, mkCtx({ action }));
  expect(component.render(140).join("\n")).toContain(notice);
});

it("labels a waiting run card without terminal usage", () => {
  const details = { run: { name: "choose", agent: "worker", status: "waiting", task: "Choose a design.", token_count: 140, costText: "9.8 AIC" } };
  const output = renderSpiderResult({ details }, {}, theme, mkCtx({ action: "run" })).render(100).map(stripTerminalSequences).join("\n");
  expect(output).toMatch(/\?.*choose.*waiting/);
  expect(output).not.toMatch(/tokens|9\.8 AIC/);
});
