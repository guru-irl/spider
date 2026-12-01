import type { ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { calibrationFallback } from "../calibration.js";
import { FooterAccumulator } from "../footer-state.js";
import * as pricing from "../price.js";
import { createUsageFooter, inHerdrPane, renderUsageFooter, type FooterInput } from "../footer.js";

function input(overrides: Partial<FooterInput> = {}): FooterInput {
  return { cwd: "~/src/demo", branch: "main", sessionName: "demo-session", modelId: "model-alpha",
    thinking: "high", context: { percent: 14.6, contextWindow: 1000000 }, subscription: true,
    totals: { input: 3700000, output: 4000000, cacheRead: 763000000, cacheWrite: 65000000,
      piCost: 123, aic: 3294, unpricedEntries: 0, aggregateEntries: 1, estimated: true, latestCacheHitRate: 99.3 },
    counter: { availability: "available", snapshot: { creditsUsed: 34, entitlement: 1000, ts: 1234 } },
    monthPeriodStart: Date.UTC(2026, 10, 1), statuses: new Map(), ...overrides };
}

describe("usage footer layout", () => {
  it.each([false, true])("chooses the warning label without shortening the model (inPane=%s)", inPane => {
    const shortModel = input({ inPane, modelName: "Model Alpha" });
    expect(renderUsageFooter({ ...shortModel, warnings: 1 }, 120)[0]).toContain("● 1 warning · Model Alpha");
    expect(renderUsageFooter({ ...shortModel, warnings: 7 }, 120)[0]).toContain("● 7 warnings · Model Alpha");
    const longModel = input({ inPane, modelName: "Long Display Model Name ".repeat(12) });
    expect(stripTerminalSequences(renderUsageFooter({ ...longModel, warnings: 7 }, 80)[0]!)).toMatch(/● 7 · Long Display.*\.\.\. · high$/);
  });

  it.each([false, true])("keeps model and thinking priority at widths 0 to 120 (inPane=%s)", inPane => {
    for (const modelName of ["Model Alpha", "Long Display Model Name ".repeat(12), "界".repeat(60)]) {
      const variant = input({ inPane, modelName, thinking: "xhigh" });
      // Match only the model prefix just before the thinking level, not the cwd or stats.
      const modelPrefix = (line: string) => {
        for (let length = modelName.length; length > 0; length--) {
          const prefix = modelName.slice(0, length);
          if (line.endsWith(`${prefix} · xhigh`) || line.endsWith(`${prefix}... · xhigh`)) return prefix;
        }
        return "";
      };
      for (let width = 0; width <= 120; width++) {
        const before = renderUsageFooter(variant, width);
        const after = renderUsageFooter({ ...variant, warnings: 7 }, width);
        for (const line of [...before, ...after]) expect(visibleWidth(line), `width ${width}: ${line}`).toBeLessThanOrEqual(width);
        const plain = stripTerminalSequences(before[0]!), warned = stripTerminalSequences(after[0]!);
        if (plain.endsWith("xhigh")) expect(warned, `width ${width}`).toMatch(/xhigh$/);
        expect(visibleWidth(modelPrefix(warned)), `width ${width}`).toBeGreaterThanOrEqual(visibleWidth(modelPrefix(plain)));
      }
    }
  });
  it("labels the billing period in UTC and places cache hits after it", () => {
    const variant = input({ monthlyBudget: 100, monthUsed: 69, monthPeriodStart: Date.UTC(2026, 10, 1) });
    expect(renderUsageFooter(variant, 200)[1]).toContain("3.3k AIC · NOV 69% · CH99.3%");
    expect(renderUsageFooter({ ...variant, monthPeriodStart: Date.UTC(2026, 11, 1) }, 200)[1])
      .toContain("3.3k AIC · DEC 69% · CH99.3%");
  });

  it("uses the local month when the billing period is unknown", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "America/Los_Angeles");
    vi.setSystemTime(new Date("2026-12-01T00:05:00Z"));
    try {
      expect(renderUsageFooter(input({ monthlyBudget: 100, monthUsed: 69, monthPeriodStart: undefined }), 200)[1]).toContain("NOV 69%");
    } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
  });

  it.each([false, true])("keeps the existing drop priority in pane mode %s", inPane => {
    const variant = input({ inPane, monthlyBudget: 100, monthUsed: 69, monthPeriodStart: Date.UTC(2026, 10, 1) });
    const rows = [
      "14.6%/1.0M · 3.3k AIC · NOV 69% · CH99.3% · ↑3.7M ↓4.0M · R763M W65M",
      "14.6%/1.0M · 3.3k AIC · NOV 69% · CH99.3% · ↑3.7M ↓4.0M",
      "14.6%/1.0M · 3.3k AIC · NOV 69% · CH99.3%",
      "14.6%/1.0M · 3.3k AIC · CH99.3%",
      "14.6%/1.0M · 3.3k AIC",
      "14.6%/1.0M",
    ];
    const model = "model-alpha · high";
    for (let i = 0; i < rows.length; i++) {
      const width = visibleWidth(rows[i]!) + (inPane ? 4 + visibleWidth(model) : 3);
      const rendered = renderUsageFooter(variant, width)[inPane ? 0 : 1]!;
      expect(rendered).toBe(`○  ${rows[i]}${inPane ? ` ${model}` : ""}`);
      const next = rows[i + 1];
      const left = next ? `○  ${next}` : "○";
      const narrower = renderUsageFooter(variant, width - 1)[inPane ? 0 : 1]!;
      expect(narrower).toBe(inPane ? left + " ".repeat(width - 1 - visibleWidth(left) - visibleWidth(model)) + model : left);
    }
  });

  it("fits every width 40 to 200", () => {
    const variants = [input(), input({ cwd: "~/very/long/目录/".repeat(8), branch: "feature/".repeat(12),
      sessionName: "研究👩🏽‍💻e\u0301会话".repeat(12), statuses: new Map([["z", "\x1b[31m任务 完成\x1b[0m".repeat(20)], ["a", "first\nstatus"]]) }),
      input({ modelId: null, context: null }), input({ modelId: "界".repeat(250), context: { percent: null, contextWindow: 1000000 } })];
    for (const variant of variants) {
      for (let width = 40; width <= 200; width++) {
        const lines = renderUsageFooter(variant, width);
        for (const line of lines) {
          expect(visibleWidth(line), `width ${width}: ${line}`).toBeLessThanOrEqual(width);
          expect(line).not.toMatch(/[\r\n\t]/);
        }
        expect(lines[0]).toContain("high");
        expect(lines[1]).not.toContain("$");
      }
    }
  });

  it("row one preserves model thinking and name priority", () => {
    const variant = input({ cwd: "/very/long/directory/project", sessionName: "named-session", modelId: "model" });
    const wide = renderUsageFooter(variant, 100)[0];
    expect(wide).toContain("/very/long/directory/project (main) • named-session");
    const narrowCwd = renderUsageFooter(variant, 47)[0];
    expect(narrowCwd).toContain("...");
    expect(narrowCwd).toContain("project (main) • named-session");
    const noBranch = renderUsageFooter(variant, 30)[0];
    expect(noBranch).not.toContain("(main)");
    expect(noBranch).toContain("named-session");
    const shortName = renderUsageFooter(variant, 23)[0];
    expect(shortName).not.toContain("(main)");
    expect(shortName).toContain("named");
    expect(shortName).toContain("...");
    for (const line of [wide, narrowCwd, noBranch, shortName]) expect(line).toMatch(/model · high$/);
    // The narrow user case keeps the named session alongside the full active model.
    expect(renderUsageFooter(input({ sessionName: "session" }), 40)[0]).toContain("session");
  });

  it("shortens pathological models visibly while retaining thinking", () => {
    const row = renderUsageFooter(input({ modelId: "界".repeat(100), thinking: "xhigh" }), 40)[0];
    expect(stripTerminalSequences(row)).toContain("... · xhigh");
    expect(visibleWidth(row)).toBeLessThanOrEqual(40);
  });

  it.each(["off", "minimal", "low", "medium", "high", "xhigh", "max"])("shows thinking level %s on row one", thinking => {
    expect(renderUsageFooter(input({ thinking }), 40)[0]).toContain(`model-alpha · ${thinking}`);
  });

  it("row two drops entire lowest priority items", () => {
    const variant = input();
    const rows = ["14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3% · ↑3.7M ↓4.0M · R763M W65M",
      "14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3% · ↑3.7M ↓4.0M",
      "14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3%", "14.6%/1.0M · 3.3k AIC · CH99.3%",
      "14.6%/1.0M · 3.3k AIC", "14.6%/1.0M"];
    for (let i = 0; i < rows.length; i++) {
      const expected = rows[i]!;
      expect(renderUsageFooter(variant, visibleWidth(expected) + 3)[1]).toBe(`○  ${expected}`);
      const next = rows[i + 1];
      expect(renderUsageFooter(variant, visibleWidth(expected) + 2)[1]).toBe(next ? `○  ${next}` : "○");
    }
    expect(renderUsageFooter(variant, 1)[1]).toBe("○");
  });

  it("unknown auto state is not claimed", () => {
    expect(renderUsageFooter(input(), 200)[1]).not.toContain("(auto)");
    expect(renderUsageFooter(input({ autoCompaction: true }), 200)[1]).toContain("14.6%/1.0M (auto)");
    expect(renderUsageFooter(input({ autoCompaction: false }), 200)[1]).not.toContain("(auto)");
  });

  it("missing counter is not month zero", () => {
    for (const counter of [
      { availability: "disabled", snapshot: null }, { availability: "unavailable", snapshot: null },
      { availability: "unavailable", snapshot: { creditsUsed: 34, entitlement: 1000, ts: 1234 } },
      { availability: "available", snapshot: null },
      { availability: "available", snapshot: { creditsUsed: 0, ts: 1234 } },
      { availability: "available", snapshot: { creditsUsed: 0, entitlement: 0, ts: 1234 } },
    ] as const) expect(renderUsageFooter(input({ counter }), 200)[1]).not.toMatch(/NOV \d+%/);
    expect(renderUsageFooter(input({ counter: { availability: "available", snapshot: {
      creditsUsed: 0, entitlement: 1000, ts: 1234 } } }), 200)[1]).toContain("NOV 0%");
  });

  it("absent context matches pi zero while explicit unknown remains unknown", () => {
    expect(renderUsageFooter(input({ context: null }), 200)[1]).toContain("0.0%/0");
    expect(renderUsageFooter(input({ context: { percent: null, contextWindow: 1000000 } }), 200)[1]).toContain("?/1.0M");
  });

  it.each([
    ["off", null, "3.3k AIC"], ["uncalibrated", null, "3.3k AIC"],
    ["implausible", 2, "3.3k AIC"], ["calibrated", 0.56, "1.8k AIC"],
  ] as const)("shows corrected partial AIC with %s calibration", (status, factor, expected) => {
    const variant = input({ calibration: { ...calibrationFallback(), status, factor } });
    variant.totals.unpricedEntries = 2;
    expect(variant.totals.estimated).toBe(true);
    const rendered = renderUsageFooter(variant, 200)[1];
    expect(rendered).toContain(expected);
    expect(rendered).not.toContain("≥");
    if (status === "calibrated") expect(rendered).not.toContain("~");
    expect(renderUsageFooter({ ...variant, subscription: false }, 200)[1]).toBe(rendered);
    variant.totals.estimated = false;
    variant.totals.aggregateEntries = 0;
    expect(renderUsageFooter(variant, 200)[1]).toBe(rendered);
  });

  it("shows compact AIC for partially priced pane history and omits wholly unknown cost", () => {
    const totals = new FooterAccumulator();
    const entry = (model: string) => ({ type: "message", timestamp: "2026-11-28T00:00:00Z", message: {
      role: "assistant", provider: "github-copilot", model,
      usage: { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0 },
    } });
    totals.append([entry("gpt-6.1-sol"), entry("unknown-model")]);
    const pane = input({ inPane: true, totals: totals.snapshot(), subagent: { contextTokens: 10000, creditsKnown: false } });
    const partial = renderUsageFooter(pane, 120)[0];
    expect(partial).toContain("2.0 AIC");
    expect(partial).not.toContain("≥");
    totals.reset([entry("unknown-model")]);
    expect(renderUsageFooter({ ...pane, totals: totals.snapshot() }, 120)[0]).not.toMatch(/AIC|\?/);
    totals.reset([entry("gpt-6.1-sol")]);
    expect(renderUsageFooter({ ...pane, totals: totals.snapshot() }, 120)[0]).toContain("2.0 AIC");
  });

  it("omits an unknown AIC amount for total-only token usage", () => {
    const totals = new FooterAccumulator();
    totals.append([{ type: "message", timestamp: "2026-11-28T00:00:00Z", message: {
      role: "assistant", provider: "github-copilot", model: "gpt-6.2-sol",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000 },
    } }]);
    const pane = input({ inPane: true, totals: totals.snapshot(), subagent: { contextTokens: 10000, creditsKnown: false } });
    expect(renderUsageFooter(pane, 120)[0]).not.toContain("AIC");
  });

  it("retains nonzero fractional AIC rather than presenting estimated zero", () => {
    const variant = input();
    variant.totals.aic = 0.0323;
    expect(renderUsageFooter(variant, 200)[1]).toContain("<0.1 AIC");
  });

  it.each([
    [0, "0.0"], [0.04, "<0.1"], [0.0323, "<0.1"],
    [4.24, "4.2"], [9.94, "9.9"], [9.96, "10"],
    [9.999999, "10"], [99.999999, "100"],
    [84.375, "84"], [84.6, "85"], [3294.4, "3.3k"],
    [33395, "33k"], [1234567.891, "1.2M"],
  ])("formats %s AIC compactly for complete and partial totals", (aic, rounded) => {
    for (const unpricedEntries of [0, 1]) {
      const variant = input();
      variant.totals.aic = aic;
      variant.totals.unpricedEntries = unpricedEntries;
      const line = renderUsageFooter(variant, 200)[1];
      if (unpricedEntries && aic === 0) expect(line).not.toContain("AIC");
      else expect(line.split(" · ")[1]).toBe(`${rounded} AIC`);
      expect(line).not.toContain("≥");
    }
  });

  it("gives a one-cell cwd stub and separator back to the session name", () => {
    for (const thinking of ["off", "minimal", "high", "max"]) {
      const row = renderUsageFooter(input({ cwd: "~/src/some/deep/project",
        sessionName: "my long session name here", thinking }), 40)[0];
      expect(stripTerminalSequences(row)).toMatch(/^my long session/);
      expect(row).not.toContain(" • ");
      expect(row).toContain(`model-alpha · ${thinking}`);
    }
  });

  it("never shows a dot-only cwd stub across widths 40 to 80", () => {
    for (const cwd of ["~/src/some/deep/project", "~/src/目录/界界", "~/src/demo/👩🏽‍💻"]) {
      for (const sessionName of [null, "my long session name here"]) {
        for (const branch of [null, "main", "feature/long-branch-name"]) {
          for (let width = 40; width <= 80; width++) {
            const row = renderUsageFooter(input({ cwd, sessionName, branch }), width)[0];
            expect(row, `width ${width}, cwd ${cwd}, name ${sessionName}, branch ${branch}`)
              .not.toMatch(/^\.{1,3}(?: \(| •| |$)/);
            expect(visibleWidth(row)).toBeLessThanOrEqual(width);
            expect(row).toMatch(/ model-alpha · high$/);
          }
        }
      }
    }
  });

  it("returns the dot-only cwd budget and separator to the session name", () => {
    for (const width of [48, 49, 50]) {
      const row = renderUsageFooter(input({ cwd: "~/src/some/deep/project", branch: null,
        sessionName: "my long session name here" }), width)[0];
      expect(row).toMatch(/^my long session name here +model-alpha · high$/);
      expect(visibleWidth(row)).toBe(width);
    }
  });

  it("drops the branch to recover useful cwd characters before dropping cwd", () => {
    for (const width of [47, 48, 49]) {
      const row = renderUsageFooter(input({ cwd: "~/src/some/deep/project", sessionName: null,
        branch: "feature/long-branch-name" }), width)[0];
      expect(row).toMatch(/^~\/src\/some\/deep\/project +model-alpha · high$/);
      expect(row).not.toContain("(feature/");
    }
    for (const [width, tail] of [[56, "...roject"], [57, "...project"]] as const) {
      const row = renderUsageFooter(input({ cwd: "~/src/some/deep/project",
        sessionName: "my long session name here" }), width)[0];
      expect(row).toContain(`${tail} • my long session name here`);
      expect(row).not.toContain("(main)");
    }
  });

  it("retains the cwd once truncation can show a real character", () => {
    const row = renderUsageFooter(input({ cwd: "~/src/some/deep/project", branch: null,
      sessionName: "my long session name here" }), 51)[0];
    expect(row).toBe("...t • my long session name here model-alpha · high");
  });

  it("omits an unnamed cwd rather than overflowing with an unclipped ellipsis at tiny widths", () => {
    for (const cwd of ["~/src/some/deep/project", "~/src/目录/界界", "~/src/demo/👩🏽‍💻"]) {
      const variant = input({ cwd, sessionName: null, branch: "feature/long-branch-name" });
      for (let width = 0; width < 40; width++) {
        const lines = renderUsageFooter(variant, width);
        for (const line of lines) expect(visibleWidth(line), `width ${width}: ${line}`).toBeLessThanOrEqual(width);
        expect(lines[0]).not.toMatch(/^\.{1,3}(?: \(| •| |$)/);
      }
    }
  });

  it("retains a short cwd that fits whole instead of treating it as a stub", () => {
    for (const cwd of ["~", "ab", "abc"]) {
      for (const branch of [null, "main", "feature/long-branch-name"]) {
        const row = renderUsageFooter(input({ cwd, branch, sessionName: "my long session name here" }), 51)[0];
        expect(row).toMatch(new RegExp(`^${cwd} • my long session name here +model-alpha · high$`));
      }
    }
  });

  it("fits an unnamed session with a long branch across widths 40 to 200", () => {
    const variant = input({ cwd: "~/src/some/deep/project", sessionName: null,
      branch: "feature/long-branch-name" });
    for (let width = 40; width <= 200; width++) {
      const lines = renderUsageFooter(variant, width);
      for (const line of lines) expect(visibleWidth(line), `width ${width}: ${line}`).toBeLessThanOrEqual(width);
      expect(lines[0]).toMatch(/ model-alpha · high$/);
      expect(lines[0]).not.toContain(" • ");
    }
  });

  it.each([[100, "10"], [70, "7.0"], [30, "3.0"]])("formats %s accumulated tenths at their display boundary", (entries, expected) => {
    const variant = input();
    variant.totals.aic = Array.from({ length: entries }, () => 0.1).reduce((sum, value) => sum + value, 0);
    variant.totals.unpricedEntries = 1;
    const line = renderUsageFooter(variant, 200)[1];
    expect(line).toContain(`${expected} AIC`);
    expect(line).not.toContain("≥");
  });

  it("hides CH for a cache-less session even when the latest ratio is zero", () => {
    const variant = input();
    Object.assign(variant.totals, { cacheRead: 0, cacheWrite: 0, latestCacheHitRate: 0 });
    expect(renderUsageFooter(variant, 200)[1]).not.toContain("CH");
    variant.totals.cacheWrite = 1;
    expect(renderUsageFooter(variant, 200)[1]).toContain("CH0.0%");
  });

  it("uses pi-tui ANSI-aware widths and ASCII truncation for footer text", () => {
    // Truncation resets styles internally; the footer must reapply them per segment.
    const text = "\x1b[31m界界abcdef\x1b[0m";
    expect(visibleWidth(text)).toBe(10);
    const shortened = truncateToWidth(text, 7, "...");
    expect(stripTerminalSequences(shortened)).toBe("界界...");
    expect(visibleWidth(shortened)).toBe(7);
    const status = renderUsageFooter(input({ statuses: new Map([["a", text]]) }), 7)[2];
    expect(stripTerminalSequences(status)).toBe("界界...");
    expect(visibleWidth(status)).toBe(7);
  });

  it("status row is retained in pi key order with ANSI-aware truncation", () => {
    const statuses = new Map([["z-last", "\x1b[31m尾部\x1b[0m"], ["a-first", "first\nstatus"], ["middle", "middle"]]);
    const lines = renderUsageFooter(input({ statuses }), 200);
    expect(stripTerminalSequences(lines[2])).toBe("first status middle 尾部");
    const long = renderUsageFooter(input({ statuses: new Map([["a", "\x1b[31m界\x1b[0m".repeat(60)]]) }), 40)[2];
    expect(visibleWidth(long)).toBeLessThanOrEqual(40);
    expect(stripTerminalSequences(long)).toContain("...");
    expect(long.replace(/\x1b\[[0-9;]*m/g, "")).not.toContain("\x1b");
    expect(renderUsageFooter(input(), 40)).toHaveLength(2);
  });
});

describe("public usage footer component", () => {
  function themed(variant: FooterInput, requestRender: () => void = () => {}) {
    const provider: ReadonlyFooterDataProvider = { getGitBranch: () => variant.branch,
      getExtensionStatuses: () => variant.statuses, getAvailableProviderCount: () => 1,
      onBranchChange: () => () => {} };
    const theme = { fg: (key: string, text: string) =>
      `${key === "warning" ? "\x1b[33m" : key === "error" ? "\x1b[31m" : key === "accent" ? "\x1b[34m" : "\x1b[2m"}${text}\x1b[0m` } as Theme;
    return createUsageFooter(() => variant, theme, provider, requestRender);
  }

  it("draws the 14-frame moon in the same column at rest and over a full second", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const renders = vi.fn();
    const component = themed(input({ iconStyle: "nerd" }), renders);
    const row = () => component.render(120)[1];
    try {
      expect(row()).toMatch(/^\x1b\[2m\uE3E3\x1b\[0m {2}/u);
      component.setWorking(Date.now());
      renders.mockClear();
      const frames = Array.from({ length: 14 }, (_, phase) => {
        vi.advanceTimersByTime(Math.ceil(phase * 1000 / 14) - Date.now());
        expect(row()).toMatch(/^\x1b\[34m/u);
        expect(stripTerminalSequences(row()).slice(1)).toMatch(/^ {2}14.6%\/1.0M/u);
        return stripTerminalSequences(row())[0];
      });
      // Every other of the 28 Weather Icons phases: 14 redraws a second instead of 28 (user, 2026-11-28).
      expect(frames).toEqual([
        "\uE3E3", "\uE3E1", "\uE3DF", "\uE3DD", "\uE3DB", "\uE3D9", "\uE3D7",
        "\uE3D5", "\uE3D3", "\uE3D1", "\uE3CF", "\uE3CD", "\uE3CB", "\uE3C9",
      ]);
      expect(frames[7]).toBe("\uE3D5");
      vi.advanceTimersByTime(1000 - Date.now());
      expect(renders).toHaveBeenCalledTimes(14); // One redraw per frame; Pi rescans the transcript on each.
      expect(stripTerminalSequences(row())[0]).toBe("\uE3E3");
      component.setWorking();
      expect(row()).toMatch(/^\x1b\[2m\uE3E3/u);
    } finally { component.dispose(); vi.useRealTimers(); }
  });

  it("uses text moon phases and keeps the idle moon even in a one-column pane", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const component = themed(input({ inPane: true, iconStyle: "text" }));
    try {
      expect(stripTerminalSequences(component.render(1)[0])).toBe("○");
      component.setWorking(0);
      for (const phase of ["◐", "◓", "◑", "◒", "◐"]) {
        const line = stripTerminalSequences(component.render(60)[0]);
        expect(line).toMatch(new RegExp(`^${phase} {2}14.6%/1.0M`));
        vi.advanceTimersByTime(250);
      }
    } finally { component.dispose(); vi.useRealTimers(); }
  });

  it.each([[false, 14.6], [false, 75], [false, 91], [true, 14.6], [true, 75], [true, 91]] as const)
    ("dims every separator in pane mode %s at %s percent", (inPane, percent) => {
    const variant = input({ inPane, context: { percent, contextWindow: 1000000 } });
    const component = themed(variant);
    try {
      const lines = component.render(200);
      const separatorIsDim: boolean[] = [];
      for (const line of lines) {
        let dim = false;
        for (const token of line.matchAll(/\x1b\[([\d;]*)m|·/g)) {
          if (token[1] !== undefined) {
            for (const code of (token[1] || "0").split(";")) {
              if (code === "0" || code === "22") dim = false;
              else if (code === "2") dim = true;
            }
          } else separatorIsDim.push(dim);
        }
      }
      expect(lines.map(stripTerminalSequences)).toEqual(renderUsageFooter(variant, 200));
      expect(separatorIsDim).toEqual([true, true, true, true, true, true]);
    } finally { component.dispose(); }
  });

  it("keeps model and thinking dim after name or model truncation", () => {
    const component = themed(input({ cwd: "~/src/some/deep/project", sessionName: "my long session name here" }));
    try {
      const row = component.render(40)[0];
      expect(row).toContain("\x1b[2m...");
      expect(row).toContain("\x1b[2mmodel-alpha");
      expect(row).toContain("\x1b[2m · high");
    } finally { component.dispose(); }
    const longModel = themed(input({ modelId: "model".repeat(30) }));
    try {
      const row = longModel.render(40)[0];
      expect(row).toContain("\x1b[2m...");
      expect(row).toContain("\x1b[2m · high");
    } finally { longModel.dispose(); }
  });

  it.each([[70, "\x1b[2m"], [70.1, "\x1b[33m"], [90, "\x1b[33m"], [90.1, "\x1b[31m"]])
    ("colours context at %s percent without colouring AIC", (percent, color) => {
      const component = themed(input({ context: { percent, contextWindow: 1000000 } }));
      try {
        expect(component.render(200)[1]).toContain(`${color}${percent.toFixed(1)}%/1.0M\x1b[0m`);
        expect(component.render(200)[1]).toContain("\x1b[2m3.3k AIC\x1b[0m");
      } finally { component.dispose(); }
    });

  it("reads branch and statuses live, themes at render, and releases its subscription", () => {
    let branch = "live-branch";
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn(() => { listener = undefined; });
    const provider: ReadonlyFooterDataProvider = { getGitBranch: () => branch,
      getExtensionStatuses: () => new Map([["test", "live-status"]]), getAvailableProviderCount: () => 1,
      onBranchChange: callback => { listener = callback; return unsubscribe; } };
    let color = "\x1b[31m";
    const theme = { fg: (_key: string, text: string) => `${color}${text}\x1b[0m` } as Theme;
    const requestRender = vi.fn();
    const component = createUsageFooter(() => input(), theme, provider, requestRender);
    expect(stripTerminalSequences(component.render(100)[0])).toContain("(live-branch)");
    expect(stripTerminalSequences(component.render(100)[2])).toBe("live-status");
    branch = "changed";
    listener?.();
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(stripTerminalSequences(component.render(100)[0])).toContain("(changed)");
    color = "\x1b[32m";
    component.invalidate();
    expect(component.render(100)[0]).toContain("\x1b[32m");
    component.dispose();
    component.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listener).toBeUndefined();
  });

  it("render and invalidate never reprice session history", () => {
    const spy = vi.spyOn(pricing, "priceCall");
    try {
      const totals = new FooterAccumulator();
      totals.append([{ type: "usage", kind: "cache_warm", timestamp: "2026-10-02T00:00:00.000Z",
        provider: "github-copilot", model: "model-alpha", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }]);
      const provider: ReadonlyFooterDataProvider = { getGitBranch: () => null,
        getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
      const component = createUsageFooter(() => input({ totals: totals.snapshot() }),
        { fg: (_key: string, text: string) => text } as Theme, provider, () => {});
      for (let i = 0; i < 20; i++) { component.invalidate(); component.render(40 + i); }
      expect(spy).toHaveBeenCalledTimes(1);
      component.dispose();
    } finally { spy.mockRestore(); }
  });
});

it.each([["calibrated",0.56,"1.8k"],["uncalibrated",null,"3.3k"],["implausible",2,"3.3k"],["off",null,"3.3k"]] as const)("footer %s AIC fit forty to two hundred columns",(status,factor,amount)=>{
 const variant=input({calibration:{...calibrationFallback(),status,factor}});
 for(let width=40;width<=200;width++){
  const lines=renderUsageFooter(variant,width);for(const line of lines)expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  expect(lines[1]).toContain(`${amount} AIC`);expect(lines[1]!.split(" · ")[1]).not.toMatch(/cal|est|[~+?]/);
 }
 variant.totals.unpricedEntries=1;const partial=renderUsageFooter(variant,80)[1];expect(partial).toContain(`${amount} AIC`);expect(partial).not.toContain("≥");
});


it("context comes first and credit copy is plain with budget before allowance",()=>{
 const variant=input({context:{percent:45.2,contextWindow:200000},monthlyBudget:200,monthUsed:48});variant.totals.aic=1200;
 const line=renderUsageFooter(variant,200)[1]!;expect(line).toMatch(/^○  45.2%\/200k · 1.2k AIC · NOV 24% · CH99.3% · ↑/);
 expect(line.split(" · ")[1]).not.toMatch(/cal|est|[~+?]/);
 expect(renderUsageFooter({...variant,monthUsed:49},200)[1]).toContain("NOV 25%");
 expect(renderUsageFooter({...variant,monthlyBudget:undefined,counter:{availability:"available",snapshot:{creditsUsed:48,entitlement:400,ts:1}}},200)[1]).toContain("NOV 12%");
 expect(renderUsageFooter({...variant,counter:{availability:"unavailable",snapshot:null}},200)[1]).toContain("NOV 24%");
 for(const monthUsed of [null,NaN,Infinity])expect(renderUsageFooter({...variant,monthUsed},200)[1]).not.toMatch(/NOV \d+%/);
});

it.each([[999.96,"1.0k"],[9999.6,"10k"],[999500,"1.0M"],[999999,"1.0M"]])("credits choose units after rounding %s",(count,want)=>{
 const variant=input();variant.totals={...variant.totals,aic:count};
 expect(renderUsageFooter(variant,200)[1]).toContain(`${want} AIC`);
});

describe("usage footer in a Herdr pane", () => {
  const rows = ["14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3% · ↑3.7M ↓4.0M · R763M W65M",
    "14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3% · ↑3.7M ↓4.0M",
    "14.6%/1.0M · 3.3k AIC · NOV 3% · CH99.3%", "14.6%/1.0M · 3.3k AIC · CH99.3%",
    "14.6%/1.0M · 3.3k AIC", "14.6%/1.0M"];
  const model = "model-alpha · high";
  const line = (items: string, width: number) => {
    const left = items ? `○  ${items}` : "○";
    return left + " ".repeat(width - visibleWidth(left) - visibleWidth(model)) + model;
  };

  it("puts the stats and the model on one line, without folder, branch or session name", () => {
    const lines = renderUsageFooter(input({ inPane: true }), 120);
    expect(lines).toEqual([line(rows[0]!, 120)]);
    for (const hidden of ["~/src/demo", "(main)", "demo-session"]) expect(lines[0]).not.toContain(hidden);
  });

  it("drops the lowest-priority stats before the model", () => {
    for (let i = 0; i < rows.length; i++) {
      const expected = rows[i]!;
      const width = visibleWidth(expected) + 4 + visibleWidth(model);
      expect(renderUsageFooter(input({ inPane: true }), width)).toEqual([`○  ${expected} ${model}`]);
      expect(renderUsageFooter(input({ inPane: true }), width - 1)).toEqual([line(rows[i + 1] ?? "", width - 1)]);
    }
  });

  it("keeps extension statuses on their own line", () => {
    expect(renderUsageFooter(input({ inPane: true, statuses: new Map([["a", "first\nstatus"]]) }), 120)).toEqual([line(rows[0]!, 120), "first status"]);
  });

  it("fits every width and keeps the thinking level visible", () => {
    for (let width = 1; width <= 200; width++) {
      for (const variant of [input({ inPane: true }), input({ inPane: true, modelId: "界".repeat(250), context: null })]) {
        const lines = renderUsageFooter(variant, width);
        for (const text of lines) expect(visibleWidth(text), `width ${width}: ${text}`).toBeLessThanOrEqual(width);
        if (width >= 40) expect(lines[0]).toContain("high");
      }
    }
  });
});

describe("inHerdrPane", () => {
  it("is true inside a Herdr terminal unless Herdr is disabled", () => {
    expect(inHerdrPane({ HC_TERMINAL_ID: "t1" }, "auto")).toBe(true);
    expect(inHerdrPane({ HC_TERMINAL_ID: "t1" }, true)).toBe(true);
    expect(inHerdrPane({ HC_TERMINAL_ID: "t1" }, undefined)).toBe(true);
    expect(inHerdrPane({ HC_TERMINAL_ID: "t1" }, false)).toBe(false);
    expect(inHerdrPane({ HC_TERMINAL_ID: "" }, true)).toBe(false);
    expect(inHerdrPane({}, true)).toBe(false);
  });
});
