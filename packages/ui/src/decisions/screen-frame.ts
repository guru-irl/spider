import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";

export interface DecisionFramePorts {
  height(): number;
  theme: ThemeAdapter;
  projectPath: string;
  sessionName: string;
  shortcutHint?: string;
}

export type FrameBody = { top: number; height: number; margin: number };

export function renderDecisionFrame(
  width: number, ports: DecisionFramePorts, title: string, subtitle: string,
  keys: readonly (readonly [string, string])[], body: (rect: FrameBody) => string[],
): string[] {
  const height = ports.height();
  if (height <= 0 || width <= 0) return [];
  const { theme, projectPath, sessionName, shortcutHint } = ports;
  const margin = width >= 16 ? 2 : 0;
  const pad = " ".repeat(margin);
  const fit = (text: string) => truncateToWidth(pad + text, width, "…", true);
  const header = theme.bold(theme.fg("accent", title)) + (subtitle ? theme.fg("muted", ` · ${subtitle}`) : "");
  const rows = [fit(header)];
  if (height >= 6) rows.push("", fit(theme.fg("muted", [projectPath, sessionName].filter(Boolean).join(" · "))), "");
  const footerHeight = height >= 8 ? 2 : height >= 3 ? 1 : 0;
  rows.push(...body({ top: rows.length, height: height - rows.length - footerHeight, margin }));
  if (footerHeight === 2) {
    const label = "Open from chat: ";
    rows.push(shortcutHint && margin + label.length + shortcutHint.length <= width
      ? pad + theme.fg("dim", label) + theme.fg("accent", shortcutHint)
      : "");
  }
  if (footerHeight) rows.push(fit(keys.map(([key, hint]) => theme.fg("accent", key) + theme.fg("dim", ` ${hint}`)).join("   ")));
  return rows;
}
