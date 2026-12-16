import { describe, expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth, type Container } from "@earendil-works/pi-tui";
import { icon, type IconStyle } from "@spider/ui";
import { renderSpiderCall, renderSpiderResult, renderSubagentDone } from "../render-result";
import { withClickExpansion } from "../message-click-expansion";
import { accentFixtureTheme } from "./fixtures/accent-theme";

const theme = accentFixtureTheme();
const plain = (rows: readonly string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const chain = [{ name: "build", task: "Build the package" }, { name: "check", task: "Check the package" }, { name: "publish", task: "Publish" }];
const running = { outcome: "running", step: 1, total: 3, notStarted: ["check", "publish"] };
const notice = { name: "build", agent: "worker", status: "done", model: "github-copilot/gpt-6.2-sol", output: "first line\nsecond line\nthird line", chain: running };
const launch = (args: object, runs: object[], style: IconStyle, width = 90, expanded = false) => {
  const context = { args: { action: "run", ...args }, iconStyle: style };
  return renderSpiderResult({ details: { runs } }, { expanded }, theme, context).render(width);
};
const done = (details: object, style: IconStyle, width = 90, expanded = false) =>
  renderSubagentDone({ details }, { expanded }, theme, style).render(width);

// A badge uses an opaque inverse, bold fill with one cell of padding on each side.
function badge(row: string, rgb: string, label: string) {
  expect(row).toContain(`\x1b[38;2;${rgb}m\x1b[48;2;16;16;18m\x1b[1m\x1b[7m ${label} \x1b[27m`);
}
function stripe(rows: readonly string[], color: "success" | "error" | "dim" | "warning") {
  expect(rows.some(row => row.includes(theme.fg(color, "▌")))).toBe(true);
}

for (const style of ["text", "nerd"] as const) {
  describe(`${style} numbered chain cards`, () => {
    // Break: a chain row keeps a status dot or uses the same fill for every state.
    it("numbers launch rows and colors each status without dots", () => {
      const args = { chain: [...chain, { name: "retry" }] };
      const rows = launch(args, [
        { name: "build", agent: "worker", status: "running", task: chain[0].task },
        { name: "check", agent: "reviewer", status: "pending", task: chain[1].task },
        { name: "publish", agent: "worker", status: "done" },
        { name: "retry", agent: "worker", status: "failed" },
      ], style);
      const text = plain(rows);
      for (const [name, number, color] of [["build", "1", "248;248;242"], ["check", "2", "155;155;156"], ["publish", "3", "80;250;123"], ["retry", "4", "255;110;110"]]) {
        const index = text.findIndex(row => row.includes(name));
        expect(text[index]).toMatch(new RegExp(`^  ${number}  ${name} ·`));
        badge(rows[index], color, number);
      }
      expect(text.join("\n")).not.toMatch(/[●○✓×]/u);
      expect(text.join("\n")).toContain("Build the package");
    });

    // Break: an active or cancelled step looks like an unstarted pending step.
    it.each(["queued", "paused", "waiting", "cancelled"])("labels a %s launch step", status => {
      const rows = launch({ chain: [{ name: "build" }] }, [{ name: "build", agent: "worker", status }], style);
      const row = rows.find(line => stripTerminalSequences(line).includes("build"))!;
      expect(stripTerminalSequences(row)).toContain(`· ${status}`);
    });

    it.each([
      ["queued", "248;248;242"], ["paused", "255;203;107"],
      ["waiting", "255;203;107"], ["cancelled", "255;203;107"],
    ])("colors the %s launch badge distinctly from pending", (status, color) => {
      const rows = launch({ chain: [{ name: "build" }] }, [{ name: "build", agent: "worker", status }], style);
      badge(rows.find(line => stripTerminalSequences(line).includes("build"))!, color, "1");
    });

    const cancelled = { ...notice, status: "cancelled", chain: { outcome: "stopped", step: 2, total: 3, cause: "cancelled", notStarted: ["publish"] } };
    it("labels and colors a cancelled completion", () => {
      const rows = done(cancelled, style);
      const row = rows.find(line => stripTerminalSequences(line).includes("build ·"))!;
      expect(stripTerminalSequences(row)).toContain("· cancelled");
      stripe(rows, "warning");
      expect(rows.some(line => line.includes(theme.fg("error", "▌")))).toBe(false);
    });

    it("colors the cancelled completion badge warning", () => {
      const rows = done(cancelled, style);
      badge(rows.find(line => stripTerminalSequences(line).includes("build ·"))!, "255;203;107", "2");
    });

    it("uses a non-error background for a cancelled completion", () => {
      const bgTheme = { fg: (_token: string, text: string) => text, bg: (token: string, text: string) => `[${token}]${text}` };
      const shell = renderSubagentDone({ details: cancelled }, {}, bgTheme, style).render(90).join("\n");
      expect(shell).toContain("[toolPendingBg]");
      expect(shell).not.toContain("[toolErrorBg]");
    });

    // Break: a missing status is presented as an active white step.
    it("keeps an unknown launch status neutral and falls back for an empty chain", () => {
      const runs = [{ name: "build", agent: "worker" }];
      const unknown = launch({ chain: [{}] }, runs, style);
      badge(unknown.find(row => stripTerminalSequences(row).includes("build"))!, "155;155;156", "1");
      const malformed = plain(launch({ chain: [] }, runs, style)).join("\n");
      expect(malformed).toContain(icon(style, "running").trimEnd());
      expect(malformed).not.toMatch(/ 1  build/u);
    });

    // Break: a successfully completed step looks like a running or finished chain.
    it("shows a green completed step and a muted next step, not a launch claim", () => {
      const rows = done(notice, style);
      const text = plain(rows);
      expect(text.join("\n")).toContain("step 1 of 3");
      const completed = text.findIndex(row => row.includes("build ·"));
      const next = text.findIndex(row => row.includes("Next: check"));
      expect(text[completed]).toMatch(/^▌  1  build ·/u);
      expect(text[next]).toMatch(/^▌  2  Next: check/u);
      badge(rows[completed], "80;250;123", "1");
      badge(rows[next], "155;155;156", "2");
      expect(rows.find(row => stripTerminalSequences(row).includes("step 1 of 3"))).toContain("\x1b[38;2;80;250;123m");
      expect(rows[next]).toContain(theme.fg("muted", "Next:"));
      const expanded = plain(done(notice, style, 90, true));
      const first = expanded.find(row => row.includes("first line"))!;
      const second = expanded.find(row => row.includes("second line"))!;
      expect(visibleWidth(first.slice(0, first.indexOf("first line")))).toBe(visibleWidth(second.slice(0, second.indexOf("second line"))));
      stripe(rows, "success");
      expect(text.join("\n")).toContain("… 2 more lines");
      expect(text.join("\n")).not.toMatch(/started|chain complete|second line|third line/iu);
      expect(expanded.join("\n")).toContain("third line");
    });

    // Break: terminal outcomes lose their reason, imply a next launch, or paint a stop green.
    it("preserves terminal outcomes and paints stopped failures red", () => {
      const complete = done({ ...notice, chain: { outcome: "complete", step: 3, total: 3, notStarted: [] } }, style);
      expect(plain(complete).join("\n")).toContain("chain complete");
      expect(plain(complete).join("\n")).toContain("step 3 of 3");
      expect(plain(complete).join("\n")).not.toContain("Next:");
      stripe(complete, "success");
      for (const status of ["done", "failed"]) {
        const rows = done({ ...notice, status, chain: { outcome: "stopped", step: 2, total: 3, cause: "provider failed", notStarted: ["publish"] } }, style);
        const text = plain(rows);
        expect(text.join("\n")).toContain("chain stopped at step 2 of 3: provider failed");
        expect(text.join("\n")).not.toContain("Next:");
        badge(rows[text.findIndex(row => row.includes("build ·"))], "255;110;110", "2");
        stripe(rows, "error");
      }
    });

    // Break: absent or corrupt metadata invents a chain step or a next child.
    it("falls back to the status glyph for unknown or malformed chain metadata", () => {
      for (const invalid of [undefined, {}, { outcome: "running", step: 0, total: 3 }, { outcome: "running", step: 4, total: 3 }, { outcome: "running", step: 1.5, total: 3 }, { outcome: "running", step: 3, total: 3 }, { outcome: "complete", step: 1, total: 3 }, { outcome: "mystery", step: 1, total: 3 }]) {
        const text = plain(done({ ...notice, chain: invalid }, style)).join("\n");
        expect(text).toContain(icon(style, "success").trimEnd());
        expect(text).not.toContain("step 1 of 3");
        expect(text).not.toContain("Next:");
      }
      for (const notStarted of [[], [""], [42], null]) {
        const text = plain(done({ ...notice, chain: { ...running, notStarted } }, style)).join("\n");
        expect(text).not.toContain("Next:");
      }
      expect(plain(done({ ...notice, status: undefined }, style)).join("\n")).not.toContain("Next:");
    });

    // Break: wrapped rows return to the generic card indent instead of the badge's name column.
    it.each([3, 12])("aligns wrapped chain headers for %i steps", total => {
      const args = { action: "run", chain: Array.from({ length: total }, () => ({})) };
      const details = { runs: [{ name: "alpha beta gamma delta epsilon", agent: "worker", status: "running" }] };
      const rows = plain(renderSpiderResult({ details }, { expanded: true }, theme, { args, iconStyle: style }).render(26));
      const nameRow = rows.findIndex(row => row.includes("alpha beta"));
      const nameColumn = rows[nameRow].indexOf("alpha");
      expect(rows[nameRow + 1].search(/\S/u)).toBe(nameColumn);
      expect(rows.join(" ").replace(/\s+/gu, " ")).toContain("alpha beta gamma delta epsilon · worker");
    });

    it.each([3, 12])("aligns thinking notices for %i steps", total => {
      const args = { action: "run", chain: Array.from({ length: total }, () => ({})) };
      const details = { runs: [{ name: "build", agent: "worker", status: "running" }],
        thinkingDiagnostics: [{ requested: "max", effective: "high", notice: "notice alpha beta gamma delta epsilon zeta" }] };
      const rows = plain(renderSpiderResult({ details }, { expanded: true }, theme, { args, iconStyle: style }).render(26));
      const column = rows.find(row => row.includes("build"))!.indexOf("build");
      const line = rows.findIndex(row => row.includes("notice alpha"));
      expect(rows[line].indexOf("notice")).toBe(column);
      expect(rows[line + 1].search(/\S/u)).toBe(column);
      expect(rows.slice(line).join(" ").replace(/\s+/gu, " ")).toContain("notice alpha beta gamma delta epsilon zeta");
    });

    it.each([3, 12])("aligns terminal outcome text for %i steps", total => {
      for (const outcome of ["complete", "stopped"]) {
        const info = { outcome, step: total, total, cause: "alpha beta gamma delta", notStarted: [] };
        const rows = plain(done({ ...notice, output: "", chain: info }, style, 28, true));
        const column = rows.find(row => row.includes("build ·"))!.indexOf("build");
        const line = rows.findIndex(row => row.includes("chain "));
        expect(rows[line].indexOf("chain ")).toBe(column);
        if (outcome === "stopped") expect(rows[line + 1].slice(1).search(/\S/u) + 1).toBe(column);
      }
    });

    it.each([3, 12])("aligns a wrapped Next row for %i steps", total => {
      const step = total === 3 ? 1 : 10;
      const next = plain(done({ ...notice, output: "", chain: { outcome: "running", step, total, notStarted: ["alpha beta gamma delta epsilon zeta"] } }, style, 28, true));
      const column = next.find(row => row.includes("build ·"))!.indexOf("build");
      const nextRow = next.findIndex(row => row.includes("Next:"));
      expect(next[nextRow].indexOf("Next:")).toBe(column);
      expect(next[nextRow + 1].slice(1).search(/\S/u) + 1).toBe(column);
      expect(next.slice(nextRow).map(row => row.slice(1)).join(" ").replace(/\s+/gu, " ")).toContain("Next: alpha beta gamma delta epsilon zeta");
    });

    // Break: wrapped completion output jumps left when the card is expanded.
    it("keeps wrapped output aligned at narrow width", () => {
      const output = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
      const rows = plain(done({ ...notice, output }, style, 28, true));
      const start = rows.findIndex(row => row.includes("alpha"));
      const end = rows.findIndex((row, i) => i > start && row.trim() === "▌");
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start + 1);
      const column = visibleWidth(rows[start].slice(0, rows[start].indexOf("alpha")));
      for (const row of rows.slice(start + 1, end)) {
        expect(visibleWidth(row.slice(0, 1 + row.slice(1).search(/\S/u)))).toBe(column);
      }
      expect(rows.slice(start, end).join(" ")).toContain("kappa");
    });

    // Break: multi-digit badges overflow, truncate their numbers, or misalign the row labels.
    it("fits narrow cards and aligns double-digit steps", () => {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ name: `step${i + 1}` }));
      for (const expanded of [false, true]) {
        const rows = launch({ chain: twelve }, twelve.map(({ name }) => ({ name, agent: "worker", status: "pending" })), style, 28, expanded);
        expect(rows.every(row => visibleWidth(row) <= 28)).toBe(true);
        const text = plain(rows);
        expect(text.find(row => row.includes("step1 ·"))).toMatch(/^   1  step1/u);
        expect(text.find(row => row.includes("step10 ·"))).toMatch(/^  10  step10/u);
        const finished = done({ ...notice, chain: { outcome: "running", step: 10, total: 12, notStarted: ["check"] } }, style, 28, expanded);
        expect(finished.every(row => visibleWidth(row) <= 28)).toBe(true);
        expect(plain(finished).join("\n")).toContain("step 10 of 12");
        expect(plain(finished).join("\n")).toContain("11  Next: check");
        for (const width of [12, 16, 20]) {
          const narrowLaunch = launch({ chain: twelve }, [{ name: "step1", agent: "worker", status: "running", task: "check details" }], style, width, expanded);
          const narrowDone = done({ ...notice, chain: { outcome: "running", step: 10, total: 12, notStarted: ["check"] } }, style, width, expanded);
          expect([...narrowLaunch, ...narrowDone].every(row => visibleWidth(row) <= width)).toBe(true);
        }
      }
    });
  });
}

