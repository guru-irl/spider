import { afterEach, describe, expect, it, vi } from "vitest";
import { parseColor, stripTerminalSequences, styleText, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import * as ui from "../index.js";
import type { IntroTheme, StartupFacts } from "../components/intro-header.js";
import { SPIN } from "../components/intro-web.js";

// Keep Pi's real text shaping and colors, but do not load its terminal entry.
vi.mock("@earendil-works/pi-tui", async () => {
  const [text, colors] = await Promise.all([
    import("@earendil-works/pi-tui/dist/utils.js"),
    import("@earendil-works/pi-tui/dist/colors.js"),
  ]);
  return { ...text, ...colors };
});

const theme: IntroTheme = {
  fg: (_role, text) => text,
  bold: text => text,
  colors: { customMessageBg: parseColor("#202022") },
  style: (text, options) => styleText(text, options, "truecolor"),
};
const facts: StartupFacts = {
  cwd: "~/src/spider", branch: "main", version: "1.5.2", model: "Claude Opus 5.5", thinking: "xhigh",
  session: { compactions: 3, turns: 28, ageMs: 6_120_000, runs: { total: 4, active: 1 },
    ledger: { active: 27, paused: 3, ended: 2, due: 1, review: 4, staleReport: true } },
  resources: { context: 1, skills: 60, extensions: 2, prompts: 0, promptTokens: 8_890 },
};
const intros = ["spin", "counterweight", "weave"] as const;
const makeHeader = (options?: { reducedMotion?: boolean; intro?: typeof intros[number] }) => {
  expect(ui.StartupHeader).toBeTypeOf("function");
  const requestRender = vi.fn(), openResources = vi.fn();
  const view = new ui.StartupHeader(theme, facts, { requestRender, openResources, reducedMotion: true, ...options });
  return { view, openResources, requestRender };
};
const plain = (lines: string[]) => lines.map(stripTerminalSequences);
const highlight = "\x1b[38;2;248;248;242m";
const purpleSprite = "\x1b[38;2;189;147;249m";
const braille = /[\u2801-\u28ff]/u;

function click(x: number, y: number, overrides?: Partial<TuiMouseEvent>): TuiMouseEvent {
  return { type: "click", button: "left", x, y, screenX: x, screenY: y, width: 120, height: 20,
    shift: false, alt: false, ctrl: false, ...overrides };
}
afterEach(() => vi.useRealTimers());

describe("Hinge startup header", () => {
  it.each([120, 80, 60])("keeps the approved hierarchy and resource summary at %i columns", width => {
    const { view } = makeHeader({ intro: "counterweight" });
    const rendered = view.render(width), lines = plain(rendered);
    expect(rendered.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(lines).toHaveLength(18);
    const identity = lines.findIndex(line => line.includes("spider") && line.includes("pi v1.5.2"));
    expect(identity).toBe(width === 120 ? 3 : 1);
    expect(lines[identity + 1]).toContain("~/src/spider · main");
    expect(lines[identity + 2]).toContain("Claude Opus 5.5 · xhigh");
    for (const command of ["/spider", "/agents", "/ledger"]) expect(lines.join("\n")).toContain(command);
    const resourceRows = lines.filter(line => line.includes("Loaded resources"));
    expect(resourceRows).toHaveLength(1);
    if (width === 120) expect(resourceRows[0]).toContain("Context 1 · Skills 60 · Extensions ≥2 · Prompts 0 · System prompt ~8.9k tokens");
    else if (width === 80) expect(resourceRows[0]).toContain("Ctx 1 · Skills 60 · Ext ≥2 · Tmpl 0 · Sys ~8.9k");
    else {
      expect(resourceRows[0]).toContain("Ctx 1 · Skills 60 · Ext ≥2 · Tmpl 0");
      expect(resourceRows[0]).not.toContain("Sys");
    }
    expect(resourceRows[0]!.includes("Alt+O")).toBe(width > 60);
    expect(resourceRows[0]).toContain("→");
    expect(rendered.join("").split(highlight)).toHaveLength(3);
  });

  it("drops trailing resources rather than squeezing spaces as the inventory grows", () => {
    const { view } = makeHeader();
    view.update({ ...facts, resources: { context: 11, skills: 350, extensions: 18, prompts: 15, promptTokens: 26_800 } });
    const row = plain(view.render(60)).find(line => line.includes("Loaded resources"))!;
    expect(row).toContain("Ctx 11 · Skills 350 · Ext ≥18 · Tmpl 15");
    expect(row).not.toContain("Sys");
    expect(row).toContain("→");
  });

  it.each([120, 80, 60, 12])("draws a full-width resources band at %i columns", width => {
    const { view } = makeHeader();
    const rows = view.render(width).slice(-3), text = plain(rows);
    expect(text[0]).toBe("▄".repeat(width));
    expect(text[2]).toBe("▀".repeat(width));
    expect(visibleWidth(rows[1]!)).toBe(width);
    expect(text.join("")).not.toMatch(/[╭╮╰╯]/u);
    expect(rows[1]).toContain("\x1b[48;2;32;32;34m");
  });

  it("takes left clicks across the resources band and leaves outside clicks alone", () => {
    const { view, openResources } = makeHeader();
    expect(view.handleMouse(click(3, 13))).toBeUndefined();
    view.render(120);
    for (const event of [click(-1, 13), click(120, 13), click(2, 11), click(2, 15), click(2, 13, { button: "right" }), click(2, 13, { type: "press" })]) {
      expect(view.handleMouse(event)).toBeUndefined();
    }
    expect(openResources).not.toHaveBeenCalled();
    expect(view.handleMouse(click(0, 12))).toEqual({ handled: true });
    expect(view.handleMouse(click(119, 13))).toEqual({ handled: true });
    expect(openResources).toHaveBeenCalledTimes(2);
    view.render(60);
    expect(view.handleMouse(click(75, 14))).toBeUndefined();
    expect(view.handleMouse(click(59, 15))).toEqual({ handled: true });
  });

  it("plays each pose at the agreed instant without moving the text, then stays still", () => {
    vi.useFakeTimers();
    const { view, requestRender } = makeHeader({ intro: "counterweight", reducedMotion: false });
    const initial = view.render(120);
    const allFrames = new Set([initial.join("\n")]);
    const spritePositions = [[0, 19, 3], [200, 19, 4], [460, 19, 8], [800, 24, 6], [1150, 16, 6], [1630, 19, 7], [1780, 19, 7]];
    for (const [i, [at, center, crown]] of spritePositions.entries()) {
      vi.advanceTimersByTime(at! - (spritePositions[i - 1]?.[0] ?? 0) - (i ? 1 : 0));
      if (i) {
        expect(requestRender).toHaveBeenCalledTimes(i - 1);
        vi.advanceTimersByTime(1);
      }
      const frame = view.render(120), lines = plain(frame);
      expect(lines[crown!]![center! + 76]).toBe("▀"); // Lilac top over shell purple, in the right rig.
      expect(frame[crown!]).toContain("\x1b[48;2;189;147;249m");
      expect(frame.join("").split(highlight)).toHaveLength(i === 5 ? 1 : 3);
      expect(lines.map(line => line.slice(0, 76))).toEqual(plain(initial).map(line => line.slice(0, 76)));
      allFrames.add(frame.join("\n"));
    }
    expect(allFrames.size).toBe(7);
    const rest = view.render(120);
    expect(rest).toEqual(makeHeader({ intro: "counterweight" }).view.render(120));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(requestRender).toHaveBeenCalledTimes(6);
    expect(view.render(120)).toEqual(rest);
  });

  it("does not read resources or claim clicks if Pi redraws the retired header", () => {
    const openResources = vi.fn();
    let retired = false;
    const view = new ui.StartupHeader(theme, facts, { requestRender() {}, openResources, reducedMotion: true,
      readResources: () => {
        if (retired) throw new Error("Pi has retired this extension context");
        return { ...facts.resources, skills: 61 };
      },
    });
    expect(plain(view.render(120)).join("\n")).toContain("Skills 61");
    view.dispose();
    retired = true;
    expect(plain(view.render(80)).join("\n")).toContain("Skills 61");
    expect(view.handleMouse(click(10, 16, { width: 80 }))).toBeUndefined();
    expect(openResources).not.toHaveBeenCalled();
  });
});

describe("Startup layout", () => {
  it("paints the update pill in opaque warning color without inverting the message", () => {
    const view = new ui.StartupHeader({ ...theme, colors: { ...theme.colors, warning: parseColor("#ffcb6b") } }, facts,
      { requestRender() {}, openResources() {}, reducedMotion: true });
    view.showUpdateNotice({ kind: "release", version: "2.0.0" });
    const row = view.render(60).at(-1)!;
    expect(row).toContain("\x1b[38;2;255;203;107m\x1b[48;2;16;16;18m\x1b[1m\x1b[7m ↑ update \x1b[27m\x1b[22m\x1b[49m\x1b[39m pi 2.0.0");
  });

  it.each([[60, 33], [80, 48], [100, 68], [120, 76]])(
    "starts with the text and keeps the art in the right rig at %i columns", (width, rigLeft) => {
      const { view } = makeHeader();
      const rows = plain(view.render(width));
      const wide = width >= 108;
      expect(rows.findIndex(row => row.startsWith(" ◆ spider  pi"))).toBe(wide ? 3 : 1);
      expect(rows.findIndex(row => row.startsWith(" /spider"))).toBe(wide ? 9 : 12);
      const statsColumn = rows.find(row => row.includes("Compactions"))!.indexOf("Compactions");
      expect(statsColumn).toBe(wide ? 37 : 1);
      const body = rows.slice(0, -3);
      expect(body.map(row => row.slice(rigLeft)).join("")).toMatch(braille);
      expect(body.every(row => !braille.test(row.slice(0, rigLeft)))).toBe(true);
      expect(body.every(row => row.length === width - (wide ? 4 : 2))).toBe(true);
      expect(rows.at(-2)).toContain("Loaded resources");
    });

  it.each([[120, 3, 37, 76], [80, 5, 1, 48], [57, 4, 1, 57]])(
    "keeps the rule directly above aligned stats without a title at %i columns", (width, ruleRow, left, limit) => {
      const { view } = makeHeader();
      const rows = plain(view.render(width));
      expect(rows.join("\n")).not.toContain("Session stats");
      expect(rows[ruleRow]!.indexOf("─")).toBe(left);
      const stats = rows.slice(ruleRow + 1, ruleRow + 6).map(row => row.slice(left, limit).trimEnd());
      expect(stats[0]).toMatch(/^Compactions \/ turns\s+3 \/ 28$/);
      expect(stats[1]).toMatch(/^Age\s+1h 42m$/);
      expect(stats[2]).toMatch(/^Subagent runs\s+4 · 1 active$/);
      expect(stats[3]).toMatch(/^Ledger\s+/);
      expect(stats[4]).toMatch(/^Attention\s+/);
      expect(new Set(stats.map(line => line.length)).size).toBe(1);
      expect(rows[ruleRow]!.slice(left, left + stats[0]!.length)).toBe("─".repeat(stats[0]!.length));
    });

  it.each(["spin", "weave"] as const)("keeps resources and updates immediately after the text with %s", intro => {
    const { view } = makeHeader({ intro });
    const textRows = (width: number) => width >= 108 ? 12 : width >= 58 ? 13 : 14;
    for (let width = 1; width <= 160; width++) {
      const rendered = view.render(width), rows = plain(rendered);
      const height = textRows(width);
      expect(rendered.every(row => visibleWidth(row) <= width), `${width} columns`).toBe(true);
      expect(rows, `${width} columns`).toHaveLength(height + (width >= 12 ? 3 : 0));
      if (width >= 12) {
        expect(rows[height - 1]).toContain("/ledger");
        expect(rows.slice(height)).toEqual(["▄".repeat(width), expect.any(String), "▀".repeat(width)]);
      }
      expect(rows.some(row => braille.test(row)), `${width} columns`).toBe(width >= 58);
    }
    view.showUpdateNotice({ kind: "release", version: "2.0.0" });
    view.showUpdateNotice({ kind: "packages", names: ["example"] });
    for (const width of [40, 57, 58, 80, 107, 108, 120]) {
      const [top, resources, bottom, release, packages] = plain(view.render(width)).slice(textRows(width));
      expect(top).toBe("▄".repeat(width));
      expect(resources).toContain("Loaded resources");
      expect(bottom).toBe("▀".repeat(width));
      expect(release).toContain("pi 2.0.0");
      expect(packages).toMatch(/1 (package update|pkg)/u);
    }
  });

  it.each([58, 60, 74, 80, 108, 120, 160])("keeps every Ledger count and one stale report marker at %i columns", width => {
    const { view } = makeHeader();
    const rendered = view.render(width), text = plain(rendered).join("\n");
    expect(rendered.every(row => visibleWidth(row) <= width)).toBe(true);
    expect(text).toMatch(/Ledger\s+27\s*(active|act).*3\s*pause(?:d)?.*2\s*end/u);
    expect(text).toMatch(/Attention\s+1\s*due.*(report stale|report!|rpt!)/u);
    expect(text.match(/report stale|report!|rpt!/gu)).toHaveLength(1);
    view.update({ ...facts, session: { ...facts.session, ledger: { ...facts.session.ledger!, staleReport: false } } });
    expect(plain(view.render(width)).join("\n")).not.toMatch(/report stale|report!|rpt!/u);
  });

  it("keeps compaction, turn and subagent labels legible at 108 columns", () => {
    const text = plain(makeHeader().view.render(108)).join("\n");
    expect(text).toMatch(/Compacts \/ turns\s+3 \/ 28/u);
    expect(text).toMatch(/Subagents\s+4 · 1 active/u);
  });

  it("uses an ellipsis instead of rounding or clipping large Ledger counts", () => {
    const { view } = makeHeader();
    view.update({ ...facts, session: { ...facts.session,
      ledger: { active: 12345, paused: 1234, ended: 4567, due: 12, review: 34, staleReport: true } } });
    expect(plain(view.render(160)).join("\n")).toMatch(/Ledger\s+12345 active · 1234 paused · 4567 ended/);
    const narrow = plain(view.render(108)).join("\n");
    expect(narrow).toMatch(/Ledger\s+…/);
    expect(narrow).not.toContain("12.3k");
  });

  it("shows all owner counts and report attention without exposing rows, and uses unknown for unavailable data", () => {
    const { view } = makeHeader();
    const text = plain(view.render(160)).join("\n");
    expect(text).toMatch(/Ledger\s+27 active · 3 paused · 2 ended/);
    expect(text).toMatch(/Attention\s+1 due · report stale/);
    expect(text).not.toMatch(/Open todos|\/todos/u);
    view.update({ ...facts, session: { ...facts.session, ledger: undefined } });
    const unavailable = plain(view.render(160)).join("\n");
    expect(unavailable).toMatch(/Ledger\s+—/);
    expect(unavailable).not.toContain("0 active");
  });

  it.each([58, 74, 108, 120])("lifts the web from row 2 to row 0 without clipping its lower edge at %i columns", width => {
    const { view } = makeHeader();
    const rows = plain(view.render(width));
    const webRows = rows.flatMap((row, i) => braille.test(row) ? [i] : []);
    const lastCommand = rows.findIndex(row => row.includes("/ledger"));
    expect.soft(webRows[0]).toBe(0);
    expect.soft(webRows.at(-1)).toBe(11);
    expect.soft(webRows.at(-1)).toBeLessThanOrEqual(lastCommand);
    expect(rows.slice(lastCommand + 1)).toEqual(["▄".repeat(width), expect.stringContaining("Loaded resources"), "▀".repeat(width)]);
  });
});

describe("Startup artwork options", () => {
  it.each(intros)("keeps every %s frame the same size and reduced motion jumps to the end", intro => {
    vi.useFakeTimers();
    const widths = [120, 108, 107, 80, 74, 73, 60, 58, 57, 27, 26, 12, 11];
    const { view, requestRender } = makeHeader({ intro, reducedMotion: false });
    const dimensions = (width: number) => view.render(width).map(visibleWidth);
    const initial = widths.map(dimensions);
    initial.forEach((rows, i) => expect(Math.max(...rows)).toBeLessThanOrEqual(widths[i]!));
    const frames = new Set([view.render(120).join("\n")]);
    requestRender.mockImplementation(() => {
      expect(widths.map(dimensions)).toEqual(initial);
      frames.add(view.render(120).join("\n"));
    });
    vi.runAllTimers();
    expect(frames.size).toBeGreaterThan(1);
    const rest = widths.map(width => view.render(width));
    const still = makeHeader({ intro });
    expect(widths.map(width => still.view.render(width))).toEqual(rest);
    expect(vi.getTimerCount()).toBe(0);
    const updates = requestRender.mock.calls.length;
    vi.advanceTimersByTime(30_000);
    expect(requestRender).toHaveBeenCalledTimes(updates);
  });

  it("drops, spins a progressively larger web and rests at the hub by default", () => {
    vi.useFakeTimers({ now: 0 });
    const { view, requestRender } = makeHeader({ reducedMotion: false });
    const sample = () => {
      const rows = view.render(120);
      const art = plain(rows.slice(0, 12)).map(line => line.slice(76)).join("\n");
      return { at: Date.now(), art, ink: [...art.matchAll(/[\u2801-\u28ff]/gu)].length,
        spiderRow: rows.findIndex(line => line.includes(purpleSprite)), spiderCells: rows.join("").split(purpleSprite).length - 1 };
    };
    const first = sample(), frames = [first];
    requestRender.mockImplementation(() => { frames.push(sample()); });
    vi.runAllTimers();
    const rest = sample();
    expect(rest.at).toBe(2_952);
    expect(rest.art).not.toBe(frames.at(-2)?.art);
    expect(frames.slice(1).every(({ at }, i) => at - frames[i]!.at >= 1_000 / 14)).toBe(true);
    expect(first.spiderRow).toBe(0);
    expect(frames.some(frame => frame.spiderRow >= 5)).toBe(true);
    expect(frames.every(frame => frame.spiderCells === 2)).toBe(true);
    expect(rest.spiderRow).toBe(5);
    expect(frames.some(({ ink }) => ink > first.ink + 10 && ink < rest.ink - 10)).toBe(true);
    expect(rest.ink).toBeGreaterThan(first.ink + 30);
    expect(rest.art).not.toMatch(/[▀▄]/u);
  });

  it("weaves the web before revealing the resting spider in the last frame", () => {
    vi.useFakeTimers();
    const { view, requestRender } = makeHeader({ intro: "weave", reducedMotion: false });
    const frames = [view.render(120).join("\n")];
    requestRender.mockImplementation(() => { frames.push(view.render(120).join("\n")); });
    vi.runAllTimers();
    expect(frames.slice(0, -1).every(frame => !frame.includes(purpleSprite))).toBe(true);
    expect(frames.at(-1)).toContain(purpleSprite);
    expect(view.render(120)).toEqual(makeHeader({ intro: "spin" }).view.render(120));
  });

  it.each(intros)("unrefs the %s timers and clears pending redraws on disposal", intro => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    try {
      const { view, requestRender } = makeHeader({ intro, reducedMotion: false });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(timeout.mock.results.every(result => result.type === "return" && !result.value.hasRef())).toBe(true);
      view.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(3_000);
      expect(requestRender).not.toHaveBeenCalled();
    } finally { timeout.mockRestore(); }
  });
});

describe("Exit receipt", () => {
  it.each([120, 80, 60, 34, 20, 10])("fits and shows the named session and observed usage at %i columns", width => {
    const rows = ui.renderDocked(width, theme, {
      sessionName: "Example session", creditLabel: "7.3 AIC", changes: { added: 42, removed: 8, partial: false }, timeMs: 920_000, compactions: 3,
      usage: { credits: 7.29, calls: 5, unpricedCalls: 1, input: 20, cacheRead: 46_900, cacheWrite: 25_100, output: 531, reasoning: 53 },
    });
    expect(rows.every(line => visibleWidth(line) <= width)).toBe(true);
    const text = plain(rows).join("\n");
    expect(text).not.toMatch(/Docked|unavailable|\?/u);
    if (width >= 60) {
      expect(text).toContain("Example session");
      expect(text).toMatch(/Changes\s+\+42 −8/);
      expect(text).toMatch(/AI credits\s+7\.3 AIC/);
      expect(text).toMatch(/15m 20s/);
      expect(text).toMatch(/Tokens in\s+72\.0k/);
      expect(text).toMatch(/Tokens out\s+531/);
      expect(text).toMatch(/Compactions\s+3/);
    }
  });

  it("shows only duration and changes when there were no calls or compactions", () => {
    const text = plain(ui.renderDocked(80, theme, {
      changes: { added: 0, removed: 0, partial: true }, timeMs: 60_000, compactions: 0,
    })).join("\n");
    expect(text).toContain("Session ended");
    expect(text).toContain("1m 0s");
    expect(text).toMatch(/Changes\s+\+0 −0 \(partial\)/);
    expect(text).not.toMatch(/AI credits|Tokens in|Tokens out|Compactions|Docked|unavailable|\?/u);
  });

  it("omits credits when all calls are unpriced but retains token totals", () => {
    const text = plain(ui.renderDocked(80, theme, {
      changes: { added: 0, removed: 0, partial: false }, timeMs: 1000, compactions: 0,
      usage: { credits: null, calls: 1, unpricedCalls: 1, input: 4, cacheRead: 0, cacheWrite: 0, output: 8, reasoning: null },
    })).join("\n");
    expect(text).not.toMatch(/AI credits|unavailable|\?/u);
    expect(text).toMatch(/Tokens in\s+4/);
    expect(text).toMatch(/Tokens out\s+8/);
  });

  it("uses the compact final spin web without starting timers", () => {
    vi.useFakeTimers();
    const web = (rows: string[]) => rows.join("").match(/\x1b\[38;2;\d+;\d+;\d+m[\u2801-\u28ff]/gu);
    const intro = SPIN.draw(theme, 20, SPIN.frames.length - 1);
    const exit = ui.renderDocked(120, theme, { changes: { added: 0, removed: 0, partial: false }, timeMs: 0, compactions: 0 });
    expect(web(intro)?.length).toBeGreaterThan(30);
    expect(web(exit)).toEqual(web(intro));
    expect(web(exit)).toContain(`${purpleSprite}⡵`);
    expect(web(exit)).toContain(`${purpleSprite}⢮`);
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe("Counts-only startup presentation", () => {
  it.each(intros)("shows identity, counts and %s art without producing controls at every width", intro => {
    const painted: string[] = [];
    const observingTheme: IntroTheme = { ...theme, fg: (role, text) => { painted.push(text); return theme.fg(role, text); } };
    const view = new ui.StartupHeader<"counts">(observingTheme, { ...facts, cwd: "~/work/example" }, {
      presentation: "counts", intro, reducedMotion: true, requestRender() {},
    });
    view.showUpdateNotice({ kind: "release", version: "2.0.0" });
    view.showUpdateNotice({ kind: "packages", names: ["example"] });
    for (let width = 0; width <= 160; width++) {
      const rendered = view.render(width), lines = plain(rendered), text = lines.join("\n");
      expect(rendered.every(line => visibleWidth(line) <= width), `${width} columns`).toBe(true);
      expect(text, `${width} columns`).not.toMatch(/\/spider|\/agents|\/ledger|Loaded resources|Alt\+O|pi 2\.0\.0|package update/u);
      if (width >= 58) {
        expect(text).toContain("spider  pi v1.5.2");
        expect(text).toMatch(/Ledger\s+27\s*(active|act).*3\s*pause(?:d)?.*2\s*end/u);
        expect(text).toMatch(/Attention\s+1\s*due/u);
      }
      if ([1, 11, 12, 26, 27, 57, 58, 73, 74, 107, 108, 160].includes(width)) {
        for (let y = 0; y < lines.length; y++) expect(view.handleMouse(click(0, y))).toBeUndefined();
      }
    }
    expect(painted.join("\n")).not.toMatch(/\/spider|\/agents|\/ledger|Loaded resources|Alt\+O|pi 2\.0\.0|package update/u);
    view.dispose();
  });

  it.each(intros)("preserves the visible %s artwork across layout boundaries", intro => {
    const counts = new ui.StartupHeader<"counts">(theme, facts, {
      presentation: "counts", intro, reducedMotion: true, requestRender() {},
    });
    const ordinary = makeHeader({ intro }).view;
    for (const width of [27, 57, 58, 73, 74, 107, 108, 160]) {
      const compact = plain(counts.render(width));
      const full = plain(ordinary.render(width)).slice(0, -3);
      if (width >= 58) {
        const rigLeft = width - (width >= 108 ? 4 : 2) - (width >= 108 ? 40 : width >= 74 ? 30 : 25);
        expect(compact.map(row => row.slice(rigLeft)), `${width} columns`).toEqual(full.map(row => row.slice(rigLeft)));
      } else if (intro === "counterweight") {
        expect(compact.slice(11), `${width} columns`).toEqual(full.slice(14));
      } else {
        expect(compact.some(row => braille.test(row))).toBe(false);
      }
    }
    counts.dispose(); ordinary.dispose();
  });

  it("never consults resource getters or registers update and mouse actions", () => {
    const noResources = Object.defineProperty({ ...facts }, "resources", { get() { throw new Error("resource read"); } });
    const options = Object.defineProperty({ presentation: "counts" as const, reducedMotion: true, requestRender: vi.fn() },
      "readResources", { get() { throw new Error("resource reader lookup"); } });
    const view = new ui.StartupHeader<"counts">(theme, noResources, options);
    view.showUpdateNotice({ kind: "release", version: "2.0.0" });
    view.showUpdateNotice({ kind: "packages", names: ["example"] });
    for (const width of [11, 12, 57, 58, 107, 108, 160]) {
      expect(() => view.render(width)).not.toThrow();
      expect(view.handleMouse(click(1, 1))).toBeUndefined();
    }
    expect(options.requestRender).not.toHaveBeenCalled();
    view.dispose();
    expect(() => view.render(120)).not.toThrow();
  });

  it("refreshes the displayed counts without requiring resource facts", () => {
    const requestRender = vi.fn();
    const initial = { version: facts.version, cwd: "", session: facts.session };
    const view = new ui.StartupHeader<"counts">(theme, initial, { presentation: "counts", reducedMotion: true, requestRender });
    expect(plain(view.render(160)).join("\n")).toMatch(/Ledger\s+27 active/);
    view.update({ ...initial, session: { ...initial.session, runs: { total: 9, active: 2 },
      ledger: { ...initial.session.ledger!, active: 31 } } });
    const updated = plain(view.render(160)).join("\n");
    expect(updated).toMatch(/Ledger\s+31 active/);
    expect(updated).toMatch(/Subagent runs\s+9 · 2 active/);
    expect(updated).not.toContain("Loaded resources");
    expect(requestRender).toHaveBeenCalledOnce();
    view.dispose();
  });

  it.each(intros)("honors reduced motion and disposes %s animation", intro => {
    vi.useFakeTimers();
    const initial = { version: facts.version, cwd: "", session: facts.session };
    const reduced = new ui.StartupHeader<"counts">(theme, initial, {
      presentation: "counts", intro, reducedMotion: true, requestRender() {},
    });
    expect(vi.getTimerCount()).toBe(0);
    const rest = reduced.render(120);
    const requestRender = vi.fn();
    const animated = new ui.StartupHeader<"counts">(theme, initial, {
      presentation: "counts", intro, requestRender,
    });
    const first = animated.render(120);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    vi.runAllTimers();
    expect(requestRender).toHaveBeenCalled();
    expect(animated.render(120)).toEqual(rest);
    expect(first).not.toEqual(rest);
    animated.dispose(); reduced.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps ordinary resource reads, update notices and mouse controls", () => {
    const openResources = vi.fn(), readResources = vi.fn(() => ({ ...facts.resources, skills: 61 }));
    const view = new ui.StartupHeader(theme, facts, { requestRender() {}, openResources, readResources, reducedMotion: true });
    view.showUpdateNotice({ kind: "release", version: "2.0.0" });
    view.showUpdateNotice({ kind: "packages", names: ["example"] });
    const lines = plain(view.render(120)), text = lines.join("\n");
    expect(text).toContain("/spider");
    expect(text).toContain("Skills 61");
    expect(text).toContain("pi 2.0.0");
    expect(text).toContain("1 package update");
    expect(readResources).toHaveBeenCalled();
    expect(view.handleMouse(click(1, lines.findIndex(line => line.includes("Loaded resources"))))).toEqual({ handled: true });
    expect(openResources).toHaveBeenCalledOnce();
    view.dispose();
  });
});
