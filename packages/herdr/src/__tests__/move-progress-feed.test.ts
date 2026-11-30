// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { createFeedReader } from '../../assets/shared/feed.js';
import { moveRecord, moveReader } from './move-progress-fixture.js';

it('takes move progress from the helper even when the owner feed is absent', async () => {
  const move = moveRecord();
  const reader = moveReader([{ moves: { [move.sessionId]: move } }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [], moves: { [move.sessionId]: move } });
});

it('does not change snapshots from a helper that has no moves collection', async () => {
  expect(await moveReader([{}]).read()).toEqual({ feeds: [], errors: [] });
});

it.each([
  { state: 'moving' }, { phase: 'uploading' }, { outcome: 'timeout' }, { revision: -1 }, { updatedAt: 0.5 },
  { sessionId: 'different' }, { sourceLabel: 'laptop\ncommand' }, { destinationLabel: '界'.repeat(100) },
  { sourceLabel: '   ' }, { destinationLabel: '\u202ebuild-box' },
  { requestId: 'r'.repeat(257) }, { moveId: false }, { elapsedMs: -1 }, { completedPhases: ['done'] },
  { availability: { state: 'running' } }, { reasonCode: 'a'.repeat(129) }, { recoveryActions: ['force'] },
  { phase: 'done' }, { state: 'settled', finishedAt: 100 },
])('drops only the malformed move %j', async patch => {
  const good = moveRecord({ sessionId: 'other', requestId: 'other-request' });
  const reader = moveReader([{ moves: { s1: { ...moveRecord(), ...patch }, other: good } }]);
  expect((await reader.read()).moves).toEqual({ other: good });
});

it('rejects a malformed or unbounded collection without rejecting normal feeds', async () => {
  const excessive = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`s${i}`, moveRecord({ sessionId: `s${i}`, requestId: `r${i}` })]));
  const reader = moveReader([{ moves: [] }, { moves: excessive }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
});

it('does not regress a request or bring back a request replaced by a retry or undo', async () => {
  const fresh = moveRecord({ revision: 3 });
  const retry = moveRecord({ requestId: 'retry-opaque', revision: 0, updatedAt: fresh.updatedAt + 1, elapsedMs: 0, phase: 'preparing', completedPhases: [] });
  const reader = moveReader([fresh, { ...fresh, revision: 2, phase: 'preparing' }, retry,
    { ...fresh, revision: 4, updatedAt: retry.updatedAt + 1 }].map(record => ({ moves: { s1: record } })));
  for (const want of [fresh, fresh, retry, retry]) expect((await reader.read()).moves).toEqual({ s1: want });
});

it('does not mistake owner feed heartbeats or missing move snapshots for new progress', async () => {
  const move = moveRecord();
  const reader = moveReader([{ moves: { s1: move } }, {}, { moves: {} }]);
  expect((await reader.read()).moves?.s1).toEqual(move);
  expect((await reader.read()).moves).toBeUndefined();
  expect((await reader.read()).moves).toEqual({});
});

it('uses safe own keys in the moves collection', async () => {
  const move = moveRecord({ sessionId: '__proto__' });
  const reader: ReturnType<typeof createFeedReader> = moveReader([{ moves: { ['__proto__']: move } }]);
  const result = await reader.read();
  expect(Object.hasOwn(result.moves!, '__proto__')).toBe(true);
  expect(result.moves?.['__proto__']).toEqual(move);
});