it("leaves standalone, parallel and pipeline run markers unchanged", () => {
  const runs = [{ name: "build", agent: "worker", status: "running" }];
  for (const args of [{}, { tasks: [{}] }, { pipeline: [{}], chain: [{}] }]) {
    const text = plain(launch(args, runs, "text")).join("\n");
    expect(text).toMatch(/●\s+build/u);
    expect(text).not.toMatch(/\s1\s+build/u);
  }
  expect(plain(renderSpiderCall({ action: "run", pipeline: [{}], chain: [{}] }, theme, {}).render(90)).join("\n")).toContain("pipeline · 1 started");
});

it("keeps native click expansion for a numbered completion card", () => {
  const render = withClickExpansion((message, options, t) => renderSubagentDone(message, options, t, "text"));
  const component = render({ details: notice } as never, { expanded: false } as never, theme) as Container;
  const width = 90;
  const text = () => plain(component.render(width)).join("\n");
  const click = (x: number) => component.handleMouse({ type: "click", button: "left", x, y: 2, width, height: component.render(width).length, screenX: x, screenY: 2, shift: false, alt: false, ctrl: false });
  expect(text()).not.toContain("third line");
  expect(click(width)).toBeUndefined();
  expect(click(3)).toMatchObject({ handled: true });
  expect(text()).toContain("third line");
  expect(text()).toContain("Next: check");
  expect(click(3)).toMatchObject({ handled: true });
  expect(text()).not.toContain("third line");
});
