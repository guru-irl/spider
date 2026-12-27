import { expect, it, vi } from "vitest";
import { mountSession } from "../session.js";
import { sessionStateCases, mountSessionStates } from "./gallery/states-session.js";
import { renderSessionRoute, layoutSessionRoute } from "../session-route.js";
import { DashboardClientError } from "../client.js";
import { PlainDocument, PlainElement, descendants, elements, button, settle, cellText } from "../../__tests__/fixtures/plain-dom.js";
import { sessionSpan, sessionFixture, envelope, overviewFixture, fixtureStateCases } from "../../__tests__/fixtures/redesign-contract.js";
import type { DashboardPageContext, SessionData } from "../../dashboard-v4-contract.js";
class SessionDocument extends PlainDocument {
  override createElement(tag: string): PlainElement { return tag === "strong" ? new PlainElement(this, "STRONG") : super.createElement(tag); }
}
function setup(data: SessionData = sessionFixture(), id = data.id, unit: "credits" | "tokens" = "credits") {
  const doc = new SessionDocument(), get = vi.fn(async (_path: string, _params: URLSearchParams, _signal: AbortSignal) => envelope(data)), back = vi.fn(), navigate = vi.fn();
  const controller = new AbortController();
  const ctx: DashboardPageContext = { document: doc.asDocument(), root: doc.body as unknown as HTMLElement, client: { get: get as never }, route: { page: "session", id, unit, tz: "UTC" }, signal: controller.signal, navigate, back, overview: overviewFixture().range, now: () => Date.UTC(2029, 0, 1) };
  return { doc, ctx, get, back, navigate, controller };
}
const runNodes = (root: Parameters<typeof descendants>[0]) => descendants(root).filter(n => n.getAttribute("data-run-id") !== null && n.tagName === "g");
function key(node: ReturnType<typeof runNodes>[number], name: string) { const event = new Event("keydown"); Object.assign(event, { key: name }); node.dispatchEvent(event); }
it("shows model names with ID tooltips in session details and the route card", async () => {
  const id = "gpt-6.1-sol", name = "GPT 6.1 Sol";
  const original = sessionFixture();
  const data = JSON.parse(JSON.stringify(original).replaceAll(original.runs[0]!.model!, id)) as SessionData;
  const s = setup(data);
  s.get.mockImplementation(async () => ({ ...envelope(data), modelNames: { [id]: name } }));
  const page = mountSession(s.ctx); await page.refresh();
  const labels = descendants(s.doc.body).filter(n => n.textContent === name && n.getAttribute("title") === id);
  expect(labels.length).toBeGreaterThanOrEqual(3);
  const branch = runNodes(s.doc.body).find(n => n.getAttribute("data-run-id") === "run-build")!;
  branch.dispatchEvent(new Event("focus"));
  const card = descendants(s.doc.body).find(n => n.className === "route-card")!;
  expect(descendants(card).some(n => n.textContent === name && n.getAttribute("title") === id)).toBe(true);
  page.dispose();
});

it("shows background purpose totals without a Session trend", async () => {
  const d = sessionFixture();
  d.background = [
    { purpose: "status", value: { ...d.total, credits: 2, calls: 2 }, decisionOnly: false },
    { purpose: "choice", value: { ...d.total, credits: null, calls: 8, unpricedCalls: 8, tokens: { ...d.total.tokens, total: 4800 } }, decisionOnly: true },
  ];
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const rows = descendants(s.doc.body).filter(n => n.hasAttribute("data-background-purpose"));
  expect(rows).toHaveLength(2); expect(rows[0]!.textContent).toContain("Status updates");
  expect(rows[1]!.textContent).toContain("no price published"); expect(rows[1]!.textContent).toContain("4,800");
  expect(s.doc.body.textContent).not.toContain("Daily values");
  expect(descendants(s.doc.body).some(n => n.hasAttribute("data-trend-unit"))).toBe(false); page.dispose();
});

