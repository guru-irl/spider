import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { renderSpiderCall, renderSpiderResult, toolCardBarColor } from "../render-result.js";

const theme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
};

const uploadArgs = {
  action: "exec", on: "copy.example.invalid",
  copy: { direction: "to", local: "/workspace/build-output.tar.gz", remote: "/var/tmp/build-output.tar.gz" },
} as const;
const downloadArgs = {
  action: "exec", on: "copy.example.invalid",
  copy: { direction: "from", local: "/workspace/coverage.json", remote: "/var/tmp/coverage.json" },
} as const;

function progressText(transferredBytes: number, totalBytes: number): string {
  return `spider-copy-progress:${transferredBytes}/${totalBytes}`;
}

function renderCopy(args: Record<string, unknown>, options: { expanded?: boolean; partial?: string | null;
  details?: Record<string, unknown>; isError?: boolean; durationMs?: number; errorText?: string }, width = 80): string[] {
  const state = {};
  const context = { args, state, expanded: options.expanded === true, isPartial: options.partial !== undefined,
    isError: options.isError === true, durationMs: options.durationMs };
  const result = options.partial !== undefined
    ? { content: options.partial === null ? [] : [{ type: "text", text: options.partial }], details: undefined,
      ...(options.isError ? { isError: true } : {}) }
    : { details: options.details, isError: options.isError === true,
      ...(options.isError && options.errorText ? { content: [{ type: "text", text: options.errorText }] } : {}) };
  const renderedResult = renderSpiderResult(result, { expanded: options.expanded === true,
    isPartial: options.partial !== undefined }, theme, context);
  const renderedCall = renderSpiderCall(args, theme, context);
  return [...renderedCall.render(width), ...renderedResult.render(width)];
}

describe("transfer card rendering", () => {
  it("shows a distinct upload badge and source filename while the total is being prepared", () => {
    const rows = renderCopy(uploadArgs, { partial: null });
    expect(rows[0]).toContain("↑");
    expect(rows[0]).toContain("upload");
    expect(rows[0]).toContain("to copy.example.invalid");
    expect(rows[0]).not.toContain("exec");
    expect(rows).toContain("    build-output.tar.gz");
    expect(rows.join("\n")).toContain("Preparing…");
  });

  it("shows download direction and the remote source filename", () => {
    const rows = renderCopy(downloadArgs, { partial: progressText(3, 8) });
    expect(rows[0]).toContain("↓");
    expect(rows[0]).toContain("download");
    expect(rows[0]).toContain("from copy.example.invalid");
    expect(rows).toContain("    coverage.json");
    expect(rows.join("\n")).toContain("37%");
  });

  it.each([
    [12, 12],
    [0, 0],
  ])("treats equal counts %i/%i as verifying, not verified success", (transferred, total) => {
    const rows = renderCopy(uploadArgs, { partial: progressText(transferred, total) });
    const text = rows.join("\n");
    expect(text).toContain("Verifying…");
    expect(text).not.toContain("Verified");
    expect(toolCardBarColor("spider", uploadArgs, {}, true)).toBe("dim");
  });

  it("does not invent progress from a malformed or impossible byte snapshot", () => {
    const text = renderCopy(uploadArgs, { partial: progressText(13, 12) }).join("\n");
    expect(text).toContain("Preparing…");
    expect(text).not.toContain("108%");
    expect(text).not.toContain("Verified");
  });

  it("keeps a green 100% verified result with size and elapsed only after return", () => {
    const rows = renderCopy(uploadArgs, {
      details: { direction: "to", machine: "copy.example.invalid", source: uploadArgs.copy.local,
        destination: uploadArgs.copy.remote, bytes: 9 * 1024 * 1024, mode: 0o751,
        sha256: "a".repeat(64), note: "Staging cleanup deferred." },
      durationMs: 1_200,
    });
    const text = rows.join("\n");
    expect(text).toContain("100%");
    expect(text).toContain("Verified");
    expect(text).toContain("9 MiB");
    expect(text).toContain("1.2s");
    expect(text).toContain("Staging cleanup deferred.");
    expect(toolCardBarColor("spider", uploadArgs, { details: {
      direction: "to", machine: "copy.example.invalid", source: uploadArgs.copy.local,
      destination: uploadArgs.copy.remote, bytes: 9 * 1024 * 1024, mode: 0o751, sha256: "a".repeat(64),
    } }, false)).toBe("success");
  });

  it("uses Pi's expanded state for both paths and final details without owning clicks", () => {
    const args = uploadArgs;
    const collapsed = renderCopy(args, { expanded: false, partial: progressText(1, 4) });
    const expanded = renderCopy(args, {
      expanded: true,
      details: { direction: "to", machine: "copy.example.invalid", source: args.copy.local,
        destination: args.copy.remote, bytes: 4, mode: 0o751, sha256: "b".repeat(64) },
      durationMs: 40,
    });
    expect(collapsed.join("\n")).not.toContain(args.copy.local);
    expect(collapsed.join("\n")).not.toContain(args.copy.remote);
    expect(expanded.join("\n")).toContain(args.copy.local);
    expect(expanded.join("\n")).toContain(args.copy.remote);
    expect(expanded.join("\n")).toContain("sha256:");
    expect(expanded.join("\n")).toContain("mode: 0751");

    const call = renderSpiderCall(args, theme, { expanded: false });
    const result = renderSpiderResult({ details: undefined }, { isPartial: true }, theme,
      { args, expanded: false, isPartial: true });
    expect(call).not.toHaveProperty("handleInput");
    expect(result).not.toHaveProperty("handleInput");
  });

  it("adapts progress rows to narrow and wide terminals", () => {
    for (const width of [18, 24, 32, 48, 80]) {
      for (const expanded of [false, true]) {
        for (const partial of [progressText(9, 12), progressText(12, 12), null]) {
          const rows = renderCopy(uploadArgs, { partial, expanded }, width);
          expect(rows.every(row => visibleWidth(row) <= width), `width ${width}`).toBe(true);
          expect(rows.join("\n")).toMatch(partial === null ? /Preparing…/ : /100%|75%/);
        }
      }
    }
  });

  it.each([
    ["File copy was aborted", /aborted/i],
    ["Remote copy chunk upload may still be running; do not retry before checking it.", /may still be running/i],
  ])("shows copy failure honestly: %s", (message, pattern) => {
    const rows = renderCopy(uploadArgs, { partial: undefined, isError: true, errorText: message });
    const text = rows.join("\n");
    expect(text).toMatch(pattern);
    expect(text).not.toContain("Verified");
    expect(toolCardBarColor("spider", uploadArgs, { isError: true, details: { error: message } }, false)).toBe("error");
  });

  it("does not give invalid copy-shaped calls transfer badges", () => {
    const invalid = { action: "exec", on: "copy.example.invalid", code: "echo invalid",
      copy: { direction: "to", local: "/source", remote: "/destination" } };
    const rows = renderSpiderCall(invalid, theme, {}).render(80);
    expect(rows[0]).toContain("exec");
    expect(rows[0]).not.toContain("upload");
    expect(toolCardBarColor("spider", invalid, { details: { exitCode: 0 } }, false)).toBe("success");
  });
});
