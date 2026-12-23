import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import * as publicUi from "@spider/ui";
import type { ThemeAdapter } from "../agents/types.js";
import { ledgerScreen, type LedgerDetail, type LedgerPage } from "../screens/ledger.js";

const theme: ThemeAdapter = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s, glyph: "*" };
const now = Date.parse("2026-12-22T20:00:00Z");
const counts = { active: 27, paused: 3, ended: 8, due: 1 };
const context = { owner: "River", counts, staleReport: true, now, incomplete: false, hiddenBefore: 0, hiddenAfter: 0 };
const first = { id: "alpha", displayNumber: 1, goal: "Publish guide", state: "Next", next: "Check links", latest: "Draft ready", changedAt: now, progress: { done: 0, total: 0 } } as const;
const second = { id: "beta", displayNumber: 2, goal: "Ship fix", state: "Blocked", next: "Ask editor", latest: "Review requested", changedAt: now, progress: { done: 0, total: 0 } } as const;
const firstDetail: LedgerDetail = { work: first, completion: "Links work", workers: [], blockers: [], linkCount: 0, steps: [] };
const secondDetail: LedgerDetail = { work: second, completion: "All checks pass", workers: ["Sky"], blockers: ["No approval", "Editor"], linkCount: 1, steps: [] };
const active = { ...context, kind: "active", rows: [first, second], selected: firstDetail, hasNext: true } as const;
const text = (page: LedgerPage) => ledgerScreen(page).render(96, 32, theme).lines.join("\n");

