import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type Db } from "@spider/db-core";

export function sessionDir(): string {
  return mkdtempSync(join(paths.scratch("worktree", process.cwd()), "conversation-"));
}

export function headerLine(id: string, cwd: string, timestamp = "2026-01-01T00:00:00.000Z"): object {
  return { type: "session", version: 3, id, timestamp, cwd };
}

export function userEntry(id: string, text: string, timestamp: string, parentId: string | null = null): object {
  return { type: "message", id, parentId, timestamp, message: { role: "user", content: text, timestamp: Date.parse(timestamp) } };
}

function jsonLines(lines: unknown[]): string {
  return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

export function writeLines(file: string, lines: unknown[], torn = ""): void {
  writeFileSync(file, jsonLines(lines) + torn);
}

export function appendLines(file: string, lines: unknown[]): void {
  appendFileSync(file, jsonLines(lines));
}

type StoredRow = { seq: number; row_key: string; session_id: string; text: string };

export function stored(db: Db, sessionId?: string): StoredRow[] {
  const select = "SELECT seq, row_key, session_id, text FROM conversation_messages";
  return (sessionId === undefined
    ? db.prepare(`${select} ORDER BY seq`).all()
    : db.prepare(`${select} WHERE session_id = ? ORDER BY seq`).all(sessionId)) as StoredRow[];
}
