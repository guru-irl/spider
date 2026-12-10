// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { CONSOLE_BINDING_WRITER } from '../../../host/src/herdr/pane-lease.js';
import { openRetainedConsole } from './console-view-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect } from 'node:net';
import { atomicRuntimeFile, encodeRuntimePublication, parseRuntimePublication } from '../remote/runtime.js';
import { paths } from '@spider/db-core';
import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent } from '@earendil-works/pi-coding-agent';
import type { HcClient, JobHandle, JobId, MachineName, Owner, RunId, TerminalAddress, TerminalSummary } from '../contracts.js';
import type { AgentConsoleLaunch } from '../remote/console.js';
import { createHerdrHarness, type HerdrHarness } from './testutil.js';
import { createRemoteTestFixture } from './acceptance/c.js';
import { installFastCoreTransport } from '../../../host/src/__tests__/herdr-setup-fast-core.js';
import * as consoleModule from '../remote/console.js';
const harnesses: { h: HerdrHarness; restore?: () => void }[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const { h, restore } of harnesses.splice(0)) {
    try {
      const extra = (await h.hc.machines()).find(machine => machine.name === 'other.invalid');
      if (extra) await h.cli(['machine', 'rm', 'other.invalid', '--json']);
      await h.close(); expect(await h.remainingOwnedResources()).toEqual([]);
      const directory = join(paths.scratch('worktree', process.cwd()), 'agent-consoles');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `lifecycle-${h.mode}-cleanup.json`), JSON.stringify(h.cleanupProof, null, 2));
    } finally { restore?.(); }
  }
});
type Launch = AgentConsoleLaunch;
function api() { return { ...consoleModule, ensureAgentConsole: openRetainedConsole }; }
async function fixture(mode: 'fake' | 'hc' = 'fake', coreTransport: 'process' | 'socket' = mode === 'fake' ? 'socket' : 'process') {
  if (mode !== 'fake' && coreTransport === 'socket') throw new Error('Socket transport requires fake cores');
  const h = await createHerdrHarness(mode);
  const restore = coreTransport === 'socket' ? installFastCoreTransport(h) : undefined;
  harnesses.push({ h, restore }); await h.start();
  const remote = await createRemoteTestFixture(h); let counter = 0;
  const launch = async (owner = h.owner!, on = 'remote.invalid' as MachineName): Promise<Launch> => {
    const target = { ...await remote.ports.target('remote.invalid' as MachineName, owner), on };
    const id = `job-${counter++}` as JobId; const dir = join(target.directory, id); await mkdir(dir);
    const job: JobHandle = { id, address: `remote.invalid/${id}` as JobHandle['address'], remoteDirectory: dir, localDirectory: join(h.directories.local, id), finished: new Promise(() => {}), cancel: async () => { throw new Error('Console must never cancel a payload'); } };
    return { owner, on, target, job, source: { kind: 'code', language: 'shell', code: `echo ${id}\necho later` }, startedAt: counter };
  };
  const remoteConsoles = async () => (await h.calls()).filter(call => call.argv[0] === 'run' && call.argv.includes('spider.kind=remote-console'));
  return { h, launch, remoteConsoles, remote };
}
function withStaleConsoleSnapshots(hc: HcClient): HcClient {
  return { ...hc, events: () => {
    const stream = hc.events();
    // The run reply is visible through direct CLI calls before the event snapshot catches up.
    return { ...stream, subscribe: listener => stream.subscribe(event => listener(event.type === 'snapshot' || event.type === 'missed'
      ? { ...event, terminals: event.terminals.filter(terminal => terminal.labels['spider.kind'] !== 'remote-console') } : event)) };
  } };
}
// The fake cores share the test filesystem. Pause the actual writer before
// rename, or after truncation if the writer tries to write the live file.
const pauseBindingWrite = String.raw`
{
  const fs = require('node:fs');
  const { renameSync, writeFileSync } = fs, file = process.argv[2];
  const pause = () => {
    fs.writeSync(1, 'ready');
    if (fs.readSync(3, Buffer.alloc(1)) !== 1) throw new Error('Test did not release the writer');
  };
  fs.renameSync = (from, to) => { if (to === file) pause(); renameSync(from, to); };
  fs.writeFileSync = (target, ...args) => {
    if (target === file) { writeFileSync(file, ''); pause(); }
    writeFileSync(target, ...args);
  };
}
`;
async function writeViewBinding(node: string, file: string, bytes: Buffer, observe?: () => Promise<void>): Promise<void> {
  const child = spawn(node, ['-e', (observe ? pauseBindingWrite : '') + CONSOLE_BINDING_WRITER, dirname(dirname(dirname(file))), file],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const release = child.stdio[3] as Writable;
  let error = '';
  child.stderr.on('data', chunk => { error += chunk.toString(); });
  const closed = once(child, 'close');
  const input = once(child.stdin, 'finish');
  try {
    if (observe) {
      const paused = Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error(`Binding writer did not pause: ${error}`); })]);
      child.stdin.end(bytes);
      await Promise.all([input, paused]);
      await observe();
      release.end('1');
      await closed;
    } else {
      child.stdin.end(bytes);
      await Promise.all([input, closed]);
    }
    const [code] = await closed;
    if (code !== 0) throw new Error(`Binding writer failed: ${error}`);
  } finally { release.destroy(); child.kill(); }
}

