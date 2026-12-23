import { readFileSync } from "node:fs";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ThemeAdapter } from "../agents/types.js";
import { ledgerScreen, type LedgerPage } from "../screens/ledger.js";

const theme: ThemeAdapter = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s, glyph: "*" };
const now = Date.parse("2026-12-22T20:00:00Z");
const base = { owner: "Do not show owner", counts: { active: 2, paused: 1, ended: 3, due: 2 }, staleReport: true, now, incomplete: false, hiddenBefore: 0, hiddenAfter: 0 };
const first = { id: "internal-first", displayNumber: 42, goal: "Finish the rollout without breaking the release",
  state: "Ongoing", next: "Check the review", latest: "Review is ready", changedAt: now - 12 * 60_000,
  progress: { done: 1, total: 3 } } as const;
const second = { id: "internal-second", displayNumber: 43, goal: "Wait for the final approval",
  state: "Blocked", next: "Ask the editor", latest: "Approval requested", changedAt: now - 5 * 3_600_000,
  progress: { done: 0, total: 2 } } as const;
const firstDetail = { work: first, completion: "The release is verified", workers: ["River"], blockers: [],
  linkCount: 3, steps: [{ text: "Review the changes", done: true }, { text: "Ship the release", done: false }] };
const secondDetail = { work: second, completion: "Approval is received", workers: [], blockers: ["Editor is unavailable", "Editor"],
  linkCount: 0, steps: [{ text: "Ask editor", done: false }] };
const page = { ...base, kind: "active", rows: [first, second], selected: firstDetail } as const satisfies LedgerPage;
const display = (p: LedgerPage, width = 78, height = 44, offset = 0) => ledgerScreen(p).render(width, height, theme, offset);
const text = (lines: string[]) => stripTerminalSequences(lines.join("\n"));

