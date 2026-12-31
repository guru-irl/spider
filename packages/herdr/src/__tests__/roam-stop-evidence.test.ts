// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { createReplica } from '@spider/db-core/testutil';
import { createHomeStore } from '../../../roam/src/relocate/home.js';
import { openJournal, relocateStopCheckFailed } from '../../../roam/src/journal.js';
import { processStartIdentity } from '../jobs/handoff.js';
import type { SessionId } from '../../../roam/src/relocate/types.js';
import { reopenDeadline, sourceStopCheck, stopReport, stopSample } from '../../e2e/fixtures/roam-stop-evidence.js';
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

it('retains the committed home and cached status when the replica cannot be sampled', async ({ onTestFinished }) => {
  const machine = '19751964-89df-4520-92a1-94290431637c';
  const hub = createReplica('global', machine, { file: 'spider.db' });
  onTestFinished(hub.close);
  const homes = createHomeStore({ db: hub.db, hubMachineId: machine, localMachineId: machine });
  const id = 'session' as SessionId;
  const before = await homes.initialize(id, machine);
  const home = { ...before, state: 'stopped' as const, epoch: before.epoch + 1 };
  await homes.compareAndSwap(before, home);
  const sample = stopSample(hub.root, { root: `${hub.root}/missing`, id: 'box' }, id, () => true);
  const line = stopReport([sample, { ...sample, at: sample.at + 250 }], home.epoch, null, true);
  expect(line.startsWith('Stop timeline: ')).toBe(true);
  expect(JSON.parse(line.slice('Stop timeline: '.length))).toMatchObject({ samples: 2, ms: { replica: null, absence: null },
    changes: [{ state: { hub: { home, status: 'stop-pending' }, box: 'unavailable', alive: true } }] });
});

it('reads the latest Stop result for a return from the participant journal', ({ onTestFinished }) => {
  const machine = '19751964-89df-4520-92a1-94290431637c';
  const box = createReplica('global', machine);
  onTestFinished(box.close);
  const journal = openJournal(join(box.root, 'roam', 'journal.db'));
  journal.record('return', relocateStopCheckFailed, { at: 100, substep: 'shutdown' });
  journal.record('return', relocateStopCheckFailed, { at: 200, substep: 'wait-exit', pid: process.pid,
    startIdentity: processStartIdentity(process.pid), shutdown: { delivered: false, transport: { code: 'ENOENT', message: 'private' } },
    fallback: 'delivered', message: 'private' });
  journal.record('another-move', relocateStopCheckFailed, { at: 300, substep: 'wait-terminal' });
  expect(sourceStopCheck(box.root, 'return')).toEqual({ at: 200, substep: 'wait-exit', pid: process.pid, target: 'same',
    sampledAt: expect.any(Number), delivered: 0, replyCode: null, transport: 'ENOENT', fallback: 'delivered' });
});

it('separates delivery, supervisor, exit, absence and cache delay for the requested epoch', () => {
  const home = { sessionId: 's' as SessionId, machineId: 'box', epoch: 4, moveId: null, updatedAt: 1,
    state: 'stopped' as const, destination: null };
  const stale = { epoch: 2, kind: 'confirmed' as const, observedAt: 10 };
  const hub = { home, status: 'stop-pending' as const, reason: null, observedAt: null, observation: stale,
    sync: undefined, ledger: 'fresh', pending: [] };
  const box = { home, modeEpoch: 4, proof: stale };
  const checking = { ...box, proof: { epoch: 4, observedAt: 570, kind: 'checking' as const } };
  const confirmed = { ...box, proof: { epoch: 4, observedAt: 1130, kind: 'confirmed' as const } };
  const line = stopReport([
    { at: 100, state: { hub, box: { ...box, home: null, modeEpoch: undefined }, alive: true } },
    { at: 300, state: { hub, box, alive: true } },
    { at: 600, state: { hub, box: checking, alive: true } },
    { at: 850, state: { hub, box: checking, alive: false } },
    { at: 1150, state: { hub, box: confirmed, alive: false } },
    { at: 3150, state: { hub: { ...hub, status: 'stopped' }, box: confirmed, alive: false } },
  ], 4, 750, false);
  expect(line.startsWith('Stop summary: ')).toBe(true);
  expect(JSON.parse(line.slice('Stop summary: '.length)).ms).toMatchObject({ replica: 200, supervisor: 300,
    checkToExit: 250, shutdownToExit: 100, absence: 300, hubPoll: 2000 });
  expect(line).not.toContain('changes');
});
