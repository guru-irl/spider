import type { BackgroundRow, Bucket, Unit } from "../dashboard-v4-contract.js";
import type { BackgroundPurpose } from "../background-purpose.js";
import { element } from "./dom.js";
import { formatExact, formatLocalTime, formatTokens } from "./format.js";
import { renderTable, tableRegion } from "./tables.js";

const names: Record<BackgroundPurpose, string> = {
  status: "Status updates", choice: "Worker choice", learning: "Learning", memory: "Memory checks",
  ledger: "Ledger checks", warming: "Cache warming", other: "Other",
};
const credits = (value: number | null) => value !== null && value > 0 && value < 0.05 ? "<0.1" : formatExact(value);
const count = (n: number) => `${formatTokens(n)} ${n === 1 ? "call" : "calls"}`;

type Timeline = { buckets: readonly Bucket[]; selected: readonly number[]; tz: string; size: "hour" | "day" };
function trend(document: Document, row: BackgroundRow, unit: Unit, timeline: Timeline): HTMLElement {
  const fallback = unit === "credits" && row.value.credits === null;
  const measure = fallback ? "calls" : unit;
  const selected = new Set(timeline.selected), points = new Map(row.points?.map(point => [point.key, point]));
  const active = timeline.buckets.filter(bucket => !selected.size || selected.has(bucket.key));
  const number = (key: number) => {
    const point = points.get(key);
    if (!point) return 0;
    return measure === "credits" ? point.credits : measure === "tokens" ? point.tokens : point.calls;
  };
  const max = Math.max(0, ...active.map(bucket => number(bucket.key) ?? 0));
  const width = Math.max(120, timeline.buckets.length * 8), step = width / timeline.buckets.length;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} 32`); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("class", "background-trend");
  svg.setAttribute("role", "img"); svg.setAttribute("tabindex", "0"); svg.setAttribute("data-focus", `background-trend-${row.purpose}`);
  svg.setAttribute("data-trend-unit", measure); svg.setAttribute("data-controls", "");
  const labels: string[] = [];
  timeline.buckets.forEach((bucket, index) => {
    if (selected.size && !selected.has(bucket.key)) return;
    const point = points.get(bucket.key), n = number(bucket.key);
    const time = formatLocalTime(bucket.key, timeline.tz, { offset: timeline.size === "hour" });
    const display = n === null ? "unavailable" : measure === "credits" ? new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 }).format(n) : formatTokens(n);
    const label = `${time}: ${measure === "calls" ? count(point?.calls ?? 0) : `${display} ${measure}, ${count(point?.calls ?? 0)}`}${point?.unpricedCalls ? `, ${formatTokens(point.unpricedCalls)} unpriced` : ""}`;
    labels.push(label);
    const group = document.createElementNS(ns, "g"); group.setAttribute("data-trend-key", String(bucket.key));
    group.setAttribute("data-trend-state", n === null ? "unavailable" : point ? "value" : "empty");
    const mark = document.createElementNS(ns, n === null ? "path" : "rect");
    const x = index * step + 1, w = Math.max(1, step - 2);
    if (n === null) { mark.setAttribute("d", `M${x} 26l${w} -6`); mark.setAttribute("class", "background-missing"); }
    else { const height = max > 0 ? Math.max(n > 0 ? 1 : 0, n / max * 24) : 0;
      mark.setAttribute("x", String(x)); mark.setAttribute("y", String(28 - height)); mark.setAttribute("width", String(w)); mark.setAttribute("height", String(height)); mark.setAttribute("class", "background-bar"); }
    const hit = document.createElementNS(ns, "rect"); hit.setAttribute("x", String(x)); hit.setAttribute("y", "0"); hit.setAttribute("width", String(w)); hit.setAttribute("height", "28"); hit.setAttribute("class", "background-hit");
    const title = document.createElementNS(ns, "title"); title.textContent = label; group.append(hit, mark, title); svg.append(group);
  });
  svg.setAttribute("aria-label", `${names[row.purpose]}, ${measure} by ${timeline.size}: ${labels.join("; ")}`);
  const container = element(document, "div", undefined, "background-trend-wrap");
  container.append(svg); if (fallback) container.append(element(document, "small", "calls", "muted"));
  return container;
}

export function renderBackground(document: Document, rows: readonly BackgroundRow[], unit: Unit, timeline?: Timeline): HTMLElement {
  const section = element(document, "div", undefined, "background-breakdown");
  section.append(element(document, "h3", "Background"), element(document, "p", `Share of ${unit === "credits" ? "priced background credits" : "background tokens"}${timeline ? ". Each row has its own scale." : "."}`, "muted"));
  const amount = (row: BackgroundRow) => unit === "credits" ? row.value.credits : row.value.tokens.total;
  const denominator = rows.reduce((sum, row) => sum + (amount(row) ?? 0), 0);
  const ordered = [...rows].sort((a, b) => {
    const x = amount(a), y = amount(b);
    return x === null && y !== null ? 1 : y === null && x !== null ? -1 :
      (y ?? 0) - (x ?? 0) || (x === null && y === null ? b.value.calls - a.value.calls : 0) || names[a.purpose].localeCompare(names[b.purpose]);
  });
  const columns = ["Purpose", "Credits", "Calls", "Tokens", "Share", ...(timeline ? [`${timeline.size === "hour" ? "Hourly" : "Daily"} ${unit}`] : [])];
  const table = renderTable(document, { caption: "Background usage by purpose", columns, rows: ordered.map(row => {
    const label = element(document, "div"); label.append(element(document, "span", names[row.purpose]));
    if (row.decisionOnly) label.append(element(document, "small", "Microsoft Decision 1", "background-detail"));
    const credit = element(document, "div", undefined, "mono");
    credit.append(element(document, "span", row.value.credits === null && row.decisionOnly ? "no price published" : credits(row.value.credits)));
    if (row.value.credits !== null && row.value.unpricedCalls) credit.append(element(document, "small", `${formatTokens(row.value.unpricedCalls)} unpriced ${row.value.unpricedCalls === 1 ? "call" : "calls"}`, "background-detail"));
    const n = amount(row), share = n === null || denominator <= 0 ? "—" : n > 0 && n / denominator < 0.001 ? "<0.1%" : new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 }).format(n / denominator);
    return [label, credit, formatTokens(row.value.calls), formatTokens(row.value.tokens.total), share, ...(timeline ? [trend(document, row, unit, timeline)] : [])];
  }) });
  Array.from(table.querySelector("tbody")!.children).forEach((line, i) => {
    line.setAttribute("data-background-purpose", ordered[i]!.purpose);
    Array.from(line.children).slice(1, 5).forEach(cell => cell.className = "numeric");
  });
  section.append(tableRegion(document, table));
  if (rows.some(row => row.purpose === "other")) section.append(element(document, "p", "Other includes calls without a recorded purpose.", "muted background-note"));
  return section;
}
