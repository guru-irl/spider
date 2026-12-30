// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHerdrHarness, type HerdrHarness } from './testutil.js';
import { createProductionHerdrCliPorts, createHostHerdrPorts } from '../../../host/src/herdr/ports.js';
import { writeFixturePaneEndpoint } from './endpoint-fixture.js';
import { prepareRemoteProgram } from '../../../context/src/remote-plan.js';
import { parseHerdrConfig } from '../config.js';
import { setupHerdr, type SetupRequest } from '../setup/installer.js';
import { createJobMonitor } from '../jobs/monitor.js';
import { executeRemote, type RemoteExecutionPorts } from '../remote/execute.js';
import { installRuntimeDirectory, sha256 } from '../remote/runtime.js';
import type { CoreId, HcClient, JobHandle, JobPort, MachineName, Owner } from '../contracts.js';
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(mode: 'fake' | 'hc' = 'fake') {
  const h: HerdrHarness = await createHerdrHarness(mode); cleanups.push(async () => { await h.close(); expect(await h.remainingOwnedResources()).toEqual([]); }); await h.start();
  const on = 'remote.invalid' as MachineName, root = join(h.directories.remote, 'programs'), coreConfig = join(h.root, 'core.toml'); await writeFile(coreConfig, 'notes = false\n');
  const config = parseHerdrConfig({ app: { binary: h.appBinary, home: h.directories.app }, core: { binary: h.hcBinary, config: coreConfig }, agentDirectory: h.directories.agent, globalRoot: h.directories.global, shellRc: join(h.root, 'shellrc'), spaces: [], machines: [{ name: on, nodePath: h.nodeBinary, runtime: { directory: root, cwd: h.root, commands: { javascript: [h.nodeBinary], shell: ['/bin/sh'] } } }] });
  const packageRoot = join(h.root, 'package'); await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true });
  await writeFile(join(packageRoot, 'dist/herdr/remote-runtime.mjs'), await readFile(resolve('dist/herdr/remote-runtime.mjs')));
  await writeFixturePaneEndpoint(packageRoot);
  const request: SetupRequest = { config, configPath: join(h.root, 'config.json'), packageRoot, journalRoot: join(h.root, 'journal') };
  const setup = createProductionHerdrCliPorts(packageRoot, h.localEnv);
  let runtime: Awaited<ReturnType<Awaited<ReturnType<typeof setup.setupParts>>['ensureRuntime']>>[number];
  try {
    const parts = await setup.setupParts(request);
    await setupHerdr(request, { ...parts, hc: h.hc,
      preflight: async () => ({ fingerprint: 'fixture', coreIdentity: h.owner!.terminal, mods: [], targets: [], retiredTerminals: [], layoutExport: true }),
      stageLook: async () => [], installFiles: async () => [], generateTemplates: async () => [], installResume: async () => [],
      bootstrapRuntime: async () => { await installRuntimeDirectory(root); },
      cutover: async () => ({ terminals: [], identities: {} }), verify: async () => ({ failures: [], warnings: [], probes: [] }), warn() {} });
    [runtime] = await parts.ensureRuntime(request, {} as never);
  } finally { await setup.dispose(); }
  let reads = 0, failure: Error | undefined, targetPath = runtime.path;
  const hc: HcClient = { ...h.hc, fileRead: async (machine, path) => {
    if (path === targetPath) { reads++; if (failure) throw failure; }
    return h.hc.fileRead(machine, path);
  } };
  const output = createHostHerdrPorts({ hc: h.hc, config, runtimeBytes: runtime.bytes, runtimePath: () => runtime.path });
  const monitor = createJobMonitor({ hc: h.hc, outputCollector: output.outputCollector, journalRoot: join(h.root, 'jobs'), observedJobMessages: async () => [], notifier: () => {}, clock: Date.now });
  cleanups.push(async () => { await monitor.shutdown('reload'); output.dispose(); });
  await monitor.activate(h.owner!);
  const ports: RemoteExecutionPorts = { hc, jobs: monitor, prepare: prepareRemoteProgram, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, ...config.machines[0].runtime, environment: {}, nodePath: h.nodeBinary, runtimePath: targetPath, runtimeSha256: runtime.sha256 }),
    logSink: async job => output.logReader(job.id) };
  const execute = (code = 'console.log("ok")') => executeRemote({ on, owner: h.owner!, source: { kind: 'code', language: 'javascript', code } }, ports);
  return { h, runtime, ports, execute, reads: () => reads, fail: (error?: Error) => { failure = error; }, path: (path: string) => { targetPath = path; } };
}

