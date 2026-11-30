import { describe, it, expect } from "vitest";
import { renderExecCall, renderExecResult } from "../renderers/exec.js";
import type { ThemeAdapter } from "../agents/types.js";
import { visibleWidth } from "@earendil-works/pi-tui";
import { terminalOutput } from "../renderers/terminal-output.js";

const id: ThemeAdapter = { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, glyph: "🕸" };

describe("exec renderer", () => {
  it("keeps the last progress update on each line and preserves CRLF", () => {
    expect(terminalOutput("10%\r20%\r30%\r\nnext\rfinal\r\nend")).toBe("30%\nfinal\nend");
    expect(terminalOutput("first\r\nsecond")).toBe("first\nsecond");
  });

  it("removes conceal without losing other styles or color components", () => {
    expect(terminalOutput("\x1b[8mvisible \x1b[1;8;31mred\x1b[0m")).toBe("visible \x1b[1;31mred\x1b[0m");
    expect(terminalOutput("\x1b[38;2;8;20;30mcolor\x1b[0m")).toBe("\x1b[38;2;8;20;30mcolor\x1b[0m");
    expect(terminalOutput("\x1b[38:2::8:20:30mcolor\x1b[0m")).toBe("\x1b[38:2::8:20:30mcolor\x1b[0m");
    expect(terminalOutput("\x1b[38;2;8mvisible")).toBe("visible");
  });

  it("filters command previews and retained or detached paths before rendering", () => {
    const unsafe = "start\x9b2J\x9dhidden\x9cend";
    const call = renderExecCall({ kind: "exec", commands: [unsafe] }, { theme: id, width: 200, expanded: true }).join("\n");
    expect(call).toContain("startend");
    for (const extra of [
      { detached: { jobId: "job", jobDir: unsafe, receipt: unsafe } },
      { retained: { jobDir: unsafe, reason: unsafe, receipt: unsafe } },
    ]) {
      const output = renderExecResult({ kind: "exec", commands: [], ok: false, exitCode: null, outLines: 0, preview: [], ...extra }, { theme: id, width: 200, expanded: true }).join("\n");
      expect(output).toContain("startend");
      expect(output).not.toContain("hidden");
      expect(output).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    }
    expect(call).not.toContain("hidden");
    expect(call).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });
  it.each(["running", "collapsed", "expanded"])("filters %s output while retaining SGR", mode => {
    const text = "before\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[31mred\x1b[0m\x1b";
    const details = { kind: "exec" as const, commands: [], ok: true, exitCode: 0, outLines: 1, preview: [text],
      running: mode === "running", expandedOutput: { rows: [{ stream: "stdout" as const, text }], hidden: 0 } };
    const output = renderExecResult(details, { theme: id, width: 100, expanded: mode === "expanded" }).join("\n");
    expect(output).toContain("before\x1b[31mred\x1b[0m");
    expect(output).not.toContain("dGVzdA==");
    expect(output.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  const detached = { pid: 123, jobId: "demo", jobDir: "/demo", receipt: "/demo/receipt" };
  it.each([
    ["completed", {}],
    ["mixed failures", { failures: ["exit 1", "signal SIGTERM"] }],
    ["detached", { detached, exitCode: null }],
    ["detached unknown", { detached, exitCode: null, outcome: "unknown" as const }],
    ["retained", { retained: { jobDir: "/demo" } }],
    ["unknown", { exitCode: null }],
  ])("uses singular and plural output counts for %s", (_state, extra) => {
    for (const [outLines, expected] of [[0, "0 lines"], [1, "1 line"], [2, "2 lines"]] as const) {
      const output = renderExecResult({
        kind: "exec", commands: ["echo test"], ok: true, exitCode: 0,
        preview: ["test"], ...extra, outLines,
      }, { theme: id, width: 100 }).join("\n");
      const suffix = _state === "detached" ? " so far" : "";
      expect(output).toContain(`${expected}${suffix}`);
      if (outLines === 1) expect(output).not.toContain("1 lines");
    }
  });
  it.each([false, true])("aligns under the command title, with a two-line collapsed preview (expanded=%s)", expanded => {
    const commands = Array.from({ length: 8 }, (_, i) => `echo line ${i + 1}`);
    const lines = renderExecCall({ kind: "batch", commands }, { theme: id, width: 40, expanded });
    expect(lines[0]).toBe(" ◆  batch");
    expect(lines.slice(1)).toEqual(expanded ? commands.map(command => ` $  ${command}`)
      : [" $  echo line 1", " $  echo line 2", "    … +6 more lines"]);
    expect(lines.every(line => visibleWidth(line) <= 40)).toBe(true);
  });
  it("result body carries ✓/exit/lines and the indexed note — but NOT a repeated 🕸 spider header", () => {
    const lines = renderExecResult({
      kind: "exec", commands: ["ls"], ok: true, exitCode: 0, outLines: 12, ms: 34,
      preview: ["a", "b", "c"], indexed: { source: "shell:ls", chunks: 2 },
    }, { theme: id, width: 60, expanded: true });
    const text = lines.join("\n");
    expect(text).not.toMatch(/spider exec/); // no duplicated header — call line already shows it
    expect(text).toContain("✓");
    expect(text).toMatch(/exit 0/);
    expect(text).toMatch(/12 lines/);
    expect(text).toMatch(/shell:ls|2 chunks/);
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(60);
  });
  it("collapsed preview shows one line + more-indicator and the × fail path", () => {
    const lines = renderExecResult({
      kind: "exec", commands: ["ls"], ok: false, exitCode: 1, outLines: 5, preview: ["x", "y", "z"],
    }, { theme: id, width: 40, expanded: false });
    const text = lines.join("\n");
    expect(text).toContain("×");
    expect(text).toMatch(/more/);
  });

  it("shows the entire expanded command on the call, never duplicating it in the result", () => {
    const details = { kind: "exec" as const, commands: ["cd /x\nnpm test\necho done"], ok: true, exitCode: 0, outLines: 1, preview: ["ok"] };
    for (const expanded of [false, true]) {
      const output = renderExecResult(details, { theme: id, width: 60, expanded }).join("\n");
      expect(output).toContain("ok");
      expect(output).not.toContain("cd /x");
      expect(output).not.toContain("echo done");
    }
    const call = renderExecCall(details, { theme: id, width: 60, expanded: true });
    expect(call.slice(1)).toEqual([" $  cd /x", "    npm test", "    echo done"]);
  });

  it("a detached result never renders exit 0 / ✓ — it shows detached/exit unknown plus the log and receipt paths", () => {
    const lines = renderExecResult({
      kind: "exec", commands: ["npm run build"], ok: false, exitCode: null, outLines: 3,
      preview: ["line a", "line b", "line c"],
      detached: { pid: 23161, jobId: "20260916T112055Z-a1b2c3d4", jobDir: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4", receipt: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4/exit.json" },
    }, { theme: id, width: 80, expanded: false });
    const text = lines.join("\n");
    expect(text).not.toMatch(/exit 0/);
    expect(text).not.toContain("✓");
    expect(text).toMatch(/detached/i);
    expect(text).toMatch(/exit unknown/i);
    expect(text).toContain("23161");
    expect(text).toContain("exit.json");
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(80);
  });

  it("the running (isPartial) branch is unaffected by the new detached branch", () => {
    const lines = renderExecResult({
      kind: "exec", commands: ["npm run build"], ok: true, exitCode: 0, outLines: 1, preview: ["still going"], running: true,
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toMatch(/running/);
    expect(text).not.toMatch(/detached/i);
  });

  it("I-3: a verified-finished-but-retained result shows the REAL exit code plus a distinct retention disclosure — never the detached/exit-unknown wording", () => {
    const lines = renderExecResult({
      kind: "exec", commands: ["echo x"], ok: true, exitCode: 0, outLines: 1, preview: ["x"],
      retained: { jobDir: "/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4", reason: "process group may still have live members" },
    }, { theme: id, width: 80, expanded: false });
    const text = lines.join("\n");
    expect(text).toContain("✓");
    expect(text).toMatch(/exit 0/);
    expect(text).not.toMatch(/detached/i);
    expect(text).not.toMatch(/exit unknown/i);
    expect(text).toMatch(/retained/i);
    expect(text).toContain("/p/.spider/scratch/bg/20260916T112055Z-a1b2c3d4");
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(80);
  });

  it("M-c: a genuinely unknown exit code (not `detached`, e.g. a resolved batch entry) renders as neutral UNKNOWN, never as a failure (×)", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b"], ok: false, exitCode: null, outLines: 2, preview: ["out-a"],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).not.toContain("×");
    expect(text).toMatch(/unknown/i);
  });

  it("F-1: a batch aggregate carrying `outcome:'signal'` (propagated by the host's toExecDetails from a batch entry that died by signal) renders as a real failure naming the signal, never neutral 'exit unknown'", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b"], ok: false, exitCode: null, outcome: "signal", signal: "SIGKILL",
      outLines: 1, preview: ["a"],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toContain("×");
    expect(text).toMatch(/signal SIGKILL/i);
    expect(text).not.toMatch(/exit unknown/i);
  });

  it("F-1: a batch aggregate with a known signal failure PLUS an unknownCount discloses BOTH facts, not just the named failure", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b", "c"], ok: false, exitCode: null, outcome: "signal", signal: "SIGTERM",
      unknownCount: 1, outLines: 0, preview: [],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toContain("×");
    expect(text).toMatch(/signal SIGTERM/i);
    expect(text).toMatch(/1 unknown/i);
  });

  // C-H2 / C-truthfulness.md H2: a batch with MORE THAN ONE distinct failure kind has no
  // single exitCode/outcome/signal that honestly represents it. `failures` (new, host-
  // produced) lists every one; the renderer must name ALL of them, never just the first,
  // and must NEVER fall back to a fabricated numeric exit code for this shape.
  it("H-2: a `failures` list with more than one distinct kind names EVERY one of them, not just the first", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b"], ok: false, exitCode: null,
      failures: ["exit 2", "signal SIGKILL"], outLines: 1, preview: ["x"],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toContain("×");
    expect(text).toMatch(/exit 2/);
    expect(text).toMatch(/signal SIGKILL/);
    expect(text).not.toMatch(/exit unknown/i);
  });

  it("H-2: two DIFFERENT signal deaths in the same `failures` list are BOTH named", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b"], ok: false, exitCode: null,
      failures: ["signal SIGSEGV", "signal SIGKILL"], outLines: 0, preview: [],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toMatch(/SIGSEGV/);
    expect(text).toMatch(/SIGKILL/);
  });

  it("H-2: a `failures` list also discloses unknownCount when both are present", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b", "c"], ok: false, exitCode: null,
      failures: ["exit 2", "signal SIGKILL"], unknownCount: 1, outLines: 0, preview: [],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toMatch(/exit 2/);
    expect(text).toMatch(/signal SIGKILL/);
    expect(text).toMatch(/1 unknown/i);
  });

  it("H-2: a SINGLE distinct failure kind in `failures` does not change the existing single-outcome rendering (backward compatible)", () => {
    const lines = renderExecResult({
      kind: "batch", commands: ["a", "b"], ok: false, exitCode: null, outcome: "signal", signal: "SIGTERM",
      failures: ["signal SIGTERM"], outLines: 0, preview: [],
    }, { theme: id, width: 60, expanded: false });
    const text = lines.join("\n");
    expect(text).toMatch(/signal SIGTERM/);
  });
});
