import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { BAND_GLYPHS, icon, type IconRole } from "../icons.js";

export type WorkState = "Next" | "Ongoing" | "Blocked" | "Paused" | "Delivered" | "Abandoned";
export type StepProgress = { readonly done: number; readonly total: number };

const MARKS: Readonly<Record<WorkState, { role: IconRole; token: string }>> = {
  Blocked: { role: "warning", token: "warning" },
  Ongoing: { role: "running", token: "accent" },
  Next: { role: "open", token: "text" },
  Paused: { role: "paused", token: "muted" },
  Delivered: { role: "success", token: "success" },
  Abandoned: { role: "failure", token: "muted" },
};
const MAX_DOTS = 10;
const HINT_GAP = "   ";
const pad = (width: number) => " ".repeat(Math.max(0, width));

export const plain = (text: string): string => stripTerminalSequences(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim();

export const stateToken = (state: WorkState): string => MARKS[state].token;

/** Two cells in both icon styles, so titles line up whatever the state. */
export function stateMark(state: WorkState, theme: ThemeAdapter): string {
  const { role, token } = MARKS[state];
  const glyph = icon(theme.iconStyle, role);
  return theme.fg(token, glyph) + pad(2 - visibleWidth(glyph));
}

/** Plain text only. Stops at a word unless a single word fills the space. */
export function cutWords(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  const cropped = stripTerminalSequences(truncateToWidth(text, width - 1, ""));
  const space = cropped.lastIndexOf(" ");
  const whole = text[cropped.length] === " " || space <= 0 ? cropped : cropped.slice(0, space);
  return `${whole.replace(/[\s,;:.]+$/u, "")}…`;
}

export function progressDots({ done, total }: StepProgress, state: WorkState, theme: ThemeAdapter): string {
  if (total <= 0) return "";
  if (total > MAX_DOTS) return theme.fg("muted", `${done}/${total}`);
  const token = state === "Next" ? "accent" : stateToken(state);
  return (done ? theme.fg(token, "●".repeat(done)) : "") + (total > done ? theme.fg("dim", "○".repeat(total - done)) : "");
}

/** The right side stays whole. The left side gives up its space. */
export function workRow(left: string, right: string, width: number, theme: ThemeAdapter, selected = false): string {
  const inner = Math.max(0, width - 2);
  const side = visibleWidth(right);
  const room = Math.max(0, inner - (side ? side + 1 : 0));
  const body = truncateToWidth(left, room, "…", true) + (side ? ` ${right}` : "");
  if (!selected) return `  ${body}`;
  const selectedBody = `${theme.fg("accent", BAND_GLYPHS.bar)} ${body}`;
  // truncateToWidth can insert a full reset before padding and the right column.
  return selectedBody.split("\x1b[0m").map(part => theme.bg("selectedBg", part)).join("\x1b[0m");
}

export function fieldRows(label: string, text: string, width: number, column: number, theme: ThemeAdapter, token = "text"): string[] {
  if (!text) return [];
  const room = width - column;
  // Below a dozen cells a value column is harder to read than a stacked one.
  if (room < 12) return [theme.fg("muted", label), ...wrapTextWithAnsi(text, Math.max(1, width)).map(line => theme.fg(token, line))];
  return wrapTextWithAnsi(text, room).map((line, i) =>
    (i ? pad(column) : theme.fg("muted", label.padEnd(column))) + theme.fg(token, line));
}

export function keyRows(keys: readonly (readonly [key: string, label: string])[], width: number, theme: ThemeAdapter): string[] {
  const rows: string[] = [];
  for (const [key, label] of keys) {
    const hint = theme.fg("accent", key) + theme.fg("muted", ` ${label}`);
    const last = rows.at(-1);
    if (last && visibleWidth(last + HINT_GAP + hint) <= width) rows[rows.length - 1] = last + HINT_GAP + hint;
    else rows.push(hint);
  }
  return rows;
}
