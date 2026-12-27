import "./session.css";
import type { DashboardPage, DashboardPageMount, DashboardPageContext, SessionData, SessionRun, SessionRange, Unit, Value } from "../dashboard-v4-contract.js";
import { action, element, sectionState } from "./dom.js";
import { supportedDetailId } from "./detail-id.js";
import { canRetry, errorCopy, DashboardClientError, sessionRequestParams } from "./client.js";
import { formatLocalTime, formatValue, formatTokens } from "./format.js";
import { renderTable, tableRegion } from "./tables.js";
import { chartPair } from "./charts.js";
import { renderFlow } from "./flow.js";
import { renderBackground } from "./background.js";
import { renderRangePicker, type RangePicker } from "./range-picker.js";
import { modelLabel, renderModelMarker, type ModelNames } from "./model-style.js";
import { disposeSessionRoute, formatDuration, pinSessionRun, renderSessionRoute, sessionActivitySpan } from "./session-route.js";

const rangeFocus = new WeakMap<Document, string>();
export function mountSession(ctx: DashboardPageContext): DashboardPage {
  const { document, root } = ctx, route = ctx.route;
  root.className = `${root.className} session-page`.trim();
  let unit: Unit = route.page === "session" ? route.unit : "credits", data: SessionData | undefined, modelNames: ModelNames = {};
  let disposed = false, generation = 0, controller: AbortController | undefined, graphic: HTMLElement | undefined, pinned: string | null = null;
  let sort = "Start", descending = false;
  let picker: RangePicker | undefined, range: SessionRange | undefined = route.page === "session" ? route.range : undefined;
  const id = route.page === "session" ? route.id : "", tz = route.page === "session" ? route.tz : "UTC";
  const valid = supportedDetailId(id);
  const back = () => {
    const b = action(document, "", ctx.back); b.className = "back"; b.setAttribute("aria-label", "Back");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), path = document.createElementNS("http://www.w3.org/2000/svg", "path"); svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); path.setAttribute("d", "m10 5-7 7 7 7M3 12h18"); svg.append(path); b.append(svg, element(document, "span", "Back")); return b;
  };
  const state = (kind: "loading" | "empty" | "error", text: string, retry?: () => void) => { disposeGraphic(); sectionState(root, kind, text, retry); const notice = Array.from(root.children); root.replaceChildren(back(), ...notice); };
  const notFound = () => state("empty", "Session not found");
  const disposeGraphic = () => { picker?.dispose(); picker = undefined; if (graphic) disposeSessionRoute(graphic); graphic = undefined; };
  const changeRange = (next: SessionRange | undefined) => {
    const field = document.activeElement?.getAttribute("data-range-field"); if (field) rangeFocus.set(document, field);
    ctx.navigate({ page: "session", id, unit, tz, ...(next ? { range: next } : {}) });
  };
  const creditCell = (value: Value) => {
    const cell = element(document, "span", undefined, "session-credit"); cell.append(element(document, "span", formatValue(value, "credits"), "mono"));
    if (value.unpricedCalls) cell.append(element(document, "small", `${formatTokens(value.unpricedCalls)} unpriced ${value.unpricedCalls === 1 ? "call" : "calls"}`, "unpriced-count"));
    return cell;
  };
  const chip = (label: string, value: string) => { const c = element(document, "span", undefined, "stat-chip"); c.append(element(document, "span", label), element(document, "strong", value, "mono")); return c; };
  const status = (run: SessionRun) => element(document, "span", run.status ?? "unavailable", `state-pill${run.status === "failed" ? " danger" : ""}`);
  const runCells = (run: SessionRun, interactive: boolean) => {
    const name = interactive ? action(document, run.name, () => pinSessionRun(graphic!, run.id)) : element(document, "span", run.name);
    if (interactive) name.setAttribute("data-run-name", run.id ?? "");
    const model = element(document, "span", undefined, "run-model mono"); if (run.style) model.append(renderModelMarker(document, run.style)); model.append(run.model === null ? element(document, "span", "unavailable") : modelLabel(document, run.model, modelNames));
    const role = element(document, "span", run.role, "run-role"); role.setAttribute("data-role-group", run.roleGroup);
    return [run.start === null ? "unavailable" : formatLocalTime(run.start, tz), name, role, model, run.thinking ?? "unavailable", creditCell(run.value), formatTokens(run.value.tokens.total), formatDuration(run.durationMs), status(run)];
  };
  const columns = ["Start", "Name", "Role", "Model", "Thinking", "Credits", "Tokens", "Duration", "Status"];
  let runRows: HTMLTableRowElement[] = [];
  const sortButtons = new Map<string, HTMLButtonElement>(), unitButtons = new Map<Unit, HTMLButtonElement>();
  const select = (id: string | null) => {
    pinned = id;
    for (const row of runRows) { const selected = id !== null && row.getAttribute("data-run-row") === id; row.setAttribute("aria-selected", String(selected)); row.className = selected ? "selected" : ""; }
  };
  const compare = (a: SessionRun, b: SessionRun) => {
    const key = (r: SessionRun): string | number | null => sort === "Start" ? r.start : sort === "Credits" ? r.value.credits : sort === "Tokens" ? r.value.tokens.total : sort === "Duration" ? r.durationMs : sort === "Name" ? r.name : sort === "Role" ? r.role : sort === "Model" ? r.model : sort === "Thinking" ? r.thinking : r.status;
    const x = key(a), y = key(b); if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y)); return (descending ? -order : order) || (a.id ?? a.name).localeCompare(b.id ?? b.name);
  };
  const drawRuns = (section: HTMLElement) => {
    section.replaceChildren(); const head = element(document, "div", undefined, "section-head"); head.append(element(document, "h2", "Subagent runs")); section.append(head);
    if (!data!.runs.length) { section.append(element(document, "p", "No subagent runs", "notice")); runRows = []; return; }
    const summary = element(document, "div", undefined, "summary-chips"); summary.append(chip("Runs", formatTokens(data!.runs.length))); section.append(summary);
    const visible = [...data!.runs].sort(compare);
    const table = renderTable(document, { caption: "Subagent runs", columns, rows: visible.map(r => runCells(r, true)) }); table.className += " runs-table";
    const header = table.querySelector("thead")!.firstElementChild!;
    Array.from(header.children).forEach((cell, i) => {
      const label = columns[i]!; const b = action(document, label, () => { if (sort === label) descending = !descending; else { sort = label; descending = label === "Credits" || label === "Tokens" || label === "Duration"; } drawRuns(section); sortButtons.get(label)?.focus(); }); b.className = "sort"; sortButtons.set(label, b);
      cell.replaceChildren(b); cell.setAttribute("aria-sort", sort === label ? descending ? "descending" : "ascending" : "none");
    });
    runRows = Array.from(table.querySelector("tbody")!.children) as HTMLTableRowElement[];
    runRows.forEach((row, i) => {
      const run = visible[i]!; row.setAttribute("data-run-row", run.id ?? ""); row.setAttribute("aria-selected", "false");
      row.addEventListener("click", event => { if (!row.querySelector("button")?.contains(event.target as Node)) pinSessionRun(graphic!, run.id); });
      row.querySelector("button")!.addEventListener("keydown", event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); runRows[(i + (event.key === "ArrowDown" ? 1 : -1) + runRows.length) % runRows.length]!.querySelector<HTMLButtonElement>("button")!.focus(); }
      });
    });
    select(pinned); const region = tableRegion(document, table); region.className += " runs-scroll"; region.setAttribute("aria-label", "Subagent runs"); section.append(region);
  };
  function render(): void {
    if (!data || disposed || ctx.signal.aborted) return;
    const focusedRun = document.activeElement?.getAttribute("data-run-id"), focusedRow = document.activeElement?.getAttribute("data-run-name");
    const dismissedCard = (graphic?.firstElementChild?.querySelector("foreignObject")?.firstElementChild as HTMLElement | undefined)?.hidden;
    disposeGraphic(); root.setAttribute("aria-busy", "false");
    const header = element(document, "section", undefined, "session-header"), head = element(document, "div", undefined, "section-head"), units = element(document, "div", undefined, "segmented"); units.setAttribute("role", "group"); units.setAttribute("aria-label", "Unit");
    for (const value of ["credits", "tokens"] as const) { const b = action(document, value === "credits" ? "Credits" : "Tokens", () => { if (unit === value) return; unit = value; ctx.navigate({ page: "session", id, unit, tz, ...(range ? { range } : {}) }, { replace: true }); render(); unitButtons.get(unit)?.focus(); }); b.setAttribute("aria-pressed", String(unit === value)); unitButtons.set(value, b); units.append(b); }
    head.append(element(document, "h1", data.name), units); header.append(head);
    const chips = element(document, "div", undefined, "session-chips");
    if (data.project) {
      const project = element(document, "span", undefined, "fact-chip project-chip"), folder = document.createElementNS("http://www.w3.org/2000/svg", "svg"), path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      folder.setAttribute("viewBox", "0 0 24 24"); folder.setAttribute("aria-hidden", "true"); path.setAttribute("d", "M3 7V5a2 2 0 0 1 2-2h5l3 4h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"); folder.append(path); project.append(folder, element(document, "span", "Project"), element(document, "strong", data.project)); chips.append(project);
    }
    if (data.span) { picker = renderRangePicker(document, { range: data.range, month: data.billingMonth, span: data.span, tz, now: ctx.now, change: changeRange }); chips.append(picker.element); } header.append(chips);
    const stats = element(document, "div", undefined, "session-stats");
    const sum = (values: readonly Value[]) => unit === "tokens" ? formatTokens(values.reduce((n, v) => n + v.tokens.total, 0)) : values.length > 0 && !values.some(v => v.credits !== null) ? "unavailable" : formatValue({ ...data!.total, credits: values.reduce((n, v) => n + (v.credits ?? 0), 0) }, "credits");
    const count = (n: number, singular: string) => `${formatTokens(n)} ${singular}${n === 1 ? "" : "s"}`;
    const idleMinutes = data.idleGaps.reduce((n, gap) => n + gap.end - gap.start, 0) / 60000;
    for (const [label, value, suffix] of [["Total", formatValue(data.total, unit), unit], ["Subagent runs", formatTokens(data.stats.runs), data.stats.runs === 1 ? "run" : "runs"], ["Own calls", sum(data.ownCallBins.map(b => b.value)), unit], ["Compaction", sum(data.compaction.map(c => c.value)), `${unit} · ${count(data.stats.compaction, "event")}`], ["Idle gaps", formatTokens(idleMinutes), `min · ${count(data.stats.idleGaps, "gap")}`]]) {
      const stat = element(document, "div", undefined, "header-stat"), number = element(document, "strong", value, "mono"); if (label === "Total") number.setAttribute("data-session-total", ""); stat.append(element(document, "span", label), number, element(document, "small", suffix));
      const unpriced = label === "Total" ? data.total.unpricedCalls : label === "Own calls" ? data.ownCallBins.reduce((n, b) => n + b.value.unpricedCalls, 0) : label === "Compaction" ? data.compaction.reduce((n, c) => n + c.value.unpricedCalls, 0) : 0;
      if (unpriced) stat.append(element(document, "small", `${formatTokens(unpriced)} unpriced ${unpriced === 1 ? "call" : "calls"}`, "unpriced-count")); stats.append(stat);
    }
    header.append(stats); root.replaceChildren(back(), header);
    const field = rangeFocus.get(document);
    if (field && picker) { (Array.from(picker.element.children).find(child => child.getAttribute("data-range-field") === field) as HTMLElement | undefined)?.focus(); rangeFocus.delete(document); }
    if (data.detailsBinned) {
      const omitted = data.stats.omittedIdleGaps;
      const note = "Some short idle gaps or small runs are combined." + (omitted ? ` ${formatTokens(omitted.count)} idle ${omitted.count === 1 ? "gap" : "gaps"} omitted${omitted.cacheWriteCredits === null ? "" : ` · ${formatValue({ ...data.total, credits: omitted.cacheWriteCredits }, "credits")} next-call cache-write credits`}.` : "");
      const notice = element(document, "p", note, "session-detail-note"); notice.setAttribute("role", "status"); root.append(notice);
    }
    if (!data.span) { root.append(element(document, "p", "No calls were recorded.", "notice")); return; }
    if (!data.total.calls) { const empty = element(document, "div", undefined, "session-range-empty"); empty.setAttribute("role", "status"); empty.append(element(document, "p", "No activity in this range.", "notice"), action(document, "Whole session", () => changeRange({ from: data!.span!.first, to: data!.span!.last + 1 }))); root.append(empty); return; }
    const activity = sessionActivitySpan(data), duration = activity ? activity.end - activity.start : 0;
    const routeSection = element(document, "section", undefined, "session-route-section");
    graphic = renderSessionRoute(document, data, unit, select, tz, data.runs.length ? () => runRows[0]?.querySelector<HTMLButtonElement>("button")?.focus() : undefined, modelNames);
    const svg = graphic.firstElementChild as SVGElement;
    const table = renderTable(document, { caption: "Session route data", columns, rows: [
      ...data.runs.map(r => runCells(r, false)),
      ...data.ownCallBins.map(bin => [formatLocalTime(bin.start, tz), "Own calls", "own", "unavailable", "unavailable", formatValue(bin.value, "credits"), formatTokens(bin.value.tokens.total), formatDuration(bin.end - bin.start), "unavailable"]),
      ...data.compaction.map(event => [formatLocalTime(event.ts, tz), "Compaction", "compaction", "unavailable", "unavailable", formatValue(event.value, "credits"), formatTokens(event.value.tokens.total), "unavailable", "unavailable"]),
      ...data.idleGaps.map(gap => {
        const credits = element(document, "div", undefined, "idle-cache-credit");
        credits.append(element(document, "span", formatValue({ ...data!.total, credits: gap.cacheWriteCredits }, "credits"), "mono"), element(document, "small", "Next call cache-write credits", "muted"));
        return [formatLocalTime(gap.start, tz), "Idle gap", "idle gap", "unavailable", "unavailable", credits, "unavailable", formatDuration(gap.end - gap.start), "unavailable"];
      }),
    ] });
    const totalRow = element(document, "tr"); totalRow.append(element(document, "td", "Total"), element(document, "td", data.name), element(document, "td", "All roles"), element(document, "td", "All models"), element(document, "td", ""), element(document, "td", formatValue(data.total, "credits")), element(document, "td", formatTokens(data.total.tokens.total)), element(document, "td", formatDuration(duration)), element(document, "td", "")); table.querySelector("tbody")!.append(totalRow);
    const pair = chartPair(document, { id: `session-route-${id}`, title: "Session route", svg, table });
    // The shared pair accepts SVG, while the route also owns its live hover card.
    const chart = Array.from(pair.children).find(n => n.className === "chart-graphic")!; graphic.replaceChildren(svg, ...Array.from(graphic.children)); chart.replaceChildren(graphic);
    const summary = element(document, "div", undefined, "summary-chips"); const max = Math.max(0, ...data.runs.map(r => (unit === "credits" ? r.value.credits : r.value.tokens.total) ?? 0));
    summary.append(chip("Subagent runs", formatTokens(data.stats.runs)), chip("Span", formatDuration(duration)), chip(`${unit === "credits" ? "Credits" : "Tokens"} per run`, `0 to ${new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 }).format(max)}`));
    pair.replaceChildren(pair.firstElementChild!, summary, ...Array.from(pair.children).slice(1)); routeSection.append(pair);
    const legend = element(document, "div", undefined, "session-legend");
    for (const m of data.models) { const key = element(document, "span", undefined, "fact-chip"); key.append(renderModelMarker(document, m.style), modelLabel(document, m.id, modelNames, "mono")); legend.append(key); } routeSection.append(legend); root.append(routeSection);
    const flow = element(document, "section", undefined, "session-flow-section"); const unitFlow = unit === "credits" ? data.flow : { ...data.flow,
      edges: data.flow.edges.map(e => ({ ...e, share: data!.flow.total.tokens.total > 0 ? e.value.tokens.total / data!.flow.total.tokens.total : 0 })),
      models: data.flow.models.map(m => ({ ...m, share: data!.flow.total.tokens.total > 0 ? m.value.tokens.total / data!.flow.total.tokens.total : 0 })),
    }; flow.append(renderFlow(document, unitFlow, unit, `session-flow-${id}`, modelNames));
    if (data.background?.length) flow.append(renderBackground(document, data.background, unit));
    root.append(flow);
    const runs = element(document, "section", undefined, "session-runs-section"); root.append(runs); drawRuns(runs);
    const models = element(document, "section", undefined, "session-models-section"); models.append(element(document, "h2", "Models in this session"));
    const modelTable = renderTable(document, { caption: "Models in this session", columns: ["Model", "Calls", "Credits", "Tokens", "Share"], rows: data.models.map(m => { const name = element(document, "span", undefined, "run-model mono"); name.append(renderModelMarker(document, m.style), modelLabel(document, m.id, modelNames)); return [name, formatTokens(m.value.calls), creditCell(m.value), formatTokens(m.value.tokens.total), `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format((unit === "tokens" ? data!.total.tokens.total > 0 ? m.value.tokens.total / data!.total.tokens.total : 0 : m.share) * 100)}%`]; }) }); models.append(tableRegion(document, modelTable)); root.append(models);
    if (pinned) pinSessionRun(graphic, pinned);
    if (focusedRun) {
      const target = Array.from(graphic.firstElementChild!.children).find(n => n.getAttribute("data-run-id") === focusedRun) as SVGElement | undefined;
      if (target) { target.focus(); if (dismissedCard && pinned === null) pinSessionRun(graphic, null); } else (root.firstElementChild as HTMLElement).focus();
    } else if (focusedRow) (runRows.find(row => row.getAttribute("data-run-row") === focusedRow)?.querySelector<HTMLButtonElement>("button") ?? root.firstElementChild as HTMLElement).focus();
  }
  async function refresh(): Promise<void> {
    if (disposed || ctx.signal.aborted) return;
    if (!valid) { notFound(); return; }
    const gen = ++generation; controller?.abort(); controller = new AbortController(); if (!data) state("loading", "Loading session");
    try {
      const reply = await ctx.client.get<SessionData>(`/api/session/${encodeURIComponent(id)}`, sessionRequestParams({ tz, range }), controller.signal);
      if (disposed || gen !== generation || ctx.signal.aborted || controller.signal.aborted) return;
      data = reply.data; modelNames = reply.modelNames ?? {}; if (range === undefined) { range = data.range; ctx.navigate({ page: "session", id, unit, tz, range }, { replace: true }); } if (pinned !== null && !data.runs.some(run => run.id === pinned)) pinned = null; render();
    } catch (error) {
      if (disposed || gen !== generation || ctx.signal.aborted || controller.signal.aborted) return;
      if (error instanceof DashboardClientError && error.code === "not-found") notFound(); else state("error", errorCopy(error), canRetry(error) ? () => { void refresh(); } : undefined);
    }
  }
  const abort = () => { controller?.abort(); disposeGraphic(); };
  const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && graphic) pinSessionRun(graphic, null); };
  ctx.signal.addEventListener("abort", abort, { once: true }); root.addEventListener("keydown", escape);
  void refresh();
  return { refresh, dispose() { disposed = true; ++generation; abort(); root.className = root.className.split(" ").filter(name => name !== "session-page").join(" "); ctx.signal.removeEventListener("abort", abort); root.removeEventListener("keydown", escape); } };
}
export const pageMount: DashboardPageMount = mountSession;
export const page = "session";
