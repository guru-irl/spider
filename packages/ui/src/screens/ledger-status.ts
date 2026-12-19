import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";
import { sectionRule } from "../renderers/types.js";
import { renderReportTable, type ReportTableRow } from "./report-table.js";

export interface StatusPage {
  title: string;
  context: string[];
  table?: { afterOverview: boolean; rows: ReportTableRow[] };
  items: { lines: string[] }[];
  hints: string[];
}

const plain = (text: string) => stripTerminalSequences(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");

/** No destinations, cursors or authorization data in the render model. */
export function renderLedgerStatus(page: StatusPage, index: number, offset: number, width: number, height: number, theme: ThemeAdapter): { lines: string[]; maxOffset: number } {
  if (width < 1 || height < 1) return { lines: [], maxOffset: 0 };
  const pad = width >= 16 ? "  " : "";
  const inner = width - pad.length;
  const fit = (line: string) => truncateToWidth(pad + line, width, "…", true);
  const header = [sectionRule(theme, plain(page.title), inner), ...page.context.map(line => theme.fg("muted", plain(line)))];
  const lines = header.slice(0, Math.max(0, height - 3)).map(fit);
  const marker = theme.fg("accent", icon(theme.iconStyle, "select") + " ");
  const indent = " ".repeat(visibleWidth(marker));
  const body: string[] = [];
  const contentWidth = Math.max(1, inner - indent.length);
  // Scroll the table with the first item without creating another keyboard target.
  const table = page.table ? renderReportTable(page.table.rows, contentWidth, text => theme.fg("muted", text))
    .map(line => indent + line) : [];
  let start = 0, end = 0;
  for (const [i, item] of page.items.entries()) {
    if (i) body.push("");
    if (i === index) start = body.length;
    if (!i && table.length && !page.table?.afterOverview) body.push(...table, "");
    const firstLine = body.length;
    for (const line of item.lines) {
      for (const part of wrapTextWithAnsi(plain(line), contentWidth)) {
        body.push(i === index && body.length === firstLine ? marker + theme.bold(part) : indent + part);
      }
    }
    if (!i && page.table?.afterOverview) body.push("", ...table);
    if (i === index) end = body.length;
  }
  const room = height - lines.length;
  const footer: string[] = [];
  for (const hint of page.hints) {
    const last = footer.at(-1);
    if (last && visibleWidth(last + "   " + hint) <= inner) footer[footer.length - 1] += "   " + hint;
    else if (footer.length < Math.min(3, room - 1)) footer.push(hint);
  }
  const available = room - footer.length;
  const maxOffset = Math.max(0, end - start - available);
  const top = Math.min(start, Math.max(0, end - available)) + Math.min(offset, maxOffset);
  lines.push(...body.slice(top, top + available).map(fit));
  while (lines.length < height - footer.length) lines.push("");
  lines.push(...footer.map(line => fit(theme.fg("dim", line))));
  return { lines, maxOffset };
}