describe("Ledger list and details", () => {
  it("puts one row per item above the selected detail and renders only attention in the header", () => {
    const { lines } = display(page);
    expect(lines[0]).toBe("");
    expect(lines[1]).toContain("Ledger");
    const wideHeader = display(page, 130).lines[1];
    for (const word of ["Active 2", "Paused 1", "Ended 3", "2 due to resume", "report is out of date"]) expect(wideHeader).toContain(word);
    expect(text(lines)).not.toContain("Do not show owner");
    const rule = lines.findIndex(line => line.includes("───"));
    expect(rule).toBeGreaterThan(0);
    const top = text(lines.slice(0, rule));
    expect(top).toContain("L42");
    expect(top).toContain("L43");
    expect(top).toContain("●○○");
    expect(top).toContain("12m");
    expect(top).not.toContain("Check the review");
    const detail = text(lines.slice(rule + 1));
    for (const word of ["Finish the rollout without breaking the release", "changed 12 minutes ago", "3 links", "Next", "Check the review", "Latest", "Review is ready", "Done when", "The release is verified", "Steps", "1 of 3", "Review the changes", "Ship the release", "Working on it", "River"]) expect(detail).toContain(word);
    expect(text(lines)).not.toMatch(/internal-first|internal-second|2026-12-22/);
    expect(text(lines)).toContain("Enter full view");
  });

  it("shows a readable stale report warning without sacrificing narrow tab names", () => {
    const view = { ...page, counts: { active: 5, paused: 9, ended: 178, due: 2 }, staleReport: true };
    for (const width of [40, 58, 78, 130]) {
      const output = text(display(view, width, 24).lines);
      expect(output).toMatch(/old report|report is out of date/);
      expect(output).not.toMatch(/report(?: is)?…/);
    }
    expect(text(display(view, 40, 24).lines)).toMatch(/Active 5\s+Paused 9\s+Ended 178/);
  });

  it("keeps full tab names at forty columns by dropping the Ledger title", () => {
    const view = { ...page, counts: { active: 5, paused: 9, ended: 178, due: 0 }, staleReport: false };
    const header = stripTerminalSequences(display(view, 40, 24).lines[1]);
    expect(header).toMatch(/Active 5\s+Paused 9\s+Ended 178/);
    expect(header).not.toContain("Ledger");
    expect(visibleWidth(header)).toBeLessThanOrEqual(40);
    expect(stripTerminalSequences(display(view, 78, 24).lines[1])).toContain("Ledger");
  });

  it("aligns list metadata and detail fields within the mock's two-cell gutters", () => {
    const lines = display({ ...page, counts: { ...base.counts, due: 0 }, selected: { ...firstDetail, workers: [] } }, 78).lines;
    const list = lines.filter(line => line.includes("L42") || line.includes("L43"));
    expect(list).toHaveLength(2);
    expect(list[0].indexOf("●○○")).toBe(63);
    expect(list[1].indexOf("○○")).toBe(63);
    expect(list[0].endsWith("12m  ")).toBe(true);
    expect(list[1].endsWith("5h  ")).toBe(true);
    const rule = lines.find(line => line.includes("───"))!;
    expect(rule).toBe(`  ${"─".repeat(74)}`);
    expect(lines.find(line => line.includes("Check the review"))!.indexOf("Check the review")).toBe(13);
    expect(lines[1].endsWith("report is out of date  ")).toBe(true);
  });

  it("reserves the mock's gap between long titles and progress", () => {
    const long = { ...first, goal: "A".repeat(80) };
    const longPage = { ...page, rows: [long, second] as const, selected: { ...firstDetail, work: long } };
    const row = display(longPage, 78).lines.find(line => line.includes("L42"))!;
    expect(row).toContain(`${"A".repeat(50)}…  `);
  });

  it("paints the selected Ledger row through the last cell using the shipped theme", () => {
    const shipped = JSON.parse(readFileSync(new URL("../../../herdr/assets/themes/dracula-plus-glass.json", import.meta.url), "utf8"));
    const colors = Object.fromEntries(Object.entries(shipped.colors).map(([key, value]) => [key, shipped.vars[value as string] ?? value]));
    const real = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
    const themed: ThemeAdapter = { fg: (token, value) => real.fg(token as never, value), bg: (token, value) => real.bg(token as never, value), bold: value => real.bold(value), glyph: "*" };
    for (const width of [40, 58, 78, 130]) {
      const line = ledgerScreen(page).render(width, 44, themed).lines.find(row => stripTerminalSequences(row).startsWith("▌"))!;
      expect(visibleWidth(line)).toBe(width);
      let background = false, lastCellHasBackground = false;
      for (const part of line.matchAll(/\x1b\[([\d;]*)m|([^\x1b]+)/g)) {
        if (part[1] !== undefined) {
          const codes = part[1].split(";").map(Number);
          if (codes[0] === 48) background = true;
          if ((codes.includes(0) && codes[0] !== 48) || codes.includes(49)) background = false;
        } else if (part[2]) lastCellHasBackground = background;
      }
      expect(lastCellHasBackground).toBe(true);
    }
  });

  it("keeps the rule in place as selection changes and shows blocked fields", () => {
    const firstLines = display(page).lines;
    const changed = { ...page, selected: secondDetail };
    const secondLines = display(changed).lines;
    expect(firstLines.findIndex(line => line.includes("───"))).toBe(secondLines.findIndex(line => line.includes("───")));
    for (const word of ["Waiting on", "Editor", "Why", "Editor is unavailable"]) expect(text(secondLines)).toContain(word);
    const view = ledgerScreen(changed);
    expect(view.key("v")).toEqual({ type: "open", kind: "evidence", id: second.id });
    expect(view.key("h")).toEqual({ type: "open", kind: "history", id: second.id });
    expect(view.key("s")).toBeUndefined();
  });

  it("shows only the list below 18 rows and opens the same detail with Enter", () => {
    const result = display(page, 58, 12);
    expect(text(result.lines)).toContain("L42");
    expect(text(result.lines)).not.toContain("Check the review");
    expect(ledgerScreen(page).key("\r")).toEqual({ type: "open", kind: "details", id: first.id });
    const full = { ...base, kind: "details", ...firstDetail } as const;
    expect(text(display(full, 58, 12).lines)).toContain("Check the review");
  });

  it("scrolls long detail while retaining the list and resets selection through a fresh page", () => {
    const long = { ...firstDetail, completion: `A ${"word ".repeat(220)}END` };
    const longPage = { ...page, selected: long };
    const frame = display(longPage, 58, 24);
    expect(frame.maxOffset).toBeGreaterThan(0);
    expect(text(display(longPage, 58, 24, frame.maxOffset).lines)).toContain("END");
    expect(ledgerScreen(longPage).key("\x1b[6~")).toEqual({ type: "scroll", delta: 1 });
    expect(ledgerScreen(longPage).key("\x1b[B")).toEqual({ type: "focus", id: second.id });
  });

  it("shows the number of clipped items above and below while keeping details fixed", () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ ...first, id: `row-${i}`, displayNumber: i + 1, goal: `Task ${i + 1}` }));
    const rows = items as [typeof items[number], ...typeof items[number][]];
    const selected = rows[15]!;
    const middle = { ...page, rows, selected: { ...firstDetail, work: selected } };
    const result = display(middle, 78, 24);
    const top = text(result.lines.slice(0, result.lines.findIndex(line => line.includes("───"))));
    expect(top).toContain("↑ 12 more");
    expect(top).toContain("↓ 12 more");
    expect(top).toContain("Task 16");
    expect(top).not.toContain("Task 1\n");
    const moved = display({ ...middle, selected: { ...firstDetail, work: rows[25]! } }, 78, 24);
    expect(moved.lines.findIndex(line => line.includes("───"))).toBe(result.lines.findIndex(line => line.includes("───")));
    expect(text(moved.lines)).toContain("↑ 22 more");
    expect(text(moved.lines)).toContain("↓ 2 more");
  });

  it("leaves out the link count when it does not fit, rather than cutting it", () => {
    const meta = (width: number) => stripTerminalSequences(display(page, width).lines.find(line => line.includes("changed"))!).trimEnd();
    expect(meta(78)).toBe("  Ongoing  ·  changed 12 minutes ago  ·  3 links");
    expect(meta(40)).toBe("  Ongoing  ·  changed 12 minutes ago");
  });

  it("drops age before replacing seven progress dots with 3/7 in a narrow pane", () => {
    const work = { ...first, progress: { done: 3, total: 7 } };
    const compact = { ...page, rows: [work, second] as const, selected: { ...firstDetail, work } };
    const wide = display(compact, 78).lines.find(line => line.includes("L42"))!;
    expect(wide).toContain("●●●○○○○");
    expect(wide).toContain("12m");
    const narrow = display(compact, 40).lines.find(line => line.includes("L42"))!;
    expect(narrow).toContain("3/7");
    expect(narrow).not.toContain("12m");
    expect(narrow).not.toContain("●●●○○○○");
  });

  it.each([
    [1_000, "just now"], [59_999, "just now"], [60_000, "1 minute ago"],
    [3_599_999, "59 minutes ago"], [3_600_000, "1 hour ago"],
    [86_399_999, "23 hours ago"], [86_400_000, "1 day ago"], [-1_000, "just now"],
  ])("renders the age at %s milliseconds from the supplied clock", (elapsed, expected) => {
    const work = { ...first, changedAt: now - elapsed };
    const output = text(display({ ...page, rows: [work, second], selected: { ...firstDetail, work } }).lines);
    expect(output).toContain(`changed ${expected}`);
  });

  it.each(["2026-03-10T00:30:00Z", "2026-03-10T02:30:00+02:00"])("renders %s in the reader's time zone", resume => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const work = { ...first, state: "Paused", reason: "Freeze", resume, due: true } as const;
    const paused = { ...base, kind: "paused", rows: [work], selected: { ...firstDetail, work } } as const;
    const output = text(display(paused).lines);
    expect(output).toContain("Mar 9, 2026, 5:30 PM");
    expect(output).not.toContain("UTC");
  });

  it("renders a date-only resume condition without changing its calendar day", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const work = { ...first, state: "Paused", reason: "Freeze", resume: "2026-03-10", due: true } as const;
    const paused = { ...base, kind: "paused", rows: [work], selected: { ...firstDetail, work } } as const;
    const output = text(display(paused).lines);
    expect(output).toContain("Mar 10, 2026");
    expect(output).not.toContain("2026-03-10");
  });

  it("shows working page and row actions on lists, history, and links", () => {
    const listed = { ...page, hiddenAfter: 20, hasNext: true };
    const history: LedgerPage = { ...base, kind: "history", workId: "work", goal: "Goal", hasNext: true,
      rows: [{ id: "event", label: "Event", targetId: "target" }] };
    const links: LedgerPage = { ...base, kind: "evidence", workId: "work", goal: "Goal", hasPrevious: true,
      rows: [{ id: "link", label: "Link", reference: "https://example.org" }] };
    for (const width of [40, 58, 78, 130]) {
      const footer = (p: LedgerPage) => text(display(p, width, 24).lines.slice(-2));
      expect(footer(listed)).toContain("→ page");
      expect(footer(listed)).toContain("Esc close");
      for (const hint of ["↑↓ move", "→ page", "Enter", "Esc back"]) expect(footer(history)).toContain(hint);
      for (const hint of ["↑↓ move", "← page", "Esc back"]) expect(footer(links)).toContain(hint);
      expect(footer(history)).not.toMatch(/v links|h history|← page/);
      expect(footer(links)).not.toMatch(/v links|h history|Enter|→ page/);
    }
  });

  it("shows PgDn more only while scrollable Ledger content is below", () => {
    const long = { ...firstDetail, completion: `Start ${"word ".repeat(220)}END` };
    const listed: LedgerPage = { ...page, selected: long };
    const detail: LedgerPage = { ...base, kind: "details", ...long };
    for (const view of [listed, detail]) for (const width of [40, 58, 78]) {
      const start = display(view, width, 24);
      expect(start.maxOffset).toBeGreaterThan(0);
      expect(text(start.lines.slice(-2))).toContain("PgDn more");
      const end = display(view, width, 24, start.maxOffset);
      expect(text(end.lines.slice(-2))).not.toContain("PgDn");
      expect(text(end.lines)).toContain("END");
    }
    expect(text(display(listed, 58, 12).lines.slice(-2))).not.toContain("PgDn");
    expect(text(display(page, 130, 44).lines.slice(-2))).not.toContain("PgDn");
  });

  it.each(["history", "evidence"] as const)("keeps %s entries visible under a long goal", kind => {
    const view: LedgerPage = { ...base, kind, workId: "work", goal: `Very long goal ${"many words ".repeat(18)}end`,
      rows: [{ id: "entry", label: "Visible entry" }] };
    for (const width of [40, 58, 78, 130]) {
      const output = text(display(view, width, 12).lines);
      expect(output).toContain("Visible entry");
      expect(output).toContain("…");
      expect(display(view, width, 12).lines.every(line => visibleWidth(line) <= width)).toBe(true);
    }
  });

  it("strips direction and zero-width controls from every Ledger view", () => {
    const unsafe = "Safe\u202edirection\u202c and zero\u200bwidth";
    const work = { ...first, goal: unsafe, next: unsafe, latest: unsafe };
    const list: LedgerPage = { ...page, rows: [work, second], selected: { ...firstDetail, work, completion: unsafe } };
    const detail: LedgerPage = { ...base, kind: "details", ...firstDetail, work, completion: unsafe };
    const history: LedgerPage = { ...base, kind: "history", workId: "work", goal: unsafe, rows: [{ id: "h", label: unsafe }] };
    const links: LedgerPage = { ...base, kind: "evidence", workId: "work", goal: unsafe, rows: [{ id: "v", label: unsafe }] };
    for (const view of [list, detail, history, links]) for (const width of [40, 58, 78, 130]) {
      const output = text(display(view, width, 24).lines);
      expect(output).toContain("Safe");
      expect(output).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b]/u);
    }
  });

  it("bounds every line at common pane sizes and strips stored controls", () => {
    const unsafe = { ...first, goal: "Safe\n\x1b[31mred\x07 text", next: "Clean\x1b]0;title\x07 more" };
    const unsafePage = { ...page, rows: [unsafe, second] as const, selected: { ...firstDetail, work: unsafe } };
    for (const width of [40, 58, 78, 130]) for (const height of [12, 24, 44]) {
      const { lines } = display(unsafePage, width, height);
      expect(lines).toHaveLength(height);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripTerminalSequences(line)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
        expect(line).not.toContain("\x1b[31m");
      }
    }
  });
});
