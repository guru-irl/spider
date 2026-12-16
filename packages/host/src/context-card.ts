import { visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { cardDetailIndent } from "@spider/ui";
import type { registerCompaction } from "./compaction/index.js";

type ContextReport = ReturnType<ReturnType<typeof registerCompaction>>;
type CardTheme = { fg(token: string, text: string): string; orange(text: string): string };

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function shortCount(value: number | null): string {
  if (value === null) return "unknown";
  if (value < 1000) return String(value);
  const [divisor, suffix, digits] = value < 1_000_000 ? [1000, "k", 1] as const : [1_000_000, "M", 2] as const;
  return `${Number((value / divisor).toFixed(digits))}${suffix}`;
}

/** Details are saved in the transcript, so tolerate missing fields in old or partial results. */
export function renderContextCard(value: unknown, expanded: boolean, theme: CardTheme): Component {
  const report = (value && typeof value === "object" ? value : {}) as Partial<ContextReport>;
  const tokens = number(report.tokens);
  const window = number(report.contextWindow);
  const percent = number(report.percent);
  const thresholds = report.thresholds && typeof report.thresholds === "object" ? report.thresholds : null;
  const stage = ["below", "checkpoint", "warning", "compact", "unconfigured", "unknown"].includes(String(report.stage))
    ? report.stage! : "unknown";
  const paint = (text: string) => stage === "warning" ? theme.orange(text)
    : theme.fg(stage === "checkpoint" ? "warning" : stage === "compact" ? "error" : "text", text);
  const threshold = (key: "idle" | "checkpoint" | "warning" | "compact") => number(thresholds?.[key]);
  const next = stage === "below" ? (threshold("checkpoint") !== null ? "checkpoint" : "compact")
    : stage === "checkpoint" ? (threshold("warning") !== null ? "warning" : "compact")
    : stage === "warning" ? "compact" : null;
  const nextValue = next ? threshold(next) : null;
  const hint = !thresholds ? "Compaction threshold not configured"
    : percent === null ? "" : stage === "compact" && threshold("compact") !== null ? `Compact at ${threshold("compact")}% reached`
    : next && nextValue !== null ? `Next: ${next} at ${nextValue}%` : "";
  const exact = (n: number | null) => n === null ? "unknown" : n.toLocaleString("en-US", { maximumFractionDigits: 20 });

  return {
    render(width: number): string[] {
      if (width <= 0) return [];
      const indent = width > visibleWidth(cardDetailIndent()) ? cardDetailIndent() : "";
      const available = width - visibleWidth(indent);
      const rows: string[] = [];
      const add = (line: string) => {
        for (const part of wrapTextWithAnsi(line, available)) rows.push(indent + part);
      };
      if (percent === null) {
        add(theme.fg("muted", "Usage unavailable"));
      } else {
        const stats = `${paint(`${percent.toFixed(1)}%`)}   ${theme.fg("muted", `${shortCount(tokens)} / ${shortCount(window)} tokens`)}`;
        const spaceForBar = available - visibleWidth(stats) - 2;
        const barWidth = spaceForBar >= 4 ? Math.min(16, spaceForBar) : Math.min(16, available);
        const filled = Math.round(barWidth * Math.min(percent, 100) / 100);
        const bar = paint("█".repeat(filled)) + theme.fg("dim", "░".repeat(barWidth - filled));
        if (spaceForBar >= 4) add(`${bar}  ${stats}`);
        else { add(bar); add(stats); }
      }
      if (hint) add(theme.fg("muted", hint));
      if (expanded) {
        add(theme.fg("muted", `Exact: ${exact(tokens)} / ${exact(window)} tokens`));
        if (percent !== null) add(theme.fg("muted", `Percent: ${percent}%`));
        if (thresholds) {
          const parts = (["idle", "checkpoint", "warning", "compact"] as const)
            .flatMap(key => threshold(key) === null ? [] : [`${key} ${threshold(key)}%`]);
          add(theme.fg("muted", `Thresholds: ${parts.length ? parts.join(" · ") : "unknown"}`));
        }
        add(theme.fg("muted", `Stage: ${stage}`));
      }
      return rows;
    },
    invalidate() {},
  };
}