it("Session state examples include every mark, own-only, no-calls and fresh isolated responses", () => {
  const cases = sessionStateCases(fixtureStateCases()); expect(cases.some(c => c.name === "Session run marks")).toBe(true);
  const get = (name: string) => (cases.find(c => c.name === name)!.responses[`/api/session/${sessionFixture().id}`]!.body as { data: SessionData }).data;
  const marks = get("Session run marks"); expect(marks.runs.map(r => r.status)).toEqual(["completed", "cancelled", "failed", "running", null]);
  expect(marks.flow.edges.reduce((sum, e) => sum + e.value.credits!, 0)).toBe(marks.total.credits);
  expect(marks.runs.reduce((sum, r) => sum + r.value.credits!, 0)).toBe(marks.flow.edges.filter(e => e.role === "workers").reduce((sum, e) => sum + e.value.credits!, 0));
  const own = get("Own calls only"); expect(own.runs).toHaveLength(0); expect(own.flow.edges.every(e => e.role === "own")).toBe(true);
  const empty = get("Session without recorded calls"); expect(empty.span).toBeNull(); expect(empty.total.calls).toBe(0);
  get("Session run marks").runs[0]!.name = "Changed fixture";
  const fresh = sessionStateCases(fixtureStateCases()); expect(JSON.stringify(fresh)).not.toContain("Changed fixture");
});
it("mounted Session examples retain page-scoped styling after fixture teardown", async () => {
  const doc = new SessionDocument(); await mountSessionStates(doc.body as unknown as HTMLElement, fixtureStateCases());
  expect(doc.body.textContent).toContain("Own calls only"); expect(doc.body.textContent).toContain("Session without recorded calls");
  const headers = descendants(doc.body).filter(n => n.className === "session-header"); expect(headers.length).toBeGreaterThan(2);
  expect(headers.every(n => n.parentElement!.className.includes("session-page"))).toBe(true);
});
it("header and flow reconcile over the applied range with server-chosen default", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh();
  expect(s.get.mock.calls[0]![0]).toBe(`/api/session/${sessionFixture().id}`);
  expect(String(s.get.mock.calls[0]![1])).toBe("tz=UTC");
  expect(s.doc.body.textContent).toContain("Garden tools"); expect(s.doc.body.textContent).toContain("garden");
  for (const label of ["Total", "Subagent runs", "Own calls", "Compaction", "Idle gaps", "From Fri 12 APR 2030", "To Sun 14 APR 2030", "This month", "Whole session", "Where it went"]) expect(s.doc.body.textContent).toContain(label);
  expect(descendants(s.doc.body).some(n => n.className.includes("pace"))).toBe(false);
  expect(descendants(s.doc.body).find(n => n.getAttribute("data-session-total") !== null)!.textContent).toBe("10");
  button(s.doc.body, "Back").click(); expect(s.back).toHaveBeenCalledOnce(); page.dispose();
});
it("route focus, arrow navigation and Enter pin expose all fields, Escape retains focus", () => {
  const s = setup(), select = vi.fn(), route = renderSessionRoute(s.ctx.document, sessionFixture(), "credits", select); s.doc.body.append(route as never);
  const branches = runNodes(s.doc.body); branches[0]!.focus(); branches[0]!.dispatchEvent(new Event("focus"));
  const card = descendants(s.doc.body).find(n => n.className === "route-card")!;
  expect(card.hidden).toBe(false); for (const word of ["worker", "Build garden tools", "model-maple", "high", "Credits", "Tokens", "Duration", "completed"]) expect(card.textContent).toContain(word);
  key(branches[0]!, "ArrowRight"); expect(s.doc.activeElement).toBe(branches[1]); key(branches[1]!, "Enter"); expect(select).toHaveBeenLastCalledWith("run-review");
  key(branches[1]!, "Escape"); expect(select).toHaveBeenLastCalledWith(null); expect(card.hidden).toBe(true); expect(s.doc.activeElement).toBe(branches[1]);
});
it("route has one roving Tab stop and arrows reach runs and every event type", () => {
  const s = setup(), route = renderSessionRoute(s.ctx.document, sessionFixture(), "credits", () => {}); s.doc.body.append(route as never);
  const stops = () => descendants(route as never).filter(n => n.getAttribute("tabindex") === "0");
  expect(stops()).toHaveLength(1); expect(stops()[0]!.getAttribute("data-run-id")).toBe("run-build");
  const focusables = descendants(route as never).filter(n => n.getAttribute("tabindex") !== null);
  const visited = new Set<string>();
  for (let i = 0; i < focusables.length; i++) {
    const current = stops()[0]!; current.focus(); visited.add(current.getAttribute("data-event") ?? "run");
    key(current, "ArrowRight"); expect(stops()).toHaveLength(1); expect(stops()[0]).toBe(s.doc.activeElement);
  }
  expect([...visited].sort()).toEqual(["break", "compaction", "idle", "own", "run"]);
  expect(stops()[0]!.getAttribute("data-run-id")).toBe("run-build");
  key(stops()[0]!, "End"); expect(s.doc.activeElement).not.toBe(runNodes(s.doc.body)[0]);
  key(stops()[0]!, "Home"); expect(stops()[0]!.getAttribute("data-run-id")).toBe("run-build");
});
it("route skips sub-two-pixel idle glyphs but retains every gap in its table", async () => {
  const d = sessionFixture(); d.span = sessionSpan(0, 180 * 86400000); d.range = { from: d.span.start, to: d.span.end }; d.runs = []; d.compaction = [];
  d.activePeriods = [{ ...d.span }]; d.ownCallBins = [];
  d.idleGaps = Array.from({ length: 300 }, (_, i) => ({ start: i * 600001, end: (i + 1) * 600001, cacheWriteCredits: 0 }));
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  expect(descendants(s.doc.body).filter(n => n.getAttribute("data-event") === "idle")).toHaveLength(0);
  const table = elements(s.doc.body, "table").find(n => n.textContent.includes("Session route data"))!;
  expect(elements(table, "tr").filter(n => n.children[1] && cellText(n.children[1]) === "Idle gap")).toHaveLength(300); page.dispose();
});
it("status mark grammar does not turn unknown evidence into completion", () => {
  const d = sessionFixture(), run = d.runs[0]!;
  d.runs = ["completed", "cancelled", "failed", "running", null].map((status, i) => ({ ...run, id: `mark-${i}`, status: status as typeof run.status, start: run.start! + i, end: status === "running" ? null : run.end }));
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  const marks = descendants(route as never).filter(n => n.getAttribute("data-status-mark") !== null);
  expect(marks.map(n => n.getAttribute("data-status-mark"))).toEqual(["completed", "cancelled", "failed", "running", "unavailable"]);
  expect(marks[0]!.tagName).toBe("circle");
  for (const mark of [marks[1]!, marks[2]!]) { expect(mark.tagName).toBe("path"); expect(mark.getAttribute("d")).toMatch(/l8 8m0-8-8 8/); }
  expect(marks[2]!.getAttribute("class")).toContain("danger");
  expect(marks[3]!.tagName).toBe("path"); expect(marks[3]!.getAttribute("d")).toMatch(/a4 4/);
  expect(marks[4]!.tagName).toBe("path");
  const unknown = runNodes(route as never).find(n => n.getAttribute("data-run-id") === "mark-4")!;
  expect(elements(unknown, "circle").filter(n => n.getAttribute("data-model-marker") === null)).toHaveLength(0);
});
it("idle detail shows actual duration and next call cache writes, with no labels at rest", () => {
  const d = sessionFixture(); d.idleGaps = [{ start: d.span!.start + 60000, end: d.span!.start + 61 * 60000, cacheWriteCredits: 0.5 }]; d.activePeriods = [{ ...d.span! }];
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {}); s.doc.body.append(route as never);
  const gap = descendants(s.doc.body).find(n => n.getAttribute("data-event") === "idle")!;
  const card = descendants(s.doc.body).find(n => n.className === "route-card")!;
  expect(card.hidden).toBe(true); gap.focus(); gap.dispatchEvent(new Event("focus")); expect(card.textContent).toContain("1 h"); expect(card.textContent).toContain("0.5"); expect(card.textContent).toContain("Next call cache-write credits");
  expect(descendants(route as never).filter(n => n.tagName === "text").map(n => n.textContent).join(" ")).not.toContain(d.runs[0]!.name);
});
it.each([{ credits: 0.1 + 0.2, display: "0.3" }, { credits: 1234.56, display: "1.2k" }, { credits: 0, display: "0" }, { credits: null, display: "unavailable" }])(
  "idle cache-write credits use the shared credit format ($display)", async ({ credits, display }) => {
    const d = sessionFixture(); d.idleGaps = [{ start: d.span!.start + 60000, end: d.span!.start + 10 * 60000, cacheWriteCredits: credits }];
    const s = setup(d), page = mountSession(s.ctx); await page.refresh();
    const gap = descendants(s.doc.body).find(n => n.getAttribute("data-event") === "idle")!;
    gap.dispatchEvent(new Event("focus"));
    const card = descendants(s.doc.body).find(n => n.className === "route-card")!;
    expect(elements(card, "dd").at(-1)!.textContent).toBe(display);
    const table = elements(s.doc.body, "table").find(n => n.textContent.includes("Session route data"))!;
    const row = elements(table, "tr").find(n => n.children[1] && cellText(n.children[1]) === "Idle gap")!;
    expect(cellText(row.children[5]!)).toBe(`${display}Next call cache-write credits`); page.dispose();
  });
