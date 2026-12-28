import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";
import { longAge } from "./age.js";
import { renderReportTable, type ReportTableRow } from "./report-table.js";
import { cutWords, fieldRows, keyRows, plain, stateMark, stateToken, workRow, type StepProgress, type WorkState } from "./work-rows.js";

export const briefingOrder = ["Blocked", "Ongoing", "Next", "Delivered", "Paused"] as const;
export type StatusHint = readonly [key: string, label: string];
export interface StatusItem {
  lines: string[];
  at?: number;
  group?: string;
  decision?: string;
  work?: {
    state: WorkState;
    dueAt?: number;
    progress?: StepProgress & { firstOpen?: string };
    goal: string;
    links?: number;
    blocker?: string;
    next?: string;
    outcome?: string;
    resume?: string;
  };
}

export interface StatusPage {
  title: string;
  at?: number;
  earlier?: boolean;
  progress?: string;
  warnings: string[];
  overview?: string;
  totals?: Partial<Record<WorkState, number>>;
  pausedTotal?: number;
  unchangedPauses?: number;
  closedItems?: number;
  table?: ReportTableRow[];
  items: StatusItem[];
  hints: StatusHint[];
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const utcDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const time = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const cutStatus = (text: string, width: number) => visibleWidth(text.split(" ", 1)[0]) > width ? "…" : cutWords(text, width);

function splitSentences(text: string): string[] {
  const parts: string[] = [];
  for (const { segment } of sentences.segment(text)) {
    // The segmenter can split after these abbreviations before an uppercase word.
    if (parts.length && /\b(?:e\.g\.|i\.e\.)\s*$/iu.test(parts.at(-1)!)) parts[parts.length - 1] += segment;
    else parts.push(segment);
  }
  return parts.map(part => part.trim());
}

function localTime(at: number) {
  return `${date.format(at)}, ${time.format(at)}`;
}


function pack(parts: readonly string[], width: number): string[] {
  const lines: string[] = [];
  for (const part of parts) {
    const last = lines.at(-1);
    if (last && visibleWidth(last + "   " + part) <= width) lines[lines.length - 1] += "   " + part;
    else lines.push(part);
  }
  return lines;
}

const compactHints: Readonly<Record<string, string>> = {
  "open in Ledger": "Ledger", blockers: "blocks",
};

function footer(hints: readonly StatusHint[], width: number, theme: ThemeAdapter): string[] {
  let keys = hints;
  for (const key of ["l", "p"]) {
    const rows = keyRows(keys, width, theme);
    if (rows.length <= 2) return rows;
    keys = keys.filter(([hint]) => hint !== key);
  }
  const rows = keyRows(keys, width, theme);
  if (rows.length <= 2) return rows;
  // Keep page, scroll, refresh and exit actions when labels need shortening.
  const short = keys.map(([key, label]) => [key, compactHints[label] ?? label] as const);
  while (keyRows(short, width, theme).length > 2) {
    const drop = short.findLastIndex(([key]) => !["r", "Esc", "PgDn", "←", "→", "←→"].includes(key));
    if (drop === -1) break;
    short.splice(drop, 1);
  }
  return keyRows(short, width, theme);
}

/** No destinations, cursors or authorization data in the render model. */
export function renderLedgerStatus(page: StatusPage, index: number, offset: number, width: number, height: number,
  theme: ThemeAdapter, now: number): {
  lines: string[]; minOffset: number; maxOffset: number; pageSize: number;
} {
  if (width < 16 || height < 4) return { lines: width > 0 && height > 0 ? [cutWords(plain(page.title), width)] : [], minOffset: 0, maxOffset: 0, pageSize: 1 };
  const inner = width - 4;
  const indent = "  ";
  // Pre-fit coloured content before workRow applies the selection background.
  // ANSI truncation can insert a full reset which would clear that background.
  const row = (left = "", right = "", selected = false) => workRow(left, right ? right + indent : " ", width, theme, selected);
  const wrap = (text: string, cells = inner) => wrapTextWithAnsi(plain(text), cells);
  const reportText = (text: string) => plain(text).replace(/\*\*/gu, "");
  const title = plain(page.title);
  const stamp = page.progress ?? (page.at === undefined ? "" : page.earlier ? `${localTime(page.at)}   earlier report` : longAge(page.at, now));
  const stampFits = stamp && visibleWidth(stamp) + visibleWidth(title) + 1 <= inner;
  // The Ledger screen leaves the same row free, so the title stays put between the two.
  const header = height >= 18 ? [row()] : [];
  header.push(row(theme.bold(theme.fg("accent", cutWords(title, inner))), stampFits ? theme.fg("muted", stamp) : ""));
  if (stamp && !stampFits) header.push(...wrap(stamp).map(text => row(theme.fg("muted", text))));
  header.push(...pack(page.warnings.map(value => theme.fg("warning", cutWords(plain(value), inner))), inner).map(text => row(text)));

  const compact = height < 25;
  const body: string[] = compact ? [] : [row()];
  if (page.overview !== undefined) {
    const [lead, ...rest] = splitSentences(reportText(page.overview));
    if (lead) body.push(...wrap(lead).map(line => row(theme.bold(line))));
    if (rest.length) body.push(...wrap(rest.join(" ")).map(line => row(line)));
    if (!compact) body.push(row());
  }
  const counts = new Map<WorkState, number>();
  for (const { work } of page.items) if (work) counts.set(work.state, (counts.get(work.state) ?? 0) + 1);
  for (const state of briefingOrder) if (page.totals?.[state] !== undefined) counts.set(state, page.totals[state]);
  if (page.pausedTotal !== undefined) counts.set("Paused", page.pausedTotal);
  const status = briefingOrder.flatMap(state => {
    const count = counts.get(state);
    return count ? [stateMark(state, theme) + theme.fg(stateToken(state), `${count} ${state.toLowerCase()}`)] : [];
  });
  if (status.length) {
    body.push(...pack(status, inner).map(line => row(line)));
    if (!compact) body.push(row());
  }
  body.push(row(theme.fg("borderMuted", "─".repeat(inner))));
  if (!compact) body.push(row());
  if (page.table?.length) body.push(...renderReportTable(page.table, inner, text => theme.fg("muted", text)).map(line => row(line)), row());

  let start = 0, end = 0;
  for (const [i, item] of page.items.entries()) {
    const selected = i === index;
    const { work, lines, at, group, decision } = item;
    if (group && group !== page.items[i - 1]?.group) {
      if (i) body.push(row());
      body.push(row(theme.bold(theme.fg("muted", group)), theme.fg("muted", String(page.items.filter(item => item.group === group).length))));
    }
    if (selected) start = body.length;
    if (decision !== undefined) {
      const glyph = icon(theme.iconStyle, "decision");
      const mark = theme.fg("warning", glyph) + " ".repeat(Math.max(0, 2 - visibleWidth(glyph)));
      const titleWidth = Math.max(1, inner - 2 - 1 - visibleWidth("decision"));
      const title = plain(decision);
      const headings = selected ? wrap(title, titleWidth) : [cutStatus(title, titleWidth)];
      for (const [n, heading] of headings.entries()) {
        body.push(row((n ? indent : mark) + theme.bold(heading), n ? "" : theme.fg("muted", "decision"), selected));
      }
    } else if (work) {
      const links = work.links ? countLabel(work.links, "link") : "";
      const when = work.dueAt === undefined ? "" : (/^\d{4}-\d\d-\d\d$/u.test(work.resume ?? "") ? utcDate : date).format(work.dueAt);
      const steps = work.progress?.total ? `${work.progress.done} of ${work.progress.total}` : "";
      const right = group ? when || steps || (selected ? links : "") : links;
      const mark = stateMark(work.state, theme);
      const titleWidth = Math.max(1, inner - visibleWidth(mark) - (right ? visibleWidth(right) + 1 : 0));
      const title = plain(work.goal);
      const headings = selected ? wrap(title, titleWidth) : [cutStatus(title, titleWidth)];
      for (const [n, heading] of headings.entries()) {
        body.push(row((n ? indent : mark) + theme.bold(heading), n || !right ? "" : theme.fg("muted", right), selected));
      }
      if (selected && (when || steps) && links) body.push(row(indent + theme.fg("muted", links), "", selected));
      if (work.progress?.firstOpen) {
        const step = plain(work.progress.firstOpen);
        if (selected) body.push(...fieldRows("Step", step, inner - 2, 12, theme).map(line => row(indent + line, "", true)));
        else body.push(row(indent + theme.fg("muted", cutStatus(step, inner - 2))));
      }
      if (work.state === "Paused") {
        if (selected || (!group && /^\d{4}-\d\d-\d\d/u.test(work.resume ?? "") && Date.parse(work.resume!) <= now)) {
          if (selected && lines.length && plain(lines.join(" ")) !== plain(work.blocker ?? "")) {
            body.push(...wrap(lines.join(" "), inner - 2).map(line => row(indent + line, "", selected)));
          }
          for (const [label, value] of [["Reason", work.blocker], ["Resumes when", work.resume]] as const) {
            body.push(...fieldRows(label, plain(value ?? ""), inner - 2, 14, theme).map(line => row(indent + line, "", selected)));
          }
        }
      } else if (selected || !group) {
        const fields = [
          ["Blocked by", plain(work.blocker ?? ""), "warning"], ["Next", plain(work.next ?? ""), "text"],
          ["Outcome", plain(work.outcome ?? ""), "text"], ["Resumes when", plain(work.resume ?? ""), "text"],
        ] as const;
        const compare = (text: string) => text.replace(/[.!?]+$/u, "");
        const repeated = new Set(fields.flatMap(([label, text]) => text ? [compare(text), `${label}: ${compare(text)}`] : []));
        // Skip stored text that only repeats the outcome or blocker row below.
        const known = plain((work.state === "Delivered" ? work.outcome : work.state === "Blocked" ? work.blocker : "") ?? "");
        const text = plain(lines.join(" "));
        const prose = known.startsWith(text.replace(/…$/u, "").trimEnd())
          ? "" : splitSentences(text).filter(sentence => !repeated.has(compare(sentence))).join(" ");
        if (prose) body.push(...wrap(prose, inner - 2).map(line => row(indent + line, "", selected)));
        for (const [label, text, token] of fields) {
          body.push(...fieldRows(label, text, inner - 2, label === "Resumes when" ? 14 : 12, theme, token)
            .map(line => row(indent + line, "", selected)));
        }
      }
    } else {
      if (at !== undefined) body.push(row(theme.fg("muted", localTime(at)), "", selected));
      for (const [j, value] of lines.entries()) {
        const wrapped = wrap(value);
        body.push(...wrapped.map(line => row(j === 0 ? theme.bold(line) : line, "", selected)));
      }
    }
    if (selected) end = body.length;
    if (!group && work?.state !== "Paused") body.push(row());
  }
  if (page.unchangedPauses) body.push(row(stateMark("Paused", theme) + theme.fg("muted", countLabel(page.unchangedPauses, "unchanged pause"))));
  if (page.closedItems) body.push(row(theme.fg("muted", countLabel(page.closedItems, "closed item"))));

  const head = header.slice(0, height - 3);
  const layout = (hintRows: string[]) => {
    const available = height - head.length - hintRows.length;
    const last = Math.max(0, body.length - available);
    // Opening a page starts at its summary, even if the first item is far below it.
    const base = index === 0 ? 0 : Math.min(last, Math.max(0, Math.min(start, end - available)));
    return { available, last, base, top: Math.max(0, Math.min(last, base + offset)) };
  };
  let hints = footer(page.hints, inner, theme).map(line => row(line));
  let { available, last, base, top } = layout(hints);
  if (top < last) {
    const keys = [...page.hints];
    const exit = keys.findIndex(([key]) => key === "Esc");
    keys.splice(exit < 0 ? keys.length : exit, 0, ["PgDn", "more"]);
    hints = footer(keys, inner, theme).map(line => row(line));
    ({ available, last, base, top } = layout(hints));
  }
  const lines = [...head, ...body.slice(top, top + available)];
  while (lines.length < height - hints.length) lines.push(row());
  lines.push(...hints);
  return { lines, minOffset: -base, maxOffset: last - base, pageSize: Math.max(1, available - 1) };
}
