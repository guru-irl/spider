// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import type { CoreId } from '../contracts.js';
import { encodePaneServiceReply, parsePaneServiceReply, parsePaneServiceRequest, PANE_REPLY_LIMIT } from '../panes/codec.js';
import { runHerdrCli, type HerdrCliPorts } from '../setup/cli.js';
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
  const reply = paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: home, '000-second': large });
  expect(reply).toMatchObject({ complete: true, omittedRows: 0, machines, sessionHomes: { [session]: home } });
  expect(Object.keys(reply.sessionHomes ?? {})).toEqual([session]);
  expect(Buffer.byteLength(encodePaneServiceReply(reply))).toBeLessThanOrEqual(PANE_REPLY_LIMIT);
  expect(paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: large })).not.toHaveProperty('sessionHomes');
});


test('requires the literal true when opting into session homes', () => {
  const request = { version: 1, op: 'snapshot', operationId: 'snapshot' };
  expect(parsePaneServiceRequest(request)).toEqual(request);
  expect(parsePaneServiceRequest({ ...request, withSessionHomes: true })).toEqual({ ...request, withSessionHomes: true });
  for (const value of [false, null, 0, 1, '', 'true', [], {}]) {
    expect(() => parsePaneServiceRequest({ ...request, withSessionHomes: value })).toThrow();
  }
  expect(() => parsePaneServiceRequest({ ...request, withSessionHomes: undefined })).toThrow();
});

test('CLI forwards the session homes opt-in', async () => {
  let received: unknown;
  const ports: HerdrCliPorts = {
    request: async () => { throw new Error('unexpected'); },
    setupParts: async () => { throw new Error('unexpected'); },
    doctorParts: async () => { throw new Error('unexpected'); },
    panes: async request => { received = request; return envelope; },
    stdout() {}, stderr() {},
  };
  const request = { version: 1, op: 'snapshot', operationId: 'snapshot', withSessionHomes: true };
  expect(await runHerdrCli(['panes', 'request', '--json', JSON.stringify(request)], ports)).toBe(0);
  expect(received).toEqual(request);
});

test('parsed homes have no inherited entries', () => {
  const parsed = parsePaneServiceReply({ ...envelope, sessionHomes: { [session]: home } });
  if (parsed.kind !== 'snapshot' || !parsed.sessionHomes) throw new Error('missing homes');
  expect(parsed.sessionHomes['constructor']).toBeUndefined();
  expect(parsed.sessionHomes['__proto__']).toBeUndefined();
  const reply = parsePaneServiceReply({ ...envelope, sessionHomes: { constructor: home } });
  if (reply.kind !== 'snapshot' || !reply.sessionHomes) throw new Error('missing homes');
  expect(reply.sessionHomes['constructor']).toEqual(home);
  expect(() => parsePaneServiceReply({ ...envelope, sessionHomes: JSON.parse('{"__proto__":{"machine":"display.invalid","coreId":"core-display"}}') })).toThrow();
});

test('keeps the newest 128 home hints even when given more', () => {
  const homes = Object.fromEntries(Array.from({ length: 129 }, (_, n) => [`session-${String(n).padStart(3, '0')}`, home]));
  const reply = paneSnapshot(state, [], { rows: [], complete: true }, {}, homes);
  expect(Object.keys(reply.sessionHomes ?? {})).toEqual(Array.from({ length: 128 }, (_, n) => `session-${String(128 - n).padStart(3, '0')}`));
});

test('includes a home entry that fits the wire budget exactly', () => {
  const machines: MachineChoice[] = Array.from({ length: 64 }, (_, n) => ({
    key: `machine-${n}.invalid`, alias: null, coreId: null, label: 'x'.repeat(16000), machineId: null, state: 'disconnected',
  }));
  const base = paneSnapshot(state, machines, { rows: [], complete: true }, {});
  const remaining = PANE_REPLY_LIMIT - 1 - Buffer.byteLength(JSON.stringify(base)) - Buffer.byteLength(',"sessionHomes":{}')
    - Buffer.byteLength(JSON.stringify(session)) - 1 - Buffer.byteLength(JSON.stringify(home));
  expect(remaining).toBeGreaterThan(0);
  // Pad across labels so each stays within the text field's own limit.
  for (let i = 0, left = remaining; left > 0; i++) {
    const add = Math.min(left, 300);
    machines[i] = { ...machines[i]!, label: machines[i]!.label + 'x'.repeat(add) };
    left -= add;
  }
  const reply = paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: home });
  expect(reply.sessionHomes).toEqual({ [session]: home });
  expect(Buffer.byteLength(JSON.stringify(reply) + '\n')).toBe(PANE_REPLY_LIMIT);
  machines[0] = { ...machines[0]!, label: machines[0]!.label + 'x' };
  const tooLarge = paneSnapshot(state, machines, { rows: [], complete: true }, {}, { [session]: home });
  expect(tooLarge).not.toHaveProperty('sessionHomes');
  expect(Buffer.byteLength(JSON.stringify(tooLarge) + '\n')).toBeLessThanOrEqual(PANE_REPLY_LIMIT);
});


test('reserves the CLI newline when the base snapshot exactly fills the limit', () => {
  const machines: MachineChoice[] = Array.from({ length: 64 }, (_, n) => ({
    key: `machine-${n}.invalid`, alias: null, coreId: null, label: 'x'.repeat(16000), machineId: null, state: 'disconnected',
  }));
  const row = { sessionId: 'session' as import('../contracts.js').SessionId, generation: null, name: null, status: 'running', updatedAt: 1, machineKey: 'machine-1.invalid', owner: null, target: null, unavailableReason: 'not-in-hc' as const, children: [] as [], consoles: [] as [] };
  const base = paneSnapshot(state, machines, { rows: [row], complete: true }, {});
  let left = PANE_REPLY_LIMIT - Buffer.byteLength(JSON.stringify(base));
  for (let i = 0; left > 0; i++) {
    const add = Math.min(left, 300);
    machines[i] = { ...machines[i]!, label: machines[i]!.label + 'x'.repeat(add) };
    left -= add;
  }
  const reply = paneSnapshot(state, machines, { rows: [row], complete: true }, {});
  expect(Buffer.byteLength(JSON.stringify(reply) + '\n')).toBeLessThanOrEqual(PANE_REPLY_LIMIT);
  expect(reply.rows).toEqual([]);
});
