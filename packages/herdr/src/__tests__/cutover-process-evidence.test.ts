// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { assessSessionLiveness, type ProcessInventoryPorts } from '../sessions/lease.js';
import type { SessionId } from '../contracts.js';

const file = '/fixture/session.jsonl';
function inventory(holders: number[]): ProcessInventoryPorts {
  return {
    presence: { list: async () => [], remove: async () => {}, record: async () => {} },
    leases: { get: async () => null },
    processes: async () => [{ pid: 123, startIdentity: 'start', classification: 'pi' }],
    probe: async () => ({ kind: 'live', startIdentity: 'start' }),
    sessionHolders: async (target: string, pids: readonly number[]) => target === file ? pids.filter(pid => holders.includes(pid)) : [],
  } as unknown as ProcessInventoryPorts;
}

test('an unrelated unrecorded process does not block a session', async () => {
  expect(await assessSessionLiveness(file, inventory([]))).toEqual({ kind: 'free' });
});

test('an unrecorded process proved to hold the session is refused', async () => {
  expect(await assessSessionLiveness(file, inventory([123]))).toEqual({ kind: 'uncertain', pids: [123] });
});

test('a process recorded for another session still blocks if it holds this file', async () => {
  const ports = inventory([123]);
  ports.presence.list = async () => [{ version: 1, pid: 123, startIdentity: 'start', sessionId: 'other' as SessionId, sessionFile: '/fixture/other.jsonl', sessionName: null, kind: 'top-level', mode: 'tui', hcAddress: null, extensionArguments: [] }];
  ports.processes = async () => [{ pid: 123, startIdentity: 'start', classification: 'pi' }];
  ports.probe = async () => ({ kind: 'live', startIdentity: 'start' });
  expect(await assessSessionLiveness(file, ports)).toEqual({ kind: 'uncertain', pids: [123] });
});

test('an uncertain presence naming the selected session ID is refused', async () => {
  const ports = inventory([]);
  ports.presence.list = async () => [{ version: 1, pid: 123, startIdentity: 'start', sessionId: 'selected' as SessionId, sessionFile: null, sessionName: null, kind: 'top-level', mode: 'tui', hcAddress: null, extensionArguments: [] }];
  ports.probe = async () => ({ kind: 'unknown' });
  expect(await assessSessionLiveness(file, ports, undefined, 'selected' as SessionId)).toEqual({ kind: 'uncertain', pids: [123] });
});
