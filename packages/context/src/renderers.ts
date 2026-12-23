import { CARD_TEXT_COLUMN, cardDetailIndent, fitResultLines, type Component } from "@spider/ui";
import type { ImportSummary } from "./import";

/** Render the import counts and session outcomes under the tool title. */
export function renderImportResult(s: ImportSummary, expanded = false): Component {
  const summary = s ?? ({} as ImportSummary);
  const indent = cardDetailIndent();
  const rows = [
    `${indent}imported: ${summary.imported ?? 0}`,
    `${indent}skipped: ${summary.skipped ?? 0}`,
    `${indent}staged: ${summary.staged ?? 0}`,
    `${indent}committed: ${summary.committed ?? 0}`,
  ];
  for (const [i, session] of (summary.perSession ?? []).entries()) {
    const name = "name" in session && typeof session.name === "string" && session.name ? session.name : `Session ${i + 1}`;
    rows.push(`${indent}${name}: ${session.status} (${session.candidates} candidates, ${session.chunks} chunks)`);
  }
  return { render: width => fitResultLines(rows, width, expanded, CARD_TEXT_COLUMN) };
}
