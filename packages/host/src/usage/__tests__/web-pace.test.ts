import { describe, expect, it } from "vitest";
import { renderPace, disposePace } from "../web/pace.js";
import { overviewFixture } from "./fixtures/redesign-contract.js";
import { PlainDocument, descendants, elements } from "./fixtures/plain-dom.js";
import type { Pace } from "../dashboard-v4-contract.js";
const now = Date.UTC(2030, 3, 15);
function setup(change: Partial<Pace> = {}) {
  const doc = new PlainDocument(); const root = renderPace(doc.asDocument(), { ...overviewFixture().pace, ...change }, now);
  doc.body.append(root as never);
  const nodes = descendants(root as never), trigger = elements(root, "button")[0]!;
  const popover = nodes.find(n => n.className === "pace-popover")!;
  return { doc, root, nodes, trigger, popover, byClass: (name: string) => nodes.find(n => n.className === name)! };
}
describe("month pace", () => {
  it("renders a standalone used fill, projected hatch and ring without ticks", () => {
    const s = setup();
    expect(s.root.tagName).toBe("DIV"); expect(elements(s.root, "h2")).toHaveLength(0);
    expect(s.byClass("pace-fill").getAttribute("width")).toBe("400");
    expect(s.byClass("pace-projection").getAttribute("x")).toBe("400");
    expect(Number(s.byClass("pace-projection").getAttribute("width"))).toBeCloseTo(300, 10);
    expect(s.byClass("pace-here").getAttribute("cx")).toBe("400");
    expect(s.nodes.filter(n => /tick|limit/.test(n.className))).toHaveLength(0);
    expect(s.byClass("pace-month-label").textContent).toBe("APR"); disposePace(s.root);
  });
  it("clamps overflow instead of rescaling the bar", () => {
    const s = setup({ used: 120, projected: 250, overBudget: true, overAtPace: 150 });
    expect(s.byClass("pace-fill").getAttribute("width")).toBe("1000");
    expect(s.byClass("pace-here").getAttribute("cx")).toBe("989");
    expect(s.byClass("pace-projection").getAttribute("width")).toBe("0");
    expect(s.byClass("pace-used").textContent).toBe("120 · 20 over");
    expect(s.root.getAttribute("data-danger")).toBe("true"); expect(s.popover.textContent).toContain("150 over at this pace"); disposePace(s.root);
  });
  it("keeps the ring inside the start of a scaled bar", () => {
    const s = setup({ used: 0 }); expect(s.byClass("pace-here").getAttribute("cx")).toBe("11"); disposePace(s.root);
  });
  it("groups exact pace details without compacting the in-bar figure", () => {
    const s = setup({ used: 118400, budget: 500000, scale: 500000, evenPace: 250000, projected: 1500000, allowance: 2000000, remaining: 381600, overAtPace: 1000000 });
    expect(s.byClass("pace-used").textContent).toBe("118.4k");
    const rows = elements(s.popover, "tbody")[0]!.children;
    expect(rows.map(row => row.children[1]!.children[1]!.textContent)).toEqual(["118,400", "500,000", "250,000", "1,500,000", "2,000,000", "381,600", "16"]);
    expect(s.popover.textContent).toContain("1,000,000 over at this pace"); disposePace(s.root);
  });
  it("focus and hover open details; Escape closes without moving focus", () => {
    const s = setup(); s.trigger.focus(); s.trigger.dispatchEvent(new Event("focus"));
    expect(s.popover.hidden).toBe(false); expect(s.trigger.getAttribute("aria-expanded")).toBe("true");
    expect(s.popover.textContent).toContain("APR 2030");
    for (const label of ["Used", "Budget", "Even pace", "Projected month end", "Allowance", "Remaining", "Days left"]) expect(s.popover.textContent).toContain(label);
    s.trigger.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    expect(s.popover.hidden).toBe(true); expect(s.doc.activeElement).toBe(s.trigger);
    s.trigger.dispatchEvent(new Event("pointerenter")); expect(s.popover.hidden).toBe(false); disposePace(s.root);
  });
  it("omits budget and even pace when unset and discloses account-wide use", () => {
    const s = setup({ budget: null, evenPace: null, scale: 120 });
    expect(elements(s.popover, "table")[0]!.textContent).not.toContain("Budget"); expect(s.popover.textContent).not.toContain("Even pace");
    expect(s.popover.textContent).toContain("/spider config set usage.monthlyBudget <credits> --global");
    expect(s.popover.textContent).toContain("including use outside pi"); disposePace(s.root);
  });
  it("without a denominator shows used, projection and days without proportional fill", () => {
    const s = setup({ scale: null, budget: null, allowance: null, used: 80, counterAvailable: false, usedSource: "pi" });
    expect(s.byClass("pace-fill").getAttribute("width")).toBe("0"); expect(s.byClass("pace-used").textContent).toBe("80");
    expect(s.nodes.filter(n => ["pace-here", "pace-projection"].includes(n.className))).toHaveLength(0);
    expect(s.popover.textContent).toContain("Counter unavailable"); expect(s.popover.textContent).not.toContain("Remaining"); disposePace(s.root);
  });
  it("labels mid-month reset by the day before its UTC end", () => {
    const s = setup({ period: { start: Date.UTC(2026, 9, 15), end: Date.UTC(2026, 10, 15) } });
    expect(s.byClass("pace-month-label").textContent).toBe("to 14 NOV"); disposePace(s.root);
  });
  it("dates a balance and marks an old balance on the bar and in its details", () => {
    const at = Date.UTC(2030, 3, 14, 12);
    const s = setup({ counterRead: { at, old: true }, allowanceRead: { at, old: true } });
    expect(s.byClass("pace-used").textContent).toContain("old");
    expect(s.trigger.getAttribute("aria-label")).toContain("old");
    expect(s.popover.textContent).toContain("Balance read");
    expect(s.popover.textContent).toContain("14 APR 12:00 (old)");
    expect(s.popover.textContent).not.toContain("Allowance read");
    disposePace(s.root);
  });
  it("separately dates an allowance from an older reading", () => {
    const s = setup({ counterRead: { at: Date.UTC(2030, 3, 15), old: false },
      allowanceRead: { at: Date.UTC(2030, 3, 14, 12), old: true } });
    expect(s.byClass("pace-used").textContent).not.toContain("old");
    expect(s.popover.textContent).toContain("Balance read");
    expect(s.popover.textContent).toContain("Allowance read");
    expect(s.popover.textContent).toContain("14 APR 12:00 (old)");
    disposePace(s.root);
  });
  it("formats the balance time in the selected time zone", () => {
    const doc = new PlainDocument();
    const pace = { ...overviewFixture().pace, counterRead: { at: Date.UTC(2030, 3, 14, 12), old: false } };
    const root = renderPace(doc.asDocument(), pace, now, false, true, false, "America/Los_Angeles");
    expect(root.textContent).toContain("14 APR 05:00");
    expect(root.textContent).not.toContain("14 APR 12:00");
    disposePace(root);
  });
  it("keeps unavailable used honest rather than showing zero", () => {
    const s = setup({ used: null, projected: null, scale: null, counterAvailable: false });
    expect(s.byClass("pace-used").textContent).toBe("unavailable"); expect(s.popover.textContent).toContain("unavailable"); disposePace(s.root);
  });
});

