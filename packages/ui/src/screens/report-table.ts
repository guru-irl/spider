import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { terminalOutput } from "../renderers/terminal-output.js";

export type ReportTableRow = readonly [workstream: string, state: string, action: string];
const headings: ReportTableRow = ["Workstream", "State", "Next action"];
const clean = (value: string) => terminalOutput(value, false).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim();

/** Only first fragments carry cells. Never recover a row from prose or partial JSON. */
export function reportTableRow(info: Readonly<Record<string, unknown>> | undefined): ReportTableRow | undefined {
  if (typeof info?.workstream !== "string" || typeof info.state !== "string") return;
  const state = clean(info.state);
  const action = typeof info.action === "string" ? clean(info.action) : "";
  return [clean(info.workstream), state.charAt(0).toUpperCase() + state.slice(1), action || "None recorded"];
}

export function renderReportTable(rows: readonly ReportTableRow[], width: number, muted: (text: string) => string): string[] {
  if (!rows.length || width < 1) return [];
  const longest = (column: number) => Math.max(visibleWidth(headings[column]), ...rows.map(row => visibleWidth(row[column])));
  // Leave the state intact and reserve two spaces between columns.
  const stateWidth = longest(1);
  const space = width - stateWidth - 4;
  // Keep at least 14 cells per flexible column so even “None recorded” fits.
  if (space < 28) {
    return rows.flatMap((row, i) => [
      ...(i ? [""] : []),
      ...row.flatMap((value, j) => wrapTextWithAnsi(`${muted(headings[j] + ":")} ${value}`, width)),
    ]);
  }
  const workWidth = Math.min(longest(0), Math.floor(space / 2));
  const pad = (value: string, size: number) => value + " ".repeat(Math.max(0, size - visibleWidth(value)) + 2);
  const line = (work: string, state: string, action: string) => (pad(work, workWidth) + pad(state, stateWidth) + action).trimEnd();
  const lines = [muted(line(...headings))];
  for (const [work, state, action] of rows) {
    const left = wrapTextWithAnsi(work, workWidth);
    const right = wrapTextWithAnsi(action, space - workWidth);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      lines.push(line(left[i] ?? "", i ? "" : state, right[i] ?? ""));
    }
  }
  return lines;
}
