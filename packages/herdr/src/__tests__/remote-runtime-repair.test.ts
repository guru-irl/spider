// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { executeRemote, type RemoteExecutionPorts } from '../remote/execute.js';
import { sha256 } from '../remote/runtime.js';
import type { HcClient, JobHandle, JobPort, MachineName, Owner } from '../contracts.js';

async function fixture(initial: Buffer | null) {
  vi.stubEnv('HC_TERMINAL_ID', '');
  await mkdir(resolve('.spider/scratch/runtime-repair'), { recursive: true });
  const root = await mkdtemp(resolve('.spider/scratch/runtime-repair/case-'));
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  const on = 'remote.invalid' as MachineName, bytes = Buffer.from('trusted runtime');
  const owner = { sessionId: 'session', generation: 'generation', name: null, cwd: root, sessionFile: null,
    terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as Owner;
  const target = { on, cwd: null, directory: '/fixture/programs', commands: {}, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) };
  let installed = initial, launches = 0;
  const hc = { fileRead: async () => { if (!installed) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return installed; } } as unknown as HcClient;
  const jobs = { start: async () => { launches++; const localDirectory = join(root, 'job'); await mkdir(localDirectory); return {
    id: 'job' as JobHandle['id'], address: 'remote.invalid/job' as JobHandle['address'], remoteDirectory: '/fixture/job', localDirectory,
    finished: Promise.resolve({ reason: 'exited', exitCode: 0, signal: null, finishedAt: 1 }), cancel: async () => {},
  }; }, consumeNotice: async () => {} } as unknown as JobPort;
  const ports: RemoteExecutionPorts = { hc, jobs, target: async () => target, environmentPolicy: env => env, clock: Date.now,
    prepare: async () => ({ directory: '/fixture/job', argv: ['node'], files: [], cwd: null, env: {} }),
    logSink: async () => ({ collect: async () => ({ stdout: 'ok\n', stderr: '', stdoutBytes: 3, stderrBytes: 0, complete: true, capped: false,
      receipt: { version: 1, jobId: 'job', nonce: 'nonce', requestSha256: 'a'.repeat(64), indexSha256: 'b'.repeat(64), outcome: 'exited', exitCode: 0, signal: null, finishedAt: 1, stdoutBytes: 3, stderrBytes: 0 } }), dispose() {} }) };
  return { ports, target, bytes, install: (value: Buffer) => { installed = value; }, launches: () => launches,
    execute: () => executeRemote({ on, owner, source: { kind: 'code', language: 'javascript', code: '0' } }, ports) };
}

test('installs a missing versioned runtime before launch', async () => {
  const f = await fixture(null);
  f.ports.installRuntime = async () => { f.install(f.bytes); };
  expect(await f.execute()).toMatchObject({ outcome: 'exited', stdout: 'ok\n' });
  expect(f.launches()).toBe(1);
});

test('does not replace mismatched bytes at the content-addressed runtime path', async () => {
  const f = await fixture(Buffer.from('corrupt runtime'));
  f.ports.installRuntime = async () => { f.install(f.bytes); };
  await expect(f.execute()).rejects.toMatchObject({ code: 'runtime-not-installed' });
  expect(f.launches()).toBe(0);
});

test('does not launch if installation fails or installs the wrong bytes', async () => {
  const f = await fixture(null);
  f.ports.installRuntime = async () => { throw Object.assign(new Error('not writable'), { code: 'EACCES' }); };
  await expect(f.execute()).rejects.toMatchObject({ code: 'EACCES' });
  f.ports.installRuntime = async () => { f.install(Buffer.from('incorrect')); };
  await expect(f.execute()).rejects.toMatchObject({ code: 'runtime-not-installed' });
  expect(f.launches()).toBe(0);
});
