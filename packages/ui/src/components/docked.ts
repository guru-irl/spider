import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { BAND_GLYPHS } from "../icons.js";
import { compactCount, introDuration, type IntroTheme } from "./intro-header.js";
import { SPIN } from "./intro-web.js";

export interface DockedUsage {
  credits: number | null;
  calls: number;
  unpricedCalls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
}

export interface DockedFacts {
  sessionName?: string;
  creditLabel?: string;
  changes: { added: number; removed: number; partial: boolean };
  timeMs: number;
  compactions: number;
  historyUnavailable?: boolean;
  usage?: DockedUsage;
}

export function renderDocked(width: number, theme: IntroTheme, facts: DockedFacts): string[] {
  const { changes, timeMs, compactions, usage } = facts;
  const margin = width >= 24 ? 2 : 0;
  const strip = Math.min(96, width - 2 * margin);
  if (strip <= 0) return [];
  const artWidth = 20;
  const side = strip >= 54;
  const artLeft = side ? 2 : Math.max(0, Math.floor((strip - artWidth) / 2));
  const textLeft = side ? artWidth + 5 : strip > 4 ? 2 : 0;
  const textWidth = Math.max(1, strip - textLeft - (strip > 4 ? 1 : 0));
  const fg = theme.fg.bind(theme);
  const bold = theme.bold.bind(theme);
  const dim = (text: string) => fg("dim", text);
  const rows: [label: string, value: string, details?: string][] = [
    ["Changes", fg("success", bold(`+${changes.added}`)) + " " + fg("error", bold(`−${changes.removed}`)), changes.partial ? "(partial)" : undefined],
  ];
  if (usage?.calls) {
    if (facts.creditLabel) rows.push(["AI credits", bold(facts.creditLabel)]);
    rows.push(["Tokens in", bold(compactCount(usage.input + usage.cacheRead + usage.cacheWrite)),
      `(${compactCount(usage.cacheRead)} cached, ${compactCount(usage.cacheWrite)} written)`]);
    rows.push(["Tokens out", bold(compactCount(usage.output)),
      usage.reasoning !== null ? `(${compactCount(usage.reasoning)} reasoning)` : undefined]);
  }
  if (facts.historyUnavailable) rows.push(["History", bold("history unavailable")]);
  else if (compactions) rows.push(["Compactions", fg("accent", bold(String(compactions)))]);
  const lines = [...wrapTextWithAnsi(bold(facts.sessionName || "Session ended"), textWidth), dim(introDuration(timeMs)), ""];
  for (const [label, value, details] of rows) {
    const pair = fg("muted", label.padEnd(13)) + value;
    if (details && visibleWidth(pair) + details.length + 1 <= textWidth) lines.push(pair + " " + dim(details));
    else {
      lines.push(...wrapTextWithAnsi(pair, textWidth));
      if (details) lines.push(...wrapTextWithAnsi(dim(details), textWidth));
    }
  }
  const bg = theme.colors.customMessageBg;
  const tint = (text: string, width: number) => theme.style(truncateToWidth(text, width, "", true), { bg });
  const art = strip >= artWidth ? SPIN.draw(theme, artWidth, SPIN.frames.length - 1) : [];
  const first = art.findIndex(line => stripTerminalSequences(line).trim().length > 0);
  const last = art.findLastIndex(line => stripTerminalSequences(line).trim().length > 0);
  const image = first < 0 ? [] : art.slice(first, last + 1).map(line => tint("", artLeft) + tint(line, artWidth));
  const height = Math.max(lines.length, image.length);
  const content = side ? Array.from({ length: height }, (_, i) => {
    const imageRow = image[i - Math.floor((height - image.length) / 2)] ?? "";
    const line = lines[i - Math.floor((height - lines.length) / 2)] ?? "";
    const painted = visibleWidth(imageRow);
    return imageRow + tint(" ".repeat(textLeft - painted) + line, strip - painted);
  }) : [
    ...image.map(line => line + tint("", strip - visibleWidth(line))),
    ...lines.map(line => tint(" ".repeat(textLeft) + line, strip)),
  ];
  const edge = (glyph: string) => theme.style(glyph.repeat(strip), { fg: bg });
  const indent = " ".repeat(margin);
  return [edge(BAND_GLYPHS.top), ...content, edge(BAND_GLYPHS.bottom)].map(line => indent + line);
}
