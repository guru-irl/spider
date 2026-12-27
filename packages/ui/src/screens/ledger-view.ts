import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { longAge, statusAge } from "./age.js";
import type { LedgerDetail, LedgerPage, LedgerWork } from "./ledger.js";
import { cutWords, fieldRows, keyRows, plain, progressDots, stateMark, stateToken, workRow } from "./work-rows.js";

const pad = (count: number) => " ".repeat(Math.max(0, count));
const compactAge = (at: number, now: number) => statusAge(Number.isFinite(at) ? at : now, now).label.replace(/ ago$/, "");

function header(page: LedgerPage, width: number, theme: ThemeAdapter): string[] {
  const active = page.kind === "active" || page.kind === "paused" || page.kind === "ended" ? page.kind : undefined;
  const names = ["active", "paused", "ended"] as const;
  const tabs = (short: boolean) => names.map(name => {
    const title = short ? name[0] : name[0].toUpperCase() + name.slice(1);
    const label = ` ${title} ${page.counts[name]} `;
    return active === name ? theme.bg("selectedBg", theme.bold(label)) : theme.fg("muted", label);
  }).join(" ");
  const lead = theme.bold(theme.fg("accent", "Ledger")) + "   ";
  const attention = [page.incomplete ? "Incomplete" : "", page.counts.due ? `${page.counts.due} due to resume` : "",
    page.staleReport ? "report is out of date" : ""].filter(Boolean).join(" · ");
  const shortAttention = attention.replace("report is out of date", "old report");
  let left = lead + tabs(false);
  const inner = Math.max(0, width - 4);
  if (visibleWidth(left) > inner) left = tabs(false);
  if (visibleWidth(left) > inner) left = tabs(true);
  const room = inner - visibleWidth(left);
  const inline = visibleWidth(attention) + 1 <= room ? attention
    : visibleWidth(shortAttention) + 1 <= room ? shortAttention : "";
  const right = inline ? theme.fg("warning", inline) : "";
  const first = truncateToWidth("  " + left + (right ? pad(room - visibleWidth(right)) + right : pad(room)) + "  ", width, "", true);
  return attention && !inline ? [first, truncateToWidth("  " + theme.fg("warning", cutWords(shortAttention, inner)), width, "")] : [first];

}

