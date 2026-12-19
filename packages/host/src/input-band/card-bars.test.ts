import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchSummaryMessageComponent, CompactionSummaryMessageComponent, CustomEditor, CustomMessageComponent, InteractiveMode, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent, Theme, initTheme } from "@earendil-works/pi-coding-agent";
import { Box, Container, KeybindingsManager, Markdown, Spacer, Text, TruncatedText, TUI_KEYBINDINGS, parseColor, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { flushLeft } from "@spider/ui";
import { installTranscriptBands } from "./transcript.js";
import { createHalfBox } from "./box.js";
import { withClickExpansion } from "../message-click-expansion.js";
import { installCompactionCard } from "./compaction-card.js";
import { installPendingBands } from "./pending.js";
import { createBandEditor } from "./editor.js";
import { renderCommandOutput, renderEscalationMessage, renderJobDone, renderOrganismEntry, renderSpiderCall, renderSpiderResult, renderSubagentDone } from "../render-result.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const host = { BranchSummaryMessageComponent, CompactionSummaryMessageComponent, CustomEditor, CustomMessageComponent, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent, Box, Markdown, Spacer, Text };
const tui = { requestRender() {} } as unknown as TUI;
let stop: () => void;
beforeEach(() => { vi.stubEnv("COLORTERM", "truecolor"); initTheme("dark", false); stop = installTranscriptBands(host, { inputBand: true, theme: () => theme, iconStyle: () => "text" }); });
afterEach(() => { stop(); vi.unstubAllEnvs(); });

function check(rows: readonly string[], color: "dim" | "success" | "error" | "warning" | "accent", width = 64) {
  const start = rows.findIndex(row => stripTerminalSequences(row).startsWith("▖"));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = rows.findIndex((row, i) => i > start && stripTerminalSequences(row).startsWith("▘"));
  expect(end).toBeGreaterThan(start);
  expect(rows[start]).toContain(theme.fg(color, "▖"));
  expect(stripTerminalSequences(rows[start + 1])).toMatch(/^▌ /u);
  for (const row of rows.slice(start + 1, end)) expect(row).toContain(theme.fg(color, "▌"));
  expect(rows[end]).toContain(theme.fg(color, "▘"));
  expect(rows.slice(start, end + 1).every(row => visibleWidth(row) === width)).toBe(true);
}
function tool(name: string, args: object) {
  return new ToolExecutionComponent(name, "id", args, {}, {
    renderCall: () => new Text(name, 0, 0),
    renderResult: (_result, { expanded }) => new Text(expanded ? "expanded" : "collapsed", 0, 0),
  }, tui, "/project");
}
function update(component: ToolExecutionComponent, details: unknown, isError = false, partial = false) {
  component.updateResult({ content: [], details, isError }, partial);
}

describe("solid tool title pills", () => {
  function expectTitle(rows: readonly string[], color: "dim" | "success" | "error" | "warning" | "accent", title: string) {
    check(rows, color);
    const pill = theme.style(` ${title} `, { fg: theme.colors[color], bg: parseColor("#101012"), bold: true, inverse: true });
    // The card reopens its own background immediately after the pill's reset.
    expect(rows.join("\n")).toContain(pill.slice(0, -"\x1b[39m".length));
  }
  function spiderCard(args: object, outputPad = 1, iconStyle?: "nerd" | "text") {
    return new ToolExecutionComponent("spider", "id", args, { outputPad }, {
      renderCall: (args, _theme, ctx) => flushLeft(renderSpiderCall(args, theme, { ...ctx, iconStyle })),
      renderResult: (result, options, _theme, ctx) => flushLeft(renderSpiderResult(result, options, theme, { ...ctx, iconStyle })),
    }, tui, "/project");
  }
  const execCard = (outputPad = 1) => spiderCard({ action: "exec", code: "true" }, outputPad);

  it("paints a cancelled chain launch title warning and labels the step", () => {
    const card = spiderCard({ action: "run", chain: [{ name: "build" }, { name: "check" }] }, 1, "text");
    update(card, { runs: [{ name: "build", agent: "worker", status: "cancelled" }] });
    const rows = card.render(64);
    expectTitle(rows, "warning", "◆  run");
    expect(rows.map(stripTerminalSequences).join("\n")).toContain("build · worker · cancelled");
  });

  function jobCard(details?: object, content = "Original notice for the agent.") {
    return new CustomMessageComponent({ role: "custom", customType: "spider.job_done", content, display: true, timestamp: 0, details },
      withClickExpansion((message, options) => renderJobDone(message, options, theme, "nerd")));
  }
  const plainRows = (card: { render(width: number): readonly string[] }, width = 64) =>
    card.render(width).map(row => stripTerminalSequences(row).trimEnd());

  it("renders a completed job and a remote exec on the same grid, with their own labels", () => {
    const code = "printf 'ready\\nnext\\n'";
    const on = "build.invalid";
    const exec = spiderCard({ action: "exec", code, on }, 1, "nerd");
    exec.updateResult({ content: [], details: { exitCode: 0, stdout: "ready\nnext\n" }, isError: false, durationMs: 12400 });
    const job = jobCard({ jobId: "fixture-job", machine: on, address: `${on}/t2`, commandPreview: code, exitCode: 0, reason: "exited", complete: true,
      card: { stdout: "ready\nnext", stderr: "", lineCount: 2, elapsedMs: 12400 }, localDirectory: "/fixture/logs", remoteDirectory: "/fixture/job" });
    const execRows = plainRows(exec);
    const jobRows = plainRows(job);
    const execTitle = execRows.find(row => row.includes("exec  on"))!;
    expect(execTitle).toBeDefined();
    expect(jobRows).toEqual(execRows.map(row => row === execTitle ? row.replace("exec", "job") : row));
    expect(execRows.slice(3, 9)).toEqual(["▌", `▌ $  ${code}`, "▌", "▌ \u{F012C}  exit 0 · 2 lines · 12.4s", "▌    ready", "▌    … 1 more"]);
    expectTitle(exec.render(64), "success", `${execTitle.split("  exec")[0].slice(2)}  exec`);
    expectTitle(job.render(64), "success", `${execTitle.split("  exec")[0].slice(2)}  job`);
    for (const [component, status, output] of [[exec, "exit 0", "next"], [job, "exit 0", "fixture-job"]] as const) {
      const rows = plainRows(component);
      const y = rows.findIndex(row => row.includes(status));
      const click: TuiMouseEvent = { type: "click", button: "left", x: 7, y, width: 64, height: rows.length,
        screenX: 7, screenY: y, shift: false, alt: false, ctrl: false };
      expect(component.handleMouse(click)).toMatchObject({ handled: true });
      expect(plainRows(component).slice(y).join("\n")).toContain(output);
    }
    expect(plainRows(job)).toContain("▌    next");
    expect(plainRows(job).join("\n")).toContain("address: build.invalid/t2");
    expect(plainRows(job).join("\n")).toContain("logs: /fixture/logs");
    expect(plainRows(job).join("\n")).toContain("remote receipt: /fixture/job/receipt.json");
    for (const component of [exec, job]) for (const width of [9, 24]) {
      expect(component.render(width).every(row => visibleWidth(row) <= width)).toBe(true);
    }
  });

  it("does not infer exit, command, count or duration from a legacy notice summary", () => {
    const card = jobCard({ machine: "build.invalid" }, "Partial output: first\nsecond");
    const collapsed = plainRows(card).join("\n");
    expect(collapsed).toContain("exit unknown");
    expect(collapsed).not.toMatch(/\$|exit 0|2 lines| ms|second/u);
    card.setExpanded(true);
    expect(plainRows(card).join("\n")).toContain("second");
  });

  it("keeps a partial capture visible without listing its rows as the job's total", () => {
    const job = jobCard({ machine: "build.invalid", reason: "signal", signal: 15, exitCode: null, complete: false,
      card: { stdout: "captured line", stderr: "warning", elapsedMs: 340, lineCount: 2 } });
    const collapsed = plainRows(job).join("\n");
    expect(collapsed).toContain("signal 15 · 340ms");
    expect(collapsed).toContain("captured line");
    expect(collapsed).not.toContain("2 lines");
    expectTitle(job.render(64), "error", "\u{F0BCA}  job");
    job.setExpanded(true);
    expect(plainRows(job).join("\n")).toContain("stderr:\n▌    warning");
  });

  it("reports a release timeout without claiming a spawn failure", () => {
    const job = jobCard({ reason: "release-timeout", exitCode: null, complete: true, card: { stdout: "", stderr: "", lineCount: 0 } });
    const rows = plainRows(job).join("\n");
    expect(rows).toContain("release timed out");
    expect(rows).not.toContain("spawn error");
  });

  it("preserves cancellation and exit-convention notes beside captured output", () => {
    const job = jobCard({ jobId: "fixture", exitCode: 143, reason: "exited", complete: true,
      card: { stdout: "ready", stderr: "", lineCount: 1 }, localDirectory: "/logs", remoteDirectory: "/remote" },
    "Job fixture on machine: exited; exit=143, signal=none.\nCancelled because caller crashed.\nExit 143 (SIGTERM convention).\nstdout:\nready\nLogs: /logs; remote receipt: /remote/receipt.json");
    job.setExpanded(true);
    const rows = plainRows(job).join("\n");
    expect(rows).toContain("Cancelled because caller crashed.");
    expect(rows).toContain("Exit 143 (SIGTERM convention).");
    expect(rows).toContain("ready");
  });

  it("uses stdout for the collapsed preview like exec, and does not invent an unknown count", () => {
    const job = jobCard({ exitCode: 0, reason: "exited", complete: true,
      card: { stdout: "out", stderr: "warning" }, localDirectory: "/logs" });
    const collapsed = plainRows(job).join("\n");
    expect(collapsed).toContain("out");
    expect(collapsed).not.toContain("warning");
    expect(collapsed).not.toContain("… 1 more");
    expect(collapsed).not.toMatch(/\d+ lines?/u);
    job.setExpanded(true);
    const expanded = plainRows(job).join("\n");
    expect(expanded).toContain("warning");
    expect(expanded).toContain("Output excerpt");
    expect(expanded).toContain("logs: /logs");
    expect(expanded).not.toMatch(/\d+ earlier output lines? hidden/u);
  });

  it("uses the notice content when incomplete capture only has a duration", () => {
    const job = jobCard({ exitCode: 0, reason: "exited", complete: false, card: { elapsedMs: 340 } }, "Remote output is incomplete.\nstdout:\ncaptured");
    expect(plainRows(job).join("\n")).toContain("340ms");
    job.setExpanded(true);
    expect(plainRows(job).join("\n")).toContain("Remote output is incomplete.");
    expect(plainRows(job).join("\n")).toContain("captured");
    expect(plainRows(job).join("\n")).toContain("Output may be incomplete");
  });

  it.each([[340, "340ms"], [138000, "2m 18s"], [11112000, "3h 5m 12s"]] as const)("shows completed exec duration %i but not a handoff duration", (durationMs, label) => {
    const card = execCard();
    card.updateResult({ content: [{ type: "text", text: "working" }], details: undefined, isError: false, durationMs }, true);
    expect(plainRows(card).join("\n")).toContain("running…");
    expect(plainRows(card).join("\n")).not.toContain(label);
    card.updateResult({ content: [], details: { exitCode: null, outcome: "timeout", pid: 7 }, isError: false, durationMs });
    expect(plainRows(card).join("\n")).not.toContain(label);
    card.updateResult({ content: [], details: { exitCode: 0, stdout: "yes" }, isError: false, durationMs });
    expect(plainRows(card).join("\n")).toContain(`exit 0 · 1 line · ${label}`);
  });

  it.each(["nerd", "text"] as const)("puts the %s ask and status receipts under their title pills", style => {
    const fixtures = [
      { action: "ask", op: "post", glyph: style === "nerd" ? "\uF24E" : "⚖", text: "D1 posted · Release notes", more: "Publish: Include package changes.",
        details: { id: "D1", title: "Release notes", state: "open", options: [{ label: "Publish", effect: "Include package changes." }] } },
      { action: "status", op: "set", glyph: style === "nerd" ? "\uEDA6" : "◆", text: "report 1 · Release notes", more: "Check the manifest",
        details: { version: 1, report: { headline: "Release notes", done: [], now: ["Check the manifest"], next: ["Publish"] } } },
    ];
    for (const { action, op, glyph, text, more, details } of fixtures) {
      const card = spiderCard({ action, op }, 1, style);
      update(card, details);
      for (const expanded of [false, true]) {
        card.setExpanded(expanded);
        const rendered = card.render(64);
        expectTitle(rendered, "dim", `${glyph}  ${action}`);
        const rows = rendered.map(row => stripTerminalSequences(row).trimEnd());
        const header = rows.findIndex(row => row.includes(`${action}  ${op}`));
        expect(rows.slice(header + 1, header + 3)).toEqual(["▌", `▌    ${text}`]);
        expect(rows.some(row => row.includes(more))).toBe(expanded);
      }
    }
  });

  it.each([0, 1])("aligns the tool card, queued hourglass, and editor on one grid with Pi padding %i", outputPad => {
    const restoreQueue = installPendingBands({ ...host, InteractiveMode, TruncatedText }, () => theme, () => "nerd");
    try {
      const queue = new Container();
      const mode = Object.assign(Object.create(InteractiveMode.prototype) as {
        updatePendingMessagesDisplay(): void;
      }, {
        pendingMessagesContainer: queue, pendingBashComponents: [], compactionQueuedMessages: [],
        runtimeHost: { session: { getSteeringMessages: () => ["Queued prompt"], getFollowUpMessages: () => [] } },
        getAppKeyDisplay: () => "alt+up",
      });
      mode.updatePendingMessagesDisplay();
      const identity = (text: string) => text;
      const editorTheme: EditorTheme = { borderColor: identity, selectList: {
        selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity,
      } };
      const Editor = createBandEditor(CustomEditor);
      const keys = new KeybindingsManager(TUI_KEYBINDINGS) as ConstructorParameters<typeof Editor>[2];
      const editor = new Editor({ terminal: { rows: 24 }, requestRender() {} } as unknown as TUI, editorTheme, keys, () => theme);
      editor.setText("Draft prompt");
      const width = 64;
      const chat = new Container();
      chat.addChild(execCard(outputPad));
      const rows = (component: { render(width: number): readonly string[] }) =>
        component.render(width).map(stripTerminalSequences).filter(row => row.trim());
      const [card, pending, input] = [rows(chat), rows(queue), rows(editor)];
      const column = (row: string, marker: string) => row.includes(marker) ? visibleWidth(row.slice(0, row.indexOf(marker))) : -1;
      const titleGlyph = /^\S (\S)/u.exec(card[1])?.[1] ?? "missing glyph";
      expect([column(card[1], titleGlyph), column(pending[1], "\u{F051F}"), column(input[1], "Draft")]).toEqual([2, 2, 2]);
      expect(column(card[1], "exec")).toBe(column(card.find(row => row.includes("true"))!, "true"));
      expect([card[0][0], pending[0][0], input[0][0]]).toEqual(["▖", "▖", "▖"]);
      expect([card[1][0], pending[1][0], input[1][0]]).toEqual(["▌", "▌", "▌"]);
      expect([card.at(-1)?.[0], input.at(-1)?.[0]]).toEqual(["▘", "▘"]);
    } finally { restoreQueue(); }
  });

  it.each([false, true])("leaves one blank row below a tool title with expansion %s", expanded => {
    const card = execCard();
    update(card, { exitCode: 0 });
    card.setExpanded(expanded);
    const rows = card.render(64).map(row => stripTerminalSequences(row).trimEnd());
    const header = rows.findIndex(row => row.includes("◆  exec"));
    expect(rows.slice(header + 1, header + 3)).toEqual(["▌", "▌ $  true"]);
    const answer = rows.findIndex(row => row.includes("exit 0"));
    expect(rows[answer - 1]).toBe("▌");
  });

  it("does not add a gap to a header-only card", () => {
    const card = tool("spider", { action: "ledger", op: "list", state: "active" });
    const rows = card.render(64).map(row => stripTerminalSequences(row).trimEnd());
    const header = rows.findIndex(row => row.includes("spider"));
    expect(rows[header + 1]).toBe(`▘${"▀".repeat(63)}`);
  });

  it.each(["read", "third_party"])("keeps the plain title and tight body for %s", name => {
    const card = tool(name, {});
    update(card, {});
    const rows = card.render(64).map(row => stripTerminalSequences(row).trimEnd());
    const header = rows.findIndex(row => row.includes(name));
    expect(rows[header]).toBe(`▌ ${name}`);
    expect(rows[header + 1]).toBe("▌ collapsed");
  });

  it("uses the gray bar color on a running subagent and an unfinished exec", () => {
    expectTitle(renderSubagentDone({ details: { status: "running", agent: "worker" } }, {}, theme, "text").render(64), "dim", "◆  run");
    expectTitle(execCard().render(64), "dim", "◆  exec");
  });
  it("uses the green bar color on a successful exec and a finished subagent", () => {
    const card = execCard();
    update(card, { exitCode: 0 });
    expectTitle(card.render(64), "success", "◆  exec");
    expectTitle(renderSubagentDone({ details: { status: "done", agent: "worker" } }, {}, theme, "text").render(64), "success", "◆  run");
  });
  it("recolors an existing exec title red on failure", () => {
    const card = execCard();
    card.render(64);
    update(card, { exitCode: 1 }, true);
    expectTitle(card.render(64), "error", "◆  exec");
  });
  it("uses the yellow bar color on a warning escalation", () => {
    const notice = renderEscalationMessage({ details: { severity: "warning", summary: "Check the settings" } }, {}, theme, "text");
    expectTitle(notice.render(64), "warning", "◆  escalation");
  });
  it("uses the accent bar color on the compaction title", () => {
    stop();
    const fullHost = { ...host, InteractiveMode };
    stop = installTranscriptBands(fullHost, { inputBand: true, theme: () => theme, iconStyle: () => "text" });
    const restore = installCompactionCard(fullHost, {
      theme: () => theme, iconStyle: () => "text", describe: () => ({ billing: () => ({ kind: "known", value: undefined }) }),
    });
    try {
      const summary = new CompactionSummaryMessageComponent({ role: "compactionSummary", summary: "Summary", tokensBefore: 100, timestamp: 0 });
      expectTitle(summary.render(64), "accent", "◐  compaction");
    } finally { restore(); }
  });
});

describe("transcript card bars", () => {
  it("aligns the sent-message bar and caret with card content", () => {
    const rows = new UserMessageComponent("Hello").render(64);
    expect(rows[0]).toContain(theme.fg("accent", "▖"));
    expect(stripTerminalSequences(rows[1]).trimEnd()).toBe("▌ ❯ Hello");
    expect(rows[2]).toContain(theme.fg("accent", "▘"));
    expect(rows.every(row => visibleWidth(row) === 64)).toBe(true);
  });
  it("translates sent-message clicks to the rendered Markdown and leaves other clicks unhandled", () => {
    const message = new UserMessageComponent("Hello");
    const markdown = message.children[0];
    let targetClicks = 0;
    markdown.handleMouse = event => {
      if (event.type !== "click" || event.x !== 1 || event.y !== 1 || event.width !== 61) return undefined;
      targetClicks++;
      return { handled: true };
    };
    const rows = message.render(64);
    const click = (x: number) => message.handleMouse({ type: "click", button: "left", x, y: 1, width: 64, height: rows.length, screenX: x, screenY: 1, shift: false, alt: false, ctrl: false });
    expect(click(3)).toBeUndefined();
    expect(click(4)).toMatchObject({ handled: true });
    expect(targetClicks).toBe(1);
  });
  it("repaints the same run card from running to success to failure", () => {
    const run = tool("spider", { action: "run", agent: "worker" });
    check(run.render(64), "dim");
    update(run, { run: { status: "done" } }); check(run.render(64), "success");
    update(run, { run: { status: "failed" } }); check(run.render(64), "error");
  });
  it("repaints the same exec card from running to success to failure", () => {
    const exec = tool("spider", { action: "exec", code: "true" });
    check(exec.render(64), "dim");
    update(exec, { exitCode: 0 }); check(exec.render(64), "success");
    update(exec, { exitCode: 1 }, true); check(exec.render(64), "error");
  });
  it.each([
    ["exec_file", { exitCode: 0 }, false, "success"],
    ["exec", { exitCode: null, backgrounded: true, outcome: "timeout", timedOut: true }, false, "dim"],
    ["exec", { exitCode: null, outcome: "signal" }, false, "error"],
    ["exec", { exitCode: 0, timedOut: true }, false, "error"],
    ["exec", {}, true, "error"],
    ["batch", [{ exitCode: 0 }, { exitCode: 0 }], false, "success"],
    ["batch", [{ exitCode: 0 }, { exitCode: 1 }], false, "error"],
    ["batch", [{ exitCode: 0 }, { exitCode: null }], false, "dim"],
  ] as const)("uses structured %s outcome for its bar", (action, details, isError, color) => {
    const card = tool("spider", { action, on: "remote.invalid" }); update(card, details, isError); check(card.render(64), color);
  });
  it("keeps a partial batch neutral until every command has a result", () => {
    const card = tool("spider", { action: "batch", commands: [{ code: "first" }, { code: "second" }] });
    update(card, [{ exitCode: 0 }]);
    check(card.render(64), "dim");
    update(card, [{ exitCode: 0 }, { exitCode: 0 }]);
    check(card.render(64), "success");
  });
  it("keeps a partial run update neutral until Pi marks it complete", () => {
    const card = tool("spider", { action: "run", agent: "worker" });
    update(card, { run: { status: "done" } }, false, true);
    check(card.render(64), "dim");
    update(card, { run: { status: "done" } });
    check(card.render(64), "success");
  });
  it.each([[false, "success"], [true, "error"]] as const)("colours bash's completed result", (isError, color) => {
    const card = tool("bash", { command: "true" }); check(card.render(64), "dim"); update(card, {}, isError); check(card.render(64), color);
  });
  it.each(["read", "write", "edit", "other"])('keeps %s neutral even on failure', name => {
    const card = tool(name, {}); update(card, {}, true); check(card.render(64), "dim");
  });
  it("keeps search neutral even on failure", () => { const card = tool("spider", { action: "search" }); update(card, {}, true); check(card.render(64), "dim"); });
  it("paints the fallback compaction card in the session accent", () => {
    const card = new CompactionSummaryMessageComponent({ role: "compactionSummary", summary: "Summary", tokensBefore: 100, timestamp: 0 });
    check(card.render(64), "accent");
  });
  it("paints the same neutral bar on built-in summary and custom cards", () => {
    const notice = new CustomMessageComponent({ role: "custom", customType: "notice", content: "Check", display: true, timestamp: 0 }, undefined);
    const branch = new BranchSummaryMessageComponent({ role: "branchSummary", fromId: "old", summary: "Summary", timestamp: 0 });
    const skill = new SkillInvocationMessageComponent({ name: "review", location: "/project", content: "Review", userMessage: undefined });
    for (const card of [notice, branch, skill, renderCommandOutput({ content: "Output" }, {}, theme, "text"),
      renderOrganismEntry({ data: { status: "failed", memoryStaged: 0, skillsStaged: 0, errors: [], modelCalls: 0, startedAt: 0, finishedAt: 0 } }, {}, theme, "text")]) {
      check(card.render(64), "dim");
    }
  });
  it.each(["text", "nerd"] as const)("keeps %s icon cards within narrow widths", style => {
    stop(); stop = installTranscriptBands(host, { inputBand: true, theme: () => theme, iconStyle: () => style });
    const card = tool("spider", { action: "exec" }); update(card, { exitCode: 0 });
    check(card.render(64), "success");
    for (let width = 1; width <= 20; width++) expect(card.render(width).every(row => visibleWidth(row) <= width), `${width} columns`).toBe(true);
    check(renderSubagentDone({ details: { status: "done", agent: "worker" } }, {}, theme, style).render(64), "success");
  });
  it("keeps a bar and a full gap when Pi requests zero tool padding", () => {
    const card = new ToolExecutionComponent("read", "id", {}, { outputPad: 0 }, {
      renderCall: () => new Text("read", 0, 0),
    }, tui, "/project");
    check(card.render(64), "dim");
  });
  it("keeps a bar and a full gap when Pi requests zero notification padding", () => {
    const card = renderEscalationMessage({ details: { severity: "question", summary: "Check" } }, { outputPad: 0 }, theme, "text");
    check(card.render(64), "warning");
  });
  it.each([["warning", "warning"], ["question", "warning"], ["blocked", "error"]] as const)("paints %s escalation", (severity, color) => {
    check(renderEscalationMessage({ details: { severity, summary: "Check" } }, {}, theme, "text").render(64), color);
  });
  it.each([["running", "dim"], ["done", "success"], ["failed", "error"], ["cancelled", "dim"], ["killed", "dim"]] as const)("paints %s completion", (status, color) => {
    check(renderSubagentDone({ details: { status, agent: "worker" } }, {}, theme, "text").render(64), color);
  });
  it.each([
    ["done", "running", "success"], ["done", "complete", "success"],
    ["done", "stopped", "error"], ["failed", "stopped", "error"], ["cancelled", "stopped", "warning"],
  ] as const)("paints chain step %s with chain %s", (status, outcome, color) => {
    const details = { status, agent: "worker", chain: { outcome, step: 1, total: 2, notStarted: ["next"] } };
    check(renderSubagentDone({ details }, {}, theme, "text").render(64), color);
  });
  it("paints a cancelled chain launch warning, without changing parallel runs", () => {
    const card = tool("spider", { action: "run", chain: [{ agent: "worker" }, { agent: "worker" }] });
    update(card, { runs: [{ status: "cancelled" }, { status: "pending" }] });
    check(card.render(64), "warning");
  });
  it.each([
    [["running"], "dim"], [["done"], "success"], [["failed"], "error"],
    [["done", "done"], "success"], [["done", "failed"], "error"],
    [["done", "running"], "dim"], [["done", "cancelled"], "dim"],
  ] as const)("colours run cards by every child status", (statuses, color) => {
    const card = tool("spider", { action: "run", tasks: statuses.map(() => ({ agent: "worker" })) });
    update(card, { runs: statuses.map(status => ({ status })) }); check(card.render(64), color);
  });
  it("reports a run tool error even when it carries a successful child", () => {
    const card = tool("spider", { action: "run", agent: "worker" });
    update(card, { run: { status: "done" } }, true);
    check(card.render(64), "error");
  });
  it("keeps a cancelled run neutral even when Pi marks the result as an error", () => {
    const card = tool("spider", { action: "run", agent: "worker" });
    update(card, { run: { status: "cancelled" } }, true);
    check(card.render(64), "dim");
  });
  it("keeps incomplete chain and expanded parallel results neutral", () => {
    for (const args of [{ action: "run", chain: [{}, {}] }, { action: "run", tasks: [{ agent: "worker", count: 2 }] }]) {
      const card = tool("spider", args); update(card, { runs: [{ status: "done" }] }); check(card.render(64), "dim");
    }
  });
  it("routes a custom card's shifted target before Pi's expansion click", () => {
    let actions = 0;
    const render = withClickExpansion((_message, { expanded }) => {
      const box = createHalfBox(1, text => theme.bg("customMessageBg", text), glyph => theme.fg("dim", glyph));
      const target: import("@earendil-works/pi-tui").Component = Object.assign(new Text(expanded ? "Expanded" : "Action", 0, 0), {
        handleMouse(event: import("@earendil-works/pi-tui").TuiMouseEvent) {
          if (event.type !== "click" || event.x !== 0 || event.y !== 0) return undefined;
          actions++;
          return { handled: true };
        },
      });
      box.addChild(target);
      return box;
    });
    const card = new CustomMessageComponent({ role: "custom", customType: "test", content: "", display: true, timestamp: 0 }, render);
    const rows = card.render(64);
    expect(stripTerminalSequences(rows[2])).toMatch(/^▌ Action/u);
    const click = (x: number) => card.handleMouse({ type: "click", button: "left", x, y: 2, width: 64, height: rows.length, screenX: x, screenY: 2, shift: false, alt: false, ctrl: false });
    expect(click(2)).toMatchObject({ handled: true });
    expect(actions).toBe(1);
    expect(stripTerminalSequences(card.render(64).join("\n"))).not.toContain("Expanded");
    expect(click(3)).toMatchObject({ handled: true });
    expect(stripTerminalSequences(card.render(64).join("\n"))).toContain("Expanded");
    expect(actions).toBe(1);
  });
  it("keeps distinct bar segments on joined cards and sends off-target clicks to Pi", () => {
    const first = tool("spider", { action: "exec" }), second = tool("spider", { action: "exec" });
    update(first, { exitCode: 0 }); update(second, { exitCode: 1 }, true);
    const root = new Container(); root.addChild(first); root.addChild(second);
    const rows = root.render(64); const plain = rows.map(stripTerminalSequences);
    const end = plain.findIndex(row => /^▘▀+$/u.test(row));
    expect(end).toBeGreaterThan(0);
    expect(rows[end]).toContain(theme.fg("success", "▘"));
    expect(rows[end + 1]).toContain(theme.fg("error", "▖"));
    expect(rows[end + 2]).toContain(theme.fg("error", "▌"));
    const y = plain.findIndex((row, i) => row.includes("collapsed") && i > end);
    expect(y).toBeGreaterThan(end);
    expect(root.handleMouse({ type: "click", button: "left", x: 10, y, width: 64, height: rows.length, screenX: 10, screenY: y, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
    expect(root.render(64).map(stripTerminalSequences).join("\n")).toContain("expanded");
  });
});
