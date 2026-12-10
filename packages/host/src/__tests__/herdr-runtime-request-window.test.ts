// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withRuntimeLocationProbe } from '../../../herdr/src/__tests__/runtime-location-fixture.js';
import { createHostHerdrPorts } from '../herdr/ports.js';
import { parseRuntimeRequest, sha256 } from '../../../herdr/src/remote/runtime.js';
import type { HcClient, HerdrConfig, JobRecord, MachineName, PreparedProgram } from '../../../herdr/src/contracts.js';

vi.mock('@spider/herdr/remote/transfer', async original => ({
  ...await original<typeof import('@spider/herdr/remote/transfer')>(),
  createFileLogSink: async () => ({ position: () => 0, write: async () => {}, read: async () => Buffer.alloc(0), maxCaptureBytes: 1024, finish() {} }),
}));

test('the production payload request leaves time for a slow label lookup', async () => {
  await mkdir(resolve('.spider/scratch/runtime-request'), { recursive: true });
  const root = await mkdtemp(resolve('.spider/scratch/runtime-request/case-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const on = 'remote.invalid' as MachineName, directory = '/fixture/programs/job';
  const files = new Map<string, Buffer>();
  const hc = withRuntimeLocationProbe({ fileWrite: async (_on: MachineName, path: string, bytes: Buffer) => { files.set(path, bytes); },
    fileRead: async (_on: MachineName, path: string) => files.get(path)!,
    machines: async () => [{ id: 'core', name: on, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null }],
  } as unknown as HcClient);
  const config = { machines: [{ name: on, aliases: [], nodePath: 'node', runtime: { directory: '/fixture/programs' } }] } as unknown as HerdrConfig;
  const output = createHostHerdrPorts({ hc, config, runtimeBytes: Buffer.alloc(0), runtimePath: () => '/fixture/runtime.mjs' });
  onTestFinished(() => output.dispose());
  const job = { id: 'job', machine: on, remoteDirectory: directory, localDirectory: root } as JobRecord;
  const marker = Buffer.from('f'.repeat(32));
  const program: PreparedProgram = { directory, argv: ['node'], cwd: null, env: {}, files: [{ path: `${directory}/.spider-program`, bytes: marker, sha256: sha256(marker) }] };
  await output.outputCollector.prepare(program, job);
  const request = parseRuntimeRequest(JSON.parse(files.get(`${directory}/request.json`)!.toString()), directory);
  expect(request.releaseWindowMs).toBeGreaterThan(12000);
});
