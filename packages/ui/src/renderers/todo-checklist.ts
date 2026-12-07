import { icon } from "../icons.js";
import { CARD_TEXT_COLUMN, cardMarker, cardDetailIndent, fitResultLines, sectionRule } from "./types.js";
import type { RenderCtx, TodoChecklistDetails, TodoItemView } from "./types.js";

/** Render the rows below the spider todo title. */
export function renderTodoChecklist(details: TodoChecklistDetails, { theme, width, expanded = false }: RenderCtx): string[] {
  const indent = cardDetailIndent();
  const glyph = (done: boolean) => theme.fg(done ? "success" : "muted", icon(theme.iconStyle, done ? "todoDone" : "todoPending"));
  const itemRow = (item: TodoItemView) =>
    `${cardMarker(glyph(item.done))}${theme.fg("accent", `#${item.id}`)} ${theme.fg(item.done ? "dim" : "text", item.text)}`;
  const fit = (lines: string[]) => fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
  switch (details.kind) {
    case "item": return fit([itemRow(details.item)]);
    case "removed": {
      const { item, sessionName } = details;
      return fit([`${indent}Removed #${item.id} ${item.text}${sessionName ? ` from ${sessionName}` : ""}`]);
    }
    case "cleared":
      return fit([`${indent}Removed ${details.removed} todos${details.kept === undefined ? "" : `; kept ${details.kept} open todos`}`]);
    case "sessions":
      return fit(details.sessions.length ? details.sessions.map(session =>
        `${cardMarker(glyph(session.total > 0 && session.done >= session.total))}${session.label}${session.current ? " (current)" : ""} · ${session.done}/${session.total} completed`,
      ) : [indent + "(no sessions)"]);
    case "list": {
      const manyGroups = details.groups.length > 1;
      const rows: string[] = [];
      let done = 0;
      let shown = 0;
      let leftOut = 0; // completed todos the list does not show
      for (const [i, group] of details.groups.entries()) {
        if (manyGroups) {
          if (i > 0) rows.push("");
          rows.push(indent + sectionRule(theme, group.label ?? "Session", width - CARD_TEXT_COLUMN));
        }
        for (const item of group.items) {
          rows.push(itemRow(item));
          if (item.done) done++;
          shown++;
        }
        leftOut += group.hiddenDone ?? 0;
      }
      if (!shown) rows.push(indent + theme.fg("dim", leftOut ? "(no open todos)" : "(no todos)"));
      const singleOther = details.groups.length === 1 && details.groups[0].current === false ? details.groups[0].label : undefined;
      rows.push(indent + theme.fg("muted", `${done + leftOut}/${shown + leftOut} completed${singleOther ? ` · ${singleOther}` : ""}`));
      return fit(rows);
    }
  }
}
