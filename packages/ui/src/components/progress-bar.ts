// packages/ui/src/components/progress-bar.ts
import type { ThemeAdapter } from "../agents/types";

export function renderProgressBar(
  theme: ThemeAdapter,
  opts: { value: number; max: number; width: number; filled?: string; empty?: string; filledToken?: string; emptyToken?: string; reserveEmpty?: boolean },
): string {
  const { value, max, width } = opts;
  if (width < 1) return "";
  const filled = opts.filled ?? "█";
  const empty = opts.empty ?? "░";
  const ratio = max <= 0 ? 0 : Math.min(1, Math.max(0, value / max));
  const rounded = Math.round(ratio * width);
  const n = opts.reserveEmpty && ratio > 0 && ratio < 1 ? Math.min(width - 1, rounded) : rounded;
  return theme.fg(opts.filledToken ?? "accent", filled.repeat(n))
    + theme.fg(opts.emptyToken ?? "muted", empty.repeat(width - n));
}
