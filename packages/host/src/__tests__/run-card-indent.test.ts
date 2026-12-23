import { describe, expect, it } from "vitest";
import { Box, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { flushLeft, icon, type IconStyle } from "@spider/ui";
import type { ToolReply } from "@spider/ledger";
import { renderSpiderCall, renderSpiderResult, renderSubagentDone } from "../render-result";

const theme = {};
const longTask = "Read the release instructions and check the package manifest against all generated files before reporting missing entries and the paths needed to repair the build.";
const run = { name: "build", agent: "worker", status: "running", task: longTask };
const plain = (lines: readonly string[]) => lines.map(line => stripTerminalSequences(line).trimEnd());
const result = (details: unknown, expanded = false, style: IconStyle = "text") =>
  plain(renderSpiderResult({ details }, { expanded }, theme, { args: { action: "run" }, iconStyle: style }).render(50));

for (const style of ["text", "nerd"] as const) {
  const glyphIndent = " ";
  const textIndent = "    ";
  const gap = "  ";
  describe(`${style} run cards`, () => {
    it("aligns the header and two collapsed visual task lines under the title", () => {
      const rows = result({ run }, false, style);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatch(new RegExp(`^${glyphIndent}●${gap}build`));
      expect(rows[1]).toMatch(new RegExp(`^${glyphIndent}↳${gap}`));
      expect(rows[2]).toMatch(new RegExp(`^${textIndent}\\S.*…$`));
      expect(rows.every(line => visibleWidth(line) <= 50)).toBe(true);
      expect(rows.join("\n")).not.toMatch(/ctrl\+o/iu);
    });

    it("shows short and two-line tasks without a false ellipsis", () => {
      const short = result({ run: { ...run, task: "Short task" } }, false, style);
      expect(short.slice(1)).toEqual([`${glyphIndent}↳${gap}Short task`]);
      const two = result({ run: { ...run, task: "First instruction\nSecond instruction" } }, false, style);
      expect(two.slice(1)).toEqual([`${glyphIndent}↳${gap}First instruction`, `${textIndent}Second instruction`]);
    });

    it("shows all wrapped and newline-separated instructions when expanded", () => {
      const rows = result({ run: { ...run, task: `${longTask}\nFinally check the logs.` } }, true, style);
      expect(rows[1]).toMatch(new RegExp(`^${glyphIndent}↳${gap}`));
      for (const row of rows.slice(2)) expect(row).toMatch(new RegExp(`^${textIndent}\\S`));
      expect(rows.join(" ")).toContain("Finally check the logs.");
      expect(rows.every(line => visibleWidth(line) <= 50)).toBe(true);
    });

    it("indents both parallel headers, output, counts and thinking notices", () => {
      const rows = result({ runs: [
        { ...run, task: "", status: "done", result: "one\ntwo\nthree" },
        { name: "review", agent: "reviewer", status: "running" },
      ], thinkingDiagnostics: [{ requested: "max", effective: "high", notice: "thinking capped to high" }] }, false, style);
      expect(rows[0].startsWith(`${glyphIndent}${icon(style, "success").trimEnd()}${gap}build`)).toBe(true);
      expect(rows).toContain("");
      expect(rows.find(line => line.includes("review"))).toMatch(new RegExp(`^${glyphIndent}●${gap}review`));
      expect(rows.find(line => line.includes("one"))).toMatch(new RegExp(`^${glyphIndent}${icon(style, "result").trimEnd()}${gap}one`));
      expect(rows.find(line => line.includes("2 more") || line.includes("1 more"))).toMatch(new RegExp(`^${textIndent}…`));
      expect(rows.find(line => line.includes("thinking capped"))).toMatch(new RegExp(`^${textIndent}`));
      expect(rows.join("\n")).not.toMatch(/ctrl\+o/iu);
    });

    it("aligns the completion status, output and chain notice with its title", () => {
      const rows = plain(renderSubagentDone({ details: { name: "build", agent: "worker", status: "done", output: "one\ntwo\nthree", chain: { outcome: "complete" } } }, {}, theme, style).render(60));
      const title = rows.find(line => line.trimEnd().endsWith("run"))!;
      const column = visibleWidth(title.slice(0, title.indexOf("run")));
      for (const term of ["build", "one", "two", "… 1 more", "chain complete"]) {
        const row = rows.find(line => line.includes(term))!;
        expect(visibleWidth(row.slice(0, row.indexOf(term)))).toBe(column);
      }
      const status = rows.find(row => row.includes("build"))!;
      expect(visibleWidth(status.slice(0, status.indexOf(icon(style, "success").trimEnd())))).toBe(column - 3);
      expect(rows.join("\n")).not.toMatch(/ctrl\+o/iu);
    });

    it.each(["exec", "exec_file", "batch"])("aligns running %s with the command and preview", action => {
      const args = action === "exec_file" ? { action, path: "script.sh" }
        : action === "batch" ? { action, commands: [{ code: "echo hello" }] } : { action, code: "echo hello" };
      const box = new Box(1, 0);
      const context = { args, iconStyle: style };
      box.addChild(flushLeft(renderSpiderCall(args, theme, context)));
      box.addChild(flushLeft(renderSpiderResult({ content: [{ type: "text", text: "hello" }] }, { isPartial: true }, theme, context)));
      const rows = plain(box.render(80));
      const title = rows[0];
      const column = visibleWidth(title.slice(0, title.indexOf(action)));
      for (const text of [action === "exec_file" ? "script.sh" : "echo hello", "running…", "hello"]) {
        const row = rows.find(line => text === "hello" ? line.trim() === text : line.includes(text))!;
        expect(visibleWidth(row.slice(0, row.indexOf(text)))).toBe(column);
      }
    });
  });
}

it("shows the run name and role in both launch cards and completion notices", () => {
  const launch = result({ run: { name: "build", agent: "reviewer", status: "done" } }).join("\n");
  const notice = plain(renderSubagentDone({ details: { name: "build", agent: "reviewer", status: "done" } }, {}, theme, "text").render(80)).join("\n");
  expect(launch).toContain("build · reviewer");
  expect(notice).toContain("build · reviewer");
  const unnamed = result({ run: { status: "running" } }).join("\n");
  expect(unnamed).toContain("worker");
});

it("keeps Ledger field paragraphs inside the card and reveals the rest on expansion", () => {
  const args = { action: "ledger", op: "field", id: "L1", field: "goal" };
  const details = { rows: [{ id: "work-one", text: "Check the manifest\n\nThen read the logs" }] } satisfies ToolReply["details"];
  const render = (expanded: boolean) => plain(renderSpiderResult({ details }, { expanded }, theme, { args }).render(80));
  const collapsed = render(false);
  expect(collapsed.join(" ")).toContain("Check the manifest");
  expect(collapsed.join(" ")).toContain("… more in expanded view");
  expect(collapsed.join(" ")).not.toContain("Then read the logs");
  const expanded = render(true);
  expect(expanded.join(" ")).toContain("Check the manifest");
  expect(expanded.join(" ")).toContain("Then read the logs");
  expect(expanded.filter(row => row && (row.includes("\n") || !row.startsWith(" ")))).toEqual([]);
});

it.each([
  { args: { action: "recall" }, details: [{ category: "fact", content: "Check the manifest\n\nThen read the logs" }] },
  { args: { action: "control", command: "memory", sub: "pending" }, details: [{ category: "fact", content: "Check the manifest\n\nThen read the logs" }] },
])("keeps $args.action paragraphs inside the card", ({ args, details }) => {
  for (const expanded of [false, true]) {
    const rows = plain(renderSpiderResult({ details }, { expanded }, theme, { args }).render(80));
    expect(rows.join(" ")).toContain("Check the manifest");
    expect(rows.join(" ")).toContain("Then read the logs");
    expect(rows.filter(row => row && (row.includes("\n") || !row.startsWith(" ")))).toEqual([]);
  }
});

it("does not show an expansion hint for search results", () => {
  const rows = renderSpiderResult({ details: [{ kind: "content", title: "Guide", snippet: "Read the guide" }] }, {}, theme, { args: { action: "search" } }).render(80);
  expect(rows.join("\n")).toContain("Read the guide");
  expect(rows.join("\n")).not.toMatch(/ctrl\+o/iu);
});
