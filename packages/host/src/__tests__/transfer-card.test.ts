import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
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
  details?: Record<string, unknown>; isError?: boolean; durationMs?: number; errorText?: string; finalText?: string }, width = 80): string[] {
  const state = {};
  const context = { args, state, expanded: options.expanded === true, isPartial: options.partial !== undefined,
    isError: options.isError === true, durationMs: options.durationMs };
  const finalText = options.errorText ?? options.finalText;
  const result = options.partial !== undefined
    ? { content: options.partial === null ? [] : [{ type: "text", text: options.partial }], details: options.details }
    : { details: options.details,
      ...(finalText !== undefined ? { content: [{ type: "text", text: finalText }] } : {}) };
  // Pi constructs the call before the result and renders those two children in that order.
  const renderedCall = renderSpiderCall(args, theme, context);
  const renderedResult = renderSpiderResult(result, { expanded: options.expanded === true,
    isPartial: options.partial !== undefined }, theme, context);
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

  it("honors Pi's context error when a failed copy retains its final receipt", () => {
    const failure = "Remote copy step failed: Remote process exited with code 0. Job copy-job; logs retained.";
    const rows = renderCopy(uploadArgs, {
      isError: true,
      errorText: failure,
      details: { direction: "to", machine: "copy.example.invalid", source: uploadArgs.copy.local,
        destination: uploadArgs.copy.remote, bytes: 7, mode: 0o644, sha256: "a".repeat(64) },
    });
    const text = stripTerminalSequences(rows.join(" ")).replace(/\s+/gu, " ");
    expect(text).toContain(failure);
    expect(text).not.toContain("Verified");
    expect(text).not.toContain("100%");
  });

  it("classifies a retained receipt as partial progress until Pi sends the final result", () => {
    const rows = renderCopy(uploadArgs, {
      partial: progressText(1, 4),
      details: { direction: "to", machine: "copy.example.invalid", source: uploadArgs.copy.local,
        destination: uploadArgs.copy.remote, bytes: 4, mode: 0o644, sha256: "b".repeat(64) },
    });
    const text = rows.join("\n");
    expect(text).toContain("25%");
    expect(text).not.toContain("Verified");
  });

  it("falls back to final text when the copy receipt is missing", () => {
    const rows = renderCopy(uploadArgs, { finalText: "Copied to /var/tmp/build-output.tar.gz" });
    const text = rows.join("\n");
    expect(text).toContain("Copied to /var/tmp/build-output.tar.gz");
    expect(text).not.toContain("Preparing…");
    expect(text).not.toContain("Verified");
  });

  it("leaves ordinary rich exec failures on their existing result path", () => {
    const rows = renderSpiderResult({ details: { stdout: "", stderr: "command failed", exitCode: 7 } },
      { expanded: true, isPartial: false }, theme,
      { args: { action: "exec", code: "exit 7" }, state: {}, isError: true }).render(80).join("\n");
    expect(rows).toContain("exit 7");
    expect(rows).toContain("command failed");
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

  it("calculates transfer percentages before applying the scale", () => {
    const chunk = 384 * 1024;
    const text = renderCopy(uploadArgs, { partial: progressText(29 * chunk, 100 * chunk) }).join("\n");
    expect(text).toContain("29%");
    expect(text).not.toContain("28%");
  });

  it("keeps distinct byte counts and an unfilled cell for an incomplete transfer", () => {
    const rows = renderCopy(uploadArgs, { partial: progressText(384 * 1024, 393_223) });
    const text = rows.join("\n");
    const progressRow = rows.find(row => row.includes("99%"));
    expect(text).toContain("99%");
    expect(text).toMatch(/384 KiB \/ 384\.\d+ KiB/u);
    expect(progressRow).toContain("░");
  });

  it("wraps the full expanded state and counts at narrow widths", () => {
    const rows = renderCopy(uploadArgs, { expanded: true, partial: progressText(384 * 1024, 384 * 1024) }, 18);
    const text = stripTerminalSequences(rows.join(" ")).replace(/\s+/gu, " ");
    expect(rows.every(row => visibleWidth(row) <= 18)).toBe(true);
    expect(text).toContain("100% Verifying…");
    expect(text).toContain("384 KiB / 384 KiB");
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
