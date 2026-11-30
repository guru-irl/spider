import type { Component } from "@spider/ui";
import { Panel, StatusLine, cardDetailIndent, cardMarker, icon, type Component as UIComponent } from "@spider/ui";
import type { SessionGroup, SessionSummary, Todo } from "./types";

function todoLine(t: Todo): string {
  return `${cardMarker(icon("text", t.done ? "todoDone" : "todoPending"))}#${t.seq} ${t.text}`;
}

export function renderTodos(todos: Todo[]): Component {
  const body = todos.length ? todos.map(todoLine) : [cardDetailIndent() + "(no todos)"];
  return Panel({ title: `todos (${todos.length})`, body, tool: "todo" });
}

export function renderSessions(summaries: SessionSummary[]): Component {
  const body = summaries.length
    ? summaries.map(
        (s) =>
          `${s.current ? cardMarker("*") : cardDetailIndent()}${s.name ?? s.session} — ${s.done}/${s.total} done`
      )
    : [cardDetailIndent() + "(no sessions)"];
  return Panel({ title: `sessions (${summaries.length})`, body, tool: "todo" });
}

export function renderView(groups: SessionGroup[]): Component {
  const body: string[] = [];
  if (!groups.length) {
    body.push(cardDetailIndent() + "(no sessions)");
  } else {
    for (const g of groups) {
      body.push(`${g.current ? cardMarker("*") : cardDetailIndent()}${g.name ?? g.session}`);
      if (g.todos.length) {
        for (const t of g.todos) body.push(todoLine(t));
      } else {
        body.push(cardDetailIndent() + "(no todos)");
      }
    }
  }
  return Panel({ title: `view (${groups.length})`, body, tool: "todo" });
}

// Small helper reused by the command viewer to compose a status footer.
export function renderStatus(left: string, right: string): UIComponent {
  return StatusLine({ left, right });
}
