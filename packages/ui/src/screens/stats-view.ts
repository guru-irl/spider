import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import type { StatsSummary } from "./stats-collect.js";
import { renderTable } from "../components/table.js";
import { CARD_TEXT_COLUMN, cardDetailIndent, sectionRule, fitResultLines, resultTrimmer } from "../renderers/types.js";

/** Render token savings, row counts, and per-model data. The call line supplies the title. */
export function renderStats(s: StatsSummary, theme: ThemeAdapter, width: number, expanded = false, transcript = false): string[] {
  const trim = resultTrimmer(expanded);
  const body: string[] = [];
  const indent = transcript ? cardDetailIndent() : "";
  const contentWidth = Math.max(1, width - indent.length);
  const rowCounts = Object.entries(s.rowCounts);
  const manyGroups = rowCounts.length > 0 || s.models.length > 0;
  if (!transcript || manyGroups) body.push(indent + sectionRule(theme, "token savings", contentWidth));
  body.push(trim(
    `${indent}${theme.fg("muted", "indexed chunks")} ${theme.fg("text", String(s.tokenSavings.indexedChunks))}  ` +
    `${theme.fg("muted", "est tokens saved")} ${theme.fg("success", String(s.tokenSavings.estTokensSaved))}`,
    width, ""));
  if (!transcript || rowCounts.length) body.push(indent + sectionRule(theme, "rows", contentWidth));
  for (const [k, v] of rowCounts) {
    body.push(trim(`${indent}${theme.fg("muted", k)} ${theme.fg("text", String(v))}`, width, ""));
  }
  if (s.models.length) {
    body.push(indent + sectionRule(theme, "models", contentWidth));
    const columns = [
      { header: "model" }, { header: "calls", align: "right" as const }, { header: "ok%", align: "right" as const },
      { header: "avgms", align: "right" as const }, { header: "tok", align: "right" as const },
    ];
    let rows = s.models.map((m) => [theme.modelName?.(m.model)?.trim() || m.model, String(m.calls), `${Math.round(m.okRate * 100)}`, String(m.avgMs), String(m.tokens)]);
    if (transcript) {
      const metricsWidth = columns.slice(1).reduce((sum, column, index) =>
        sum + Math.max(visibleWidth(column.header), ...rows.map(row => visibleWidth(row[index + 1]))), 0);
      const modelWidth = Math.max(1, contentWidth - metricsWidth - (columns.length - 1));
      rows = rows.map(([model, ...metrics]) => [truncateToWidth(model, modelWidth, "…"), ...metrics]);
    }
    body.push(...renderTable(theme, { columns, rows, width: contentWidth }, expanded && !transcript).map(row => indent + row));
  }
  return fitResultLines(body, width, expanded, transcript ? CARD_TEXT_COLUMN : undefined);
}

/** Component wrapper (cached by width) for mounting via ctx.ui.custom. */
export class StatsView {
  private cachedWidth = -1;
  private cachedLines: string[] = [];
  constructor(private summary: StatsSummary, private theme: ThemeAdapter) {}
  invalidate(): void { this.cachedWidth = -1; }
  render(width: number): string[] {
    if (width === this.cachedWidth) return this.cachedLines;
    this.cachedLines = renderStats(this.summary, this.theme, width);
    this.cachedWidth = width;
    return this.cachedLines;
  }
}
