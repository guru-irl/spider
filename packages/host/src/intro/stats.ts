import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Db } from "@spider/db-core";
import type { StartupSessionStats } from "@spider/ui";
import { sessionHistory } from "../session-history.js";

type Session = ExtensionContext["sessionManager"];

export function readIntroStats(session: Session, now: number, db?: Db): StartupSessionStats {
  let compactions = 0, turns = 0;
  const history = sessionHistory(session);
  if (history.kind === "stock") {
    for (const entry of session.getBranch()) {
      if (entry.type === "compaction") compactions++;
      if (entry.type === "message" && entry.message.role === "user") turns++;
    }
  } else {
    const read = history.kind === "windowed" ? history.metadata({ on: { leafId: session.getLeafId() },
      select: [{ type: "compaction" }, { type: "message", role: "user" }] }, rows => {
      let compactions = 0, turns = 0;
      for (const row of rows) {
        if (row.type === "compaction") compactions++;
        if (row.type === "message" && row.role === "user") turns++;
      }
      return { compactions, turns };
    }) : history;
    if (read.kind === "unknown") throw Error("Session history is unavailable");
    ({ compactions, turns } = read.value);
  }
  const timestamp = Date.parse(session.getHeader()?.timestamp ?? "");
  const ageMs = Number.isFinite(timestamp) ? Math.max(0, now - timestamp) : undefined;
  return { compactions, turns, ageMs, ...readSpiderStats(session.getSessionId(), compactions === 0 && turns === 0, db) };
}

export function readSpiderStats(sessionId: string, fresh: boolean, db?: Db): Pick<StartupSessionStats, "runs" | "todos"> {
  if (!db) return fresh ? { runs: { total: 0, active: 0 }, todos: 0 } : { runs: undefined, todos: undefined };
  const row = db.prepare(`SELECT COUNT(*) AS total,
    COALESCE(SUM(status IN ('queued', 'running', 'paused', 'waiting')), 0) AS active,
    (SELECT COUNT(*) FROM todos WHERE session_id = @id AND done = 0) AS todos
    FROM runs WHERE session_id = @id`).get({ id: sessionId }) as { total: number; active: number; todos: number };
  return { runs: { total: row.total, active: row.active }, todos: row.todos };
}

export function countVisitCompactions(session: Session, since: number): number {
  const history = sessionHistory(session);
  if (history.kind === "stock") return session.getEntries().filter(entry => entry.type === "compaction" && Date.parse(entry.timestamp) >= since).length;
  const read = history.kind === "windowed" ? history.metadata({ select: [{ type: "compaction" }] }, rows => {
    let count = 0;
    for (const row of rows) if (row.type === "compaction" && Date.parse(row.timestamp) >= since) count++;
    return count;
  }) : history;
  if (read.kind === "unknown") throw Error("Session history is unavailable");
  return read.value;
}
