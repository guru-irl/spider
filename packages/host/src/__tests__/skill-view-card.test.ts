import { readFileSync } from "node:fs";
import { buildSkillMarkdown } from "../../../organism/src/skill-usage.js";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { flushLeft } from "@spider/ui";
import { beforeAll, expect, it } from "vitest";
import { renderSpiderCall, renderSpiderResult } from "../render-result.js";

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
const args = { action: "skill", op: "view", name: "review-code" };
const body = `---
name: review-code
description: >-
  Use when reviewing changes that need careful attention to behavior
  and tests before they are merged.
---
# Review

Keep these paragraphs apart.

\`\`\`ts
  const answer = 42;
\`\`\`
`;
const row = { name: "review-code", tier: "baseline", source: "bundled example", state: "active", status: "active", protected: true, useCount: 0, path: "/example/SKILL.md", candidateBody: body };
const content = [{ type: "text" as const, text: "Complete agent-facing output\n\n  Do not alter it." }];
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences);
const render = (details: unknown, expanded = false, width = 60, a: Record<string, unknown> = args) => {
  const context = { args: a, iconStyle: "text" };
  return [...plain(renderSpiderCall(a, theme, context).render(width)), ...plain(renderSpiderResult({ details, content }, { expanded }, theme, context).render(width))];
};

beforeAll(() => initTheme("dark", false));

it("shows the name and a wrapped, bounded description rather than the file", () => {
  const rows = render(row, false, 44);
  expect(rows[0]).toMatch(/skill.*review-code/);
  expect(rows[1]).toBe("");
  expect(rows.slice(2).join(" ")).toContain("Use when reviewing changes");
  expect(rows.slice(2).length).toBeLessThanOrEqual(3);
  expect(rows.slice(2).every(line => line.startsWith("    "))).toBe(true);
  expect(rows.every(line => visibleWidth(line) <= 44)).toBe(true);
  expect(rows.join("\n")).not.toMatch(/path:|^---|active|const answer/m);
});

it("reads real bundled and generated project skill descriptions", () => {
  const bundledBody = readFileSync(new URL("../../../superpowers/skills/requesting-code-review/SKILL.md", import.meta.url), "utf8");
  const bundled = { ...row, name: "requesting-code-review", source: "bundled superpowers", candidateBody: bundledBody };
  const bundledArgs = { ...args, name: bundled.name };
  expect(render(bundled, false, 100, bundledArgs).join("\n")).toContain("Use when completing tasks, implementing major features");
  expect(render(bundled, true, 100, bundledArgs).join("\n")).toContain("# Requesting Code Review");
  const project = { ...row, tier: "project", source: "auto", sourceLabel: "project/agent-created", candidateBody: buildSkillMarkdown("review-code", "# Check the build\n\nInspect the manifest.", "workflow") };
  expect(render(project, false, 80).join("\n")).toContain("Check the build");
  expect(render(project, true, 80).join("\n")).toContain("project/agent-created");
});