it("idle route rows identify the role and label the next-call credit component in Credits", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh();
  const table = elements(s.doc.body, "table").find(n => n.textContent.includes("Session route data"))!;
  const row = elements(table, "tr").find(n => n.children[1] && cellText(n.children[1]) === "Idle gap")!;
  expect(cellText(row.children[2]!)).toBe("idle gap");
  expect(row.children[5]!.textContent).toContain("Next call cache-write credits");
  expect(row.children[5]!.textContent).toContain("0.1"); page.dispose();
});
it("runs table includes every row in a focusable scroll region and retains sorting and pinning", async () => {
  const d = sessionFixture(); d.runs = Array.from({ length: 24 }, (_, i) => ({ ...d.runs[0]!, id: `run-${i}`, name: `Task ${i}`, start: d.span!.start + i * 1000, value: { ...d.runs[0]!.value, credits: i } }));
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const rows = () => descendants(s.doc.body).filter(n => n.getAttribute("data-run-row") !== null);
  expect(rows()).toHaveLength(24);
  const region = descendants(s.doc.body).find(n => n.className.includes("runs-scroll"))!;
  expect(region.getAttribute("tabindex")).toBe("0"); expect(region.getAttribute("aria-label")).toBe("Subagent runs");
  expect(s.doc.body.textContent).not.toContain("Show all");
  descendants(s.doc.body).find(n => n.className === "sort" && n.textContent === "Credits")!.click(); expect(rows()[0]!.getAttribute("data-run-row")).toBe("run-23");
  button(s.doc.body, "Task 23").click(); expect(rows()[0]!.getAttribute("aria-selected")).toBe("true");
  for (const column of ["Start", "Name", "Role", "Model", "Thinking", "Credits", "Tokens", "Duration", "Status", "Calls", "Share"]) expect(elements(s.doc.body, "th").some(n => n.textContent === column)).toBe(true);
  page.dispose();
});
it("unit switching updates route and total locally, without refetching lifetime data", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh(); const count = s.get.mock.calls.length;
  button(s.doc.body, "Tokens").click(); expect(s.doc.body.textContent).toContain("Tokens per run");
  expect(s.navigate).toHaveBeenCalledWith({ page: "session", id: sessionFixture().id, unit: "tokens", tz: "UTC", range: sessionFixture().range }, { replace: true });
  expect(s.get).toHaveBeenCalledTimes(count); page.dispose();
});
it("Tokens recalculates model and flow shares from raw counts", async () => {
  const s = setup(undefined, sessionFixture().id, "tokens"), page = mountSession(s.ctx); await page.refresh();
  const models = descendants(s.doc.body).find(n => n.className === "session-models-section")!;
  expect(models.textContent).toContain("66.7%"); expect(models.textContent).toContain("33.3%");
  const flow = descendants(s.doc.body).find(n => n.className === "session-flow-section")!;
  expect(flow.textContent).toContain("33.3%"); page.dispose();
});
it("route Chart and Table preserve the identical lifetime total", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh(); button(s.doc.body, "Table").click();
  const routeTable = elements(s.doc.body, "table").find(n => n.textContent.includes("Session route data"))!;
  expect(routeTable.textContent).toContain("Total"); expect(routeTable.textContent).toContain("10");
  expect(routeTable.textContent).toContain("Legacy garden review");
  expect(routeTable.textContent).toContain("Own calls"); expect(routeTable.textContent).toContain("Compaction"); expect(routeTable.textContent).toContain("Idle gap"); page.dispose();
});
it("route pin expands a hidden row rather than losing the selected run", async () => {
  const d = sessionFixture(); d.runs = Array.from({ length: 24 }, (_, i) => ({ ...d.runs[0]!, id: `run-${i}`, name: `Task ${i}`, start: d.span!.start + i * 1000 }));
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const branch = runNodes(s.doc.body).find(n => n.getAttribute("data-run-id") === "run-23")!; key(branch, "Enter");
  const row = descendants(s.doc.body).find(n => n.getAttribute("data-run-row") === "run-23"); expect(row?.getAttribute("aria-selected")).toBe("true"); page.dispose();
});
it("metadata-only run rows pin honestly unavailable detail without inventing a branch", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh(); button(s.doc.body, "Legacy garden review").click();
  const card = descendants(s.doc.body).find(n => n.className === "route-card")!;
  expect(card.hidden).toBe(false); expect(card.textContent).toContain("Legacy garden review"); expect(card.textContent).toContain("unavailable");
  expect(runNodes(s.doc.body).some(n => n.getAttribute("data-run-id") === "run-legacy-review")).toBe(false); page.dispose();
});
it("lifetime refresh retains keyboard focus on the same route run", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh(); const first = runNodes(s.doc.body)[0]!; first.focus(); first.dispatchEvent(new Event("focus"));
  await page.refresh(); expect(s.doc.activeElement?.getAttribute("data-run-id")).toBe("run-build"); page.dispose();
});
it("route time labels reflect the entire lifetime", () => {
  const s = setup(), route = renderSessionRoute(s.ctx.document, sessionFixture(), "credits", () => {}, "UTC");
  const labels = descendants(route as never).filter(n => n.getAttribute("data-time-tick") !== null);
  expect(labels[0]!.textContent).toBe("Fri 12 APR 09:00"); expect(labels.at(-1)!.textContent).toBe("Sun 14 APR 10:20");
});
it("route time ticks reserve measured label extents and both lifetime endpoints", () => {
  const d = sessionFixture(), start = d.span!.start; d.span = sessionSpan(start, start + 1094 * 60000); d.range = { from: d.span.start, to: d.span.end }; d.runs = []; d.idleGaps = [];
  d.activePeriods = Array.from({ length: 1094 }, (_, i) => ({ start: start + i * 60000, end: start + (i + 1) * 60000 }));
  const doc = new SessionDocument(), create = doc.createElementNS.bind(doc);
  doc.createElementNS = (ns, tag) => {
    const node = create(ns, tag);
    if (tag === "text") Object.assign(node, { getComputedTextLength: () => node.textContent.length * 10 });
    return node;
  };
  const route = renderSessionRoute(doc.asDocument(), d, "credits", () => {}, "UTC");
  const labels = descendants(route as never).filter(n => n.getAttribute("data-time-tick") !== null);
  expect(labels[0]!.getAttribute("data-time-tick")).toBe(String(start));
  expect(labels.at(-1)!.getAttribute("data-time-tick")).toBe(String(d.span.end));
  let right = -Infinity;
  for (const label of labels) {
    const x = Number(label.getAttribute("x")), width = label.textContent.length * 10, anchor = label.getAttribute("text-anchor");
    const left = x - (anchor === "end" ? width : anchor === "middle" ? width / 2 : 0);
    expect(left).toBeGreaterThanOrEqual(right + 8); right = left + width;
  }
});
it("latest lifetime refresh wins even if an aborted request resolves afterwards", async () => {
  const s = setup(), pending: { resolve: (v: never) => void; signal: AbortSignal }[] = [];
  s.ctx.client.get = (_p, _q, signal) => new Promise(resolve => pending.push({ resolve, signal }));
  const page = mountSession(s.ctx), latest = page.refresh(); expect(pending[0]!.signal.aborted).toBe(true);
  pending[1]!.resolve(envelope(sessionFixture({ name: "Current session" })) as never); await latest;
  pending[0]!.resolve(envelope(sessionFixture({ name: "Old session" })) as never); await settle();
  expect(s.doc.body.textContent).toContain("Current session"); expect(s.doc.body.textContent).not.toContain("Old session"); page.dispose();
});
it("typed 404 settles with Back only, no retry or spinner", async () => {
  const s = setup(); s.ctx.client.get = async () => { throw new DashboardClientError("not-found"); };
  const page = mountSession(s.ctx); await page.refresh(); expect(s.doc.body.textContent).toBe("BackSession not found");
  expect(s.doc.body.getAttribute("aria-busy")).toBe("false"); expect(elements(s.doc.body, "button")).toHaveLength(1); page.dispose();
});
it.each(["bad/id", "%E0%A4%A", "", "a".repeat(129)])("unsupported id %s makes no request", async id => {
  const s = setup(undefined, id), page = mountSession(s.ctx); await page.refresh(); expect(s.get).not.toHaveBeenCalled(); expect(s.doc.body.textContent).toBe("BackSession not found"); page.dispose();
});
it("own-only session has a baseline and metadata-only session has one no-calls line", async () => {
  const d = sessionFixture({ runs: [], stats: { runs: 0, ownCalls: 2, compaction: 0, idleGaps: 0 } }), s = setup(d), page = mountSession(s.ctx); await page.refresh();
  expect(descendants(s.doc.body).some(n => n.className === "own-baseline")).toBe(true); expect(s.doc.body.textContent).toContain("No subagent runs"); page.dispose();
  const m = setup(sessionFixture({ span: null, runs: [], ownCallBins: [], compaction: [], idleGaps: [], activePeriods: [] })), empty = mountSession(m.ctx); await empty.refresh();
  expect(m.doc.body.textContent).toContain("Garden tools"); expect(m.doc.body.textContent.match(/No calls were recorded/g)).toHaveLength(1); expect(elements(m.doc.body, "svg").filter(n => n.className.includes("session-route"))).toHaveLength(0); empty.dispose();
});
it("recoverable error Retry settles and aborted old responses cannot paint", async () => {
  const s = setup(); let fail = true; s.ctx.client.get = async () => { if (fail) throw new DashboardClientError("internal"); return envelope(sessionFixture()) as never; };
  const page = mountSession(s.ctx); await page.refresh(); fail = false; button(s.doc.body, "Retry").click(); await settle(); expect(s.doc.body.textContent).toContain("Garden tools"); page.dispose();
  const stale = setup(); let resolve!: (value: never) => void; stale.ctx.client.get = () => new Promise(r => { resolve = r; });
  const old = mountSession(stale.ctx); stale.controller.abort(); stale.doc.body.textContent = "New page"; resolve(envelope(sessionFixture()) as never); await settle(); expect(stale.doc.body.textContent).toBe("New page"); old.dispose();
});

