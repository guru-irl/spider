import { describe, expect, it } from "vitest";
import { renderSpiderResult } from "../render-result";

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text };
const input = "before\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b]8;;https://example.test\x07link\x1b]8;;\x07\x9b2J\x01\x7f\x1b[31mred\x1b[0m\x1b";
const safe = "beforelink\x1b[31mred\x1b[0m";

function render(action: string, result: unknown, expanded: boolean, isPartial = false): string {
  return renderSpiderResult(result, { expanded, isPartial }, theme, { args: { action } }).render(200).join("\n");
}

describe("exec output terminal controls", () => {
  it.each([false, true])("filters generic result text without changing its style policy (expanded=%s)", expanded => {
    const output = render("other", { content: [{ type: "text", text: input }] }, expanded);
    expect(output).toContain(expanded ? safe : "beforelinkred");
    expect(output).not.toContain("example.test");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    const styled = render("other", { content: [{ type: "text", text: "\x1b[31mred\x1b[0m" }] }, expanded);
    expect(styled).toBe(expanded ? "    \x1b[31mred\x1b[0m" : "    red");
  });

  it.each([false, true])("filters structured search result fields (expanded=%s)", expanded => {
    const unsafe = "start\x9b2J\x9dhidden\x9cend";
    const output = render("search", { details: [{ title: unsafe, kind: "content", source: unsafe, snippet: unsafe }] }, expanded);
    expect(output.match(/startend/g)).toHaveLength(3);
    expect(output).toContain("content");
    expect(output).not.toContain("hidden");
    expect(output).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it.each([false, true])("filters a memory result's category label (expanded=%s)", expanded => {
    const unsafe = "start\x9b2J\x9dhidden\x9cend";
    const output = render("search", { details: [{ kind: "memory", category: unsafe, title: "note", snippet: "text" }] }, expanded);
    expect(output.toLowerCase()).toContain("startend");
    expect(output).not.toContain("hidden");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("filters a non-exec error card", () => {
    const output = renderSpiderResult({ content: [{ type: "text", text: input }] },
      { expanded: true }, theme, { args: { action: "search" }, isError: true }).render(200).join("\n");
    expect(output).toContain(safe);
    expect(output).not.toContain("example.test");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });
  it.each(["exec", "exec_file", "batch"])("filters %s output in collapsed and expanded views", action => {
    const entry = { stdout: input, stderr: input, exitCode: 0 };
    for (const expanded of [false, true]) {
      const output = render(action, { details: action === "batch" ? [entry] : entry }, expanded);
      expect(output).toContain(safe);
      expect(output).not.toContain("example.test");
      expect(output).not.toContain("dGVzdA==");
      expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    }
  });

  it.each(["exec", "exec_file", "batch"])("filters %s streaming preview", action => {
    const output = render(action, { content: [{ type: "text", text: input }] }, false, true);
    expect(output).toContain(safe);
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it.each([undefined, "build-box"])("filters incomplete and completed streaming strings locally and remotely (%s)", on => {
    for (const [text, expected] of [
      ["before\x1b]8;;https://example.test\npending", "before"],
      ["before\x1b]8;;https://example.test\npending\x1b\\after", "beforeafter"],
    ]) {
      const output = renderSpiderResult({ content: [{ type: "text", text }] },
        { isPartial: true }, theme, { args: { action: "exec", on } }).render(200).join("\n");
      expect(output).toContain(expected);
      expect(output).not.toContain("example.test");
      expect(output).not.toContain("pending");
      expect(output).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    }
  });

  it.each([
    ["DCS", "a\x1bPignored\x07still ignored\x1b\\b", "ab"],
    ["APC", "a\x1b_ignored\x1b\\b", "ab"],
    ["PM", "a\x1b^ignored\x1b\\b", "ab"],
    ["SOS", "a\x1bXignored\x1b\\b", "ab"],
    ["C1 OSC", "a\x9dignored\x9cb", "ab"],
    ["C1 DCS", "a\x90ignored\x9cb", "ab"],
    ["multiline OSC", "a\x1b]ignored\nignored\x1b\\b", "ab"],
    ["unfinished OSC", "a\x1b]ignored\nignored", "a"],
    ["unfinished CSI", "a\x1b[2", "a"],
    ["carriage return", "a\rb\r\nc", "b\nc"],
    ["tab and Unicode", "a\tb café", "a\tb café"],
  ])("handles %s before splitting output into rows", (_name, text, expected) => {
    const output = render("exec", { details: { stdout: "", stderr: text, exitCode: 0 } }, true);
    expect(output.replace(/\n\s*/g, "\n")).toContain(expected);
    if (_name === "carriage return") expect(output).not.toContain("ab");
    expect(output).not.toContain("ignored");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("filters an exec error message before rendering", () => {
    const output = renderSpiderResult({ content: [{ type: "text", text: input }] },
      { expanded: true }, theme, { args: { action: "exec" }, isError: true }).render(200).join("\n");
    expect(output).toContain(safe);
    expect(output).not.toContain("example.test");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it.each([false, true])("filters exec fallback text when stored output cannot be restored (expanded=%s)", expanded => {
    const output = render("exec", { content: [{ type: "text", text: input }], details: { spiderOutputRefs: { stdout: [] } } }, expanded);
    expect(output).toContain(safe);
    expect(output).not.toContain("example.test");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });
});
