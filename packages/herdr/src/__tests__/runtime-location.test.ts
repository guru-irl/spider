// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertRemoteRuntimeLocation, remoteRuntimeProbe, RUNTIME_LOCATION_CHECK } from '../remote/runtime-location.js';
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';
import { HERDR_KINDS, HERDR_LABELS, type CoreId, type HcClient, type MachineName, type MachineSummary, type TerminalAddress, type TerminalSummary } from '../contracts.js';

function fixture() {
  const base = resolve('.spider/scratch/runtime-location'); mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, 'case-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const parent = join(home, 'runtime'), directory = join(parent, 'programs'), file = join(parent, 'runtime.mjs');
  mkdirSync(parent, { mode: 0o700 });
  const check = (create = true) => {
    const child = spawnSync(process.execPath, ['-e', RUNTIME_LOCATION_CHECK, file, directory, create ? 'create' : 'check'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout) as { ok: boolean; message?: string };
  };
  return { home, parent, directory, file, check };
}

function probeLocation(on: string, extra: MachineSummary[] = []) {
  const machine: MachineSummary = { id: 'Core-A.invalid' as CoreId, name: 'box.invalid' as MachineName, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected core operation'); };
  const hc = withRuntimeLocationProbe({ identity: unexpected, caller: unexpected, machines: async () => [machine, ...extra],
    run: unexpected, get: unexpected, read: unexpected, kill: unexpected, rm: unexpected, setLabels: unexpected,
    fileRead: unexpected, fileWrite: unexpected, events: () => { throw new Error('Unexpected core subscription'); } } satisfies HcClient);
  return assertRemoteRuntimeLocation(hc, { on: on as MachineName, nodePath: process.execPath, runtimePath: '/fixture/runtime.mjs', directory: '/fixture/programs' });
}

function probeReply(on: string, address: string, coreId: string) {
  const machine: MachineSummary = { id: 'Core-A' as CoreId, name: 'box.invalid' as MachineName, aliases: ['alias.invalid'], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  const terminal: TerminalSummary = { address: address as TerminalAddress, parent: null, labels: { [HERDR_LABELS.kind]: HERDR_KINDS.setupProbe }, state: 'finished', status: null, exitCode: 0, reason: 'exited', signal: null, finishedAt: 0 };
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected core operation'); };
  const hc: HcClient = { identity: unexpected, caller: unexpected, machines: async () => [machine],
    run: async () => ({ address: terminal.address, coreId: coreId as CoreId }),
    get: async () => terminal, read: async () => 'probe output', kill: unexpected, rm: async () => {},
    setLabels: unexpected, fileRead: unexpected, fileWrite: unexpected,
    events: () => ({ ready: Promise.resolve(), lookup: async () => terminal, subscribe: () => () => {}, dispose: () => {} }) };
  return remoteRuntimeProbe(hc, { on: on as MachineName, nodePath: 'node' }, ['node']);
}

test('accepts a canonical machine address for a core ID destination', async () => {
  await expect(probeReply('Core-A', 'box.invalid/t1', 'Core-A')).resolves.toBe('probe output');
});

test('accepts a canonical machine address for an alias destination', async () => {
  await expect(probeReply('alias.invalid', 'box.invalid/t1', 'Core-A')).resolves.toBe('probe output');
});

test('rejects a canonical machine address with the wrong core ID', async () => {
  await expect(probeReply('Core-A', 'box.invalid/t1', 'other-core')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('different destination') });
});

test('rejects an unrelated address even with the selected core ID', async () => {
  await expect(probeReply('Core-A', 'other.invalid/t1', 'Core-A')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('different destination') });
});

test('probes a destination configured by its exact core ID', async () => {
  await expect(probeLocation('Core-A.invalid')).resolves.toBeUndefined();
});

test('does not case-fold core IDs', async () => {
  await expect(probeLocation('core-a.invalid')).rejects.toMatchObject({ code: 'runtime-bootstrap-failed' });
});

test('refuses a core ID that also names a different destination', async () => {
  const other: MachineSummary = { id: 'other-core' as CoreId, name: 'other.invalid' as MachineName, aliases: ['core-a.invalid'], state: 'connected', sessionNamespace: 'fixture', runtime: null };
  await expect(probeLocation('Core-A.invalid', [other])).rejects.toMatchObject({ code: 'runtime-bootstrap-failed', message: expect.stringContaining('ambiguous') });
});

test('creates a private runtime root under a safe home', () => {
  const f = fixture();
  expect(f.check()).toEqual({ ok: true });
});

test('refuses a group-writable ancestor and names its mode', () => {
  const f = fixture(); chmodSync(f.parent, 0o770);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.parent) });
  expect(f.check().message).toContain('770');
});

test('refuses a symlink runtime and a writable runtime file', () => {
  const f = fixture(); const target = join(f.home, 'other'); writeFileSync(target, 'x'); symlinkSync(target, f.file);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.file) });
  rmSync(f.file); writeFileSync(f.file, 'x'); chmodSync(f.file, 0o666);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining('666') });
});

test('read-only checks do not create missing directories', () => {
  const f = fixture();
  expect(f.check(false).ok).toBe(false);
  expect(f.check().ok).toBe(true);
});
