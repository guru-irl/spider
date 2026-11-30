import { describe, it, expect } from "vitest";
import { renderExecResult } from "../renderers/exec.js";

const id = { fg: (_t: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s } as any;

describe("exec result while still running (isPartial)", () => {
  const base = { kind: "exec" as const, commands: ["sleep 5"], ok: true, exitCode: 0, outLines: 2, preview: ["alpha", "beta"] };

  it("shows the streamed output while running", () => {
    const out = renderExecResult({ ...base, running: true } as any, { theme: id, width: 60, expanded: false }).join("\n");
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
  });

  // Mutation this catches: render the normal status line while running -> claims success
  // for a command that has not finished.
  it("does NOT claim a successful exit while still running", () => {
    const out = renderExecResult({ ...base, running: true } as any, { theme: id, width: 60, expanded: false }).join("\n");
    expect(out).not.toContain("exit 0");
    expect(out).toMatch(/running/i);
  });

  it("once finished, shows the real exit status", () => {
    const out = renderExecResult(base as any, { theme: id, width: 60, expanded: false }).join("\n");
    expect(out).toContain("exit 0");
    expect(out).not.toMatch(/running/i);
  });

  it("while running, shows ALL streamed lines, not just the last one", () => {
    const d = { ...base, running: true, preview: ["l1", "l2", "l3", "l4"] };
    const out = renderExecResult(d as any, { theme: id, width: 60, expanded: false }).join("\n");
    for (const l of ["l1", "l2", "l3", "l4"]) expect(out).toContain(l);
  });

  // The user (11-30): the running dot is gray, not the accent. Same for the other
  // in-flight states, whose outcome isn't known yet.
  const tokens = { fg: (t: string, s: string) => `<${t}>${s}</${t}>`, bold: (s: string) => s, italic: (s: string) => s } as any;
  const states: [string, Record<string, unknown>][] = [
    ["running", { ...base, running: true }],
    ["detached", { ...base, exitCode: null, detached: { pid: 42 } }],
    ["timed out, outcome unknown", { ...base, exitCode: null, outcome: "unknown", detached: { pid: 42 } }],
    ["exit unknown", { ...base, exitCode: null, outcome: "unknown" }],
  ];
  for (const [name, details] of states) {
    it(`draws the ${name} dot in gray, never the accent`, () => {
      const out = renderExecResult(details as any, { theme: tokens, width: 80, expanded: false }).join("\n");
      expect(out).toMatch(/<muted>●<\/muted>/);
      expect(out).not.toContain("<accent>");
    });
  }
});