it('creates one named, labelled remote console under parallel command launches', async () => {
  const { h, launch, remoteConsoles } = await fixture(); const module = api();
  const stale = withStaleConsoleSnapshots(h.hc);
  let firstAddress: TerminalAddress | undefined, bindingWrites = 0;
  let firstLeaseFile: unknown;
  let outcome: 'continued' | 'finished' | undefined;
  const duringSecondWrite = async (on: MachineName, file: string, write: (observe?: () => Promise<void>) => Promise<void>) => {
    if (++bindingWrites === 1) {
      await write();
      firstLeaseFile = parseRuntimePublication(await h.hc.fileRead(on, file)).file;
      expect(firstLeaseFile).toBe(join(dirname(file), 'fixture-display-lease.json'));
      return;
    }
    if (bindingWrites !== 2) return write();
    const socket = connect(h.remoteSocket);
    let output = '';
    let ready!: (started: boolean) => void, observed!: (result: 'continued' | 'finished') => void;
    const started = new Promise<boolean>(resolve => { ready = resolve; });
    const read = new Promise<'continued' | 'finished'>(resolve => { observed = resolve; });
    socket.on('connect', () => socket.write(JSON.stringify({ argv: ['attach', firstAddress!.split('/').at(-1)] }) + '\n'));
    socket.on('data', chunk => {
      output += chunk.toString();
      if (output.includes('Builder · remote.invalid')) ready(true);
      if (output.includes('binding read observed')) observed('continued');
    });
    socket.on('end', () => { ready(false); observed('finished'); });
    socket.on('error', () => { ready(false); observed('finished'); });
    try {
      expect(await started, 'the first console printed its title').toBe(true);
      await write(async () => {
        expect(parseRuntimePublication(await h.hc.fileRead(on, file))).toMatchObject({ file: firstLeaseFile });
        // A new title proves the runtime passed its lease check after the pause.
        const metadataFile = join(dirname(file), 'console.json');
        const metadata = await h.hc.fileRead(on, metadataFile);
        await atomicRuntimeFile(metadataFile, encodeRuntimePublication({ ...parseRuntimePublication(metadata), title: 'binding read observed' }));
        try { outcome = await read; } finally { await atomicRuntimeFile(metadataFile, metadata); }
      });
    } finally { socket.destroy(); }
  };
  const hc: HcClient = { ...stale,
    run: async request => {
      const handle = await stale.run(request);
      if (request.labels['spider.kind'] === 'remote-console') firstAddress ??= handle.address;
      return handle;
    },
    fileWrite: async (on, file, bytes, options) => file.endsWith('/view-lease.json')
      ? duringSecondWrite(on, file, async observe => {
        if (observe) { await writeFile(file, ''); await observe(); }
        await stale.fileWrite(on, file, bytes, options);
      })
      : stale.fileWrite(on, file, bytes, options),
  };
  const publishViewLease: HcClient['fileWrite'] = (on, file, bytes) =>
    duringSecondWrite(on, file, observe => writeViewBinding(h.nodeBinary, file, bytes, observe));
  const requests = await Promise.all(Array.from({ length: 8 }, () => launch({ ...h.owner!, name: 'Builder' })));
  const consoles = await Promise.all(requests.map(request => module.ensureAgentConsole(request, hc, h.localEnv, publishViewLease)));
  const calls = await remoteConsoles(); expect(calls, 'parallel view opens must issue one hc run').toHaveLength(1);
  expect(outcome).toBe('continued');
  expect(new Set(consoles.map(console => console?.address)).size).toBe(1);
  const argv = calls[0].argv;
  expect(argv).toContain('--on'); expect(argv[argv.indexOf('--on') + 1]).toBe('remote.invalid'); expect(argv).toContain('--bg'); expect(argv).toContain('--no-notify'); expect(argv).toContain('--outlive-parent');
  const name = argv[argv.indexOf('--name') + 1]; expect(name).toMatch(/^[a-z0-9_-]{1,32}$/);
  expect(argv).not.toContain('--parent');
  expect((await h.hc.get(consoles[0]!.address)).labels).toMatchObject({ 'spider.kind': 'remote-console', 'spider.session': h.owner!.sessionId, 'spider.machine': 'remote.invalid' });
  expect((await h.hc.get(consoles[0]!.address)).labels['spider.display-name']).toBe('Builder @ remote.invalid');
  const directory = argv[argv.indexOf('--console') + 1]!;
  expect(JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(directory, 'console.json'))).toString()).body)).toMatchObject({ title: 'Builder · remote.invalid' });
  expect(JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(directory, 'head.json'))).toString()).body)).toMatchObject({ count: 8 });
  for (let index = 0; index < 8; index++) {
    const command = JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(directory, `command-${index}.json`))).toString()).body);
    expect(command.command).toBe(`echo job-${index}`); expect(command.jobId).toBe(`job-${index}`);
  }
}, 20000);

