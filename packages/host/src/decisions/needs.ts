// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { stripVTControlCharacters } from 'node:util';
import type { Owner as LedgerOwner } from '@spider/ledger';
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
function decisionSummary(row: DecisionRow | undefined): SessionNeeds['decision'] {
  if (!row || !timestamp(row.created_at) || !Number.isSafeInteger(row.number) || row.number < 1) return;
  // Native IDs use the safe positive decision number. Even the largest fits in 17 UTF-8 bytes.
  const preview = feedLine(row.title, 320);
  if (preview) return { id: `D${row.number}`, at: row.created_at, preview };
}

// Read only the newest version, even when its timestamp predates the previous one.
export function readPublishedStatus(db: Db, owner: LedgerOwner): SessionNeeds['status'] {
  try {
    const row = db.prepare(`SELECT headline, published_at FROM ledger_publications
      WHERE project=? AND session_id=? ORDER BY version DESC LIMIT 1`).get(owner.project, owner.sessionId) as
      { headline: string; published_at: string } | undefined;
    if (!row) return;
    const at = Date.parse(row.published_at);
    if (!timestamp(at)) return;
    const utc = new Date(at).toISOString();
    if (utc !== row.published_at && utc.replace(/\.000Z$/, 'Z') !== row.published_at) return;
    const headline = feedLine(stripVTControlCharacters(row.headline).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' '), 240);
    if (headline) return { at, headline };
  } catch { /* An unavailable publication schema must not hide decisions or restore an archived report. */ }
}

/** The native decision store can differ from the session's authorized Ledger. */
export function readSessionNeeds(db: Db, sessionId: string): SessionNeeds | undefined {
  try {
    const { counts, newest } = db.raw.transaction(() => ({
      counts: db.prepare(`SELECT COUNT(*) AS open, COALESCE(MAX(waiting), 0) AS waiting
        FROM decisions WHERE session_id = ? AND state = 'open'`).get(sessionId) as { open: number; waiting: number },
      newest: db.prepare(`SELECT number, title, created_at FROM decisions WHERE session_id = ? AND state = 'open'
        ORDER BY created_at DESC, number DESC LIMIT 1`).get(sessionId) as DecisionRow | undefined,
    }))();
    const decision = decisionSummary(newest);
    return { openDecisions: Math.min(counts.open, 9999), waiting: counts.waiting === 1,
      ...(decision ? { decision } : {}) };
  } catch { return undefined; }
}