function resumeText(value: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  if (!dateOnly && !timestamp) return value;
  const date = new Date(dateOnly ? `${value}T00:00:00` : value);
  if (!Number.isFinite(date.getTime())) return value;
  if (dateOnly) {
    const [year, month, day] = value.split("-").map(Number);
    if (date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day) return value;
  }
  return new Intl.DateTimeFormat("en", dateOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function details(detail: LedgerDetail, width: number, now: number, theme: ThemeAdapter): string[] {
  const work = detail.work;
  const inner = Math.max(1, width - 4);
  const lines: string[] = [];
  const wrap = (text: string) => wrapTextWithAnsi(plain(text), inner);
  const add = (line: string) => lines.push("  " + line);
  for (const line of wrap(work.goal)) add(theme.bold(line));
  const changed = `  ·  changed ${longAge(work.changedAt, now)}`;
  const links = `  ·  ${detail.linkCount} ${detail.linkCount === 1 ? "link" : "links"}`;
  const fits = visibleWidth(work.state + changed + links) <= inner;
  add(theme.fg(stateToken(work.state), work.state) + theme.fg("muted", fits ? changed + links : changed));
  add("");
  const field = (label: string, value: string, token = "text") => {
    const column = work.state === "Paused" || detail.workers.length ? 15 : 11;
    for (const line of fieldRows(label, plain(value || ""), inner, column, theme, token)) add(line);
  };
  if (work.state === "Paused") {
    field("Paused because", work.reason);
    field("Resumes when", resumeText(work.resume), work.due ? "warning" : "text");
  } else if ("outcome" in work) {
    field(work.state === "Delivered" ? "Outcome" : "Reason", work.outcome);
  } else {
    if (work.state === "Blocked") {
      field("Waiting on", detail.blockers[1] ?? "", "warning");
      field("Why", detail.blockers[0] ?? "");
    }
    field("Next", work.next);
    field("Latest", work.latest);
    field("Done when", detail.completion);
  }
  if (detail.checkpoint && (!("next" in work) || detail.checkpoint !== work.latest)) field("Checkpoint", detail.checkpoint);
  if (detail.workers.length) field("Working on it", detail.workers.map(plain).join(", "));
  if (work.progress.total) {
    add("");
    add(theme.fg("muted", `Steps  ${work.progress.done} of ${work.progress.total}`));
    for (const step of detail.steps) {
      const marker = theme.fg(step.done ? "accent" : "dim", step.done ? "● " : "○ ");
      const parts = wrapTextWithAnsi(plain(step.text), Math.max(1, inner - 2));
      for (const [i, part] of parts.entries()) add((i ? "  " : marker) + theme.fg(step.done ? "muted" : "text", part));
    }
  }
  return lines;
}

function listRows(rows: readonly LedgerWork[], selected: number, width: number, now: number, theme: ThemeAdapter): string[] {
  const numberWidth = Math.max(0, ...rows.map(row => `L${row.displayNumber}`.length)) + 2;
  const dotsWidth = Math.max(8, ...rows.map(row => visibleWidth(progressDots(row.progress, row.state, theme))));
  const ages = rows.map(row => compactAge(row.changedAt, now));
  const ageWidth = Math.max(5, ...ages.map(age => visibleWidth(age)));
  let useAge = true, numeric = false, useNumber = true;
  const required = () => 2 + 2 + (useNumber ? numberWidth : 0) + 20 + 1 + (numeric ?
    Math.max(0, ...rows.map(row => row.progress.total ? `${row.progress.done}/${row.progress.total}`.length : 0)) : dotsWidth) + (useAge ? ageWidth : 0) + 4;
  if (required() > width) useAge = false;
  if (required() > width) numeric = true;
  if (required() > width) useNumber = false;
  const progressWidth = numeric ? Math.max(0, ...rows.map(row => row.progress.total ? `${row.progress.done}/${row.progress.total}`.length : 0)) : dotsWidth;
  return rows.map((row, i) => {
    const count = row.progress.total ? `${row.progress.done}/${row.progress.total}` : "";
    const progress = numeric ? theme.fg("muted", count) : progressDots(row.progress, row.state, theme);
    const right = progress + pad(progressWidth - visibleWidth(progress)) + (useAge ? `${pad(ageWidth - visibleWidth(ages[i]))}${theme.fg("muted", ages[i])}` : "") + "  ";
    const number = useNumber ? theme.fg(i === selected ? "accent" : "muted", `L${row.displayNumber}`.padEnd(numberWidth)) : "";
    const room = Math.max(0, width - 2 - 2 - (useNumber ? numberWidth : 0) - (visibleWidth(right) ? visibleWidth(right) + 1 : 0));
    const title = cutWords(plain(row.goal), Math.max(0, room - 2));
    return workRow(stateMark(row.state, theme) + number + (i === selected ? theme.bold(title) : title), right, width, theme, i === selected);
  });
}

export function renderLedger(page: LedgerPage, index: number, width: number, height: number,
  theme: ThemeAdapter, offset: number): { lines: string[]; maxOffset: number } {
  const view = renderPage(page, index, width, height, theme, offset, false);
  return offset < view.maxOffset ? renderPage(page, index, width, height, theme, offset, true) : view;
}

function renderPage(page: LedgerPage, index: number, width: number, height: number,
  theme: ThemeAdapter, offset: number, more: boolean): { lines: string[]; maxOffset: number } {
  if (width <= 0 || height <= 0) return { lines: [], maxOffset: 0 };
  const list = page.kind === "active" || page.kind === "paused" || page.kind === "ended";
  const short = width < 65;
  const pageKey = page.hasNext && page.hasPrevious ? "←→" : page.hasNext ? "→" : page.hasPrevious ? "←" : undefined;
  const pagination: [string, string][] = pageKey ? [[pageKey, "page"]] : [];
  const scroll: [string, string][] = more ? [["PgDn", "more"]] : [];
  let keys: [string, string][] = list ? [["↑↓", "move"], ...pagination, ...scroll, ["Enter", short ? "view" : "full view"], ["v", "links"],
    ["h", "history"], ["a p e", "lists"], ["Esc", "close"]] : page.kind === "details"
    ? [...scroll, ["v", "links"], ["h", "history"], ["a p e", "lists"], ["Esc", "back"]]
    : [["↑↓", "move"], ...pagination, ...(page.rows[index]?.targetId ? [["Enter", "open"] as [string, string]] : []),
      ...scroll, ["Esc", "back"]];
  // Fit paging and exit before optional shortcuts in small panes.
  for (const optional of ["a p e", "v", "h"]) {
    if (keyRows(keys, Math.max(1, width - 2), theme).length <= 2) break;
    keys = keys.filter(([key]) => key !== optional);
  }
  const hints = keyRows(keys, Math.max(1, width - 2), theme);
  // A tiny pane keeps its rows; the last hint rows say how to leave.
  const footer = hints.slice(height < 12 ? -2 : 0).map(line => truncateToWidth("  " + line, width, ""));
  const top = height >= 18 ? [""] : [];
  const heading = header(page, width, theme);
  const bodyHeight = Math.max(0, height - heading.length - top.length - footer.length);
  const body: string[] = [];
  let maxOffset = 0;
  if (list) {
    const tall = height >= 18;
    const outsidePage = page.hiddenBefore > 0 || page.hiddenAfter > 0;
    const capacity = Math.min((page.rows.length + (outsidePage ? 2 : 0)) || 1,
      tall ? Math.max(1, Math.floor((bodyHeight - 3) / 2)) : Math.max(1, bodyHeight - 1));
    const rendered = listRows(page.rows, index, width, page.now, theme);
    body.push("");
    if (rendered.length <= capacity && !outsidePage) body.push(...rendered);
    else {
      const slots = Math.max(1, capacity - 2);
      const start = Math.min(Math.max(0, index - Math.floor(slots / 2)), rendered.length - slots);
      const above = page.hiddenBefore + start;
      body.push(above ? theme.fg("muted", `  ↑ ${above} more`) : "");
      body.push(...rendered.slice(start, start + slots));
      const below = page.hiddenAfter + rendered.length - start - slots;
      body.push(below ? theme.fg("muted", `  ↓ ${below} more`) : "");
    }
    if (!rendered.length) body.push(theme.fg("muted", `  No ${page.kind} items.`));
    if (tall && page.selected) {
      body.push("", "  " + theme.fg("dim", "─".repeat(Math.max(0, width - 4))), "");
      const detail = details(page.selected, width, page.now, theme);
      const room = Math.max(0, bodyHeight - body.length);
      maxOffset = Math.max(0, detail.length - room);
      body.push(...detail.slice(Math.min(Math.max(0, offset), maxOffset), Math.min(Math.max(0, offset), maxOffset) + room));
    }
  } else if (page.kind === "details") {
    body.push("");
    const detail = details(page, width, page.now, theme);
    const room = Math.max(0, bodyHeight - body.length);
    maxOffset = Math.max(0, detail.length - room);
    body.push(...detail.slice(Math.min(Math.max(0, offset), maxOffset), Math.min(Math.max(0, offset), maxOffset) + room));
  } else {
    body.push("", "  " + theme.bold(cutWords(`${page.kind === "history" ? "History" : "Links"}  ·  ${plain(page.goal)}`,
      Math.max(1, width - 4))), "");
    let selectedStart = 0;
    const entries: string[] = [];
    page.rows.forEach((row, i) => {
      if (i === index) selectedStart = entries.length;
      const label = page.kind === "history" ? `${row.at === undefined ? "" : statusAge(row.at, page.now).label} · ${row.label}` : row.label;
      const parts = wrapTextWithAnsi(plain(label), Math.max(1, width - 4));
      entries.push(workRow(parts[0] ?? "", "", width, theme, i === index),
        ...parts.slice(1).map(part => "    " + part), ...(row.reference ? wrapTextWithAnsi(plain(row.reference), Math.max(1, width - 4))
          .map(part => "    " + theme.fg("muted", part)) : []));
    });
    const room = Math.max(0, bodyHeight - body.length);
    const last = Math.max(0, entries.length - room);
    const base = Math.min(last, Math.max(0, selectedStart - room + 1));
    maxOffset = last - base;
    const start = base + Math.max(0, Math.min(offset, maxOffset));
    body.push(...entries.slice(start, start + room));
  }
  const lines = [...top, ...heading, ...body.slice(0, bodyHeight).map(line => visibleWidth(line) > width ? truncateToWidth(line, width, "") : line)];
  while (lines.length < height - footer.length) lines.push("");
  lines.push(...footer.slice(0, Math.max(0, height - lines.length)));
  return { lines: lines.slice(0, height), maxOffset };
}
