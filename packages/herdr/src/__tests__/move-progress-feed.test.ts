// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { moveRecord, moveReader, sessionId, updatedAt } from './move-progress-fixture.js';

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

const queued = { state: 'queued', startedAt: null, phase: null, phaseStartedAt: null, step: undefined, stepStartedAt: undefined, elapsedMs: null };

it.each([
  ['active outcome', { outcome: 'failed', finishedAt: updatedAt }],
  ['queued outcome', { ...queued, outcome: 'failed', finishedAt: updatedAt }],
  ['active done phase', { phase: 'done' }],
  ['queued phase', { ...queued, phase: 'preparing' }],
  ['queued phase start', { ...queued, phaseStartedAt: updatedAt }],
  ['queued step', { ...queued, step: 'check', stepStartedAt: updatedAt }],
  ['queued step start', { ...queued, stepStartedAt: updatedAt }],
  ['queued elapsed', { ...queued, elapsedMs: 0 }],
  ['fractional elapsed', { elapsedMs: 0.5 }],
  ['unsafe elapsed', { elapsedMs: Number.MAX_SAFE_INTEGER + 1 }],
  ['seven days plus one millisecond', { elapsedMs: 604_800_001 }],
  ['enormous elapsed', { elapsedMs: 1e308 }],
])('rejects a move with %s', async (_description, patch) => {
  const reader = moveReader([{ moves: { [sessionId]: moveRecord(patch) } }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
});

it.each([
  ['queued', queued],
  ['active', {}],
  ['active without timing', { phase: null, phaseStartedAt: null, step: undefined, stepStartedAt: undefined, elapsedMs: null }],
  ['active at seven days', { elapsedMs: 604_800_000 }],
  ['active with zero elapsed', { elapsedMs: 0 }],
  ['interrupted', { state: 'interrupted', outcome: null }],
  ['settled without outcome', { state: 'settled', outcome: null }],
  ['settled with outcome', { state: 'settled', phase: 'done', outcome: 'relocated', finishedAt: updatedAt }],
  ['interrupted with outcome', { state: 'interrupted', outcome: 'failed', finishedAt: updatedAt }],
])('accepts a valid %s move', async (_description, patch) => {
  const move = moveRecord(patch);
  const reader = moveReader([{ moves: { [sessionId]: move } }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [], moves: { [sessionId]: move } });
});

it('rejects malformed or oversized collections without rejecting normal feeds', async () => {
  const rows = Array.from({ length: 64 }, (_, i) => [`s${i}`, moveRecord({ sessionId: `s${i}`, requestId: `r${i}` })] as const);
  const maximum = Object.fromEntries(rows), excessive = { ...maximum, [sessionId]: moveRecord() };
  const reader = moveReader([{ moves: [] }, { moves: maximum }, { moves: excessive }]);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
  expect((await reader.read()).moves).toEqual(maximum);
  expect(await reader.read()).toEqual({ feeds: [], errors: [] });
});
