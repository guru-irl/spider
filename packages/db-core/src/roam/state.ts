import type { Db } from "../db";
import type { SessionState } from "./types";

export function readSessionState(db: Db, sessionId: string): SessionState | null {
  const row = db.withRetry(() => db.prepare("SELECT session_id, epoch, state, move_id, freeze_seq FROM roam_sessions WHERE session_id = ?")
    .get(sessionId)) as { session_id: string; epoch: number; state: SessionState["state"]; move_id: string | null; freeze_seq: number | null } | undefined;
  return row ? { sessionId: row.session_id, epoch: row.epoch, state: row.state, moveId: row.move_id, freezeSeq: row.freeze_seq } : null;
}
