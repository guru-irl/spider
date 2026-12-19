import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ThemeAdapter } from "../agents/types.js";
import { ledgerScreen, type LedgerPage } from "../screens/ledger.js";

const theme: ThemeAdapter = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s, glyph: "*" };
const counts = { active: 27, paused: 3, ended: 8, due: 1 };
const context = { owner: "River", counts, staleReport: true };
const first = { id: "alpha", goal: "Publish guide", state: "Next", next: "Check links", latest: "Draft ready" } as const;
const second = { id: "beta", goal: "Ship fix", state: "Blocked", next: "Ask editor", latest: "Review requested", skippedReview: true } as const;
const active = { ...context, kind: "active", rows: [first, second], nextCursor: "opaque-next" } as const;
const text = (page: LedgerPage, id?: string) => ledgerScreen(page, id).render(96, 32, theme).lines.join("\n");

describe("Ledger", () => {
  it("preserves selection after an update and uses totals from the new page", () => {
    const view = ledgerScreen(active);
    expect(view.selectedId).toBe("alpha");
    expect(view.key("\x1b[B")).toEqual({ type: "focus", id: "beta" });
    const previous = ledgerScreen(active, "beta");
    expect(previous.key("\x1b[A")).toEqual({ type: "focus", id: "alpha" });
    const updated = ledgerScreen({ ...active, rows: [second, first], counts: { ...counts, active: 28 } }, previous.selectedId);
    expect(updated.selectedId).toBe(previous.selectedId);
    expect(updated.key("\r")).toEqual({ type: "open", kind: "details", id: "beta" });
    expect(updated.render(96, 32, theme).lines.join("\n")).toContain("Active 28");
    expect(ledgerScreen({ ...active, rows: [first] }, "beta").selectedId).toBe("alpha");
    expect(ledgerScreen({ ...active, rows: [] }).key("\r")).toBeUndefined();
  });

  it("shows the promise, next step, latest change and human attention counts without cursor data", () => {
    const output = text(active, "beta");
    for (const label of ["Owner: River", "Active 27", "Paused 3", "Ended 8", "1 due", "Report stale",
      "Ship fix", "Blocked", "Ask editor", "Review requested", "Duplicate review skipped"]) expect(output).toContain(label);
    expect(output).not.toContain("opaque-next");
    expect(ledgerScreen(active).key("\x1b[C")).toEqual({ type: "page", cursor: "opaque-next" });
    expect(ledgerScreen(active).key("\x1b[D")).toBeUndefined();
  });

  it("browses paused and ended work separately without resuming due work", () => {
    expect(ledgerScreen(active).key("p")).toEqual({ type: "open", kind: "paused" });
    const paused = { ...context, kind: "paused", rows: [{ id: "hold", goal: "Release", state: "Paused",
      reason: "Freeze", resume: "Window opens", due: true, latest: "Window scheduled" }] } as const;
    for (const label of ["Freeze", "Window opens", "Resume due"]) expect(text(paused)).toContain(label);
    expect(ledgerScreen(paused).key("e")).toEqual({ type: "open", kind: "ended" });
    const ended = { ...context, kind: "ended", rows: [{ id: "past", goal: "Release", state: "Delivered",
      latest: "Verified", outcome: "Published" }] } as const;
    expect(text(ended)).toContain("Published");
    expect(ledgerScreen(ended).key("a")).toEqual({ type: "open", kind: "active" });
  });

  it("requests steps, evidence and linked history only on demand", () => {
    const page = { ...context, kind: "details", work: second, completion: "All checks pass", workers: ["Sky"],
      blockers: ["Waiting for signoff"], links: ["PR 42"] } as const;
    for (const label of ["All checks pass", "Sky", "Waiting for signoff", "PR 42"]) expect(text(page)).toContain(label);
    const details = ledgerScreen(page);
    expect(details.key("s")).toEqual({ type: "open", kind: "steps", id: "beta" });
    expect(details.key("v")).toEqual({ type: "open", kind: "evidence", id: "beta" });
    expect(details.key("h")).toEqual({ type: "open", kind: "history", id: "beta" });
    const history = { ...context, kind: "history", workId: "beta", goal: second.goal,
      rows: [{ id: "event", label: "Replaced by guide", reference: "PR 43", targetId: "alpha" }] } as const;
    expect(text(history)).toContain("PR 43");
    expect(ledgerScreen(history).key("\r")).toEqual({ type: "open", kind: "details", id: "alpha" });
  });

  it("keeps filter and history shortcuts discoverable in a narrow pane", () => {
    const clean = { ...context, staleReport: false };
    const page = { ...clean, kind: "details", work: first, completion: "Links work", workers: [], blockers: [], links: [] } as const;
    const view = ledgerScreen(page);
    const output = view.render(24, 18, theme).lines.join("\n");
    expect(output).toContain("e 8");
    expect(output).toContain("h history");
    expect(output).not.toMatch(/Review|stale/);
    expect(view.key("r")).toBeUndefined();
    for (const kind of ["evidence", "steps"] as const) {
      const section = { ...clean, kind, goal: first.goal, workId: first.id, rows: [{ id: "one", label: "Check links" }] };
      expect(text(section)).toContain("Check links");
      expect(ledgerScreen(section).key("\r")).toBeUndefined();
    }
  });

  it("keeps focus on screen, fits narrow cells and allows reading beyond the viewport", () => {
    const page = { ...active, rows: [first, { ...second, goal: "安全\n\x1b[31m修正", next: "Check ".repeat(30) }] };
    const view = ledgerScreen(page, "beta");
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
    expect(view.render(24, 10, theme, frame.maxOffset).lines.join("\n")).toContain("skipped");
  });
});
