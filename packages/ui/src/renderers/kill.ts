import { CARD_TEXT_COLUMN, cardMarker, cardDetailIndent, fitResultLines, resultTrimmer, statusIcon } from "./types.js";
import type { RenderCtx } from "./types.js";

export interface KillResultLine {
  runId: string;
  name: string;
  outcome: "killed" | "already-finished" | "no-process" | "failed";
  via: "handle" | "pid" | "none";
  lastActivity?: string;
  error?: string;
}
export interface KillDetails { killed: KillResultLine[]; requested: string; error?: string }

/** RESULT body. The call line supplies the title. */
export function renderKillResult(details: KillDetails, ctx: RenderCtx): string[] {
  const { theme, width } = ctx;
  const expanded = ctx.expanded === true;
  const trim = resultTrimmer(expanded);
  const rows = details.killed ?? [];
  
  // Empty-state branch (currently only reachable when requested="all" since
  // resolveKillTargets returns [] only for "all"; kept defensive for API robustness)
  if (rows.length === 0 && !details.error) {
    return fitResultLines([trim(`${cardDetailIndent()}${theme.fg("muted", `no active subagents to kill`)}`, width, "")], width, expanded, CARD_TEXT_COLUMN);
  }
  
  const out: string[] = [];
  
  // Error banner — show ABOVE rows when both error and rows exist (partial failure),
  // or alone when rows are empty (resolution failure)
  if (details.error) {
    out.push(trim(`${cardMarker(statusIcon(theme, "fail"))}${theme.fg("error", details.error)}`, width, "…"));
  }
  for (const [i, r] of rows.entries()) {
    if (i > 0) out.push("");
    // killed -> ok (green), already-finished/no-process -> warn (yellow)
    const isKilled = r.outcome === "killed";
    const isBenign = r.outcome === "already-finished" || r.outcome === "no-process";
    const icon = statusIcon(theme, isKilled ? "ok" : isBenign ? "warn" : "fail");
    const textColor = isKilled ? "success" : isBenign ? "warning" : "error";
    const via = r.via !== "none" ? ` ${theme.fg("dim", "·")} ${theme.fg("muted", `via ${r.via}`)}` : "";
    out.push(trim(
      `${cardMarker(icon)}${theme.bold(r.name)} ${theme.fg("dim", "·")} ${theme.fg(textColor, r.outcome)}${via}`,
      width, "",
    ));
    if (r.lastActivity) {
      out.push(trim(`${cardDetailIndent()}${theme.fg("toolOutput", `was: ${r.lastActivity}`)}`, width, ""));
    }
    if (r.error) {
      out.push(trim(`${cardDetailIndent()}${theme.fg("error", `error: ${r.error}`)}`, width, ""));
    }
  }
  return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
}
