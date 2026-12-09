// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, lstat, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { afterEach, expect, test, vi } from 'vitest';
import { connectPaneService, servePaneRequests } from '../panes/socket.js';
import { HerdrError } from '../client/parse.js';
import { runHerdrCli } from '../setup/cli.js';
import type { PaneService } from '../panes/service.js';
import type { PaneServiceConnectOptions } from '../panes/types.js';
import type { TerminalAddress } from '../contracts.js';
vi.mock('node:fs/promises', async original => { const actual = await original<typeof import('node:fs/promises')>(); return { ...actual, lstat: vi.fn(actual.lstat) }; });
const actualLstat = vi.mocked(lstat).getMockImplementation()!;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.mocked(lstat).mockImplementation(actualLstat); for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(addressForm: 'short' | 'prefixed' = 'prefixed', beforePublish: Promise<void> = Promise.resolve()) {
  const base = join(paths.scratch('worktree', process.cwd()), 'b3', 'socket'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 's-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const core = createServer(s => s.end()); const socket = join(root, 'c.sock');
  await new Promise<void>(r => core.listen(socket, r)); cleanup.push(() => new Promise<void>(r => core.close(() => r())));
  const request = vi.fn(async () => ({ version: 1 as const, kind: 'snapshot' as const, complete: true, omittedRows: 0, revision: 0, machines: [], presentations: [], rows: [], targetFacts: {} }));
  const service: PaneService = { request, reconcile: async () => {}, stop: vi.fn(async () => {}) };
  const stateRoot = join(root, 'panes');
  let running: { close(): Promise<void> } | null = null; let currentAddress: TerminalAddress | null = null; const ended = new Set<TerminalAddress>(); let next = 0;
  const starts: Promise<void>[] = [];
  cleanup.push(async () => { await Promise.all(starts); await running?.close(); });
  const launchHelper = vi.fn(async () => {
    currentAddress = `${addressForm === 'prefixed' ? 'core-local/' : ''}t${++next}` as TerminalAddress;
    starts.push(new Promise<void>((resolve, reject) => setTimeout(() => {
      void servePaneRequests(stateRoot, service).then(async server => { await beforePublish; running = server; resolve(); }, reject);
    }, 100)));
    return currentAddress;
  });
  const probeHelper = vi.fn(async (address: TerminalAddress) => ({ address, parent: null, labels: { 'spider.kind': 'pane-service' }, state: ended.has(address) ? 'finished' as const : 'live' as const, status: null, exitCode: null, reason: null, signal: null, finishedAt: null }));
  const options: PaneServiceConnectOptions = { root: stateRoot, identity: { coreId: 'core-local' as never, socket, sessionNamespace: 'test' }, startIfMissing: true, launchHelper, probeHelper };
  return { root, options, service, launchHelper, probeHelper, waitForStarts: () => Promise.all(starts), stopHelper: async () => { await Promise.all(starts); await running?.close(); if (currentAddress) ended.add(currentAddress); } };
}
const snapshotRequest = { version: 1, op: 'snapshot', operationId: 'snapshot-fixture' } as const;
async function snapshotFrame(root: string): Promise<string> {
  const socket = connect(join(root, 'service.sock'));
  socket.setTimeout(2000, () => socket.destroy(new Error('No snapshot reply')));
  socket.write(JSON.stringify(snapshotRequest) + '\n');
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  return reply;
}
test.each([
  [new HerdrError('invalid-pane-data', 'Invalid private file /private/example', { key: 'secret' }), 'invalid-pane-data'],
  [new Error('Private error /private/example'), 'internal'],
  [new HerdrError('/private/example', 'Invalid code'), 'internal'],
])('writes only a typed code to the wire on rejection (%#)', async (error, code) => {
  const f = await fixture();
  const client = await connectPaneService(f.options);
  vi.mocked(f.service.request).mockRejectedValueOnce(error);
  expect(await snapshotFrame(f.options.root)).toBe(JSON.stringify({ version: 1, kind: 'error', code }) + '\n');
  expect((await client.request(snapshotRequest)).kind).toBe('snapshot');
});
test('panes request exits 1 with the service error code, not the rejected message', async () => {
  const f = await fixture();
  const client = await connectPaneService(f.options);
  vi.mocked(f.service.request).mockRejectedValueOnce(new HerdrError('invalid-placement-state', 'Private path /private/example'));
  const stdout = vi.fn(), stderr = vi.fn();
  const unexpectedSetup = async () => { throw new Error('Unexpected setup'); };
  const status = await runHerdrCli(['panes', 'request', '--json', JSON.stringify(snapshotRequest)], {
    panes: request => client.request(request), request: unexpectedSetup, setupParts: unexpectedSetup, doctorParts: unexpectedSetup, stdout, stderr,
  });
  expect(status).toBe(1);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledExactlyOnceWith('invalid-placement-state: Presentation service request failed\n');
});
test('logs code and op in a private bounded file and keeps recent errors after rotation', async () => {
  const f = await fixture();
  const client = await connectPaneService(f.options);
  const path = join(f.options.root, 'errors.jsonl');
  vi.mocked(f.service.request).mockRejectedValueOnce(new HerdrError('invalid-pane-data', 'Sensitive snapshot details'));
  await expect(client.request(snapshotRequest)).rejects.toMatchObject({ code: 'invalid-pane-data' });
  const first = await vi.waitFor(async () => {
    const line = await readFile(path, 'utf8');
    expect(JSON.parse(line)).toEqual({ at: expect.any(String), op: 'snapshot', code: 'invalid-pane-data' });
    return line;
  });
  expect((await stat(path)).mode & 0o777).toBe(0o600);

  const full = first.repeat(Math.floor((32 * 1024) / Buffer.byteLength(first)));
  await writeFile(path, full);
  await writeFile(path + '.1', 'older\n', { mode: 0o600 });
  const error = new HerdrError('invalid-pane-data', 'Sensitive park details');
  vi.mocked(f.service.request).mockRejectedValueOnce(error);
  await expect(client.request({ version: 1, op: 'park', operationId: 'private-id', expectedRevision: 0, presentationId: 'private-pane' })).rejects.toMatchObject({ code: 'invalid-pane-data' });
  await f.stopHelper();
  expect(await readFile(path + '.1', 'utf8')).toBe(full);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ at: expect.any(String), op: 'park', code: 'invalid-pane-data' });
});
test('an unsafe diagnostic log does not stop a typed reply or overwrite its target', async () => {
  const f = await fixture();
  const client = await connectPaneService(f.options);
  const target = join(f.root, 'unrelated');
  await writeFile(target, 'untouched\n', { mode: 0o600 });
  await symlink(target, join(f.options.root, 'errors.jsonl'));
  vi.mocked(f.service.request).mockRejectedValueOnce(new HerdrError('invalid-pane-data', 'Details'));
  await expect(client.request(snapshotRequest)).rejects.toMatchObject({ code: 'invalid-pane-data' });
  await f.stopHelper();
  expect(await readFile(target, 'utf8')).toBe('untouched\n');
});
test('connecting verifies the listener without requesting inventory', async () => {
  const f = await fixture(); const client = await connectPaneService(f.options);
  expect(f.service.request).not.toHaveBeenCalled();
  await client.stop();
});
test('two clients share one service claim', async () => {
  const f = await fixture(); const [a, b] = await Promise.all([connectPaneService(f.options), connectPaneService(f.options)]);
  expect(f.launchHelper).toHaveBeenCalledTimes(1);
  expect(await a.request({ version: 1, op: 'snapshot', operationId: 's1' })).toEqual(await b.request({ version: 1, op: 'snapshot', operationId: 's2' }));
  expect((await stat(join(f.options.root, 'service.sock'))).mode & 0o777).toBe(0o600);
  await a.stop(); expect(f.service.stop).not.toHaveBeenCalled();
});
test.each(['short', 'prefixed'] as const)('%s helper address connects only on its answering core', async addressForm => {
  const f = await fixture(addressForm);
  const client = await connectPaneService(f.options);
  expect((await client.request({ version: 1, op: 'snapshot', operationId: 'local-helper' })).kind).toBe('snapshot');
  const existing = await connectPaneService({ ...f.options, startIfMissing: false });
  expect((await existing.request({ version: 1, op: 'snapshot', operationId: 'same-helper' })).kind).toBe('snapshot');
  expect(f.launchHelper).toHaveBeenCalledTimes(1);
});
test.each([
  { form: 'short' as const, observed: 'core-local/t1' },
  { form: 'prefixed' as const, observed: 't1' },
])('$form claim accepts equivalent observed address $observed', async ({ form, observed }) => {
  const f = await fixture(form);
  const probe = f.probeHelper.getMockImplementation()!;
  f.probeHelper.mockImplementation(async address => ({ ...await probe(address), address: observed as TerminalAddress }));
  const client = await connectPaneService(f.options);
  expect((await client.request({ version: 1, op: 'snapshot', operationId: 'mixed-form' })).kind).toBe('snapshot');
});
test.each([
  { claimed: 'core-other/t1', observed: 't1' },
  { claimed: 't1', observed: 'core-other/t1' },
  { claimed: 'core-local/t1', observed: 'core-other/t1' },
  { claimed: 'core-other/t1', observed: 'core-other/t1' },
])('helper claim $claimed refuses observed address $observed on another core', async ({ claimed, observed }) => {
  const f = await fixture();
  const launch = f.launchHelper.getMockImplementation()!;
  f.launchHelper.mockImplementationOnce(async () => { await launch(); return claimed as TerminalAddress; });
  f.probeHelper.mockImplementation(async () => ({ address: observed as TerminalAddress, parent: null, labels: { 'spider.kind': 'pane-service' }, state: 'live', status: null, exitCode: null, reason: null, signal: null, finishedAt: null }));
  await expect(connectPaneService(f.options)).rejects.toMatchObject({ code: 'service-identity' });
  expect(f.launchHelper).toHaveBeenCalledTimes(1);
});
test('lost service launch reply does not relaunch', async () => {
  const f = await fixture(); f.launchHelper.mockImplementation(async () => { throw Error('lost'); });
  await expect(connectPaneService(f.options)).rejects.toThrow(); await expect(connectPaneService(f.options)).rejects.toThrow(/uncertain/);
  expect(f.launchHelper).toHaveBeenCalledTimes(1);
});
test.each(['short', 'prefixed'] as const)('proved ended %s helper can restart once on the still-live selected core', async addressForm => {
  let publish!: () => void;
  const beforePublish = new Promise<void>(resolve => { publish = resolve; });
  const f = await fixture(addressForm, beforePublish);
  try {
    // The listener can answer readiness before the fixture receives its server handle.
    await connectPaneService(f.options);
    const stopped = f.stopHelper();
    publish();
    await stopped;
    await f.waitForStarts();
    await expect(lstat(join(f.options.root, 'service.sock'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { publish(); }
  const [a, b] = await Promise.all([connectPaneService(f.options), connectPaneService(f.options)]);
  expect(f.launchHelper).toHaveBeenCalledTimes(2); expect(await a.request({ version: 1, op: 'snapshot', operationId: 's1' })).toEqual(await b.request({ version: 1, op: 'snapshot', operationId: 's2' }));
});
test('acknowledged helper exiting while waiting for its socket can restart', async () => {
  const f = await fixture(); let probes = 0;
  f.launchHelper.mockImplementationOnce(async () => 'core-local/early' as TerminalAddress);
  f.probeHelper.mockImplementation(async address => ({ address, parent: null, labels: { 'spider.kind': 'pane-service' }, state: address === 'core-local/early' && ++probes > 1 ? 'finished' as const : 'live' as const, status: null, exitCode: null, reason: null, signal: null, finishedAt: null }));
  await expect(connectPaneService(f.options)).rejects.toThrow(/exited/);
  const client = await connectPaneService(f.options);
  expect((await client.request({ version: 1, op: 'snapshot', operationId: 'after-exit' })).kind).toBe('snapshot');
  expect(f.launchHelper).toHaveBeenCalledTimes(2);
});
test('foreign-owned helper claim refuses before probe or launch', async () => {
  const f = await fixture(); await connectPaneService(f.options); f.probeHelper.mockClear();
  vi.mocked(lstat).mockImplementation(async (...args) => { const info = await actualLstat(...args); return String(args[0]).endsWith('/service.json') ? Object.assign(info, { uid: Number(process.getuid?.()) + 1 }) : info; });
  await expect(connectPaneService(f.options)).rejects.toThrow(/owned/); expect(f.probeHelper).not.toHaveBeenCalled(); expect(f.launchHelper).toHaveBeenCalledTimes(1);
});
test('doctor connect never starts helper', async () => {
  const f = await fixture(); await expect(connectPaneService({ ...f.options, startIfMissing: false })).rejects.toThrow(/unavailable/);
  expect(f.launchHelper).not.toHaveBeenCalled(); await expect(stat(f.options.root)).rejects.toMatchObject({ code: 'ENOENT' });
});
test('changed core identity and bad ownership refuse before launch', async () => {
  const f = await fixture(); await connectPaneService(f.options);
  await expect(connectPaneService({ ...f.options, identity: { ...f.options.identity, coreId: 'core-new' as never } })).rejects.toThrow(/identity/);
  expect(f.launchHelper).toHaveBeenCalledTimes(1);
  await chmod(f.options.root, 0o777); await expect(connectPaneService(f.options)).rejects.toThrow(/private/);
});
test('symlink socket parents refuse', async () => {
  const f = await fixture(); const linked = join(f.root, 'link'); await symlink(f.root, linked);
  await expect(connectPaneService({ ...f.options, root: join(linked, 'panes') })).rejects.toThrow(/symlink/); expect(f.launchHelper).not.toHaveBeenCalled();
});
test('oversized socket frames never reach service policy', async () => {
  const f = await fixture(); await connectPaneService(f.options); vi.mocked(f.service.request).mockClear();
  await new Promise<void>((resolve, reject) => { const s = connect(join(f.options.root, 'service.sock')); s.on('error', () => {}); s.on('close', () => resolve()); s.on('connect', () => s.write('x'.repeat(1024 * 1024 + 1))); s.setTimeout(2000, () => { s.destroy(); reject(Error('frame not refused')); }); });
  expect(f.service.request).not.toHaveBeenCalled();
});
