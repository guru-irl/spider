import { SESSION_ROW_KEY_COLUMN, SESSION_ROW_KEYS, type SessionRowEntity } from "../session-row-keys";
import type { Descriptor, Entity } from "./types";

function sessionRow(table: SessionRowEntity, fields: readonly string[]): Descriptor {
  const identity = [SESSION_ROW_KEY_COLUMN, "session_id", SESSION_ROW_KEYS[table]];
  return { scope: "worktree", table, key: SESSION_ROW_KEY_COLUMN, generatedKey: true,
    sessionColumn: "session_id", immutable: identity, columns: [...identity, ...fields] };
}

export const DESCRIPTORS: Readonly<Record<Entity, Descriptor>> = {
  global_memory: {
    scope: "global", table: "global_memory", key: "uuid", sessionColumn: null, immutable: ["uuid"],
    columns: ["uuid", "category", "content", "link", "scope", "status", "source", "confidence", "created_at", "updated_at", "justification", "evidence", "machine_id"],
  },
  memory: {
    scope: "repo", table: "memory", key: "uuid", sessionColumn: null, immutable: ["uuid"],
    columns: ["uuid", "category", "content", "link", "status", "source", "confidence", "session_id", "created_at", "updated_at", "justification", "evidence", "machine_id"],
  },
  sessions: {
    scope: "worktree", table: "sessions", key: "id", sessionColumn: "id", immutable: ["id", "origin_machine"],
    columns: ["id", "parent_session_id", "name", "reason", "started_at", "ended_at", "summary", "origin_machine"],
  },
  todos: {
    scope: "worktree", table: "todos", key: "uuid", sessionColumn: "session_id", immutable: ["uuid", "session_id"],
    columns: ["uuid", "session_id", "seq", "text", "done", "created_at", "updated_at"],
  },
  runs: {
    scope: "worktree", table: "runs", key: "id", sessionColumn: "session_id", immutable: ["id", "session_id", "origin_machine"],
    columns: ["id", "session_id", "parent_run_id", "agent", "role", "name", "status", "phase", "model", "task", "thinking", "started_at", "ended_at", "step_count", "token_count", "result", "child_mode", "origin_machine"],
  },
  run_events: {
    scope: "worktree", table: "run_events", key: "uuid", sessionColumn: "session_id", immutable: ["uuid", "session_id"],
    columns: ["uuid", "run_id", "session_id", "ts", "type", "tool", "summary", "payload"],
  },
  decisions: sessionRow("decisions", [
    "title", "why", "question", "options_json", "recommended_json", "multi_select", "waiting", "state", "revision",
    "answer_json", "note", "withdraw_reason", "created_at", "updated_at", "answer_seq", "answered_at", "delivered_at",
  ]),
  status_reports: sessionRow("status_reports", ["report_json", "created_at"]),
  status_pull_requests: sessionRow("status_pull_requests", ["url", "generation"]),
  session_homes: {
    scope: "global", table: "session_homes", key: "session_id", sessionColumn: null, immutable: ["session_id"],
    columns: ["session_id", "machine_id", "epoch", "move_id", "updated_at", "state", "destination"],
  },
};

// Only the historical stream carries checklists. Ledger rows have their own ownership descriptors.
const { todos: _historical, ...ordinaryV15 } = DESCRIPTORS;
export function ordinaryDescriptors(schema: 14 | 15): Omit<typeof DESCRIPTORS, "todos"> | typeof DESCRIPTORS {
  return schema === 15 ? ordinaryV15 : DESCRIPTORS;
}
