// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { openDbReadOnly, type Db } from '@spider/db-core';
import { readLocal } from '@spider/db-core/roam/local-state';
import type { Proof } from '../../../roam/src/relocate/local-records.js';
import type { PeerState } from '../../../roam/src/peer-state.js';
import type { PeerObservation } from '../../../roam/src/diagnostics.js';
import type { SessionStatus, StopObservation } from '../../../roam/src/relocate/session-stop-types.js';
import type { HarnessError } from '../harness/environment.js';

interface StopSources {
  initial: Pick<SessionStatus, 'observedAt' | 'reason'>;
  participant(): { proof?: { home: { epoch: number }; observedAt: number; evidence: StopObservation['evidence'] }; refusal?: string };
  sync(): Pick<PeerObservation, 'observedAt' | 'lastSyncAt' | 'connected' | 'failure'> | undefined;
}

function catalog<T>(root: string, read: (db: Db) => T): T {
  const db = openDbReadOnly(join(root, 'spider.db'), { busyTimeoutMs: 0 });
  if (!db) throw new Error('Missing fixture catalog');
  try { return read(db); } finally { db.close(); }
}

export function stopSources(hub: string, machine: { root: string; id: string }, reply: SessionStatus): StopSources {
  return {
    initial: { observedAt: reply.observedAt, reason: reply.reason },
    participant: () => catalog(machine.root, db => ({
      proof: readLocal<Proof>(db, 'relocate-stop-proof', reply.sessionId),
      refusal: readLocal<{ code: string }>(db, 'relocate-supervisor-refusal', reply.sessionId)?.code,
    })),
    sync: () => catalog(hub, db => readLocal<PeerState>(db, 'sync-peer', machine.id)?.observation),
  };
}

function diagnostic(read: () => unknown) {
  try { return read(); } catch { return 'unavailable'; }
}

// Only the Vitest error survives fixture cleanup. Keep each catalog independent
// and omit owner identities, store cursors and job details from the archive.
export function reopenDeadline(error: HarnessError, stop?: StopSources): Error {
  const { last } = error.details as { last?: SessionStatus };
  const message = `${error.message}. Last status: ${JSON.stringify(last ?? null)}`;
  if (!stop) return new Error(message, { cause: error });
  const snapshot = {
    at: Date.now(), initial: stop.initial,
    participant: diagnostic(() => {
      const { proof, refusal } = stop.participant();
      const evidence = proof?.evidence;
      return { epoch: proof?.home.epoch, observedAt: proof?.observedAt ?? null, kind: evidence?.kind ?? null, refusal,
        ...(evidence?.kind === 'pending' && { reason: evidence.reason,
          blockers: evidence.blockers.map(b => b.kind === 'check' ? b.reason : b.kind) }) };
    }),
    sync: diagnostic(() => {
      const observation = stop.sync();
      if (!observation) return null;
      const { observedAt, lastSyncAt, connected, failure } = observation;
      return { observedAt, lastSyncAt, connected, failure };
    }),
  };
  return new Error(`${message}. Stop evidence: ${JSON.stringify(snapshot)}`, { cause: error });
}