it('refuses a cached console whose owner changed before the snapshot caught up', async () => {
  const { h, launch, remoteConsoles } = await fixture('fake', 'socket');
  const first = (await openRetainedConsole(await launch(), h.hc, h.localEnv))!;
  await h.remoteHc.setLabels(first.address.split('/').at(-1) as TerminalAddress, { 'spider.owner-terminal': 'other-terminal' });
  await expect(openRetainedConsole(await launch(), withStaleConsoleSnapshots(h.hc), h.localEnv))
    .rejects.toMatchObject({ code: 'console-identity-mismatch' });
  expect(await remoteConsoles()).toHaveLength(1);
  expect((await h.hc.get(first.address)).state).toBe('live');
}, 20000);

it.each([
  { identity: 'matching labels', labels: {}, code: null },
  { identity: 'a foreign owner', labels: { 'spider.owner-terminal': 'other-terminal' }, code: 'console-identity-mismatch' },
  { identity: 'a different console ID', labels: { 'spider.console-id': `console-${'f'.repeat(64)}` }, code: 'console-identity-mismatch' },
  { identity: 'a different key', labels: { 'spider.console-key': 'other-console-key' }, code: 'console-identity-mismatch' },
  { identity: 'an older runtime', labels: { 'spider.runtime': 'older-runtime' }, code: 'console-runtime-unavailable' },
  { identity: 'an unverified core route', labels: {}, code: 'core-mismatch' },
])('handles a console name collision with $identity and no cached handle', async ({ labels, code, identity }) => {
  const { h, launch, remoteConsoles } = await fixture('fake', 'socket');
  const request = await launch(), { owner, on } = request;
  const key = JSON.stringify([JSON.stringify([owner.sessionId, null]), on]);
  const digest = createHash('sha256').update(key).digest('hex'), name = `console-${digest.slice(0, 20)}`;
  // Model a launch by another process: it exists at the remote core but not in this client's snapshot or cache.
  const winner = await h.hc.run({ name, on, cwd: null, parent: null,
    argv: [h.nodeBinary, '-e', 'setInterval(()=>{},1000)'], background: true, noNotify: true, outliveParent: true,
    labels: { 'spider.kind': 'remote-console', 'spider.session': owner.sessionId, 'spider.machine': on,
      'spider.owner-core': owner.terminal.coreId, 'spider.owner-terminal': owner.terminal.terminalId,
      'spider.view-generation': owner.generation, 'spider.runtime': request.target.runtimeSha256,
      'spider.console-id': `console-${digest}`, 'spider.console-key': key, ...labels } });
  const terminalId = winner.address.split('/').at(-1);
  if (identity === 'an unverified core route') {
    const reply = await h.cli(['get', winner.address, '--json']) as Record<string, unknown>;
    await h.scenario({ steps: [{ argvPrefix: ['get', `${winner.coreId}/${name}`], reply: { ...reply, address: `other.invalid/${terminalId}` }, once: true }] });
  }
  const view = openRetainedConsole(request, withStaleConsoleSnapshots(h.hc), h.localEnv);
  if (code) await expect(view).rejects.toMatchObject({ code });
  else await expect(view).resolves.toMatchObject({ coreId: winner.coreId, address: `${winner.coreId}/${terminalId}` });
  expect(await remoteConsoles()).toHaveLength(2); // The original launch and one rejection, no retry.
  expect((await h.hc.get(winner.address)).state).toBe('live');
}, 20000);