describe("Ledger", () => {
  it("exposes word-safe cutting through the packaged UI entry point", () => {
    const ui = publicUi as unknown as { cutWords?: (text: string, width: number) => string };
    expect(typeof ui.cutWords).toBe("function");
    expect(ui.cutWords!("keep whole words", 11)).toBe("keep whole…");
  });

  it("always shows how to close a very narrow pane", () => {
    const work = { ...first, next: "Check every link on the page. ".repeat(30) };
    const output = ledgerScreen({ ...active, hasPrevious: true, rows: [work, second], selected: { ...firstDetail, work } }).render(24, 32, theme).lines;
    expect(output.length).toBeLessThanOrEqual(32);
    for (const hint of ["PgDn more", "Esc close"]) expect(output.join("\n").replace(/ +/g, " ")).toContain(hint);
  });

  it("keeps a row and the way out in a tiny pane", () => {
    const output = ledgerScreen({ ...active, hasPrevious: true }).render(20, 7, theme).lines;
    expect(output.length).toBeLessThanOrEqual(7);
    expect(output.join("\n")).toContain("Esc close");
    expect(output.join("\n")).toContain("Publish");
  });

  it("retains the selected detail after a fresh page and uses its new counts", () => {
    const view = ledgerScreen(active);
    expect(view.selectedId).toBe("alpha");
    expect(view.key("\x1b[B")).toEqual({ type: "focus", id: "beta" });
    const updated = ledgerScreen({ ...active, rows: [second, first], selected: secondDetail, counts: { ...counts, active: 28 } });
    expect(updated.selectedId).toBe("beta");
    expect(updated.key("\x1b[A")).toBeUndefined();
    expect(updated.key("\r")).toEqual({ type: "open", kind: "details", id: "beta" });
    expect(updated.render(96, 32, theme).lines.join("\n")).toContain("Active 28");
    const empty = { ...context, kind: "active", rows: [] } as const;
    expect(ledgerScreen(empty).key("\r")).toBeUndefined();
  });

  it("shows the selected promise and attention without owner or cursor data", () => {
    const output = text({ ...active, selected: secondDetail });
    for (const label of ["Active 27", "Paused 3", "Ended 8", "1 due", "report is out of date",
      "Ship fix", "Blocked", "Ask editor", "Review requested"]) expect(output).toContain(label);
    expect(output).not.toContain("River");
    expect(output).not.toMatch(/cursor/i);
    expect(ledgerScreen(active).key("\x1b[C")).toEqual({ type: "page", direction: "next" });
    expect(ledgerScreen(active).key("\x1b[D")).toBeUndefined();
    expect(ledgerScreen({ ...active, hasPrevious: true }).key("\x1b[D")).toEqual({ type: "page", direction: "previous" });
  });

  it("browses paused and ended work separately without resuming due work", () => {
    expect(ledgerScreen(active).key("p")).toEqual({ type: "open", kind: "paused" });
    const work = { ...first, id: "hold", goal: "Release", state: "Paused", reason: "Freeze", resume: "Window opens", due: true } as const;
    const paused = { ...context, kind: "paused", rows: [work], selected: { ...firstDetail, work } } as const;
    for (const label of ["Freeze", "Window opens", "Resumes when"]) expect(text(paused)).toContain(label);
    expect(ledgerScreen(paused).key("e")).toEqual({ type: "open", kind: "ended" });
    const done = { ...first, id: "past", goal: "Release", state: "Delivered", outcome: "Published" } as const;
    const ended = { ...context, kind: "ended", rows: [done], selected: { ...firstDetail, work: done } } as const;
    expect(text(ended)).toContain("Published");
    expect(ledgerScreen(ended).key("a")).toEqual({ type: "open", kind: "active" });
  });

  it("opens evidence and linked history from details without a separate steps screen", () => {
    const page = { ...context, kind: "details", ...secondDetail } as const;
    for (const label of ["All checks pass", "Sky", "Editor", "1 link"]) expect(text(page)).toContain(label);
    const details = ledgerScreen(page);
    expect(details.key("s")).toBeUndefined();
    expect(details.key("v")).toEqual({ type: "open", kind: "evidence", id: "beta" });
    expect(details.key("h")).toEqual({ type: "open", kind: "history", id: "beta" });
    const history = { ...context, kind: "history", workId: "beta", goal: second.goal,
      rows: [{ id: "event", label: "Replaced by guide", reference: "PR 43", targetId: "alpha" }] } as const;
    expect(text(history)).toContain("History");
    expect(text(history)).toContain("Ship fix");
    expect(text(history)).toContain("PR 43");
    expect(ledgerScreen(history).key("\r")).toEqual({ type: "open", kind: "details", id: "alpha" });
    const links = { ...context, kind: "evidence", workId: "beta", goal: second.goal,
      rows: [{ id: "ref", label: "Check" }] } as const;
    expect(text(links)).toContain("Links");
    expect(text(links)).toContain("Ship fix");
  });

  it("keeps compact tabs and history available in a narrow pane", () => {
    const page = { ...context, staleReport: false, kind: "details", ...firstDetail } as const;
    const view = ledgerScreen(page);
    const output = view.render(40, 18, theme).lines.join("\n");
    expect(output).toContain("h history");
    expect(output).not.toMatch(/Review|out of date/);
    expect(view.key("r")).toBeUndefined();
    const evidence = { ...context, kind: "evidence", goal: first.goal, workId: first.id, rows: [{ id: "one", label: "Check links" }] } as const;
    expect(text(evidence)).toContain("Check links");
    expect(ledgerScreen(evidence).key("\r")).toBeUndefined();
  });

  it.each(["history", "evidence"] as const)("keeps every selected %s entry visible while moving", kind => {
    const rows = Array.from({ length: 28 }, (_, i) => ({ id: `row-${i}`,
      label: `Entry ${i.toString().padStart(2, "0")} with a long label that wraps in a narrow pane`,
      reference: `Reference ${i} with more detail` }));
    const page = { ...context, kind, workId: first.id, goal: first.goal, rows } as const;
    for (const height of [12, 24, 44]) for (const width of [40, 58, 78, 130]) {
      let id = rows[0].id;
      for (let i = 0; i < rows.length; i++) {
        const view = ledgerScreen(page, id);
        const lines = view.render(width, height, theme).lines;
        expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
        expect(lines.join("\n")).toContain(`Entry ${i.toString().padStart(2, "0")}`);
        if (i < rows.length - 1) {
          const action = view.key("\x1b[B");
          expect(action).toEqual({ type: "focus", id: rows[i + 1].id });
          id = rows[i + 1].id;
        }
      }
      const firstView = ledgerScreen(page, rows[0].id);
      const frame = firstView.render(width, height, theme);
      expect(frame.maxOffset).toBeGreaterThan(0);
      expect(firstView.render(width, height, theme, frame.maxOffset).lines.join("\n")).toContain("Entry 27");
    }
  });

  it("fits narrow cells and allows scrolling a full detail view", () => {
    const work = { ...second, goal: "安全\n\x1b[31m修正", next: "Check ".repeat(30) };
    const page = { ...context, kind: "details", ...secondDetail, work } as const;
    const view = ledgerScreen(page);
    for (const width of [1, 8, 24, 41]) {
      const { lines } = view.render(width, 10, theme);
      expect(lines).toHaveLength(10);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripTerminalSequences(line)).not.toMatch(/[\r\n]/);
        expect(line).not.toContain("\x1b[31m");
      }
    }
    const frame = view.render(24, 10, theme);
    expect(frame.lines.join("\n")).toContain("安全");
    expect(view.key("\x1b[6~")).toEqual({ type: "scroll", delta: 1 });
    expect(view.render(24, 10, theme, frame.maxOffset).lines.join("\n")).toContain("All checks pass");
  });
});
