// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { openDbReadOnly, type Db } from '@spider/db-core';
import { readLocal } from '@spider/db-core/roam/local-state';
import { readManagedHome } from '../../../roam/src/relocate/home.js';
import { readCachedSessionStatus } from '../../../roam/src/relocate/session-stop-store.js';
import type { RelocateHome, SessionId } from '../../../roam/src/relocate/types.js';
import type { ModeRecord, Proof } from '../../../roam/src/relocate/local-records.js';
import type { PeerState } from '../../../roam/src/peer-state.js';
import type { SessionTransition, StopObservation } from '../../../roam/src/relocate/session-stop-types.js';

function catalog<T>(root: string, read: (db: Db) => T): T {
  const db = openDbReadOnly(join(root, 'spider.db'), { busyTimeoutMs: 0 });
  if (!db) throw new Error('Missing fixture catalog');
  try { return read(db); } finally { db.close(); }
}

function diagnostic<T>(read: () => T): T | 'unavailable' {
  try { return read(); } catch { return 'unavailable'; }
}

type ProofView = { epoch: number | undefined; observedAt: number | null; kind: string | null; reason?: string; blockers?: string[] };
type HubView = { home: RelocateHome | null; status: unknown; reason: unknown; observedAt: unknown; observation: ProofView;
  pending: string[];
  sync: { observedAt: unknown; lastSyncAt: unknown; connected: unknown; failure: unknown } | undefined };
type BoxView = { home: RelocateHome | null; modeEpoch: number | undefined; proof: ProofView };
type SampleState = { alive: boolean | 'unavailable'; hub: HubView | 'unavailable'; box: BoxView | 'unavailable' };

function describeProof(proof?: { home: { epoch: number } | null; observedAt: number | null; evidence: StopObservation['evidence'] }): ProofView {
  const evidence = proof?.evidence;
  return { epoch: proof?.home?.epoch, observedAt: proof?.observedAt ?? null, kind: evidence?.kind ?? null,
    ...(evidence?.kind === 'pending' && { reason: evidence.reason,
      blockers: evidence.blockers.map(b => b.kind === 'check' ? b.reason : b.kind === 'record' ? b.record : b.kind) }) };
}

// No CLI calls, sync requests or lock waits. The cached display collapses several
// pending reasons, so retain the observation that produced it as well.
function sampleState(hub: string, box: { root: string; id: string }, session: SessionId, alive: () => boolean, at: number): SampleState {
  return {
    alive: diagnostic(alive),
    hub: diagnostic(() => catalog(hub, db => db.raw.transaction(() => {
      const home = readManagedHome(db, session);
      const { status, reason, observedAt } = readCachedSessionStatus(db, session, at);
      const transition = readLocal<SessionTransition>(db, 'session-transition', session);
      const observation = transition && transition.action !== 'start'
        ? transition.observations.find(row => row.machineId === box.id) : undefined;
      const peer = readLocal<PeerState>(db, 'sync-peer', box.id);
      const sync = peer?.observation;
      const pending = Object.keys(peer?.pending ?? {}).map(key => key.split(':', 2).join(':'));
      return { home, status, reason, observedAt, observation: describeProof(observation), pending,
        sync: sync && { observedAt: sync.observedAt,
          lastSyncAt: sync.lastSyncAt, connected: sync.connected, failure: sync.failure } };
    })())),
    box: diagnostic(() => catalog(box.root, db => db.raw.transaction(() => {
      const proof = readLocal<Proof>(db, 'relocate-stop-proof', session);
      const mode = readLocal<ModeRecord>(db, 'relocate-stop-mode', session);
      return { home: readManagedHome(db, session), modeEpoch: mode?.home.epoch, proof: describeProof(proof) };
    })())),
  };
}

type Sample = { at: number; state: SampleState };
export function stopSample(hub: string, box: { root: string; id: string }, id: string, alive: () => boolean): Sample {
  const at = Date.now();
  return { at, state: sampleState(hub, box, id as SessionId, alive, at) };
}

// Keep a single CI log line by grouping adjacent identical snapshots. Never
// subtract a proof timestamp from a sample time: the clocks mark different events.
export function stopReport(samples: Sample[], epoch: number | null, shutdownAt: number | null, failed: boolean): string {
  const changes: Sample[] = [];
  for (const sample of samples) {
    if (!isDeepStrictEqual(changes.at(-1)?.state, sample.state)) changes.push(sample);
  }
  const first = (matches: (state: Sample['state']) => boolean) => changes.find(row => matches(row.state))?.at;
  const target = epoch === null ? 'moving' : 'stopped';
  const committed = first(({ hub }) => hub !== 'unavailable' && hub.home?.state === target && (epoch === null || hub.home.epoch === epoch));
  const replicated = first(({ box }) => box !== 'unavailable' && box.home?.state === target && (epoch === null || box.home.epoch === epoch));
  const mode = first(({ box }) => box !== 'unavailable' && box.modeEpoch === epoch);
  const checking = first(({ box }) => box !== 'unavailable' && box.proof.epoch === epoch);
  const gone = first(({ alive }) => alive === false);
  const confirmed = first(({ box }) => box !== 'unavailable' && box.proof.epoch === epoch && box.proof.kind === 'confirmed');
  const cached = first(({ hub }) => hub !== 'unavailable' && hub.home?.epoch === epoch && hub.status === 'stopped');
  const ms = (a?: number | null, b?: number | null) => a != null && b != null && b >= a ? b - a : null;
  const start = samples[0].at, end = samples[samples.length - 1].at;
  const summary = { target, epoch, start, end, shutdownAt, samples: samples.length,
    ms: {
      commit: ms(start, committed), replica: ms(committed, replicated), directMode: ms(replicated, mode),
      replicaToExit: ms(replicated, gone), supervisor: ms(replicated, checking),
      checkToExit: ms(checking, gone), shutdownToExit: ms(shutdownAt, gone),
      movingToExit: epoch === null ? ms(committed, gone) : null, absence: ms(gone, confirmed),
      hubPoll: ms(confirmed, cached), cli: ms(cached, end), total: ms(start, end),
    } };
  return failed ? `Stop timeline: ${JSON.stringify({ ...summary, changes })}` : `Stop summary: ${JSON.stringify(summary)}`;
}
