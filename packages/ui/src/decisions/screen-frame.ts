import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";

export interface DecisionFramePorts {
  height(): number;
  theme: ThemeAdapter;
  projectPath: string;
  sessionName: string;
  shortcutHint?: string;
}

export type FrameBody = { top: number; height: number; margin: number };
type FrameContent = { rows: string[]; canScroll: boolean };

export function renderDecisionFrame(
  width: number, ports: DecisionFramePorts, title: string, subtitle: string,
  keys: readonly (readonly [string, string])[], body: (rect: FrameBody) => FrameContent, context?: string,
): string[] {
  const height = ports.height();
  if (height <= 0 || width <= 0) return [];
  const { theme, shortcutHint } = ports;
  const margin = width >= 16 ? 2 : 0;
  const pad = " ".repeat(margin);
  const fit = (text: string) => truncateToWidth(pad + text, width, "…", true);
  const header = theme.bold(theme.fg("accent", title)) + (subtitle ? theme.fg("muted", ` · ${subtitle}`) : "");
  const rows = [fit(header)];
  if (context && height >= 7) rows.push("", fit(theme.fg("muted", context)), "");
  else if (height >= 5) rows.push("");
  const footerHeight = height >= 4 ? 2 : height >= 3 ? 1 : 0;
  const content = body({ top: rows.length, height: height - rows.length - footerHeight, margin });
  const end = content.canScroll ? content.rows.length : content.rows.findLastIndex(row => stripTerminalSequences(row).trim() !== "") + 1;
  rows.push(...content.rows.slice(0, end));
  if (footerHeight) {
    if (footerHeight === 2) rows.push("");
    const separator = "   ";
    const keyHint = ([key, hint]: readonly [string, string]) => theme.fg("accent", key) + theme.fg("dim", ` ${hint}`);
    const fits = (line: string) => margin + visibleWidth(line) <= width;
    const close = keyHint(["Esc", "close"]);
    const withShortcut = shortcutHint ? [close, keyHint([shortcutHint, "open from chat"])].join(separator) : close;
    const end = fits(withShortcut) ? withShortcut : close;
    const hints = keys.map(keyHint);
    while (hints.length && !fits([...hints, end].join(separator))) hints.pop();
    rows.push(fit([...hints, end].join(separator)));
  }
  // Even when the footer follows a short report, cover the rest of the transcript.
  while (rows.length < height) rows.push("");
  return rows;
}
