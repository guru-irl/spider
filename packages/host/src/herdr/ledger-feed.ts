// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { Db } from '@spider/db-core';
import { LEDGER_ROWS, cleanDisplayName } from '../../../herdr/assets/shared/feed.js';
import type { LedgerRow, Owner, SessionFeed, SessionNeeds } from '../../../herdr/src/contracts.js';
import { ledgerFeed } from '../../../herdr/src/feed/publisher.js';
import { readPage, type Owner as LedgerOwner } from '@spider/ledger';
import { readPublishedStatus } from '../decisions/needs.js';
import { readLedgerSummary } from '../ledger/summary.js';

/** Called inside the run-store transaction. Never infer a roaming home from a replica. */
export function readLedgerFeed(db: Db, sessionId: Owner['sessionId'], grant: LedgerOwner | null | undefined,
  now: number, preview: (key: string, text: string) => string, empty = false): { ledger: SessionFeed['ledger']; nextDue: number; publication?: SessionNeeds['status'] } {
  const unavailable = { ledger: { ready: false }, nextDue: now } as const;
  if (empty && db.raw.memory) return { ledger: ledgerFeed({ rows: [], staleReport: false }, { active: 0, paused: 0, ended: 0, due: 0, review: 0 }), nextDue: Infinity };
  try {
    if (!grant || grant.sessionId !== sessionId) return unavailable;
    const page = readPage(db, { kind: 'parent', owner: grant, indexRevision: 0 }, { op: 'list', limit: LEDGER_ROWS });
    if ('error' in page || page.incomplete) return unavailable;
    const { counts, nextDue } = readLedgerSummary(db, grant, now);
    // Enrich only the displayed IDs. Late worker evidence belongs in history, not current progress.
    const details = db.prepare(`SELECT w.warning IS NOT NULL AS skipped, substr(w.next,1,2048) AS action,
        (SELECT substr(CASE WHEN e.phase='add' THEN 'Added'
          WHEN e.phase IN ('update','block','resume','reopen') THEN e.reason ELSE e.decision END,1,2048)
         FROM ledger_events e WHERE e.project=w.project AND e.session_id=w.session_id AND e.work_id=w.id AND e.late=0
         ORDER BY e.owner_revision DESC LIMIT 1) AS latest
      FROM ledger_work w WHERE w.project=? AND w.session_id=? AND w.id=?`);
    const rows: LedgerRow[] = [];
    for (const { id, text, info } of page.rows.slice(0, LEDGER_ROWS)) {
      const state = info?.state;
      if (state !== 'next' && state !== 'ongoing' && state !== 'blocked') return unavailable;
      const extra = details.get(grant.project, sessionId, id) as { skipped: number; action: string; latest: string };
      const display = (field: string, value: string) => cleanDisplayName(preview(`ledger:${field}:${id}`, value)).trim() || '…';
      rows.push({ sessionId, id, state: state === 'next' ? 'Next' : state === 'ongoing' ? 'Ongoing' : 'Blocked',
        goal: display('goal', text), next: display('next', extra.action), latest: display('latest', extra.latest),
        skippedReview: Boolean(extra.skipped) });
    }
    return { ledger: ledgerFeed({ rows, staleReport: counts.staleReport }, counts), nextDue: nextDue ?? Infinity,
      publication: readPublishedStatus(db, grant) };
  } catch {
    // Missing schema or a failed read is not an empty Ledger. Retry on the next tick.
    return unavailable;
  }
}
