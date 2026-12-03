import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";

export type StatusPullRequest = { label: string; title: string | null; url: string; draft: boolean; fallback?: string; pending?: boolean };

export function renderStatusPullRequest({ label, title, url, draft, fallback, pending }: StatusPullRequest, width: number, theme: Pick<ThemeAdapter, "fg">): string {
  const prefix = `${label} `;
  const room = width - visibleWidth(prefix);
  if (room <= 0) return theme.fg(title === null ? "dim" : "muted", truncateToWidth(label, width, "…"));
  const suffix = title === null ? ` · title ${pending ? "pending" : "unavailable"}` : draft && room > 6 ? " draft" : "";
  const plain = stripTerminalSequences(title ?? fallback ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
  const available = Math.max(0, room - visibleWidth(suffix));
  const linkedTitle = theme.fg(title === null ? "dim" : "text", truncateToWidth(plain, available, "…"));
  const link = /^https:\/\//.test(url) && !/[\s\p{Cc}\p{Cf}]/u.test(url)
    ? `\x1b]8;;${url}\x1b\\${linkedTitle}\x1b]8;;\x1b\\` : linkedTitle;
  return theme.fg(title === null ? "dim" : "muted", prefix) + link + theme.fg("dim", truncateToWidth(suffix, room - visibleWidth(stripTerminalSequences(linkedTitle)), "…"));
}
