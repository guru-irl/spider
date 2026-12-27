import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { longAge } from "./age.js";
import { renderReportTable, type ReportTableRow } from "./report-table.js";
import { cutWords, fieldRows, keyRows, plain, stateMark, stateToken, workRow, type WorkState } from "./work-rows.js";

export const briefingOrder = ["Blocked", "Ongoing", "Next", "Delivered", "Paused"] as const;
export type StatusHint = readonly [key: string, label: string];
export interface StatusItem {
  lines: string[];
  at?: number;
  work?: {
    state: WorkState;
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
  openDecisions?: number;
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
const time = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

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
  theme: ThemeAdapter, now: number, decisionPill: (label: string) => string): {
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

  const body: string[] = [row()];
  if (page.overview !== undefined) {
    const [lead, ...rest] = splitSentences(reportText(page.overview));
    if (lead) body.push(...wrap(lead).map(line => row(theme.bold(line))));
    if (rest.length) body.push(...wrap(rest.join(" ")).map(line => row(line)));
    body.push(row());
  }
  const counts = new Map<WorkState, number>();
  for (const { work } of page.items) if (work) counts.set(work.state, (counts.get(work.state) ?? 0) + 1);
  for (const state of briefingOrder) if (page.totals?.[state] !== undefined) counts.set(state, page.totals[state]);
  if (page.pausedTotal !== undefined) counts.set("Paused", page.pausedTotal);
  const status = briefingOrder.flatMap(state => {
    const count = counts.get(state);
    return count ? [stateMark(state, theme) + theme.fg(stateToken(state), `${count} ${state.toLowerCase()}`)] : [];
  });
  if (page.openDecisions) {
    const label = `${countLabel(page.openDecisions, "decision")} waiting for you`;
    status.push(decisionPill(` ${cutWords(label, inner - 2)} `));
  }
  if (status.length) body.push(...pack(status, inner).map(line => row(line)), row());
  body.push(row(theme.fg("borderMuted", "─".repeat(inner))), row());
  if (page.table?.length) body.push(...renderReportTable(page.table, inner, text => theme.fg("muted", text)).map(line => row(line)), row());

  let start = 0, end = 0;
  for (const [i, item] of page.items.entries()) {
    const selected = i === index;
    if (selected) start = body.length;
    const { work, lines, at } = item;
    if (work) {
      const links = work.links ? countLabel(work.links, "link") : "";
      const mark = stateMark(work.state, theme);
      const titleWidth = inner - visibleWidth(mark) - (links ? visibleWidth(links) + 1 : 0);
      const title = plain(work.goal);
      const headings = selected ? wrap(title, titleWidth) : [cutWords(title, titleWidth)];
      for (const [n, heading] of headings.entries()) {
        body.push(row((n ? indent : mark) + theme.bold(heading), n || !links ? "" : theme.fg("muted", links), selected));
      }
      if (work.state === "Paused") {
        for (const [label, value] of [["Reason", work.blocker], ["Resumes when", work.resume]] as const) {
          if (value) body.push(...fieldRows(label, plain(value), inner - 2, 14, theme).map(line => row(indent + line, "", selected)));
        }
      } else {
        const fields = [
          ["Blocked by", plain(work.blocker ?? ""), "warning"], ["Next", plain(work.next ?? ""), "text"],
          ["Outcome", plain(work.outcome ?? ""), "text"], ["Resumes when", plain(work.resume ?? ""), "text"],
        ] as const;
        const compare = (text: string) => (work.state === "Blocked" ? text.replace(/^Waiting for:\s*/iu, "Waiting for ") : text)
          .replace(/[.!?]+$/u, "");
        const repeated = new Set(fields.flatMap(([label, text]) => text ? [compare(text), `${label}: ${compare(text)}`] : []));
        if (work.state === "Blocked" && work.blocker) {
          for (const sentence of splitSentences(plain(work.blocker))) repeated.add(compare(sentence));
        }
        const text = plain(lines.join(" "));
        const prose = work.state === "Delivered" && work.outcome && plain(work.outcome).startsWith(text.replace(/…$/u, "").trimEnd())
          ? "" : splitSentences(text).filter(sentence => {
            const value = compare(sentence);
            if (repeated.has(value)) return false;
            const prefix = work.state === "Blocked" && value.endsWith("…") ? value.slice(0, -1).trimEnd() : "";
            return !prefix || ![...repeated].some(field => field.startsWith(prefix));
          }).join(" ");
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
    if (work?.state !== "Paused") body.push(row());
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