async function cacheFixture() {
  vi.stubEnv('HC_TERMINAL_ID', '');
  const root = await mkdtemp(resolve('.spider/scratch/runtime-cache-'));
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
  const owner = { sessionId: 'cache-session', generation: 'generation', name: null, cwd: root, sessionFile: null,
    terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as Owner;
  const on = 'remote.invalid' as MachineName, bytes = Buffer.from('fixture runtime');
  const runtime = { path: '/fixture/runtime.mjs', sha256: sha256(bytes) };
  let targetPath = runtime.path, reads = 0, failure: Error | undefined, sequence = 0, revision = 0;
  let installed: Buffer = bytes;
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected HC operation'); };
  const hc = withRuntimeLocationProbe({ identity: unexpected, caller: unexpected,
    machines: async () => [{ id: 'destination-core' as CoreId, name: on, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null }],
    run: unexpected, get: unexpected, read: unexpected,
    kill: unexpected, rm: unexpected, setLabels: unexpected, fileWrite: unexpected,
    fileRead: async (_machine, path) => {
      reads++; if (failure) throw failure;
      if (path !== runtime.path) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return installed;
    }, events: () => { throw new Error('Unexpected HC events'); } } satisfies HcClient, { identity: () => String(revision) });
  const jobs: JobPort = { start: async prepare => {
    await prepare(); const id = `job-${++sequence}` as JobHandle['id'];
    const localDirectory = join(root, id); await mkdir(localDirectory);
    return { id, address: `${on}/${id}` as JobHandle['address'], remoteDirectory: '/fixture/remote', localDirectory,
      finished: Promise.resolve({ reason: 'exited', exitCode: 0, signal: null, finishedAt: 1000 }), cancel: unexpected };
  }, detach: async () => {}, toolReturned: async () => {}, consumeNotice: async () => {}, dispose() {} };
  const ports: RemoteExecutionPorts = { hc, jobs, prepare: prepareRemoteProgram, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: root, directory: '/fixture/programs', commands: { javascript: [process.execPath] }, environment: {}, nodePath: process.execPath, runtimePath: targetPath, runtimeSha256: runtime.sha256 }),
    logSink: async job => ({ collect: async () => ({ stdout: 'ok\n', stderr: '', stdoutBytes: 3, stderrBytes: 0, complete: true, capped: false,
      receipt: { version: 1, jobId: job.id, nonce: 'nonce', requestSha256: 'a'.repeat(64), indexSha256: 'b'.repeat(64), outcome: 'exited', exitCode: 0, signal: null, finishedAt: 1000, stdoutBytes: 3, stderrBytes: 0 } }), dispose() {} }) };
  const execute = () => executeRemote({ on, owner, source: { kind: 'code', language: 'javascript', code: 'console.log("ok")' } }, ports);
  return { h: { owner }, runtime, ports, execute, reads: () => reads, change: (bytes: Buffer) => { installed = bytes; revision++; }, fail: (error?: Error) => { failure = error; }, path: (path: string) => { targetPath = path; } };
}