it.each(["credits", "tokens"] as const)("header measures use %s and singular counts", async unit => {
  const s = setup(sessionFixture(), undefined, unit), page = mountSession(s.ctx); await page.refresh();
  const stats = descendants(s.doc.body).find(n => n.className === "session-stats")!;
  expect(stats.children[2]!.textContent).toBe(unit === "credits" ? "Own calls2credits" : "Own calls320tokens");
  expect(stats.children[3]!.textContent).toBe(unit === "credits" ? "Compaction2credits · 1 event" : "Compaction160tokens · 1 event");
  expect(stats.children[4]!.textContent).toBe("Idle gaps9min · 1 gap");
  const summary = descendants(s.doc.body).find(n => n.className === "session-route-section")!;
  expect(summary.textContent).toContain(`${unit === "credits" ? "Credits" : "Tokens"} per run0 to ${unit === "credits" ? "3" : "160"}`); page.dispose();
});
it("Session route rounds mirrored ticks upward to nice steps", () => {
  const s = setup(); const route = renderSessionRoute(s.ctx.document, sessionFixture(), "credits", () => {});
  const ticks = descendants(route as never).filter(n => n.tagName === "text" && n.getAttribute("text-anchor") === "end" && n.getAttribute("data-time-tick") === null);
  expect(ticks.map(n => n.textContent)).toEqual(["1", "1", "2", "2", "3", "3", "0"]);
});

