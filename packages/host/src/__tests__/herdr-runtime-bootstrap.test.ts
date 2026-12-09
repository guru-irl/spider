// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { installRemoteRuntime } from '../herdr/ports.js';
import { runtimeInstallPath } from '../../../herdr/src/setup/installer.js';
import { sha256 } from '../../../herdr/src/remote/runtime.js';
import type { HcClient, HcRunRequest, MachineName, RuntimeTarget, TerminalAddress } from '../../../herdr/src/contracts.js';

function fixture(badProbe = false) {
  const bytes = Buffer.from('trusted runtime'), on = 'remote.invalid' as MachineName;
  const directory = '/fixture/programs', runtimePath = runtimeInstallPath(directory, bytes);
  const target: RuntimeTarget = { on, directory, runtimePath, runtimeSha256: sha256(bytes), nodePath: '/usr/bin/node', cwd: null, commands: {}, environment: {} };
  const files = new Map<string, Buffer>(), requests: HcRunRequest[] = [], removed: string[] = [];
  const hc = {
    fileRead: async (_on: MachineName, path: string) => { const value = files.get(path); if (!value) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; },
    fileWrite: async (_on: MachineName, path: string, value: Buffer) => { files.set(path, value); },
    run: async (request: HcRunRequest) => { requests.push(request); return { address: `${on}/t${requests.length}` as TerminalAddress, coreId: 'core' }; },
    events: () => ({ ready: Promise.resolve(), lookup: async (address: TerminalAddress) => ({ address, state: 'finished', exitCode: 0, labels: { 'spider.kind': 'setup-probe' } }), dispose: async () => {} }),
    get: async (address: TerminalAddress) => ({ address, state: 'finished', labels: { 'spider.kind': 'setup-probe' } }),
    read: async () => JSON.stringify({ directory, uid: 1000, mode: badProbe ? 0o777 : 0o700, nodeVersion: 'v22.19.0', nodePath: '/usr/bin/node' }),
    kill: async () => {}, rm: async (address: string) => { removed.push(address); },
  } as unknown as HcClient;
  return { bytes, target, files, requests, removed, hc };
}

test('installs and verifies the runtime on the selected destination', async () => {
  const f = fixture();
  await installRemoteRuntime(f.hc, f.target, f.bytes);
  expect(f.files.get(f.target.runtimePath)).toEqual(f.bytes);
  expect(f.requests.map(request => request.argv)).toEqual([
    ['/usr/bin/node', f.target.runtimePath, '--install', f.target.directory],
    ['/usr/bin/node', f.target.runtimePath, '--probe', f.target.directory],
  ]);
  expect(f.requests.every(request => request.on === f.target.on && request.noNotify)).toBe(true);
  expect(f.removed).toEqual(['remote.invalid/t1', 'remote.invalid/t2']);
});

test('does not overwrite different bytes at the versioned runtime path', async () => {
  const f = fixture();
  f.files.set(f.target.runtimePath, Buffer.from('corrupt runtime'));
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'runtime-install-digest-mismatch' });
  expect(f.files.get(f.target.runtimePath)?.toString()).toBe('corrupt runtime');
  expect(f.requests).toEqual([]);
});

test('does not accept an unsafe runtime root or an untrusted artifact', async () => {
  const f = fixture(true);
  await expect(installRemoteRuntime(f.hc, f.target, f.bytes)).rejects.toMatchObject({ code: 'runtime-bootstrap-failed' });
  const other = fixture();
  await expect(installRemoteRuntime(other.hc, other.target, Buffer.from('different'))).rejects.toMatchObject({ code: 'runtime-install-invalid' });
  expect(other.requests).toEqual([]);
});
