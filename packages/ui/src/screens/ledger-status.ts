import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";
import { sectionRule } from "../renderers/types.js";

export interface StatusPage {
  title: string;
  context: string[];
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
  let start = 0, end = 0;
  for (const [i, item] of page.items.entries()) {
    if (i) body.push("");
    if (i === index) start = body.length;
    for (const line of item.lines) {
      for (const part of wrapTextWithAnsi(plain(line), Math.max(1, inner - indent.length))) {
        body.push(i === index && body.length === start ? marker + theme.bold(part) : indent + part);
      }
    }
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
