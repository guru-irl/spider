// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { installRemoteRuntime } from '../herdr/ports.js';
import { runtimeInstallPath } from '../../../herdr/src/setup/installer.js';
import { sha256 } from '../../../herdr/src/remote/runtime.js';
import { withRuntimeLocationProbe } from '../../../herdr/src/__tests__/runtime-location-fixture.js';
import type { HcClient, HcRunRequest, MachineName, RuntimeTarget, TerminalAddress } from '../../../herdr/src/contracts.js';

function fixture(badProbe = false) {
  const bytes = Buffer.from('trusted runtime'), on = 'remote.invalid' as MachineName;
  const directory = '/fixture/programs', runtimePath = runtimeInstallPath(directory, bytes);
  const target: RuntimeTarget = { on, directory, runtimePath, runtimeSha256: sha256(bytes), nodePath: '/usr/bin/node', cwd: null, commands: {}, environment: {} };
  const files = new Map<string, Buffer>(), requests: HcRunRequest[] = [], removed: string[] = [];
  const hc = {
    machines: async () => [{ id: 'core', name: on, aliases: [], state: 'connected' }],
    fileRead: async (_on: MachineName, path: string) => { const value = files.get(path); if (!value) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; },
    fileWrite: async (_on: MachineName, path: string, value: Buffer) => { files.set(path, value); },
    run: async (request: HcRunRequest) => {
      requests.push(request);
      if (request.argv[1] === '-e' && request.argv[5] === 'publish') {
        const stage = join(dirname(runtimePath), '.runtime-stage-' + request.argv[6], 'artifact');
        const contents = files.get(stage);
        if (contents) { files.set(runtimePath, contents); files.delete(stage); }
      }
      return { address: `${on}/t${requests.length}` as TerminalAddress, coreId: 'core' };
    },
    events: () => ({ ready: Promise.resolve(), lookup: async (address: TerminalAddress) => ({ address, state: 'finished', exitCode: 0, labels: { 'spider.kind': 'setup-probe' } }), dispose: async () => {} }),
    get: async (address: TerminalAddress) => ({ address, state: 'finished', labels: { 'spider.kind': 'setup-probe' } }),
    read: async (address: TerminalAddress) => requests[Number(address.split('/t')[1]) - 1]?.argv.includes('-e') ? JSON.stringify({ ok: true }) : JSON.stringify({ directory, uid: 1000, mode: badProbe ? 0o777 : 0o700, nodeVersion: 'v22.19.0', nodePath: '/usr/bin/node' }),
    kill: async () => {}, rm: async (address: string) => { removed.push(address); },
  } as unknown as HcClient;
  return { bytes, target, files, requests, removed, hc };
}

test('bootstrap completes when the fake core keeps ordinary jobs live', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture();
  f.files.set(f.target.runtimePath, f.bytes);
  const address = 'remote.invalid/live-job' as TerminalAddress;
  const live = { address, state: 'live', exitCode: null, labels: { 'spider.kind': 'setup-probe' } };
  f.hc.run = async () => ({ address, coreId: 'core' as never });
  f.hc.events = () => ({ ready: Promise.resolve(), lookup: async () => live as never, subscribe: () => () => {}, dispose: () => {} });
  f.hc.get = async () => live as never;
  const client = withRuntimeLocationProbe(f.hc, { runtimeRoot: true });
  const outcome = installRemoteRuntime(client, f.target, f.bytes).then(() => 'completed', error => error.message);
  await vi.advanceTimersByTimeAsync(10_025);
  expect(await outcome).toBe('completed');
  const job = await client.run({ on: f.target.on, argv: ['/usr/bin/node', f.target.runtimePath, '/fixture/request.json'], cwd: null,
    labels: { 'spider.kind': 'exec' }, background: true, outliveParent: true, noNotify: true, parent: null });
  expect(job.address).toBe('remote.invalid/live-job');
});

test('installs and verifies the runtime on the selected destination', async () => {
  const f = fixture();
  await installRemoteRuntime(f.hc, f.target, f.bytes);
  expect(f.files.get(f.target.runtimePath)).toEqual(f.bytes);
  expect(f.requests.filter(request => !request.argv.includes('-e')).map(request => request.argv)).toEqual([
    ['/usr/bin/node', f.target.runtimePath, '--install', f.target.directory],
    ['/usr/bin/node', f.target.runtimePath, '--probe', f.target.directory],
  ]);
  expect(f.requests.every(request => request.on === f.target.on && request.noNotify && request.parent === null)).toBe(true);
  expect(f.removed.length).toBe(f.requests.length);
});

test('replaces corrupt runtime bytes and verifies before probing', async () => {
  const f = fixture();
  f.files.set(f.target.runtimePath, Buffer.from('corrupt runtime'));
  const warnings: string[] = [];
  await installRemoteRuntime(f.hc, f.target, f.bytes, message => warnings.push(message));
  expect(f.files.get(f.target.runtimePath)).toEqual(f.bytes);
  expect(f.requests.filter(request => !request.argv.includes('-e'))).toHaveLength(2);
  expect(warnings.join(' ')).toMatch(/replac/i);
});

test('does not accept an unsafe runtime root or an untrusted artifact', async () => {
  const f = fixture(true);
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'runtime-bootstrap-failed' });
  const other = fixture();
  await expect(installRemoteRuntime(other.hc, other.target, Buffer.from('different'))).rejects.toMatchObject({ code: 'runtime-install-invalid' });
  expect(other.requests).toEqual([]);
});

test('does not probe if the replacement cannot be verified', async () => {
  const f = fixture();
  f.files.set(f.target.runtimePath, Buffer.from('corrupt'));
  f.hc.fileWrite = async () => {};
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'runtime-install-digest-mismatch' });
  expect(f.requests.every(request => request.argv.includes('-e'))).toBe(true);
});

test('refuses a bootstrap terminal returned from another core', async () => {
  const f = fixture();
  f.hc.run = async () => ({ address: 'other/t1' as TerminalAddress, coreId: 'other' as never });
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'runtime-bootstrap-failed' });
});

test('refuses an unsafe runtime directory before reading or writing the artifact', async () => {
  const f = fixture();
  f.hc.read = async () => JSON.stringify({ ok: false, message: 'Unsafe runtime directory /fixture (mode 770)' });
  const reads: string[] = [];
  f.hc.fileRead = async (_on, path) => { reads.push(path); return Buffer.from('unused'); };
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'unsafe-runtime-path', message: expect.stringContaining('770') });
  expect(reads).toEqual([]);
  expect(f.files.size).toBe(0);
});