it("handles project descriptions, missing descriptions, long text and narrow widths", () => {
  const project = { ...row, tier: "project", candidateBody: `---\nname: review-code\ndescription: "${"Long description ".repeat(40)}"\n---\nPrivate instructions` };
  for (const width of [5, 12, 24]) {
    const rows = render({ row: project }, false, width);
    expect(rows.length).toBeLessThanOrEqual(5);
    expect(rows.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(rows.join("\n")).not.toContain("Private instructions");
  }
  expect(render({ ...row, candidateBody: "# Private instructions" }).join("\n")).toContain("No description");
});

it("preserves indentation and repeated spaces across wrapped code lines", () => {
  const code = "  alpha      beta   gamma     delta";
  const candidateBody = `---\nname: review-code\ndescription: Use when checking code.\n---\n\`\`\`\n${code}\n\`\`\``;
  const lines = render({ ...row, candidateBody }, true, 20);
  const fences = lines.map((line, index) => line.trim() === "```" ? index : -1).filter(index => index >= 0);
  expect(fences).toHaveLength(2);
  expect(lines.slice(fences[0] + 1, fences[1]).map(line => line.slice(4)).join("")).toBe(code);
});

it("uses native click expansion to show the full body, whitespace, path and metadata", () => {
  const tui = { requestRender() {} } as unknown as TUI;
  const card = new ToolExecutionComponent("spider", "id", args, { outputPad: 1 }, {
    renderCall: (params, _theme, ctx) => flushLeft(renderSpiderCall(params, theme, { ...ctx, iconStyle: "text" })),
    renderResult: (result, options, _theme, ctx) => flushLeft(renderSpiderResult(result, options, theme, { ...ctx, iconStyle: "text" })),
  }, tui, "/project");
  card.updateResult({ content, details: row, isError: false }, false);
  const output = () => plain(card.render(100)).join("\n");
  const collapsed = output();
  expect(collapsed).not.toContain("const answer");
  const lines = plain(card.render(100));
  const y = lines.findIndex(line => line.includes("review-code"));
  expect(y).toBeGreaterThanOrEqual(0);
  const click = () => card.handleMouse({ type: "click", button: "left", x: 2, y, width: 100, height: card.render(100).length, screenX: 2, screenY: y, shift: false, alt: false, ctrl: false });
  expect(click()).toMatchObject({ handled: true });
  const expanded = output();
  expect(expanded).toContain("/example/SKILL.md");
  expect(expanded).toContain("bundled example");
  expect(expanded).not.toContain("active, active");
  expect(expanded).toMatch(/Keep these paragraphs apart\.[ \t]*\n[ \t]*\n[^\n]*```ts[ \t]*\n[^\n]*  const answer = 42;/);
  expect(click()).toMatchObject({ handled: true });
  expect(output()).toBe(collapsed);
  expect(content[0].text).toBe("Complete agent-facing output\n\n  Do not alter it.");
});

it("preserves missing results, errors and older wrapped rows", () => {
  const missing = renderSpiderResult({ details: null, content: [{ type: "text", text: "Skill not found." }] }, { expanded: false }, theme, { args });
  expect(plain(missing.render(80)).join("\n")).toContain("Skill not found.");
  const old = { row: { ...row, candidateBody: "---\nname: review-code\ndescription: Use when checking a project.\n---\nInstructions" } };
  expect(render(old).join("\n")).toContain("Use when checking a project.");
  const error = renderSpiderResult({ details: { error: "missing name" }, content: [{ type: "text", text: "Missing skill name." }] }, { expanded: false }, theme, { args, isError: true });
  expect(plain(error.render(80)).join("\n")).toContain("missing name");
});

it("shows a missing skill for a saved JSON null without details", () => {
  const result = { content: [{ type: "text", text: "null" }] };
  for (const expanded of [false, true]) {
    const card = renderSpiderResult(result, { expanded }, theme, { args });
    expect(plain(card.render(80)).join("\n")).toContain("Skill not found.");
  }
});

it("keeps older text-only results readable without dumping them collapsed", () => {
  const saved = `## review-code\n- review-code (bundled example, active, active)\npath: /example/SKILL.md\n\n${body}`;
  const result = { details: null, content: [{ type: "text", text: saved }] };
  const context = { args, iconStyle: "text" };
  const collapsed = plain(renderSpiderResult(result, { expanded: false }, theme, context).render(60)).join("\n");
  const expanded = plain(renderSpiderResult(result, { expanded: true }, theme, context).render(100)).join("\n");
  expect(collapsed).toContain("Use when reviewing changes");
  expect(collapsed).not.toContain("const answer");
  expect(expanded).toContain("/example/SKILL.md");
  expect(expanded).toContain("  const answer = 42;");
});

it("keeps all same-name entries available when expanded", () => {
  const second = { ...row, tier: "project", source: "manual", candidateBody: "---\nname: review-code\ndescription: Use when checking project work.\n---\nSecond instructions" };
  const expanded = render([row, second], true, 100).join("\n");
  expect(expanded).toContain("Keep these paragraphs apart.");
  expect(expanded).toContain("Second instructions");
});
