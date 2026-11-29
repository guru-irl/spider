// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { Db } from '@spider/db-core';
import type { SessionNeeds } from '@spider/herdr';
import { scrubSecrets } from '@spider/memory';

const timestamp = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

function feedLine(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const text = scrubSecrets(value).text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/\s+/gu, ' ').trim();
  if (Buffer.byteLength(text) <= limit) return text;
  const suffix = '…';
  let bytes = Buffer.byteLength(suffix), prefix = '';
  for (const point of text) {
    bytes += Buffer.byteLength(point);
    if (bytes > limit) break;
    prefix += point;
  }
  return prefix + suffix;
}

type DecisionRow = { number: number; title: string; created_at: number };
type StatusRow = { report_json: string; created_at: number };
function decisionSummary(row: DecisionRow | undefined): SessionNeeds['decision'] {
  if (!row || !timestamp(row.created_at) || !Number.isSafeInteger(row.number) || row.number < 1) return;
  // Native IDs use the safe positive decision number. Even the largest fits in 17 UTF-8 bytes.
  const preview = feedLine(row.title, 320);
  if (preview) return { id: `D${row.number}`, at: row.created_at, preview };
}
function statusSummary(row: StatusRow | undefined): SessionNeeds['status'] {
  if (!row || !timestamp(row.created_at)) return;
  let report: { headline?: unknown } | null;
  try { report = JSON.parse(row.report_json); }
  catch { return; }
  const headline = feedLine(report?.headline, 240);
  if (headline) return { at: row.created_at, headline };
}

/** Read only the fields Herdr displays. A legacy or unreadable schema has no summary. */
export function readSessionNeeds(db: Db, sessionId: string): SessionNeeds | undefined {
  try {
    const { counts, newest, latest } = db.raw.transaction(() => ({
      counts: db.prepare(`SELECT COUNT(*) AS open, COALESCE(MAX(waiting), 0) AS waiting
        FROM decisions WHERE session_id = ? AND state = 'open'`).get(sessionId) as { open: number; waiting: number },
      newest: db.prepare(`SELECT number, title, created_at FROM decisions WHERE session_id = ? AND state = 'open'
        ORDER BY created_at DESC, number DESC LIMIT 1`).get(sessionId) as DecisionRow | undefined,
      latest: db.prepare(`SELECT report_json, created_at FROM status_reports WHERE session_id = ?
        ORDER BY version DESC LIMIT 1`).get(sessionId) as StatusRow | undefined,
    }))();
    const decision = decisionSummary(newest), status = statusSummary(latest);
    return { openDecisions: Math.min(counts.open, 9999), waiting: counts.waiting === 1,
      ...(decision ? { decision } : {}), ...(status ? { status } : {}) };
  } catch { return undefined; }
}
