// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { reopenDeadline } from '../../e2e/fixtures/roam-stop-evidence.js';
import { HarnessError } from '../../e2e/harness/environment.js';

const last = { homeEpoch: 4, status: 'stop-pending', observedAt: 1000 };
const timeout = new HarnessError('wait-deadline', 'the same stop confirms stopped', { last });

it('reports a newer participant confirmation beside the stale hub check without copying owner or store data', () => {
  const proof = { home: { epoch: 4 }, observedAt: 2000, evidence: { kind: 'confirmed' as const,
    owner: { pid: 123, startIdentity: 'private', bootId: 'private' } } };
  const sync = { observedAt: 1500, lastSyncAt: 800, connected: false, failure: 'Peer command failed (exit 1)',
    cursors: [{ storeKey: 'private' }] };
  const error = reopenDeadline(timeout, { initial: { reason: 'Exit checks could not verify absence.', observedAt: 900 },
    participant: () => ({ proof }), sync: () => sync });
  expect(error.cause).toBe(timeout);
  expect(error.message).toContain(`Last status: ${JSON.stringify(last)}`);
  expect(error.message).toContain('Stop evidence: ');
  expect(JSON.parse(error.message.split('Stop evidence: ')[1])).toMatchObject({
    initial: { reason: 'Exit checks could not verify absence.', observedAt: 900 },
    participant: { epoch: 4, observedAt: 2000, kind: 'confirmed' },
    sync: { observedAt: 1500, lastSyncAt: 800, connected: false, failure: 'Peer command failed (exit 1)' },
  });
  expect(error.message).not.toContain('private');
});

it('keeps the deadline and participant blocker when the hub catalog cannot be read', () => {
  const error = reopenDeadline(timeout, { initial: { reason: null, observedAt: null },
    participant: () => ({ proof: { home: { epoch: 4 }, observedAt: 2500,
      evidence: { kind: 'pending', reason: 'Local session work has not been verified absent.',
        blockers: [{ kind: 'check', reason: 'Owner still present.' }] } }, refusal: 'stop-pending' }),
    sync: () => { throw new Error('private'); } });
  expect(error.cause).toBe(timeout);
  expect(error.message).toContain(timeout.message);
  expect(error.message).toContain('Owner still present.');
  expect(error.message).toContain('"sync":"unavailable"');
  expect(error.message).not.toContain('private');
});
