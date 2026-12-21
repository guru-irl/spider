import { appendEvent, type Db } from "@spider/db-core";
import { STRUCTURED_TOOL_NAMES } from "../structured-results";

export const REMOTE_ACTIVITY_WARNING = "The remote change succeeded, but local activity accounting failed.";

export const SPIDER_TOOL_NAME = "spider";

export function isExempt(tool: string): boolean {
  return tool === SPIDER_TOOL_NAME || STRUCTURED_TOOL_NAMES.has(tool);
}

interface CallCorrelation { toolCallId?: string; parentToolCallId?: string }

function activityPayload(r: CallCorrelation & { payload?: unknown }): unknown {
  if (!r.toolCallId && !r.parentToolCallId) return r.payload;
  return {
    ...(r.payload && typeof r.payload === "object" ? r.payload : {}),
    ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}),
    ...(r.parentToolCallId ? { parentToolCallId: r.parentToolCallId } : {}),
  };
}

export interface IntentInput extends CallCorrelation {
  sessionId: string;
  tool: string;
  ts?: number;
  description?: string;
  payload?: unknown;
}

export interface ResultInput extends CallCorrelation {
  sessionId: string;
  tool: string;
  ts?: number;
  description?: string;
  added?: number;
  removed?: number;
  flagged?: string[];
  payload?: unknown;
}

export function recordIntent(db: Db | undefined, r: IntentInput): boolean {
  if (!db || isExempt(r.tool)) return false;
  db.openForWrite?.();
  appendEvent(db, {
    sessionId: r.sessionId,
    ts: r.ts ?? Date.now(),
    phase: "before",
    tool: r.tool,
    description: r.description ?? null,
    payload: activityPayload(r),
  });
  return true;
}

/** Edit/write already recorded line counts; attach the host's parent id in place. */
export function correlateResult(db: Db | undefined, r: ResultInput): void {
  if (!db || !r.toolCallId || !r.parentToolCallId) return;
  if (!db.prepare(`SELECT 1 FROM events WHERE session_id=? AND tool=? AND phase='after'
    AND json_extract(payload, '$.toolCallId')=? LIMIT 1`).get(r.sessionId, r.tool, r.toolCallId)) return;
  db.openForWrite?.();
  db.withRetry(() => db.prepare(`UPDATE events SET payload = json_set(payload, '$.parentToolCallId', ?)
    WHERE id = (SELECT id FROM events WHERE session_id = ? AND tool = ? AND phase = 'after'
      AND json_extract(payload, '$.toolCallId') = ? ORDER BY id DESC LIMIT 1)`)
    .run(r.parentToolCallId, r.sessionId, r.tool, r.toolCallId));
}

export function recordResult(db: Db | undefined, r: ResultInput): boolean {
  if (!db || isExempt(r.tool)) return false;
  db.openForWrite?.();
  appendEvent(db, {
    sessionId: r.sessionId,
    ts: r.ts ?? Date.now(),
    phase: "after",
    tool: r.tool,
    description: r.description ?? null,
    added: r.added ?? null,
    removed: r.removed ?? null,
    flagged: r.flagged ?? null,
    payload: activityPayload(r),
  });
  return true;
}