it('rejects duplicate live terminal names and allows reuse after exit', async () => {
  const { h, launch } = await fixture('fake', 'socket');
  const { on } = await launch();
  const input = { name: 'one-live-terminal', on, cwd: null, parent: null, labels: {},
    argv: [h.nodeBinary, '-e', 'setInterval(()=>{},1000)'], background: true, noNotify: true as const, outliveParent: true };
  const first = await h.hc.run(input);
  await expect(h.hc.run(input)).rejects.toMatchObject({ code: 'name_taken' });
  await h.hc.kill(first.address);
  expect((await h.hc.run(input)).address).not.toBe(first.address);
}, 20000);

it.each(['batch', 'exec_file'] as const)('publishes the %s tool for the console header', async tool => {
  const { h, launch } = await fixture('fake', tool === 'batch' ? 'process' : 'socket'); const request = await launch();
  const withTool = tool === 'batch'
    ? { ...request, kind: 'batch' as const }
    : { ...request, source: { kind: 'file' as const, language: 'shell' as const, path: '/fixture/script.sh', code: 'echo file' } };
  const console = await openRetainedConsole(withTool, h.hc, h.localEnv);
  const envelope = JSON.parse((await h.hc.fileRead(request.on, join(console!.directory, 'command-0.json'))).toString());
  expect(JSON.parse(envelope.body)).toMatchObject({ jobId: request.job!.id, tool });
}, 20000);
it.skipIf(process.env.SPIDER_HERDR_E2E !== '1' || !existsSync(process.env.SPIDER_HERDR_HC_BINARY || join(homedir(), '.local/bin/hc')))('real isolated hc serializes parallel console creation (requires installed hc and SPIDER_HERDR_E2E=1)', async () => {
  const { h, launch } = await fixture('hc');
  const requests = await Promise.all(Array.from({ length: 8 }, () => launch()));
  const handles = await Promise.all(requests.map(request => openRetainedConsole(request, h.hc, h.localEnv)));
  expect(new Set(handles.map(handle => handle!.address)).size).toBe(1);
  const terminal = await h.hc.get(handles[0]!.address);
  expect(terminal.labels).toMatchObject({ 'spider.kind': 'remote-console', 'spider.session': h.owner!.sessionId, 'spider.machine': 'remote.invalid' });
  const inventory = await h.cli(['ls', '--all', '--json'], 'remote') as { terminals: { address: string }[] };
  const rows = await Promise.all(inventory.terminals.map(row => h.remoteHc.get(row.address as JobHandle['address'])));
  expect(rows.filter(row => row.labels['spider.kind'] === 'remote-console')).toHaveLength(1);
}, 20000);
it('uses bounded deterministic slugs for long, unicode and space-containing agent names', async () => {
  const { h, launch, remoteConsoles } = await fixture('fake', 'socket'); const module = api();
  const names = ['A name with spaces', '代理 🚀 café', 'very-long-name-'.repeat(100)];
  for (let index = 0; index < names.length; index++) {
    const owner = { ...h.owner!, sessionId: `session-${index}` as Owner['sessionId'], name: names[index] };
    const request = await launch(owner);
    const first = await module.ensureAgentConsole(request, h.hc, h.localEnv);
    const second = await module.ensureAgentConsole(await launch(owner), h.hc, h.localEnv);
    expect(first!.address).toBe(second!.address);
    const title = JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(first!.directory, 'console.json'))).toString()).body).title;
    expect(title.endsWith(' · remote.invalid')).toBe(true);
    expect((await h.hc.get(first!.address)).labels['spider.display-name']).toBe(names[index].slice(0, 512 - ' · remote.invalid'.length) + ' @ remote.invalid');
  }
  const calls = await remoteConsoles(); expect(calls).toHaveLength(3);
  const slugs = calls.map(call => call.argv[call.argv.indexOf('--name') + 1]);
  for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9_-]{1,32}$/);
  expect(new Set(slugs).size).toBe(3);
}, 20000);
it('separates child run identities and machine identities while using the child display name', async () => {
  const { h, launch, remoteConsoles } = await fixture('fake', 'socket'); const module = api();
  await h.cli(['machine', 'add', '--via', join(h.root, 'via'), '--name', 'other.invalid', '--session', 'r', '--json']);
  const top = await module.ensureAgentConsole(await launch(), h.hc, h.localEnv);
  const env = { ...h.localEnv, PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_RUN_ID: 'run-one', PI_SUBAGENT_RUN_NAME: 'Reviewer' };
  const child = await module.ensureAgentConsole(await launch(), h.hc, env);
  const childOther = await module.ensureAgentConsole(await launch(h.owner!, 'other.invalid' as MachineName), h.hc, env);
  const otherRun = await module.ensureAgentConsole(await launch(), h.hc, { ...env, PI_SUBAGENT_RUN_ID: 'run-two', PI_SUBAGENT_RUN_NAME: 'Tester' });
  expect(new Set([top!.address, child!.address, childOther!.address, otherRun!.address]).size).toBe(4); expect(await remoteConsoles()).toHaveLength(4);
  expect((await h.hc.get(child!.address)).labels).toMatchObject({ 'spider.session': h.owner!.sessionId, 'spider.run': 'run-one', 'spider.machine': 'remote.invalid' });
  const childCall = (await remoteConsoles()).find(call => call.argv.includes('spider.run=run-one') && call.argv.includes('spider.machine=remote.invalid'))!;
  const metadata = JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(childCall.argv[childCall.argv.indexOf('--console') + 1]!, 'console.json'))).toString()).body); expect(metadata.title).toBe('Reviewer · remote.invalid');
  expect(await Promise.all([child!, childOther!, otherRun!].map(async handle => (await h.hc.get(handle.address)).labels['spider.display-name']))).toEqual(['Reviewer @ remote.invalid', 'Reviewer @ other.invalid', 'Tester @ remote.invalid']);
  // Parent handoff after a killed child closes every console for that run only.
  await module.closeAgentConsoles({ ...h.owner!, runId: 'run-one' as RunId }, h.hc);
  await expect(h.hc.get(child!.address)).rejects.toMatchObject({ code: 'not_found' }); await expect(h.hc.get(childOther!.address)).rejects.toMatchObject({ code: 'not_found' });
  expect((await h.hc.get(top!.address)).state).toBe('live'); expect((await h.hc.get(otherRun!.address)).state).toBe('live');
  await module.closeAgentConsoles({ ...h.owner!, runId: 'run-one' as RunId }, h.hc); // idempotent handoff
}, 20000);
it('closes reachable consoles even when another machine needs a retry', async () => {
  const { h, launch } = await fixture();
  await h.cli(['machine', 'add', '--via', join(h.root, 'via'), '--name', 'other.invalid', '--session', 'r', '--json']);
  const env = { ...h.localEnv, PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_RUN_ID: 'partial-close-run' };
  const offline = await openRetainedConsole(await launch(), h.hc, env);
  const reachable = await openRetainedConsole(await launch(h.owner!, 'other.invalid' as MachineName), h.hc, env);
  const owner = { ...h.owner!, runId: 'partial-close-run' as RunId };
  let online = false;
  const hc = { ...h.hc, get: async (address: TerminalAddress) => { if (!online && address === offline!.address) throw new Error('machine unavailable'); return h.hc.get(address); } };
  await expect(consoleModule.closeAgentConsoles(owner, hc)).rejects.toThrow('machine unavailable');
  expect((await h.hc.get(offline!.address)).state).toBe('live');
  await expect(h.hc.get(reachable!.address)).rejects.toMatchObject({ code: 'not_found' });
  online = true; await consoleModule.closeAgentConsoles(owner, hc);
  await expect(h.hc.get(offline!.address)).rejects.toMatchObject({ code: 'not_found' });
}, 30000);