it("run names are the sole pin controls and arrows move between names", async () => {
  const s = setup(), page = mountSession(s.ctx); await page.refresh();
  const rows = descendants(s.doc.body).filter(n => n.hasAttribute("data-run-row"));
  expect(rows.every(n => !n.hasAttribute("tabindex"))).toBe(true);
  const names = rows.map(row => elements(row, "button")[0]!);
  names[0]!.focus(); key(names[0]!, "ArrowDown"); expect(s.doc.activeElement).toBe(names[1]);
  key(names[1]!, "ArrowUp"); expect(s.doc.activeElement).toBe(names[0]);
  names[0]!.click(); expect(rows[0]!.getAttribute("aria-selected")).toBe("true");
  await page.refresh(); expect(s.doc.activeElement?.getAttribute("data-run-name")).toBe("run-build"); page.dispose();
});
it.each([null, 0.1 + 0.2])("binned detail discloses omitted idle gaps (%s) once without inventing a route gap", async credits => {
  const d = sessionFixture(); d.detailsBinned = true; d.stats.omittedIdleGaps = { count: 23, cacheWriteCredits: credits };
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const notices = descendants(s.doc.body).filter(n => n.className === "session-detail-note");
  expect(notices).toHaveLength(1); expect(notices[0]!.textContent).toContain("Some short idle gaps or small runs are combined.");
  expect(notices[0]!.textContent).toContain("23 idle gaps");
  if (credits !== null) expect(notices[0]!.textContent).toContain("0.3 next-call cache-write credits");
  else expect(notices[0]!.textContent).not.toContain("cache-write credits");
  const table = elements(s.doc.body, "table").find(n => n.textContent.includes("Session route data"))!;
  expect(elements(table, "tr").filter(n => n.children[1] && cellText(n.children[1]) === "Idle gap")).toHaveLength(d.idleGaps.length);
  expect(descendants(s.doc.body).filter(n => n.getAttribute("data-event") === "idle")).toHaveLength(d.idleGaps.length); page.dispose();
});
it("binned small runs without omitted gaps have a single plain disclosure", async () => {
  const s = setup(sessionFixture({ detailsBinned: true })), page = mountSession(s.ctx); await page.refresh();
  expect(descendants(s.doc.body).filter(n => n.className === "session-detail-note").map(n => n.textContent)).toEqual(["Some short idle gaps or small runs are combined."]); page.dispose();
});
it("gallery includes a visible open calendar without leaving live handlers", async () => {
  const doc = new SessionDocument(); await mountSessionStates(doc.body as unknown as HTMLElement, fixtureStateCases());
  const heading = elements(doc.body, "h2").find(n => n.textContent === "Session calendar popover");
  expect(heading).toBeDefined();
  const example = heading!.parentElement!;
  expect(descendants(example).filter(n => n.className === "range-calendar" && !n.hidden)).toHaveLength(1);
  const from = descendants(example).find(n => n.getAttribute("data-range-field") === "from")!;
  expect(from.getAttribute("aria-expanded")).toBe("true");
  expect(doc.listeners.get("pointerdown")?.size ?? 0).toBe(0);
});
it("gallery includes the actual binned detail disclosure", async () => {
  const doc = new SessionDocument(); await mountSessionStates(doc.body as unknown as HTMLElement, fixtureStateCases());
  expect(doc.body.textContent).toContain("Combined session details");
  expect(doc.body.textContent).toContain("23 idle gaps");
});