it("rounds fractional popover figures to grouped credits, one decimal below ten", () => {
  const s = setup({ used: 1234.5678, evenPace: 46.666666666666664, projected: 2345.678, budget: 5000, remaining: 9.876, allowance: null, daysLeft: 8.123 });
  const rows = elements(s.popover, "tbody")[0]!.children;
  expect(rows.map(row => row.children[1]!.children[1]!.textContent)).toEqual(["1,235", "5,000", "47", "2,346", "9.9", "8.1"]); disposePace(s.root);
});

it.each([null, 0])("does not warn about an over amount of %s", overAtPace => {
  const s = setup({ overAtPace });
  expect(s.nodes.filter(n => n.className === "pace-danger-note")).toHaveLength(0);
  disposePace(s.root);
});
it("projection alone turns a no-budget allowance bar red", () => {
  const s = setup({ budget: null, evenPace: null, used: 40, allowance: 100, scale: 100, projected: 120, overPace: false, overBudget: false, overAtPace: 20 });
  expect(s.root.getAttribute("data-danger")).toBe("true"); disposePace(s.root);
});

it.each([100, null])("ahead of even pace stays cream below the budget or allowance", budget => {
  const s = setup({ budget, allowance: 100, scale: 100, used: 35, evenPace: 30, projected: 95, overPace: true, overBudget: false });
  expect(s.root.getAttribute("data-danger")).toBe("false");
  if (budget !== null) expect(s.popover.textContent).toContain("Even pace");
  disposePace(s.root);
});
it.each([100, null])("used above the budget or allowance is danger even without a projection", budget => {
  const s = setup({ budget, allowance: 100, scale: 100, used: 110, projected: null, overPace: false, overBudget: budget !== null });
  expect(s.root.getAttribute("data-danger")).toBe("true"); disposePace(s.root);
});
it("projection above a budget is danger even below even pace", () => {
  const s = setup({ used: 20, scale: 100, projected: 110, overPace: false, overBudget: false });
  expect(s.root.getAttribute("data-danger")).toBe("true"); disposePace(s.root);
});
