// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assessSessionLiveness, recordedSessionLiveness, createSessionLeases, type ProcessInventoryPorts } from '../sessions/lease.js';
import { claimIdLock } from '../sessions/id-lock.js';

function fixture() {
  const base = resolve('.spider/scratch/lock-evidence'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'case-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const ports: ProcessInventoryPorts = {
    presence: { list: async () => [], remove: async () => {}, record: async () => {} },
    leases: createSessionLeases(root),
    processes: async () => [{ pid: 123, startIdentity: 'start', classification: 'pi' }],
    probe: async () => ({ kind: 'live', startIdentity: 'start' }),
  };
  return { root, ports, file: join(root, 'session.jsonl') };
}

test('an unrecorded process without session evidence does not block', async () => {
  const f = fixture();
  expect(await assessSessionLiveness(f.file, f.ports, undefined, 'selected')).toEqual({ kind: 'free' });
});

test('an unrecorded live ID-lock owner blocks its session', async () => {
  const f = fixture();
  await claimIdLock(f.root, 'selected', { pid: 123, startIdentity: 'start' }, f.ports.probe, { bootId: async () => 'boot' });
  expect(await assessSessionLiveness(f.file, f.ports, undefined, 'selected')).toEqual({ kind: 'live', pids: [123] });
  expect(await recordedSessionLiveness(f.file, f.ports, 'selected')).toEqual({ kind: 'live', pids: [123] });
  f.ports.probe = async () => ({ kind: 'unknown' });
  expect(await assessSessionLiveness(f.file, f.ports, undefined, 'selected')).toEqual({ kind: 'uncertain', pids: [123] });
  expect(await recordedSessionLiveness(f.file, f.ports, 'selected')).toEqual({ kind: 'uncertain', pids: [123] });
  f.ports.probe = async () => ({ kind: 'live', startIdentity: 'reused' });
  expect(await assessSessionLiveness(f.file, f.ports, undefined, 'selected')).toEqual({ kind: 'free' });
});