it('keeps a failed console close pending when inventory temporarily omits the machine', async () => {
  const { h, launch } = await fixture();
  const env = { ...h.localEnv, PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_RUN_ID: 'inventory-retry-run' };
  const console = await openRetainedConsole(await launch(), h.hc, env);
  const owner = { ...h.owner!, runId: 'inventory-retry-run' as RunId };
  let online = false;
  const hc = { ...h.hc, get: async (address: TerminalAddress) => { if (!online) throw new Error('machine unavailable'); return h.hc.get(address); },
    events: () => { const stream = h.hc.events(); return { ...stream, subscribe: (listener: Parameters<typeof stream.subscribe>[0]) => stream.subscribe(event => listener(event.type === 'snapshot' || event.type === 'missed' ? { ...event, terminals: [] } : event)) }; },
  };
  await expect(consoleModule.closeAgentConsoles(owner, hc)).rejects.toThrow('machine unavailable');
  await expect(consoleModule.closeAgentConsoles(owner, hc)).rejects.toThrow('machine unavailable');
  expect((await h.hc.get(console!.address)).state).toBe('live');
  online = true; await consoleModule.closeAgentConsoles(owner, hc);
  await expect(h.hc.get(console!.address)).rejects.toMatchObject({ code: 'not_found' });
}, 30000);

