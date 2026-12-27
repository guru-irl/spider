import "./overview.css";
import type { DashboardPage, DashboardPageContext, OverviewDataV4, RangeQuery, Role, SessionRow, SessionsData, SessionSort, Unit, Value } from "../dashboard-v4-contract.js";
import { action, element, sectionState } from "./dom.js";
import { chartPair, niceAxis } from "./charts.js";
import { renderTable, tableRegion } from "./tables.js";
import { modelDisplay, modelLabel, renderModelMarker, type ModelNames } from "./model-style.js";
import { renderFlow } from "./flow.js";
import { renderBackground } from "./background.js";
import { formatExact, formatLocalTime, formatValue } from "./format.js";
import { canRetry, errorCopy } from "./client.js";
import { renderPace, disposePace } from "./pace.js";
const NS = "http://www.w3.org/2000/svg", DAY = 86400000;
const observedModelColors = new WeakMap<Document, Map<string, string>>();
const roleNames: Record<Role, string> = { own: "Own calls", workers: "Workers", reviewers: "Reviewers", others: "Others" };
const roles: Role[] = ["own", "workers", "reviewers", "others"];
const percent = (n: number) => new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 }).format(n);
const amount = (value: Value, unit: Unit) => unit === "credits" ? value.credits : value.tokens.total;
function params(query: RangeQuery): URLSearchParams {
  return new URLSearchParams({ range: query.range, from: String(query.from), to: String(query.to), tz: query.tz, unit: query.unit, buckets: JSON.stringify(query.buckets) });
}
function nodes(root: Element): Element[] { return [root, ...Array.from(root.children).flatMap(nodes)]; }
function localInput(ts: number): string {
  const d = new Date(ts), pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** Offset-bearing accessible labels distinguish both occurrences of a repeated local hour. */
function bucketLabel(ts: number, tz: string, hourly: boolean): string {
  const label = formatLocalTime(ts, tz);
  if (!hourly) return label.slice(0, -6);
  let offset: string;
  try { offset = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(ts).find(p => p.type === "timeZoneName")!.value.replace("GMT", "UTC"); } catch { offset = "UTC"; }
  return `${label} ${offset === "UTC" ? "UTC+00:00" : offset}`;
}
export function mountOverview(ctx: DashboardPageContext, showBudgetHint = false): DashboardPage {
  const { document, root } = ctx;
  const originalClass = root.className; root.className = `${originalClass} overview-page`.trim();
  const modelColors = observedModelColors.get(document) ?? new Map<string, string>(); observedModelColors.set(document, modelColors);
  let query = structuredClone(ctx.route.page === "overview" ? ctx.route.query : ctx.overview);
  let data: OverviewDataV4 | undefined, revision = "", sessionData: SessionsData | undefined, modelNames: ModelNames = {};
  let disposed = false, generation = 0, sessionsGeneration = 0, controller: AbortController | undefined, sessionsController: AbortController | undefined;
  let paceNode: HTMLElement | undefined, sort: SessionSort = "credits", roving = 0, sessionsExpanded = false;
  let sessionsLoading = false;
  let viewCleanups: (() => void)[] = [], sessionCleanups: (() => void)[] = [];
  let positionDaily: (() => void) | undefined;
  const disposeSessionViews = () => { sessionCleanups.forEach(cleanup => cleanup()); sessionCleanups = []; };
  const disposeViews = () => { viewCleanups.forEach(cleanup => cleanup()); viewCleanups = []; positionDaily = undefined; disposeSessionViews(); };
  const roleRoving = new Map<string, number>();
  let customOpen = query.range === "custom", fromInput = localInput(query.from), toInput = localInput(query.to), rangeError = "";
  let loading: Promise<void> | undefined;
  const focusKey = () => document.activeElement?.getAttribute("data-focus");
  const restoreFocus = (key: string | null | undefined) => { if (key) (nodes(root).find(n => n.getAttribute("data-focus") === key) as HTMLElement | undefined)?.focus(); };
  const keyed = <T extends Element>(node: T, key: string): T => { node.setAttribute("data-focus", key); return node; };
  const svgNode = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string): SVGElementTagNameMap[K] => {
    const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); if (text !== undefined) n.textContent = text; return n;
  };
  function chip(label: string, value: string): HTMLElement { const n = element(document, "span", undefined, "stat-chip"); n.append(element(document, "span", label), element(document, "strong", value, "mono")); return n; }
  function panel(id: string, title: string, svg: SVGElement, table: HTMLTableElement, summary?: HTMLElement): HTMLElement {
    const section = element(document, "section", undefined, "overview-panel"); section.setAttribute("data-panel", id);
    const pair = chartPair(document, { id: `overview-${id}`, title, svg, table });
    const children = Array.from(pair.children) as HTMLElement[];
    const buttons = nodes(children[0]!).filter(n => n.tagName.toLowerCase() === "button"); buttons.forEach((n, i) => keyed(n, `${id}-view-${i}`));
    if (summary) pair.replaceChildren(children[0]!, summary, ...children.slice(1));
    section.append(pair); return section;
  }
  function emptyPanel(id: string, title: string, text: string): HTMLElement {
    const section = element(document, "section", undefined, "overview-panel"); section.setAttribute("data-panel", id); section.append(element(document, "h2", title));
    const body = element(document, "div"); sectionState(body, "empty", text); section.append(body); return section;
  }
  function navigate(next: RangeQuery): void { ctx.navigate({ page: "overview", query: next }); }
  function select(key: number): void {
    query = { ...query, buckets: query.buckets.includes(key) ? query.buckets.filter(k => k !== key) : [...query.buckets, key].sort((a, b) => a - b) };
    ctx.navigate({ page: "overview", query }, { replace: true }); void refresh();
  }
  function clearSelection(): void { if (query.buckets.length) { query = { ...query, buckets: [] }; ctx.navigate({ page: "overview", query }, { replace: true }); void refresh(); } }
  function controls(): HTMLElement {
    const toolbar = element(document, "div", undefined, "overview-toolbar"); toolbar.setAttribute("data-controls", "true"); toolbar.setAttribute("aria-label", "Usage filters");
    const presets = element(document, "div", undefined, "segmented presets"); presets.setAttribute("role", "group"); presets.setAttribute("aria-label", "Time range");
    for (const [range, label] of [["24h", "24 h"], ["7d", "7 days"], ["30d", "30 days"], ["month", "This month"], ["custom", "Custom"]] as const) {
      const b = keyed(action(document, label, () => {
        if (range === "custom") { customOpen = true; paint(); return; }
        const now = ctx.now(), local = new Date(now); navigate({ ...query, range, from: range === "month" ? new Date(local.getFullYear(), local.getMonth(), 1).getTime() : now - (range === "24h" ? 1 : range === "30d" ? 30 : 7) * DAY, to: now, buckets: [] });
      }), `range-${range}`); b.setAttribute("aria-pressed", String(range === query.range)); presets.append(b);
    }
    const units = element(document, "div", undefined, "segmented units"); units.setAttribute("role", "group"); units.setAttribute("aria-label", "Unit");
    for (const unit of ["credits", "tokens"] as const) { const b = keyed(action(document, unit === "credits" ? "Credits" : "Tokens", () => navigate({ ...query, unit })), `unit-${unit}`); b.setAttribute("aria-pressed", String(unit === query.unit)); units.append(b); }
    toolbar.append(presets, units);
    if (customOpen) {
      const custom = element(document, "div", undefined, "overview-custom");
      for (const [label, value, key] of [["From", fromInput, "from"], ["To", toInput, "to"]] as const) {
        const wrap = element(document, "label", label), input = keyed(element(document, "input"), `custom-${key}`); input.type = "datetime-local"; input.value = value;
        input.addEventListener("input", () => { if (key === "from") fromInput = input.value; else toInput = input.value; }); wrap.append(input); custom.append(wrap);
      }
      custom.append(keyed(action(document, "Apply range", () => {
        // datetime-local is intentionally interpreted in the browser's local zone.
        const inputs = nodes(custom).filter(n => n.tagName.toLowerCase() === "input") as HTMLInputElement[];
        fromInput = inputs[0]!.value; toInput = inputs[1]!.value;
        const from = new Date(fromInput).getTime(), to = new Date(toInput).getTime();
        if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || to - from > 93 * DAY) { rangeError = "Choose an ordered range of at most 93 days."; paint(); return; }
        navigate({ ...query, range: "custom", from, to, buckets: [] });
      }), "custom-apply")); const error = element(document, "span", rangeError, "danger"); error.setAttribute("role", "alert"); custom.append(error); toolbar.append(custom);
    }
    return toolbar;
  }
  function daily(d: OverviewDataV4): HTMLElement {
    const title = `${d.bucketSize === "hour" ? "Hourly" : "Daily"} ${query.unit}`;
    if (!d.buckets.length || d.total.calls === 0) return emptyPanel("daily", title, "No calls in this range.");
    const summary = element(document, "div", undefined, "range-summary summary-chips");
    const values = d.buckets.map(b => amount(b.total, query.unit)); const known = values.filter((n): n is number => n !== null);
    const compact = (n: number | null) => n === null ? "unavailable" : new Intl.NumberFormat("en-US", { notation: n >= 1000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(n).replace("K", "k");
    const total = amount(d.total, query.unit), average = total === null ? null : total / d.buckets.length;
    const peak = known.length ? Math.max(...known) : null, peakBucket = d.buckets.find(b => amount(b.total, query.unit) === peak);
    summary.append(chip("Total", formatValue(d.total, query.unit)), chip("Average", `${compact(average)} ${d.bucketSize === "hour" ? "an hour" : "a day"}`), chip("Peak", peakBucket ? `${bucketLabel(peakBucket.key, query.tz, d.bucketSize === "hour")} · ${compact(peak)}` : "unavailable"));
    if (query.buckets.length) { const n = element(document, "span", `Selected ${query.buckets.length} ${d.bucketSize === "hour" ? query.buckets.length === 1 ? "hour" : "hours" : query.buckets.length === 1 ? "day" : "days"} · ${formatValue(d.selectedTotal, query.unit)} ${query.unit}`, "selection-chip"); n.setAttribute("role", "status"); n.setAttribute("aria-live", "polite"); summary.append(n); }
    const svg = svgNode("svg", { viewBox: "0 0 900 350", preserveAspectRatio: "xMidYMid meet", class: "daily-chart", role: "group" });
    const draw = (width: number, height: number) => {
      const key = svg.contains(document.activeElement) ? focusKey() : null;
      const existing = Array.from(svg.children).filter(n => n.hasAttribute("data-bucket")) as SVGElement[];
      for (const child of Array.from(svg.children)) if (!child.hasAttribute("data-bucket")) child.remove();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const backdrop = (...children: SVGElement[]) => { for (const child of children) { if (existing[0]) svg.insertBefore(child, existing[0]); else svg.append(child); } };
      const axis = niceAxis(Math.max(1, ...known)), max = axis.ceiling, step = Math.max(1, width - 90) / d.buckets.length, baseline = height - 54, plotHeight = Math.max(1, height - 110);
      backdrop(svgNode("text", { x: 66, y: 30, class: "daily-unit" }, query.unit));
      for (let tick = 0; tick <= Math.round(max / axis.step); tick++) { const value = tick * axis.step, y = baseline - value / max * plotHeight; backdrop(svgNode("path", { d: `M66 ${y}H${width - 10}`, class: "daily-gridline" }), svgNode("text", { x: 56, y: y + 5, "text-anchor": "end", class: "numeric" }, formatValue({ ...d.total, credits: value, tokens: { ...d.total.tokens, total: value } }, query.unit))); }
      const groups: SVGElement[] = [];
      roving = Math.min(roving, d.buckets.length - 1);
      d.buckets.forEach((bucket, index) => {
        const label = bucketLabel(bucket.key, query.tz, d.bucketSize === "hour"), selected = query.buckets.includes(bucket.key);
        const g = existing[index] ?? keyed(svgNode("g", { "data-bucket": bucket.key, "data-value": amount(bucket.total, query.unit) ?? "unavailable", role: "button", tabindex: index === roving ? 0 : -1, "aria-pressed": String(selected), "aria-label": `${label}, ${formatValue(bucket.total, query.unit)} ${query.unit}`, "data-dim": String(query.buckets.length > 0 && !selected), "data-selected": String(selected) }), `bucket-${bucket.key}`);
        g.replaceChildren();
        let y = baseline; const x = 72 + index * step, w = Math.max(1, step - Math.min(25, step / 4));
        g.append(svgNode("rect", { x: x - 4, y: 20, width: w + 8, height: baseline - 12, class: "bucket-hit" }));
        for (const row of bucket.models) { const n = amount(row.value, query.unit); if (n === null) continue; const height = n / max * plotHeight; y -= height;
          const color = modelColors.get(row.model) ?? "#c4b7a8";
          g.append(svgNode("rect", { x, y, width: w, height, fill: /^#[0-9a-f]{6}$/i.test(color) ? color : "currentColor" }));
        }
        g.append(svgNode("rect", { x: x - 3, y: y - 3, width: w + 6, height: Math.max(0, baseline - y) + 6, class: "bucket-focus" }));
        const tooltip = svgNode("title", {}, `${label}\n${bucket.models.map(m => { const name = modelDisplay(m.model, modelNames); return `${name === m.model ? name : `${name} (${m.model})`}: ${formatValue(m.value, query.unit)} ${query.unit}`; }).join("\n")}`); g.append(tooltip);
        if (!existing[index]) {
          g.addEventListener("click", e => { const event = e as MouseEvent; if (event.button && event.button !== 0) return; roving = index; groups.forEach((bar, i) => bar.setAttribute("tabindex", i === index ? "0" : "-1")); g.focus(); if (event.metaKey || event.ctrlKey) select(bucket.key); });
          g.addEventListener("keydown", e => { const event = e as KeyboardEvent;
            if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) { event.preventDefault(); roving = event.key === "Home" ? 0 : event.key === "End" ? groups.length - 1 : Math.max(0, Math.min(groups.length - 1, index + (event.key === "ArrowRight" ? 1 : -1))); groups.forEach((bar, i) => bar.setAttribute("tabindex", i === roving ? "0" : "-1")); groups[roving]!.focus(); }
            else if (event.key === " " || event.key === "Spacebar" || event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); roving = index; select(bucket.key); }
          });
        }
        groups.push(g); if (!existing[index]) svg.append(g);
        if (index % Math.ceil(d.buckets.length / Math.max(1, Math.floor((width - 90) / (d.bucketSize === "hour" ? 60 : 105)))) === 0) svg.append(svgNode("text", { x: x + w / 2, y: height - 21, "text-anchor": "middle", class: "numeric" }, d.bucketSize === "hour" ? formatLocalTime(bucket.key, query.tz).slice(-5) : label));
      });
      restoreFocus(key);
    };
    draw(900, 350);
    const position = () => {
      if (disposed || !document.defaultView) return;
      const { width, height } = svg.getBoundingClientRect();
      if (width > 0 && height > 0 && svg.getAttribute("viewBox") !== `0 0 ${width} ${height}`) draw(width, height);
    };
    if (document.defaultView) {
      positionDaily = position;
      const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : undefined;
      observer?.observe(svg); document.defaultView.addEventListener("resize", position);
      const frame = document.defaultView.requestAnimationFrame(position);
      viewCleanups.push(() => { observer?.disconnect(); document.defaultView?.removeEventListener("resize", position); document.defaultView?.cancelAnimationFrame(frame); });
    }
    const modelIds = [...new Set(d.buckets.flatMap(b => b.models.map(m => m.model)))];
    const table = renderTable(document, { caption: `${title} by model`, columns: ["Bucket", ...modelIds.map(id => modelDisplay(id, modelNames)), "Total"], rows: d.buckets.map(bucket => {
      const label = bucketLabel(bucket.key, query.tz, d.bucketSize === "hour"); const toggle = keyed(action(document, label, () => select(bucket.key)), `table-bucket-${bucket.key}`); toggle.setAttribute("data-bucket", String(bucket.key)); toggle.setAttribute("aria-pressed", String(query.buckets.includes(bucket.key)));
      return [toggle, ...modelIds.map(id => { const value = bucket.models.find(m => m.model === id)?.value; return value ? formatValue(value, query.unit) : "0"; }), formatValue(bucket.total, query.unit)];
    }) });
    const headers = table.querySelector("thead")!.firstElementChild!.children;
    modelIds.forEach((id, index) => headers[index + 1]!.setAttribute("title", id));
    const section = panel("daily", title, svg, table, summary);
    const instructions = element(document, "p", "Cmd/Ctrl-click to toggle buckets. Arrows move; Space or Cmd/Ctrl+Enter toggles. Escape clears.", "sr-only"); instructions.id = "overview-bucket-help"; svg.setAttribute("aria-describedby", instructions.id); section.append(instructions); return section;
  }
  function scrollRegion(region: HTMLElement, label: string, key: string): void {
    region.removeAttribute("aria-labelledby"); region.setAttribute("role", "region"); region.setAttribute("aria-label", label); region.setAttribute("tabindex", "0");
    region.setAttribute("data-scroll", key); keyed(region, key);
  }
  function models(d: OverviewDataV4): HTMLElement {
    if (!d.models.length) { const empty = emptyPanel("models", "Models", "No calls in this selection."); if (d.unpriced.length) empty.append(element(document, "p", unpriced(d), "models-foot")); return empty; }
    const summary = element(document, "div", undefined, "summary-chips"), top = chip("Top", `${modelDisplay(d.models[0]!.id, modelNames)} · ${percent(d.models[0]!.share)}`);
    top.children[1]!.setAttribute("title", d.models[0]!.id);
    summary.append(chip("Models", String(d.models.length)), chip(query.unit === "credits" ? "Credits" : "Tokens", formatValue(d.selectedTotal, query.unit)), top);
    const list = element(document, "div", undefined, "model-list");
    for (const [i, model] of d.models.entries()) {
      const row = element(document, "div", undefined, "model-row"); row.append(element(document, "span", String(i + 1), "rank mono"), renderModelMarker(document, model.style), modelLabel(document, model.id, modelNames, "model-name mono"), element(document, "span", formatValue(model.value, query.unit), "model-amount mono"));
      const track = svgNode("svg", { viewBox: "0 0 100 4", preserveAspectRatio: "none", class: "model-share", "aria-hidden": "true" }); track.append(svgNode("rect", { x: 0, y: 0, width: 100, height: 4, class: "model-share-track" }), svgNode("rect", { x: 0, y: 0, width: model.share * 100, height: 4, fill: /^#[0-9a-f]{6}$/i.test(model.style.color) ? model.style.color : "currentColor" }));
      const note = element(document, "div", undefined, "model-note"); note.append(element(document, "span", model.note), element(document, "span", percent(model.share), "mono")); row.append(track, note); list.append(row);
    }
    const table = renderTable(document, { caption: "Models in the selection", columns: ["Model", query.unit === "credits" ? "Credits" : "Tokens", "Share", "Main source"], rows: d.models.map(m => [modelLabel(document, m.id, modelNames), formatValue(m.value, query.unit), percent(m.share), m.note]) });
    const section = panel("models", "Models", svgNode("svg"), table, summary), pair = section.children[0]!, graphic = pair.children[2]!; graphic.replaceChildren(list);
    scrollRegion(graphic as HTMLElement, "Models list", "models-list"); scrollRegion(pair.children[3]! as HTMLElement, "Models table", "models-table");
    if (d.unpriced.length) section.append(element(document, "p", unpriced(d), "models-foot")); return section;
  }
  function unpriced(d: OverviewDataV4): string { return d.unpriced.map(u => `${u.calls} unpriced ${u.calls === 1 ? "call" : "calls"}: ${u.reason}`).join(" · "); }
  function openSession(row: SessionRow): void { if (row.id) ctx.navigate({ page: "session", id: row.id, unit: query.unit, tz: query.tz }); }
  function sessionName(row: SessionRow, table = false): HTMLElement {
    const n = row.id ? keyed(action(document, row.name, () => openSession(row)), `session-${table ? "table-name" : "name"}-${row.id}`) : element(document, "span", row.name);
    n.className = "session-name"; if (row.project) { const project = element(document, "span", row.project, "project-pill"); const group = element(document, "div", undefined, "session-identity"); group.append(n, project); return group; } return n;
  }
  function breakdown(row: SessionRow, index: number): HTMLElement {
    const stack = element(document, "div", undefined, "role-stack"); stack.setAttribute("role", "group"); stack.setAttribute("aria-label", `${row.name} role breakdown`);
    const width = 420, total = amount(row.value, query.unit); let x = 0;
    // SVG carries the proportional geometry. HTML tooltips remain in the same focus target.
    const svg = svgNode("svg", { viewBox: `0 0 ${width} 32`, preserveAspectRatio: "none", class: "role-stack-svg" });
    const groups: SVGElement[] = [], rowKey = row.id ?? String(index);
    const visibleRoles = row.roles.filter(split => amount(split.value, query.unit) !== 0 || split.value.calls !== 0);
    roleRoving.set(rowKey, Math.min(roleRoving.get(rowKey) ?? 0, Math.max(0, visibleRoles.length - 1)));
    for (const split of visibleRoles) {
      const n = amount(split.value, query.unit), share = total !== null && total > 0 && n !== null ? n / total : split.share;
      const w = Math.max(0, share * width), group = keyed(svgNode("g", { tabindex: groups.length === (roleRoving.get(rowKey) ?? 0) ? 0 : -1, role: "img", class: "role-segment", "data-role-row": index, "data-role": split.role, "aria-label": `${roleNames[split.role]}, ${formatValue(split.value, "credits")} credits, ${formatValue(split.value, "tokens")} tokens, ${percent(share)}, ${split.runs} runs`, "aria-describedby": `role-tip-${index}-${split.role}` }), `role-${index}-${split.role}`);
      group.append(svgNode("rect", { x, y: 0, width: w, height: 32, fill: `var(--usage-role-${split.role})` }));
      if (share >= .14) group.append(svgNode("text", { x: x + w / 2, y: 21, "text-anchor": "middle", class: "segment-share" }, percent(share)));
      const tip = element(document, "div", undefined, "role-tooltip"); tip.id = `role-tip-${index}-${split.role}`; tip.setAttribute("role", "tooltip"); tip.hidden = true; tip.append(element(document, "h3", roleNames[split.role]), element(document, "p", `${formatValue(split.value, "credits")} credits · ${formatValue(split.value, "tokens")} tokens`, "mono"), element(document, "p", `${percent(share)} · ${split.runs} runs`, "mono"));
      const show = () => {
        tip.hidden = false; tip.className = "role-tooltip";
        if (!document.defaultView) return;
        const region = nodes(root).find(n => n.getAttribute("data-scroll") === "sessions-chart" && n.contains(group));
        if (!region) return;
        const top = region.querySelector("thead")?.getBoundingClientRect().bottom ?? region.getBoundingClientRect().top;
        if (tip.getBoundingClientRect().top < top) tip.className = "role-tooltip below";
      }, hide = () => { tip.hidden = true; };
      group.addEventListener("pointerenter", show); group.addEventListener("pointerleave", hide); group.addEventListener("focus", show); group.addEventListener("blur", hide);
      const segmentIndex = groups.length;
      group.addEventListener("keydown", e => {
        const event = e as KeyboardEvent;
        if (event.key === "Escape") { e.stopPropagation(); hide(); }
        else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
          event.preventDefault(); const next = event.key === "Home" ? 0 : event.key === "End" ? groups.length - 1 : (segmentIndex + (event.key === "ArrowRight" ? 1 : -1) + groups.length) % groups.length;
          roleRoving.set(rowKey, next); groups.forEach((g, i) => g.setAttribute("tabindex", i === next ? "0" : "-1")); groups[next]!.focus();
        } else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault(); const next = index + (event.key === "ArrowDown" ? 1 : -1);
          const targets = nodes(root).filter(n => n.getAttribute("data-role-row") === String(next)) as SVGElement[];
          const target = targets[Math.min(segmentIndex, targets.length - 1)];
          if (target) { targets.forEach(g => g.setAttribute("tabindex", g === target ? "0" : "-1")); const nextRow = (sessionData ?? data!.sessions).rows[next]; if (nextRow) roleRoving.set(nextRow.id ?? String(next), targets.indexOf(target)); target.focus(); }
        }
      });
      groups.push(group);
      svg.append(group); stack.append(tip); x += w;
    }
    stack.append(svg); return stack;
  }
  function sessions(d: SessionsData): HTMLElement {
    if (!d.rows.length) return emptyPanel("sessions", "Sessions", "No sessions in this selection.");
    const summary = element(document, "div", undefined, "sessions-context"); const chips = element(document, "div", undefined, "summary-chips"); chips.append(chip("Sessions", String(d.total)), chip("Subagent runs", String(d.summary.runs)), chip("Top 3 share", percent(d.summary.top3Share)));
    const legend = element(document, "div", undefined, "role-legend"); legend.setAttribute("aria-label", "Session roles");
    for (const role of roles) { const key = element(document, "span", roleNames[role], "role-key"); key.setAttribute("data-role", role); legend.append(key); } summary.append(chips, legend);
    const columns = ["Rank", "Session", query.unit === "credits" ? "Credits" : "Tokens", "Share", "Breakdown", "Last active", "Runs"];
    const total = amount(data!.selectedTotal, query.unit);
    const sessionShare = (row: SessionRow) => { const value = amount(row.value, query.unit); return total === null || value === null ? "unavailable" : percent(total > 0 ? value / total : 0); };
    const numericBreakdown = (row: SessionRow) => {
      const list = element(document, "dl", undefined, "session-breakdown-values");
      for (const role of roles) { const value = row.roles.find(v => v.role === role)?.value; const item = element(document, "div"); item.append(element(document, "dt", roleNames[role]), element(document, "dd", value ? formatValue(value, query.unit) : "0", "mono")); list.append(item); } return list;
    };
    const table = renderTable(document, { caption: "Sessions in the selected range", columns, rows: d.rows.map((r, i) => [String(d.offset + i + 1), sessionName(r), formatValue(r.value, query.unit), sessionShare(r), breakdown(r, i), formatLocalTime(r.lastActive, query.tz), String(r.runs)]) }); table.className = "data-table sessions-table";
    const numeric = renderTable(document, { caption: "Exact session role values", columns, rows: d.rows.map((r, i) => [String(d.offset + i + 1), sessionName(r, true), formatValue(r.value, query.unit), sessionShare(r), numericBreakdown(r), formatLocalTime(r.lastActive, query.tz), String(r.runs)]) }); numeric.className = "data-table sessions-numeric-table";
    for (const t of [table, numeric]) {
      const header = Array.from(t.querySelector("thead")!.firstElementChild!.children);
      const activeColumn = sort === "credits" ? 2 : sort === "last-active" ? 5 : 6;
      header[activeColumn]!.setAttribute("aria-sort", "descending");
      const indicator = svgNode("svg", { viewBox: "0 0 16 16", class: "session-sort-indicator", "aria-hidden": "true" }); indicator.append(svgNode("path", { d: "M8 2v12m-4-4 4 4 4-4", fill: "none", stroke: "currentColor", "stroke-width": 1.5 }));
      header[activeColumn]!.append(indicator);
    }
    const section = panel("sessions", "Sessions", svgNode("svg"), numeric, summary);
    const pair = section.children[0]!, graphic = pair.children[2]!; graphic.replaceChildren(table);
    for (const t of [table, numeric]) {
      const body = t.children[2]!; Array.from(body.children).forEach((line, i) => { const row = d.rows[i]!; if (!row.id) return;
        line.setAttribute(t === table ? "data-session" : "data-session-table", row.id); keyed(line, `${t === table ? "session-row" : "session-table-row"}-${row.id}`);
        line.addEventListener("click", e => { if (!nodes(line).some(n => n !== line && n.tagName.toLowerCase() === "button" && n.contains(e.target as Node))) openSession(row); });
      });
      const names = Array.from(body.children).map(line => nodes(line).find(n => n.tagName.toLowerCase() === "button")).filter((n): n is HTMLButtonElement => !!n);
      names.forEach((name, index) => name.addEventListener("keydown", event => {
        if (["ArrowUp", "ArrowDown"].includes(event.key)) { event.preventDefault(); names[(index + (event.key === "ArrowDown" ? 1 : -1) + names.length) % names.length]!.focus(); }
      }));
    }
    const sortControls = element(document, "div", undefined, "session-sort"); sortControls.setAttribute("role", "group"); sortControls.setAttribute("aria-label", "Sort sessions");
    for (const [key, label] of [["credits", query.unit === "credits" ? "Credits" : "Tokens"], ["last-active", "Last active"], ["runs", "Runs"]] as const) { const b = keyed(action(document, label, () => { sort = key; sessionsExpanded = false; void loadSessions(false); }), `session-sort-${key}`); b.setAttribute("aria-pressed", String(sort === key)); sortControls.append(b); }
    // Sort controls sit beside the heading, not in a second boxed region.
    pair.children[0]!.append(sortControls);
    for (const [index, mode] of [[2, "chart"], [3, "table"]] as const) {
      const region = pair.children[index]! as HTMLElement; scrollRegion(region, `Sessions ${mode}`, `sessions-${mode}`);
      if (d.nextOffset !== null) {
        const sentinel = element(document, "div", undefined, "sessions-sentinel"); sentinel.setAttribute("aria-hidden", "true"); region.append(sentinel);
        if (typeof IntersectionObserver !== "undefined") {
          let active = true;
          const observer = new IntersectionObserver(entries => {
            if (active && !region.hidden && entries.some(entry => entry.isIntersecting)) void loadSessions(true);
          }, { root: region, rootMargin: "0px 0px 160px 0px" });
          observer.observe(sentinel); sessionCleanups.push(() => { active = false; observer.disconnect(); });
        }
      }
    }
    return section;
  }
  function flow(d: OverviewDataV4): HTMLElement {
    if (!d.flow.edges.length) return emptyPanel("flow", "Where it went", "No calls in this selection.");
    const section = element(document, "section", undefined, "overview-panel"); section.setAttribute("data-panel", "flow");
    const pair = renderFlow(document, d.flow, query.unit, "overview-flow", modelNames); nodes(pair.children[0]!).filter(n => n.tagName.toLowerCase() === "button").forEach((n, i) => keyed(n, `flow-view-${i}`)); section.append(pair);
    if (d.background?.length) section.append(renderBackground(document, d.background, query.unit, { buckets: d.buckets, selected: query.buckets, tz: query.tz, size: d.bucketSize }));
    return section;
  }
  function paint(): void {
    if (disposed || !data) return;
    const scrolls = new Map(nodes(root).filter(n => n.hasAttribute("data-scroll")).map(n => [n.getAttribute("data-scroll"), [(n as HTMLElement).scrollTop, (n as HTMLElement).scrollLeft]]));
    disposeViews();
    const key = focusKey(), paceOpen = paceNode?.getAttribute("data-open") === "true"; if (paceNode) disposePace(paceNode);
    paceNode = renderPace(document, data.pace, ctx.now(), paceOpen, data.showBudgetHint ?? showBudgetHint, !!data.balances, query.tz); keyed(paceNode.children[0]!, "pace");
    const balances = data.balances;
    const balanceSection = balances && element(document, "section", undefined, "overview-panel balances-panel");
    if (balances && balanceSection) {
      balanceSection.setAttribute("data-panel", "balances");
      balanceSection.append(element(document, "h2", "Account balances"), tableRegion(document, renderTable(document, { caption: "Account balances",
        columns: ["Account", "Used", "Allowance", "Read"], rows: [
          ...balances.rows.map(row => [row.label, formatExact(row.used), formatExact(row.allowance), row.readAt === null ? "No reading this period"
            : `${formatLocalTime(row.readAt, query.tz)}${row.availability === "stale" ? " (old)" : ""}`]),
          [balances.complete ? "Total" : "Total (incomplete)", formatExact(balances.total), "",
            balances.asOf === null ? "No readings this period" : `as of ${formatLocalTime(balances.asOf, query.tz)}${balances.rows.some(row => row.availability === "stale") ? " (old)" : ""}`],
        ] })));
    }
    const grid = element(document, "div", undefined, "overview-grid"); grid.append(daily(data), models(data));
    const olderCalls = data.showUnknownAccountHint ? element(document, "p", "No calls in this range. Calls from before this version may be under Unknown account.", "notice") : undefined;
    root.replaceChildren(paceNode, ...(balanceSection ? [balanceSection] : []), ...(olderCalls ? [olderCalls] : []), controls(), grid, sessions(sessionData ?? data.sessions), flow(data)); root.setAttribute("aria-busy", "false"); positionDaily?.(); restoreFocus(key);
    for (const n of nodes(root).filter(n => n.hasAttribute("data-scroll"))) {
      const saved = scrolls.get(n.getAttribute("data-scroll")); if (saved) { (n as HTMLElement).scrollTop = saved[0]!; (n as HTMLElement).scrollLeft = saved[1]!; }
    }
  }
  function paintSessions(): void {
    const section = nodes(root).find(n => n.getAttribute("data-panel") === "sessions");
    if (!section || !data) return;
    const key = focusKey();
    const scrolls = new Map(nodes(section).filter(n => n.hasAttribute("data-scroll")).map(n => [n.getAttribute("data-scroll"), [(n as HTMLElement).scrollTop, (n as HTMLElement).scrollLeft]]));
    disposeSessionViews();
    const replacement = sessions(sessionData ?? data.sessions); section.replaceWith(replacement); restoreFocus(key);
    for (const n of nodes(replacement).filter(n => n.hasAttribute("data-scroll"))) {
      const saved = scrolls.get(n.getAttribute("data-scroll")); if (saved) { (n as HTMLElement).scrollTop = saved[0]!; (n as HTMLElement).scrollLeft = saved[1]!; }
    }
  }
  async function loadSessions(append: boolean, reload = false): Promise<void> {
    if (!data || disposed || append && !reload && (sessionsLoading || (sessionData ?? data.sessions).nextOffset === null)) return;
    const gen = ++sessionsGeneration; sessionsController?.abort(); sessionsController = new AbortController(); const signal = sessionsController.signal;
    sessionsLoading = true;
    const expectedRevision = revision, frozen = structuredClone(query), expectedGeneration = generation;
    let current = sessionData ?? data.sessions, offset = append && !reload ? current.nextOffset : 0;
    const target = reload && append ? current.rows.length : 10;
    const rows = append && !reload ? [...current.rows] : [];
    const control = nodes(root).find(n => n.getAttribute("data-focus") === `session-sort-${sort}`) as HTMLButtonElement | undefined;
    if (control && !append) { control.disabled = true; control.setAttribute("aria-busy", "true"); }
    try {
      do {
        const p = params({ ...frozen, range: "custom" }); p.set("sort", sort); p.set("offset", String(offset ?? 0)); p.set("limit", String(reload && append ? Math.min(100, Math.max(10, target - rows.length)) : append ? 50 : 10));
        const reply = await ctx.client.get<SessionsData>("/api/sessions", p, signal);
        if (disposed || signal.aborted || gen !== sessionsGeneration || expectedGeneration !== generation) return;
        if (reply.revision !== expectedRevision) { void refresh(); return; }
        const next = reply.data.nextOffset;
        if (next !== null && (next <= (offset ?? 0) || !reply.data.rows.length)) throw new Error("Invalid sessions page");
        rows.push(...reply.data.rows); current = { ...reply.data, rows, offset: 0 }; offset = next;
      } while (reload && append && offset !== null && rows.length < target);
      sessionData = current; sessionsExpanded = append; paintSessions();
    } catch (error) {
      if (!disposed && !signal.aborted && gen === sessionsGeneration) {
        const section = nodes(root).find(n => n.getAttribute("data-panel") === "sessions") as HTMLElement | undefined;
        if (section) sectionState(section, "error", errorCopy(error), canRetry(error) ? () => { void loadSessions(append, reload); } : undefined);
      }
    } finally {
      if (gen === sessionsGeneration) sessionsLoading = false;
      if (control) { control.disabled = false; control.setAttribute("aria-busy", "false"); }
    }
  }
  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    const gen = ++generation; ++sessionsGeneration; sessionsLoading = false; sessionsController?.abort(); controller?.abort(); controller = new AbortController(); const signal = controller.signal;
    if (!data) sectionState(root, "loading", "Loading usage…"); else root.setAttribute("aria-busy", "true");
    loading = (async () => {
      try {
        const reply = await ctx.client.get<OverviewDataV4>("/api/overview", params(query), signal);
        if (disposed || signal.aborted || gen !== generation) return;
        const previousRange = data?.range;
        const sameRange = previousRange && previousRange.range === reply.data.range.range && previousRange.unit === reply.data.range.unit && previousRange.tz === reply.data.range.tz && JSON.stringify(previousRange.buckets) === JSON.stringify(reply.data.range.buckets) && (previousRange.range !== "custom" || previousRange.from === reply.data.range.from && previousRange.to === reply.data.range.to);
        if (!sameRange) sessionsExpanded = false;
        const previousSessions = sessionData;
        data = reply.data; modelNames = reply.modelNames ?? {}; for (const model of [...data.models, ...data.flow.models]) modelColors.set(model.id, model.style.color); query = structuredClone(data.range); revision = reply.revision; sessionData = sort !== "credits" || sessionsExpanded ? previousSessions : undefined;
        fromInput = localInput(query.from); toInput = localInput(query.to);
        ctx.navigate({ page: "overview", query }, { replace: true }); paint();
        if (sort !== "credits" || sessionsExpanded) await loadSessions(sessionsExpanded, true);
      } catch (error) { if (!disposed && !signal.aborted && gen === generation) { disposeViews(); if (paceNode) disposePace(paceNode); sectionState(root, "error", errorCopy(error), canRetry(error) ? () => { void refresh(); } : undefined); } }
    })(); return loading;
  }
  const clickAway = (event: Event) => { if (!query.buckets.length || !event.target) return; const target = event.target as Node;
    let ancestor = target as Element | null;
    while (ancestor) {
      if (["button", "input", "select", "a"].includes(ancestor.tagName?.toLowerCase()) || ancestor.hasAttribute?.("data-bucket") || ancestor.hasAttribute?.("data-controls")) return;
      ancestor = ancestor.parentElement;
    }
    clearSelection();
  };
  const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) clearSelection(); };
  document.addEventListener("click", clickAway); document.addEventListener("keydown", escape);
  function dispose(): void { if (disposed) return; disposed = true; disposeViews(); ++generation; ++sessionsGeneration; controller?.abort(); sessionsController?.abort(); if (paceNode) disposePace(paceNode); document.removeEventListener("click", clickAway); document.removeEventListener("keydown", escape); ctx.signal.removeEventListener("abort", dispose); root.className = originalClass; }
  ctx.signal.addEventListener("abort", dispose, { once: true }); void refresh();
  return { refresh, dispose };
}
