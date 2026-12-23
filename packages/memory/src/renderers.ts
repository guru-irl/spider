import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { CARD_TEXT_COLUMN, cardDetailIndent, cardMarker, fitResultLines, icon, renderErrorResult, statusIcon, type Component, type ThemeAdapter } from "@spider/ui";
import type { MemoryRecord } from "./types";
import type { Match } from "./recall";
import type { StageResult } from "./staging";

const plainTheme: ThemeAdapter = { fg: (_token, text) => text, bg: (_token, text) => text, bold: text => text, glyph: icon("text", "spider") };
const uuid = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu;
const colors = new Map<string, string>([
  ["preference", "#c792ea"], ["convention", "#8be9fd"], ["tool-quirk", "#ffb86c"],
  ["failure", "error"], ["correction", "warning"], ["insight", "success"],
]);

export function renderMemoryCategoryPill(theme: ThemeAdapter, category: string): string {
  return theme.pill?.(colors.get(category) ?? "muted", category) ?? ` ${category} `;
}

/** The category is inline metadata; wrapped content returns to the card text column. */
function memoryRows(prefix: string, text: string, width: number, expanded: boolean): string[] {
  const column = visibleWidth(prefix);
  if (!expanded || width <= column) return fitResultLines([prefix + text], width, expanded, CARD_TEXT_COLUMN);
  // Reserve the space taken by the pill on the first row only, then paint it back in.
  const offset = " ".repeat(column - CARD_TEXT_COLUMN);
  const [first = "", ...rest] = wrapTextWithAnsi(offset + text, width - CARD_TEXT_COLUMN);
  return [prefix + first.slice(offset.length), ...rest.filter(line => stripTerminalSequences(line).trim()).map(line => cardDetailIndent() + line)];
}

export function renderRememberResult(
  r: (Partial<StageResult> & { content?: string; category?: string; scope?: string; source?: string; message?: string; error?: string; archived?: string[] }) | null | undefined,
  expanded = false,
  theme: ThemeAdapter = plainTheme,
): Component {
  if (r?.error || !r?.status) {
    const message = (r?.error || r?.message || "Remember failed (no status or error message)").replace(uuid, "memory entry");
    return { render: width => renderErrorResult(message, { theme, width, expanded }) };
  }
  const status = r.status === "active" ? "ok" : r.status === "staged" ? "off" : "warn";
  const outcome = r.status === "active" ? (r.archived?.length ? "superseded" : "stored") : r.status;
  const meta = [r.category ? renderMemoryCategoryPill(theme, r.category) : "", r.scope ? theme.fg("dim", r.scope) : "", theme.fg("muted", outcome)].filter(Boolean).join(" ");
  const reason = r.reason && !r.message ? ` · ${theme.fg("muted", `reason: ${r.reason.replace(uuid, "memory entry")}`)}` : "";
  const marker = cardMarker(statusIcon(theme, status), r.category ? 1 : 0);
  const body = [`${marker}${meta}${reason}`];
  const indent = cardDetailIndent();
  if (r.content) {
    const preview = r.content.trim().replace(/\s+/gu, " ");
    body.push(indent + theme.fg("toolOutput", expanded ? r.content : preview.length > 160 ? preview.slice(0, 159) + "…" : preview));
  }
  if (r.message) {
    // The agent keeps the reviewed-write diagnostic verbatim, including its UUIDs.
    const note = r.message.replace(/(?: as |; uuid: )(?=[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b)[\da-f-]+/giu, "")
      .replace(uuid, "memory entry");
    body.push(indent + theme.fg("muted", note));
  }
  return { render: width => fitResultLines(body, width, expanded, CARD_TEXT_COLUMN) };
}

export function renderRecallResult(recs: Array<MemoryRecord & { match?: Match }>, expanded = false, theme: ThemeAdapter = plainTheme): Component {
  return { render: width => {
    if (!recs.length) return fitResultLines([cardDetailIndent() + theme.fg("muted", "(no matches)")], width, expanded, CARD_TEXT_COLUMN);
    const max = Math.max(visibleWidth("tool-quirk"), ...recs.map(r => visibleWidth(r.category)));
    const rows = recs.flatMap(r => {
      const prefix = `${cardDetailIndent().slice(1)}${renderMemoryCategoryPill(theme, r.category)}${" ".repeat(max - visibleWidth(r.category))} `;
      const text = theme.fg("toolOutput", r.content) + (r.link ? theme.fg("dim", ` (${r.link})`) : "")
        + (r.match && r.match !== "words and meaning" ? theme.fg("dim", ` (${r.match})`) : "");
      return memoryRows(prefix, text, width, expanded);
    });
    rows.push(cardDetailIndent() + theme.fg("dim", `${recs.length} match${recs.length === 1 ? "" : "es"}`));
    return fitResultLines(rows, width, expanded, CARD_TEXT_COLUMN);
  } };
}

export function renderPending(recs: Array<MemoryRecord & { origin?: string }>, expanded = false, theme: ThemeAdapter = plainTheme): Component {
  return { render: width => {
    if (!recs.length) return fitResultLines([cardDetailIndent() + theme.fg("muted", "(nothing pending)")], width, expanded, CARD_TEXT_COLUMN);
    const max = Math.max(visibleWidth("tool-quirk"), ...recs.map(r => visibleWidth(r.category)));
    const rows = [cardDetailIndent() + theme.fg("muted", `${recs.length} pending`)];
    for (const r of recs) {
      const prefix = `${cardMarker(statusIcon(theme, "off"), 1)}${renderMemoryCategoryPill(theme, r.category)}${" ".repeat(max - visibleWidth(r.category))} `;
      const origin = r.origin ? theme.fg("muted", `From ${r.origin}: `) : "";
      rows.push(...memoryRows(prefix, origin + theme.fg("toolOutput", r.content), width, expanded));
    }
    return fitResultLines(rows, width, expanded, CARD_TEXT_COLUMN);
  } };
}
