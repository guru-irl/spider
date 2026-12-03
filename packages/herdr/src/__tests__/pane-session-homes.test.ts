// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import type { CoreId } from '../contracts.js';
import { encodePaneServiceReply, parsePaneServiceReply, PANE_REPLY_LIMIT } from '../panes/codec.js';
import { paneSnapshot } from '../panes/snapshot.js';
import type { MachineChoice, PlacementState } from '../panes/types.js';

const session = '00000000-0000-7000-8000-000000000001';
const home = { machine: 'display.invalid', coreId: 'core-display' as CoreId };
const envelope = { version: 1, kind: 'snapshot', revision: 1, machines: [], presentations: [], rows: [], targetFacts: {}, complete: true, omittedRows: 0 } as const;
const state: PlacementState = { version: 2, revision: 1, presentations: [], slots: [], attempts: [], choices: [], launches: [] };

test('round-trips an optional map keyed by the full session ID', () => {
  const snapshot = { ...envelope, sessionHomes: { [session]: home } };
  expect(parsePaneServiceReply(JSON.parse(encodePaneServiceReply(snapshot)))).toEqual(snapshot);
  expect(parsePaneServiceReply(JSON.parse(encodePaneServiceReply(envelope)))).not.toHaveProperty('sessionHomes');
});

test.for([
  ['a bad session key', { 'not/a/session': home }, 'Invalid pane identifier'],
  ['an empty machine name', { [session]: { ...home, machine: '' } }, 'Invalid pane text'],
  ['a non-string core ID', { [session]: { ...home, coreId: 7 } }, 'Invalid pane text'],
  ['a malformed core ID', { [session]: { ...home, coreId: 'core/terminal' } }, 'Invalid pane identifier'],
  ['an extra entry field', { [session]: { ...home, address: 'core/terminal' } }, 'Unknown pane field'],
  ['a null map', null, 'Expected an object'],
  ['an over-cap map', Object.fromEntries(Array.from({ length: 129 }, (_, n) => [`session-${n}`, home])), 'Too many session homes'],
] as const)('rejects %s', ([_label, sessionHomes, message]) => {
  expect(() => parsePaneServiceReply({ ...envelope, sessionHomes: { [session]: home } })).not.toThrow();
  expect(() => parsePaneServiceReply({ ...envelope, sessionHomes })).toThrow(message);
});

test('uses only spare wire bytes for session homes and keeps the prefix that fits', () => {
  // Existing machine labels use most of the reply budget. Only the optional field should shrink.
  const machines: MachineChoice[] = Array.from({ length: 63 }, (_, n) => ({
    key: `machine-${n}.invalid`, alias: null, coreId: null, label: 'x'.repeat(16_384), machineId: null, state: 'disconnected',
  }));
  const large = { ...home, machine: `${'é'.repeat(6_000)}.invalid` };
  const reply = paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: home, 'second-session': large });
  expect(reply).toMatchObject({ complete: true, omittedRows: 0, machines, sessionHomes: { [session]: home } });
  expect(Object.keys(reply.sessionHomes ?? {})).toEqual([session]);
  expect(Buffer.byteLength(encodePaneServiceReply(reply))).toBeLessThanOrEqual(PANE_REPLY_LIMIT);
  expect(paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: large })).not.toHaveProperty('sessionHomes');
});