it.each(["credits", "tokens"] as const)("route fits the largest %s run while the chip reports the data range", async unit => {
  const d = sessionFixture(); d.runs = [d.runs[0]!]; d.runs[0]!.value.credits = 3100; d.runs[0]!.value.tokens.total = 312000;
  const s = setup(d, d.id, unit), page = mountSession(s.ctx); await page.refresh();
  const ticks = descendants(s.doc.body).filter(n => n.tagName === "text" && n.getAttribute("text-anchor") === "end" && n.getAttribute("data-time-tick") === null && n.parentElement?.className === "session-route");
  expect(ticks.map(n => n.textContent)).toEqual(unit === "credits" ? ["1,000", "1,000", "2,000", "2,000", "3,000", "3,000", "4,000", "4,000", "0"] : ["100,000", "100,000", "200,000", "200,000", "300,000", "300,000", "400,000", "400,000", "0"]);
  expect(Number(runNodes(s.doc.body)[0]!.getAttribute("data-height"))).toBeCloseTo((unit === "credits" ? 3100 / 4000 : 312000 / 400000) * 156, 8);
  const route = descendants(s.doc.body).find(n => n.className === "session-route-section")!;
  expect(route.textContent).toContain(unit === "credits" ? "Credits per run0 to 3,100" : "Tokens per run0 to 312,000"); page.dispose();
});
it("the run title is first and its role is a fact, not an eyebrow", () => {
  const s = setup(), route = renderSessionRoute(s.ctx.document, sessionFixture(), "credits", () => {});
  runNodes(route as never)[0]!.dispatchEvent(new Event("focus"));
  const card = descendants(route as never).find(n => n.className === "route-card")!;
  expect(card.children[0]!.tagName.toLowerCase()).toBe("h3");
  expect(card.children[0]!.textContent).toBe("Build garden tools");
  const labels = elements(card, "dt"), values = elements(card, "dd");
  expect(values[labels.findIndex(n => n.textContent === "Role")]?.textContent).toBe("worker");
});