it('reuses a console found by labels rather than creating a duplicate after a fresh activation', async () => {
  const { h, launch, remoteConsoles } = await fixture('fake', 'socket'); const module = api(); const request = await launch();
  const existing = await h.hc.run({ argv: [h.nodeBinary, '-e', 'setInterval(()=>{},1000)'], cwd: null, on: request.on, name: 'existing-console', labels: { 'spider.kind': 'remote-console', 'spider.session': h.owner!.sessionId, 'spider.machine': 'remote.invalid', 'spider.owner-core': h.owner!.terminal.coreId, 'spider.owner-terminal': h.owner!.terminal.terminalId, 'spider.view-generation': h.owner!.generation, 'spider.runtime': request.target.runtimeSha256, 'spider.console-key': JSON.stringify([JSON.stringify([h.owner!.sessionId, null]), request.on]), 'spider.console-id': 'console-' + createHash('sha256').update(JSON.stringify([JSON.stringify([h.owner!.sessionId, null]), request.on])).digest('hex') }, noNotify: true, background: true, outliveParent: true });
  const found = await module.ensureAgentConsole(request, h.hc, h.localEnv);
  expect(found!.address).toBe(existing.address); expect(await remoteConsoles()).toHaveLength(1);
}, 20000);
it('keeps the console journal attached to agent identity when the owning core changes', async () => {
  const { h, launch } = await fixture('fake', 'socket'); const request = await launch();
  const first = await consoleModule.ensureAgentConsole(request, h.hc, h.localEnv);
  const movedOwner = { ...h.owner!, terminal: { ...h.owner!.terminal, coreId: 'reconnected-core' as Owner['terminal']['coreId'] } };
  const second = await consoleModule.ensureAgentConsole(await launch(movedOwner), h.hc, h.localEnv);
  expect(second!.consoleId).toBe(first!.consoleId); expect(second!.directory).toBe(first!.directory);
  expect(first).not.toHaveProperty('address'); expect(second).not.toHaveProperty('address');
  const head = JSON.parse(JSON.parse((await h.hc.fileRead('remote.invalid' as MachineName, join(first!.directory, 'head.json'))).toString()).body); expect(head.count).toBe(2);
}, 20000);
it('drops a stale preparation hold link when no console was ensured', async () => {
  const { h, launch, remote } = await fixture(); const request = await launch();
  const { prepareRemoteProgram } = await import('../../../context/src/remote-plan.js');
  const jobs: import('../contracts.js').JobPort = { ...remote.ports.jobs, start: async (prepare, ...rest) => remote.ports.jobs.start(async () => { const program = await prepare(); expect(program).not.toHaveProperty('consoleDirectory'); return program; }, ...rest) };
  await consoleModule.startWithAgentConsole({ ...request, enabled: false, hc: h.hc, jobs, program: async () => ({ ...await prepareRemoteProgram(request.source, request.target), consoleDirectory: join(request.target.directory, '.consoles', 'stale') }), options: {} });
}, 20000);
function lifecycleFixture(reason: string) {
  const owner = { sessionId: `lifecycle-${reason}`, generation: 'generation', name: 'Owner', cwd: '/fixture', sessionFile: null,
    terminal: { coreId: 'owner-core', terminalId: 'owner-terminal', address: 'owner-terminal', socket: '/fixture/core.sock', sessionNamespace: 'fixture' } } as Owner;
  const on = 'remote.invalid' as MachineName;
  const files = new Map<string, Buffer>(), terminals = new Map<TerminalAddress, TerminalSummary>();
  const missing = () => Object.assign(new Error('not found'), { code: 'not_found' });
  const hc: HcClient = {
    identity: async () => owner.terminal, caller: async () => owner.terminal,
    machines: async () => [{ id: 'remote-core' as never, name: on, aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null }],
    run: async input => {
      const address = `${on}/console` as TerminalAddress;
      terminals.set(address, { address, parent: null, state: 'live', labels: { ...input.labels }, status: null, exitCode: null, reason: null, signal: null, finishedAt: null });
      return { address, coreId: 'remote-core' as never };
    },
    get: async address => { const terminal = terminals.get(address); if (!terminal) throw missing(); return { ...terminal, labels: { ...terminal.labels } }; },
    kill: async address => { const terminal = terminals.get(address); if (!terminal) throw missing(); terminal.state = 'finished'; },
    rm: async address => { if (!terminals.delete(address)) throw missing(); },
    read: async () => '', setLabels: async () => { throw new Error('Unexpected label write'); },
    fileRead: async (_on, file) => { const value = files.get(file); if (!value) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; },
    fileWrite: async (_on, file, bytes) => { files.set(file, bytes); },
    events: () => ({ ready: Promise.resolve(), lookup: async address => terminals.get(address) ?? null,
      subscribe: listener => { listener({ type: 'snapshot', seq: 1, terminals: [...terminals.values()].map(terminal => ({ ...terminal, labels: { ...terminal.labels } })) }); return () => {}; }, dispose: () => {} }),
  };
  const h = { owner, hc, localEnv: { HC_TERMINAL_ID: owner.terminal.terminalId } };
  const launch = async (): Promise<Launch> => ({ owner, on,
    target: { on, cwd: null, directory: '/fixture/remote', commands: {}, environment: {}, nodePath: '/fixture/node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: 'runtime' },
    source: { kind: 'code', language: 'shell', code: 'echo ready' } });
  return { h, launch };
}
function events() {
  const callbacks = new Map<string, (event: SessionShutdownEvent, ctx: ExtensionContext) => unknown>();
  const pi = { on: (name: string, callback: (event: SessionShutdownEvent, ctx: ExtensionContext) => unknown) => { callbacks.set(name, callback); return () => callbacks.delete(name); } } as unknown as ExtensionAPI;
  return { pi, shutdown: async (reason: SessionShutdownEvent['reason']) => { await callbacks.get('session_shutdown')?.({ type: 'session_shutdown', reason }, {} as ExtensionContext); } };
}
it.each(['new', 'resume', 'fork', 'quit'] as const)('closes a top-level console at %s but preserves it on reload', async reason => {
  const { h, launch } = reason === 'quit' ? await fixture() : lifecycleFixture(reason);
  const request = await launch();
  const client = withRuntimeLocationProbe({ ...h.hc, publishViewLease: h.hc.fileWrite });
  const store = reason === 'quit' ? null : await consoleModule.ensureAgentConsole(request, client, h.localEnv);
  const console = reason === 'quit' ? await openRetainedConsole(request, h.hc, h.localEnv)
    : await consoleModule.openAgentConsoleView({ ...request, displayLeaseFile: '/fixture/display-lease.json' }, client, h.localEnv);
  if (reason !== 'quit') expect(store).not.toBeNull();
  const module = api(); const event = events();
  const registration = module.registerAgentConsoleLifecycle(event.pi, { hc: h.hc, currentOwner: () => h.owner, env: h.localEnv });
  await event.shutdown('reload'); expect((await h.hc.get(console!.address)).state).toBe('live');
  await event.shutdown(reason); await expect(h.hc.get(console!.address)).rejects.toMatchObject({ code: 'not_found' }); registration.dispose();
}, 20000);
it('the child owns normal-exit cleanup without using the top-level shutdown hook', async () => {
  const { h, launch } = await fixture(); const module = api(); const env = { ...h.localEnv, PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_RUN_ID: 'normal-run', PI_SUBAGENT_RUN_NAME: 'Builder' };
  const console = await module.ensureAgentConsole(await launch(), h.hc, env); const topEvent = events(); const childEvent = events();
  const top = module.registerAgentConsoleLifecycle(topEvent.pi, { hc: h.hc, currentOwner: () => h.owner, env });
  await topEvent.shutdown('quit'); expect((await h.hc.get(console!.address)).state).toBe('live');
  const child = module.registerChildAgentConsoleLifecycle(childEvent.pi, { hc: h.hc, currentOwner: () => h.owner, env });
  await childEvent.shutdown('reload'); expect((await h.hc.get(console!.address)).state).toBe('live');
  await childEvent.shutdown('quit'); await expect(h.hc.get(console!.address)).rejects.toMatchObject({ code: 'not_found' }); top.dispose(); child.dispose();
}, 20000);
it('does nothing outside Herdr or when the Herdr integration is disabled', async () => {
  const { h, launch } = await fixture('fake', 'socket'); const module = api(); const before = await h.calls();
  expect(await module.ensureAgentConsole(await launch(), h.hc, {})).toBeNull();
  expect(await module.ensureAgentConsole({ ...await launch(), enabled: false }, h.hc, h.localEnv)).toBeNull();
  const event = events(); const registration = module.registerAgentConsoleLifecycle(event.pi, { hc: h.hc, currentOwner: () => null, env: h.localEnv }); await event.shutdown('quit'); registration.dispose();
  expect(await h.calls()).toEqual(before);
}, 20000);
