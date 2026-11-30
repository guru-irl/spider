// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { moveRecord, moveReader, sessionId } from './move-progress-fixture.js';

it('takes the captured hub progress from the helper even when the owner feed is absent', async () => {
  const move = moveRecord();
  const reader = moveReader([{ moves: { [sessionId]: move } }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [], moves: { [sessionId]: move } });
});

it('distinguishes an older helper from a helper with no moves', async () => {
  const reader = moveReader([{}, { moves: {} }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
  expect(await reader.read()).toEqual({ feeds: [], errors: [], moves: {} });
});

it.each([
  { state: 'moving' }, { phase: 'uploading' }, { outcome: 'timeout' }, { revision: -1 }, { updatedAt: 0.5 },
  { sessionId: 'different' }, { sourceLabel: 'Laptop\ncommand' }, { destinationLabel: '界'.repeat(100) },
  { destinationLabel: '\u202eBuild box' }, { requestId: 'r'.repeat(257) }, { moveId: false }, { elapsedMs: -1 },
  { completedPhases: ['done'] }, { availability: { state: 'running' } }, { reasonCode: 'a'.repeat(65) },
  { recoveryActions: ['force'] }, { stepStartedAt: undefined }, { outcome: 'relocated', finishedAt: undefined },
])('drops the entire moves collection if one row is invalid: %j', async patch => {
  const valid = moveRecord({ sessionId: 'other', requestId: 'another-request' });
  const reader = moveReader([{ moves: { [sessionId]: { ...moveRecord(), ...patch }, other: valid } }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
});

it('rejects malformed or oversized collections without rejecting normal feeds', async () => {
  const rows = Array.from({ length: 64 }, (_, i) => [`s${i}`, moveRecord({ sessionId: `s${i}`, requestId: `r${i}` })] as const);
  const maximum = Object.fromEntries(rows), excessive = { ...maximum, [sessionId]: moveRecord() };
  const reader = moveReader([{ moves: [] }, { moves: maximum }, { moves: excessive }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
  expect((await reader.read()).moves).toEqual(maximum);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
});
