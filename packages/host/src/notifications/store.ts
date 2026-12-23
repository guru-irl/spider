// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { appendEvent, type Db } from '@spider/db-core';
import type { NotificationUrgency, RunId, SessionId } from '../../../herdr/src/contracts.js';

const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 64;
type Presentation = { source: 'decision' | 'status'; title: string } | { source?: undefined; title?: undefined };
type Input = { message: string; urgency: NotificationUrgency } & Presentation;
export type StoredNotification = Input & { id: string; createdAt: number; runId: RunId | null };
interface EventRecord { ts: number; payload: string }

function fromEvent(row: EventRecord): StoredNotification | null {
  try {
    const payload: unknown = JSON.parse(row.payload);
    if (!payload || typeof payload !== 'object') return null;
    const value = payload as Record<string, unknown>;
    if (value.version !== 1 || value.kind !== 'agent-notification' || typeof value.id !== 'string' || !value.id
      || typeof value.message !== 'string' || Array.from(value.message).length > 500
      || !['low', 'attention', 'urgent'].includes(value.urgency as string)
      || value.runId !== null && (typeof value.runId !== 'string' || !value.runId)) return null;
    let presentation: Presentation;
    if (value.source === undefined && value.message.trim()) presentation = {};
    else if ((value.source === 'decision' || value.source === 'status') && value.runId === null &&
      typeof value.title === 'string' && value.title.trim() && Array.from(value.title).length <= 500) {
      presentation = { source: value.source, title: value.title };
    } else return null;
    return { id: value.id, createdAt: row.ts, message: value.message, urgency: value.urgency as NotificationUrgency, runId: value.runId as RunId | null, ...presentation };
  } catch { return null; }
}

function appendNotification(db: Db, sessionId: SessionId, toolCallId: string, note: StoredNotification): void {
  appendEvent(db, { sessionId, ts: note.createdAt, phase: 'after', tool: 'notify', payload: {
    version: 1, kind: 'agent-notification', id: note.id, toolCallId, message: note.message, urgency: note.urgency, runId: note.runId,
    ...(note.source ? { source: note.source, title: note.title } : {}),
  } });
}

/** Called only after claiming the publication in the same write transaction. */
export function appendStatusOnce(db: Db, sessionId: SessionId, publicationId: string, headline: string, title: string): void {
  const id = `status:${publicationId}`;
  // A restored pending intent can refer to an occurrence outside the feed window.
  const prior = db.prepare(`SELECT ts, payload FROM events WHERE session_id=? AND phase='after' AND tool='notify'
    AND json_valid(payload) AND json_extract(payload, '$.id')=? LIMIT 1`).get(sessionId, id) as EventRecord | undefined;
  if (prior) {
    const note = fromEvent(prior);
    if (note?.source !== 'status' || note.urgency !== 'low' || note.id !== id) throw new Error('Invalid status occurrence');
    return;
  }

  const now = Date.now();
  appendNotification(db, sessionId, publicationId, {
    id, createdAt: now, source: 'status', title, message: headline, urgency: 'low', runId: null,
  });
  // appendEvent returns void. An ignored insert must not commit the receipt.
  const row = db.prepare(`SELECT ts, payload FROM events WHERE id=last_insert_rowid() AND changes()=1
    AND session_id=? AND phase='after' AND tool='notify' AND ts=?`).get(sessionId, now) as EventRecord | undefined;
  const stored = row && fromEvent(row);
  if (stored?.id !== id || stored.source !== 'status' || stored.urgency !== 'low' || stored.message !== headline) {
    throw new Error('Status notification was not stored');
  }
}

/** Each invocation is a distinct occurrence, even if a provider reuses tool-call IDs. */
export function storeNotification(db: Db, caller: { sessionId: SessionId; runId: RunId | null }, toolCallId: string, input: Input, now: number): StoredNotification {
  if (!toolCallId.trim()) throw new Error('notify requires a tool call ID');
  return db.withRetry(() => db.transaction(() => {
    const note: StoredNotification = { id: randomUUID(), createdAt: now, ...input, runId: caller.runId };
    appendNotification(db, caller.sessionId, toolCallId, note);
    return note;
  })());
}

/** Only valid intentional occurrences within their seven-day lifetime become feed entries. */
export function readNotificationState(db: Db, sessionId: SessionId, now: number): { notifications: StoredNotification[]; nextFuture: number | null } {
  const rows = db.prepare(`SELECT ts, payload FROM events WHERE session_id=? AND phase='after' AND tool='notify'
    AND ts>=? AND (ts>? OR CASE WHEN json_valid(payload) THEN json_extract(payload, '$.version')=1
      AND json_extract(payload, '$.kind')='agent-notification' END)
    ORDER BY ts DESC, CASE WHEN json_valid(payload) THEN CASE WHEN json_extract(payload, '$.source')='decision' THEN id END END DESC,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$.id') END ASC`).iterate(sessionId, now - LIFETIME_MS, now) as Iterable<EventRecord>;
  const notifications: StoredNotification[] = [];
  let hasDecisionNotice = false, nextFuture: number | null = null;
  for (const row of rows) {
    // Future rows precede all visible rows, even when their payload is invalid.
    if (row.ts > now) { nextFuture = row.ts; continue; }
    const note = fromEvent(row);
    if (!note || (note.source === 'decision' && hasDecisionNotice)) continue;
    notifications.push(note);
    hasDecisionNotice ||= note.source === 'decision';
    if (notifications.length === LIMIT) break;
  }
  return { notifications, nextFuture };
}

export function readNotifications(db: Db, sessionId: SessionId, now: number): StoredNotification[] {
  return readNotificationState(db, sessionId, now).notifications;
}
