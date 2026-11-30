import { CARD_TEXT_COLUMN, cardMarker, cardDetailIndent, fitResultLines, statusIcon, type RenderCtx } from "./types.js";

export interface MigrateDetails {
  dryRun: boolean;
  applied: boolean;
  backupDir?: string;
  moved?: Record<string, number>;
  wouldMove?: Record<string, number>;
  ambiguous?: Array<{ table: string; uuid: string; reason: string }>;
  message?: string;
}

export function renderMigrateResult(details: MigrateDetails, { theme, width, expanded = false }: RenderCtx): string[] {
  const out: string[] = [];
  const indent = cardDetailIndent();
  if (details.dryRun) out.push(`${cardMarker(statusIcon(theme, "on"))}${theme.fg("info", "Dry-run preview (no changes made)")}`);
  else if (details.applied) out.push(`${cardMarker(statusIcon(theme, "ok"))}${theme.fg("success", "Migration applied")}`);
  if (details.backupDir) out.push(indent + theme.fg("muted", `backup: ${details.backupDir}`));
  const counts = Object.entries(details.moved ?? details.wouldMove ?? {}).filter(([, count]) => count > 0);
  if (counts.length) {
    out.push(`${indent}${theme.fg("dim", `${details.dryRun ? "would move" : "moved"}:`)}`);
    for (const [table, count] of counts) out.push(indent + `${theme.bold(table)}: ${theme.fg("info", String(count))}`);
  }
  if (details.ambiguous?.length) {
    out.push(`${cardMarker(statusIcon(theme, "warn"))}${theme.fg("warning", "Ambiguous rows (kept, needs review)")}`);
    for (const { table, reason } of details.ambiguous) out.push(indent + `${theme.bold(table)}: ${theme.fg("muted", reason)}`);
  }
  if (details.message) out.push(`${indent}${theme.fg("muted", details.message)}`);
  return fitResultLines(out.length ? out : [indent + "(no changes made)"], width, expanded, CARD_TEXT_COLUMN);
}
