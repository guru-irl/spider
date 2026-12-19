import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";
import { sectionRule } from "../renderers/types.js";
import type { LedgerPage, LedgerWork } from "./ledger.js";

const plain = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

function workLines(work: LedgerWork, theme: ThemeAdapter): string[] {
  const lines = [theme.fg("muted", work.state) + "  " + plain(work.goal)];
  switch (work.state) {
    case "Paused":
      if (work.due) lines.push(theme.fg("warning", "Resume due"));
      lines.push(`Paused: ${plain(work.reason)}`, `Resume: ${plain(work.resume)}`);
      break;
    case "Delivered": case "Abandoned":
      lines.push(`${work.state === "Delivered" ? "Outcome" : "Reason"}: ${plain(work.outcome)}`);
      break;
    default:
      lines.push(`Next: ${plain(work.next)}`);
  }
  lines.push(theme.fg("muted", `Latest: ${plain(work.latest)}`));
  if (work.skippedReview) lines.push(theme.fg("warning", "Duplicate review skipped"));
  return lines;
}

function groups(page: LedgerPage, theme: ThemeAdapter): string[][] {
  switch (page.kind) {
    case "details":
      return [[...workLines(page.work, theme), `Complete when: ${plain(page.completion)}`,
        ...page.workers.map(worker => `Worker: ${plain(worker)}`),
        ...page.blockers.map(reason => `Blocked: ${plain(reason)}`),
        ...page.links.map(link => `Link: ${plain(link)}`)]];
    case "steps": case "history": case "evidence":
      return page.rows.map(row => [plain(row.label), ...(row.reference ? [theme.fg("muted", plain(row.reference))] : [])]);
    default:
      return page.rows.map(row => workLines(row, theme));
  }
}

export function renderLedger(page: LedgerPage, index: number, canOpen: boolean, width: number, height: number,
  theme: ThemeAdapter, offset: number): { lines: string[]; maxOffset: number } {
  if (width <= 0 || height <= 0) return { lines: [], maxOffset: 0 };
  const pad = width >= 16 ? "  " : "";
  const inner = width - pad.length;
  const fit = (line: string) => truncateToWidth(pad + line, width, "…", true);
  const hint = (key: string, label: string) => theme.fg("accent", key) + theme.fg("muted", ` ${label}`);
  const { counts } = page;
  const title = page.kind[0].toUpperCase() + page.kind.slice(1);
  const header = [theme.bold(theme.fg("accent", `Ledger · ${title}`))];
  const filters = [hint("a", `Active ${counts.active}`), hint("p", `Paused ${counts.paused}`), hint("e", `Ended ${counts.ended}`)];
  const attention = [counts.due ? `${counts.due} due` : "", page.staleReport ? "Report stale" : ""].filter(Boolean);
  header.push(theme.fg("muted", `Owner: ${plain(page.owner)}`));
  if (attention.length) header.push(theme.fg("warning", attention.join(" · ")));
  if ("workId" in page) header.push(plain(page.goal));
  const full = filters.join("  ");
  const compact = [hint("a", String(counts.active)), hint("p", String(counts.paused)), hint("e", String(counts.ended))];
  header.push(sectionRule(theme, visibleWidth(full) <= inner ? full : compact.join("  "), inner));

  const keys = [hint("Esc", page.kind === "active" ? "close" : "back")];
  if (page.kind === "details") keys.unshift(hint("s", "steps"), hint("v", "evidence"), hint("h", "history"));
  else if (canOpen) keys.unshift(hint("Enter", "details"));
  if (page.previousCursor || page.nextCursor) keys.push(hint(`${page.previousCursor ? "←" : ""}${page.nextCursor ? "→" : ""}`, "page"));
  if (page.kind !== "details" && page.rows.length > 1) keys.push(hint("↑↓", "select"));

  const lines = header.slice(0, Math.max(0, height - 2)).map(fit);
  const items = groups(page, theme);
  const marker = theme.fg("accent", icon(theme.iconStyle, "select") + " ");
  const indent = " ".repeat(visibleWidth(marker));
  const body: string[] = [];
  let start = 0, end = 0;
  if (!items.length) body.push(theme.fg("muted", `No ${page.kind} items.`));
  for (const [i, group] of items.entries()) {
    if (i) body.push("");
    if (i === index) start = body.length;
    for (const [j, line] of group.entries()) {
      const wrapped = wrapTextWithAnsi(line, Math.max(1, inner - indent.length));
      for (const [k, part] of wrapped.entries()) {
        const selected = i === index && j === 0 && k === 0;
        body.push(selected ? marker + theme.bold(part) : indent + part);
      }
    }
    if (i === index) end = body.length;
  }
  // Keep the whole selection visible if it fits. Only scroll inside an oversized item.
  const room = height - lines.length;
  const footer = () => {
    const hints: string[] = [];
    for (const key of keys) {
      const last = hints.at(-1);
      if (last && visibleWidth(last + "   " + key) <= inner) hints[hints.length - 1] += "   " + key;
      else hints.push(key);
    }
    return hints.slice(0, room === 1 ? 0 : Math.max(1, room - 3));
  };
  let hints = footer();
  if (end - start > room - hints.length) {
    keys.unshift(hint("PgUp/PgDn", "scroll"));
    hints = footer();
  }
  const available = room - hints.length;
  const maxOffset = Math.max(0, end - start - available);
  const top = Math.min(start, Math.max(0, end - available)) + Math.max(0, Math.min(offset, maxOffset));
  lines.push(...body.slice(top, top + available).map(fit));
  while (lines.length < height - hints.length) lines.push("");
  lines.push(...hints.map(fit));
  return { lines, maxOffset };
}