it("route ticks start at the first in-range activity rather than the selected month", () => {
  const d = sessionFixture(), from = Date.UTC(2030, 3, 1), to = Date.UTC(2030, 4, 1);
  d.range = { from, to };
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  const labels = descendants(route as never).filter(n => n.hasAttribute("data-time-tick"));
  expect(labels[0]!.getAttribute("data-time-tick")).toBe(String(Date.UTC(2030, 3, 12, 9)));
  expect(labels.at(-1)!.getAttribute("data-time-tick")).toBe(String(Date.UTC(2030, 3, 14, 10, 20)));
  expect(layoutSessionRoute(d, "credits", 1200).breaks.some(b => b.period.start === from || b.period.end === to)).toBe(false);
});
it.each(["own", "run", "compaction"])("a range with timed %s activity never uses the recorded-span fallback", kind => {
  const d = sessionFixture(), start = Date.UTC(2030, 3, 13, 10), end = start + (kind === "compaction" ? 1 : 20 * 60000);
  d.span = sessionSpan(Date.UTC(2030, 2, 1), Date.UTC(2030, 5, 1));
  d.range = { from: Date.UTC(2030, 3, 1), to: Date.UTC(2030, 4, 1) };
  const run = d.runs[0]!, bin = d.ownCallBins[0]!, compact = d.compaction[0]!;
  d.activePeriods = []; d.idleGaps = []; d.ownCallBins = kind === "own" ? [{ ...bin, start, end }] : [];
  d.runs = kind === "run" ? [{ ...run, start, end }] : [];
  d.compaction = kind === "compaction" ? [{ ...compact, ts: start }] : [];
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  expect(descendants(route as never).filter(n => n.hasAttribute("data-time-tick")).map(n => Number(n.getAttribute("data-time-tick")))).toEqual([start, end]);
});
it("only timestamp-free ranges use the clipped recorded-span fallback", () => {
  const d = sessionFixture(); d.range = { from: d.span!.start + 60000, to: d.span!.end - 60000 };
  d.activePeriods = []; d.ownCallBins = []; d.runs = []; d.compaction = []; d.idleGaps = [];
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  expect(descendants(route as never).filter(n => n.hasAttribute("data-time-tick")).map(n => Number(n.getAttribute("data-time-tick")))).toEqual([Date.UTC(2030, 3, 12, 9, 1), Date.UTC(2030, 3, 14, 10, 19)]);
});
it("activity ending exactly at From does not stretch the first in-range tick", () => {
  const d = sessionFixture(), start = Date.UTC(2030, 3, 13, 10);
  d.range = { from: start - 60000, to: start + 3600000 };
  d.activePeriods = [{ start: start - 120000, end: d.range.from }, { start, end: start + 1 }];
  d.ownCallBins = []; d.compaction = []; d.runs = [];
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  expect(descendants(route as never).find(n => n.hasAttribute("data-time-tick"))!.getAttribute("data-time-tick")).toBe(String(start));
});
it("Span chip and Total duration describe in-range activity, not the whole selected month", async () => {
  const d = sessionFixture(); d.range = { from: Date.UTC(2030, 3, 1), to: Date.UTC(2030, 4, 1) };
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const section = descendants(s.doc.body).find(n => n.className === "session-route-section")!;
  const span = descendants(section).find(n => n.className === "stat-chip" && n.children[0]?.textContent === "Span")!;
  expect(span.children[1]!.textContent).toBe("49 h 20 min");
  const table = elements(section, "table")[0]!;
  const total = elements(table, "tr").find(n => n.children[0]?.textContent === "Total")!;
  expect(cellText(total.children[7]!)).toBe("49 h 20 min");
  page.dispose();
});
it("compaction-only activity retains its own instant instead of the selected month", () => {
  const d = sessionFixture(); d.range = { from: Date.UTC(2030, 3, 1), to: Date.UTC(2030, 4, 1) };
  d.runs = []; d.activePeriods = []; d.ownCallBins = [];
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  const ticks = descendants(route as never).filter(n => n.hasAttribute("data-time-tick"));
  expect(ticks.map(n => Number(n.getAttribute("data-time-tick")))).toEqual([d.compaction[0]!.ts, d.compaction[0]!.ts + 1]);
});
it("route ticks follow the applied range and clamp a long run's branch to it", () => {
  const d = sessionFixture(); d.range = { from: d.runs[0]!.start! + 60000, to: d.runs[0]!.end! - 60000 };
  const s = setup(d), route = renderSessionRoute(s.ctx.document, d, "credits", () => {});
  const labels = descendants(route as never).filter(n => n.hasAttribute("data-time-tick"));
  expect(labels[0]!.getAttribute("data-time-tick")).toBe(String(d.range.from));
  expect(labels.at(-1)!.getAttribute("data-time-tick")).toBe(String(d.range.to));
  expect(runNodes(route as never).map(n => n.getAttribute("data-run-id"))).toEqual(["run-build"]);
  const layout = layoutSessionRoute(d, "credits", 1200);
  expect([layout.branches[0]!.startX, layout.branches[0]!.endX]).toEqual([78, 1172]);
});
// Mutant: require every own bin to be priced instead of summing known credits.
it("mixed own-call bins show priced credits and disclose the missing prices", async () => {
  const d = sessionFixture(); d.ownCallBins = [...d.ownCallBins, { ...d.ownCallBins[0]!, value: { ...d.ownCallBins[0]!.value, credits: null, unpricedCalls: 2 } }];
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const stats = descendants(s.doc.body).find(n => n.className === "session-stats")!;
  expect(stats.children[2]!.textContent).toContain("Own calls2credits");
  expect(stats.children[2]!.textContent).toContain("2 unpriced calls"); page.dispose();
});
it.each([{ calls: 0, credits: null, display: "0" }, { calls: 2, credits: null, display: "unavailable" }, { calls: 2, credits: 0, display: "0" }])("own-call header distinguishes no calls from unpriced calls ($calls, $credits)", async ({ calls, credits, display }) => {
  const d = sessionFixture(); d.ownCallBins = calls ? [{ ...d.ownCallBins[0]!, value: { ...d.ownCallBins[0]!.value, calls, credits, unpricedCalls: credits === null ? calls : 0 } }] : [];
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const stats = descendants(s.doc.body).find(n => n.className === "session-stats")!;
  expect(elements(stats.children[2]!, "strong")[0]!.textContent).toBe(display); page.dispose();
});
it("Session requests forward an explicit range and keep it when the unit changes", async () => {
  const s = setup(); s.ctx.route = { page: "session", id: sessionFixture().id, tz: "UTC", unit: "credits", range: { from: 1000, to: 9000 } };
  const page = mountSession(s.ctx); await page.refresh();
  expect(Object.fromEntries(s.get.mock.calls[0]![1])).toEqual({ tz: "UTC", from: "1000", to: "9000" });
  button(s.doc.body, "Tokens").click();
  expect(s.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ range: { from: 1000, to: 9000 }, unit: "tokens" }), { replace: true }); page.dispose();
});
it("a chosen empty range keeps date controls and offers Whole session without rendering charts", async () => {
  const d = sessionFixture(); d.total.calls = 0; d.runs = []; d.ownCallBins = []; d.compaction = []; d.idleGaps = []; d.models = []; d.flow.edges = [];
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  expect(s.doc.body.textContent).toContain("No activity in this range.");
  expect(elements(s.doc.body, "button").some(n => n.textContent === "Whole session")).toBe(true);
  expect(descendants(s.doc.body).some(n => n.className === "session-route-section")).toBe(false); page.dispose();
});
it("run agents are displayed with the separate role group for styling", async () => {
  const d = sessionFixture(); d.runs[0]!.role = "planner"; d.runs[0]!.roleGroup = "reviewers";
  const s = setup(d), page = mountSession(s.ctx); await page.refresh();
  const row = descendants(s.doc.body).find(n => n.getAttribute("data-run-row") === "run-build")!;
  expect(cellText(row.children[2]!)).toBe("planner");
  expect(descendants(row).some(n => n.getAttribute("data-role-group") === "reviewers")).toBe(true); page.dispose();
});