it('verifies once for repeated and concurrent commands, but not for a different runtime path', async () => {
  const f = await cacheFixture();
  const results = await Promise.all([f.execute(), f.execute()]);
  expect(results.map(result => result.outcome)).toEqual(['exited', 'exited']);
  expect(await f.execute()).toMatchObject({ outcome: 'exited', stdout: 'ok\n' }); expect(f.reads()).toBe(1);
  const secondExecutorPorts = { ...f.ports };
  expect(await executeRemote({ on: 'remote.invalid' as MachineName, owner: f.h.owner!, source: { kind: 'code', language: 'javascript', code: 'console.log("ok")' } }, secondExecutorPorts)).toMatchObject({ outcome: 'exited', stdout: 'ok\n' });
  expect(f.reads()).toBe(1);
  f.path(f.runtime.path + '-different');
  await expect(f.execute()).rejects.toMatchObject({ code: 'runtime-not-installed' });
  expect(f.reads()).toBe(2);
}, 45000);

it.skipIf(process.env.SPIDER_HERDR_E2E !== '1' || !existsSync(process.env.SPIDER_HERDR_HC_BINARY || join(homedir(), '.local/bin/hc')))('real isolated hc reuses a verified runtime for repeated commands (requires hc and SPIDER_HERDR_E2E=1)', async () => {
  const f = await fixture('hc');
  expect(await f.execute()).toMatchObject({ outcome: 'exited', stdout: 'ok\n' });
  expect(await f.execute()).toMatchObject({ outcome: 'exited', stdout: 'ok\n' });
  expect(f.reads()).toBe(1);
}, 45000);

it('reverifies changed runtime bytes after a successful command', async () => {
  const f = await cacheFixture();
  expect(await f.execute()).toMatchObject({ outcome: 'exited' });
  f.change(Buffer.from('// Different, inert runtime bytes'));
  await expect(f.execute()).rejects.toMatchObject({ code: 'runtime-not-installed' });
});

it('invalidates the verified digest after an unknown result without a receipt', async () => {
  const f = await fixture();
  expect(await f.execute()).toMatchObject({ outcome: 'exited' });
  const reader = f.ports.logSink, jobs = f.ports.jobs;
  let finished!: JobHandle['finished'];
  f.ports.jobs = { ...jobs, start: async (...args) => { const handle = await jobs.start(...args); finished = handle.finished; return handle; } };
  f.ports.logSink = async () => ({ collect: async () => { throw new Error('transport interrupted'); }, dispose() {} });
  const gate = join(f.h.directories.remote, 'finish-fixture');
  const code = `const fs = require('node:fs'); let watcher, finished = false; function check() { if (!finished && fs.existsSync(${JSON.stringify(gate)})) { finished = true; watcher.close(); console.log('ok'); } } watcher = fs.watch(${JSON.stringify(f.h.directories.remote)}, check); check();`;
  try {
    const unreadable = await f.execute(code);
    expect(unreadable).toMatchObject({ outcome: 'unknown', exitCode: null });
    expect(unreadable.stderr).toMatch(/may still be running/i);
    expect(unreadable.stderr).toContain('spider.job_done');
    expect(unreadable.backgroundJob?.id).toBe(unreadable.remote.jobId);
    await writeFile(gate, 'finish');
    await expect(finished).resolves.toMatchObject({ reason: 'exited', exitCode: 0 });
    expect(await readFile(unreadable.backgroundLogs!.stdout, 'utf8')).toBe('ok\n');
    f.ports.logSink = reader; await writeFile(f.runtime.path, '// replaced runtime');
    await expect(f.execute()).rejects.toMatchObject({ code: 'runtime-not-installed' });
    expect(f.reads()).toBe(2);
  } finally { await writeFile(gate, 'finish'); }
}, 45000);

it('does not tell users to rerun setup for a dead core or an unavailable machine', async () => {
  const f = await cacheFixture();
  for (const code of ['core-unavailable', 'machine-not-found']) {
    const error = Object.assign(new Error('transport is unavailable'), { code }); f.fail(error);
    await expect(f.execute()).rejects.toBe(error);
  }
  expect(f.reads()).toBe(2);
}, 30000);
