import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { icon } from "../icons.js";
import { CARD_TEXT_COLUMN, cardDetailIndent, cardMarker, type RenderCtx } from "./types.js";

export interface EscalationDetails {
  severity: "blocked" | "question" | "warning";
  summary: string;
  waiting?: boolean;
  runId?: string;
}

/** The notification shell owns the title. Never collapse the escalation summary. */
export function renderEscalation({ severity, summary, waiting, runId }: EscalationDetails, { theme, width }: RenderCtx): string[] {
  const marker = severity === "blocked" ? icon(theme.iconStyle, "failure")
    : icon(theme.iconStyle, severity === "question" ? "question" : "warning");
  const prefix = cardMarker(theme.fg(severity === "blocked" ? "error" : "warning", marker));
  const hang = cardDetailIndent();
  const [first, ...rest] = summary.split(/\r?\n/u);
  const status = theme.bold(severity) + (summary ? ` ·${first ? ` ${theme.fg("text", first)}` : ""}` : "");
  const [head, ...wrapped] = wrapTextWithAnsi(status, Math.max(1, width - CARD_TEXT_COLUMN));
  if (waiting) {
    if (runId) rest.push(`Run ${runId}`);
    rest.push("Waiting for your reply. Use `spider message` to reply to this run.");
  }
  const continuation = rest.flatMap(line => wrapTextWithAnsi(theme.fg("text", line), Math.max(1, width - hang.length)));
  return [prefix + head, ...[...wrapped, ...continuation].map(line => hang + line)]
    .map(line => truncateToWidth(line, width, ""));
}
