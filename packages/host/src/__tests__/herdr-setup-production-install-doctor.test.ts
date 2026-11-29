// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile, readdir, chmod, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { doctorHerdr } from '../../../herdr/src/setup/doctor.js';
import { readJournal, saveJournal } from '../../../herdr/src/setup/backup.js';
import type { TerminalAddress } from '../../../herdr/src/contracts.js';
import { createJobStore } from '../../../herdr/src/jobs/store.js';
import { monitorFixture, on, program } from '../../../herdr/src/__tests__/herdr-monitor-fixture.js';
import { cleanup, type SetupFixture } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { editUnrelated, claimCurrentHash } from './herdr-setup-production-helpers.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const offlineFixture = () => focusedSetupFixture({ startCores: false, localOnly: true });
const processFixture = () => focusedSetupFixture({ coreTransport: 'process', localOnly: true });

test('doctor shows terminal cleanup diagnostics without treating automatic retries as warnings', async () => {
  const f = await offlineFixture(), h = await monitorFixture(), jobs = h.monitor();
  await jobs.start(program, h.owner, on, { background: true }); await jobs.shutdown('reload');
  const journal = await createJobStore(h.f.root, h.owner.sessionId).read();
  journal.jobs[0].cleanupFailure = { code: 'machine-unavailable', attempts: 2, firstAt: 1000, lastAt: 31000 };
  const root = join(f.request.config.globalRoot, 'herdr/jobs');
  await createJobStore(root, h.owner.sessionId).write(journal);
  journal.child = { id: 'diagnostic-child' as never, pid: process.pid, startIdentity: 'ended', ended: true, settled: true };
  journal.jobs[0].runId = journal.child.id;
  await createJobStore(root, h.owner.sessionId, journal.child.id).write(journal);
  const result = await (await f.ports.doctorParts(f.request)).inspect('jobs', f.request);
  expect(result.failures).toEqual([]);
  expect(result.warnings ?? []).toEqual([]);
  expect(result.information).toEqual([
    { item: 'jobs', code: 'cleanup-retrying', message: '2 terminals on remote.invalid are waiting for cleanup. Last failure machine-unavailable. Oldest failure at 1000 ms since epoch. Retries run while each owning session is open.' },
  ]);
});

test('doctor reads every job file without changing modes and isolates corrupt journals', async () => {
  const f = await offlineFixture(), h = await monitorFixture(), jobs = h.monitor();
  await jobs.start(program, h.owner, on, { background: true }); await jobs.shutdown('reload');
  const journal = await createJobStore(h.f.root, h.owner.sessionId).read();
  journal.jobs[0].cleanupFailure = { code: 'machine-unavailable', attempts: 2, firstAt: 1000, lastAt: 31000 };
  const root = join(f.request.config.globalRoot, 'herdr/jobs');
  const good = createJobStore(root, h.owner.sessionId), corrupt = createJobStore(root, 'a-corrupt' as never);
  await good.write(journal); await mkdir(corrupt.directory, { recursive: true });
  await writeFile(corrupt.path, '{"private-parser-detail":');
  const empty = join(root, 'sessions/z-empty'); await mkdir(empty, { recursive: true });
  const directories = [good.directory, corrupt.directory, empty];
  for (const directory of directories) await chmod(directory, 0o750);
  const modes = await Promise.all(directories.map(async directory => (await stat(directory)).mode));
  const contents = await Promise.all(directories.map(directory => readdir(directory)));
  const result = await (await f.ports.doctorParts(f.request)).inspect('jobs', f.request);
  expect(result.failures).toEqual([]);
  expect(result.information).toContainEqual({ item: 'jobs', code: 'job-journal-unreadable', message: `Could not read job journal ${corrupt.path}.` });
  expect(result.information?.filter(line => line.code === 'cleanup-retrying')).toHaveLength(1);
  expect(JSON.stringify(result)).not.toMatch(/private-parser-detail|Expected|JSON at position/);
  expect(await Promise.all(directories.map(async directory => (await stat(directory)).mode))).toEqual(modes);
  expect(await Promise.all(directories.map(directory => readdir(directory)))).toEqual(contents);
});

test('doctor job inspection preserves directory permissions when journals are absent', async () => {
  const f = await offlineFixture();
  const directory = join(f.request.config.globalRoot, 'herdr/jobs/sessions/empty');
  await mkdir(directory, { recursive: true }); await chmod(directory, 0o750);
  const mode = (await stat(directory)).mode;
  const result = await (await f.ports.doctorParts(f.request)).inspect('jobs', f.request);
  expect(result.failures).toEqual([]);
  expect((await stat(directory)).mode).toBe(mode);
  expect(await readdir(directory)).toEqual([]);
});

async function addAuditTerminal(f: SetupFixture, address: string, notify: boolean | undefined, options: {
  labels?: Record<string, string>; state?: 'live' | 'finished'; parent?: string; side?: 'local' | 'remote';
} = {}) {
  const { labels = { 'spider.kind': 'subagent-viewer' }, state = 'finished', parent = null, side = 'local' } = options;
  const terminal = { address, parent, labels, state, status: null, exit_code: state === 'finished' ? 0 : null, reason: state === 'finished' ? 'exited' : null, signal: null, finished_ms: state === 'finished' ? 1 : null, ...(notify === undefined ? {} : { notify }) };
  await f.h.emitCore({ jsonrpc: '2.0', method: 'event', params: { type: 'created', seq: 100, terminal: address, data: terminal } }, side);
  await vi.waitFor(async () => expect(await f.h.cli(['get', address, '--json'], side)).toMatchObject(terminal));
  const routed = side === 'remote' ? `remote.invalid/${address}` : address;
  if (side === 'remote') await vi.waitFor(async () => expect(await f.h.cli(['ls', '--json'])).toMatchObject({ terminals: expect.arrayContaining([expect.objectContaining({ address: routed })]) }));
  return { address: routed, agent: 'node', cwd: '/fixture', state, turn: 0 };
}

async function compactAuditList(f: SetupFixture, ...rows: Awaited<ReturnType<typeof addAuditTerminal>>[]) {
  // hc 0.1.17 omits labels and notify from list rows, but keeps them in events.
  await f.h.scenario({ steps: [{ argvPrefix: ['ls'], reply: { terminals: rows } }] });
}

async function recordLegacyCutover(f: SetupFixture, ...addresses: string[]) {
  const journal = await readJournal(f.request.journalRoot);
  journal.cutover = { terminals: addresses as TerminalAddress[], identities: {} };
  await saveJournal(f.request.journalRoot, journal);
  return join(f.request.journalRoot, 'journal.json');
}

const launchFindings = <T extends { item: string }>(rows: readonly T[]) => rows.filter(row => row.item === 'launches');

test('doctor ignores native placement labels and warns only for an identified legacy cutover', async () => {
  const f = await processFixture();
  const labels = { 'herdr.space': 'space-a', 'herdr.tab': 'tab-a' };
  const shell = await addAuditTerminal(f, 't91', true, { labels, state: 'live' });
  const preview = await addAuditTerminal(f, 't92', true, { labels });
  const legacy = await addAuditTerminal(f, 't93', true, { labels, state: 'live' });
  const quiet = await addAuditTerminal(f, 't94', false);
  const nativePane = await addAuditTerminal(f, 't95', true, { labels: { ...labels, 'spider.pane-operation': 'native-pane' }, state: 'live' });
  const sameRemoteId = await addAuditTerminal(f, 't93', true, { labels, side: 'remote' });
  const journalPath = await recordLegacyCutover(f, 't93');
  const trackedFiles = [journalPath, f.request.config.core.config];
  const before = await Promise.all(trackedFiles.map(path => readFile(path)));
  await compactAuditList(f, shell, preview, legacy, quiet, nativePane, sameRemoteId);
  const callsBefore = (await f.h.calls()).length;
  try {
    const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
    expect.soft(launchFindings(report.failures)).toEqual([]);
    expect(launchFindings(report.warnings)).toEqual([
      expect.objectContaining({ code: 'legacy-cutover-notify-enabled', message: expect.stringContaining('t93') }),
    ]);
    expect(await Promise.all(trackedFiles.map(path => readFile(path)))).toEqual(before);
    const calls = (await f.h.calls()).slice(callsBefore).map(call => call.argv);
    expect(calls).toContainEqual(['events', '--json']);
    expect(calls.filter(([command]) => ['run', 'kill', 'rm', 'label', 'keep', 'restart'].includes(command))).toEqual([]);
  } finally { await f.h.scenario({}); }
});

test('doctor names the address and machine of managed launches that permit notifications', async () => {
  const f = await processFixture();
  const child = await addAuditTerminal(f, 't96', true, { parent: 't1', state: 'live' });
  const finished = await addAuditTerminal(f, 't97', true);
  const remotePane = await addAuditTerminal(f, 't98', true, { labels: { 'spider.pane-operation': 'remote-pane' }, side: 'remote' });
  const unknown = await addAuditTerminal(f, 't99', undefined);
  await recordLegacyCutover(f, 't97');
  await compactAuditList(f, child, finished, remotePane, unknown);
  try {
    const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
    const failures = launchFindings(report.failures);
    expect.soft(failures).toHaveLength(3);
    for (const [address, machine] of [['t96', f.h.localCoreId!], ['t97', f.h.localCoreId!], ['remote.invalid/t98', 'remote.invalid']]) {
      expect.soft(failures).toContainEqual(expect.objectContaining({ code: 'launch-notify-enabled', message: expect.stringContaining(address) }));
      expect.soft(failures.find(row => row.message.includes(address))?.message).toContain(machine);
    }
    expect(launchFindings(report.warnings)).toEqual([
      expect.objectContaining({ code: 'inspection-unavailable', message: expect.stringContaining('t99') }),
    ]);
  } finally { await f.h.scenario({}); }
});

test('doctor verifies quiet launches when the core list omits their labels and notification policy', async () => {
  const f = await processFixture(); await compactAuditList(f, await addAuditTerminal(f, 'quiet', false));
  try {
    const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
    expect(report.failures).not.toContainEqual(expect.objectContaining({ item: 'launches' }));
    expect(report.warnings).not.toContainEqual(expect.objectContaining({ item: 'launches', code: 'inspection-unavailable' }));
  } finally { await f.h.scenario({}); }
});

test('doctor gives usable advice when a launch has no readable notification policy', async () => {
  const f = await processFixture(); await compactAuditList(f, await addAuditTerminal(f, 'unknown', undefined));
  try {
    const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
    expect(report.warnings).toContainEqual(expect.objectContaining({ item: 'launches', code: 'inspection-unavailable', repair: expect.stringMatching(/setup[\s\S]*doctor/i) }));
    expect(report.warnings.find(row => row.item === 'launches')?.repair).not.toMatch(/core version/i);
  } finally { await f.h.scenario({}); }
});

test('production doctor marks unavailable launch evidence unknown', async () => {
  const f = await processFixture();
  const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
  expect(report.warnings).toContainEqual(expect.objectContaining({ item: 'launches', code: 'inspection-unavailable' }));
});

test('production doctor does not confuse unrelated shared edits with seven broken features', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await editUnrelated(f);
  const parts = await f.ports.doctorParts(f.request);
  for (const item of ['mods', 'clones', 'patch-version', 'layout-theme', 'keys', 'roles', 'resume'] as const) expect((await parts.inspect(item, f.request)).failures).toEqual([]);
});

test('production doctor normalizes pi modifiers and reports tree and editor collisions', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  await writeFile(join(f.h.directories.agent, 'keybindings.json'), JSON.stringify({ 'app.tree.filter.cycleBackward': 'shift+ctrl+o', 'app.session.new': 'shift+ctrl+a' }));
  const report = await (await f.ports.doctorParts(f.request)).inspect('keys', f.request);
  expect(report.warnings).toContainEqual(expect.objectContaining({ code: 'tree-view-key-collision', message: expect.stringContaining('ctrl+shift+o') }));
  expect(report.failures).toContainEqual(expect.objectContaining({ code: 'pi-shortcut-collision', message: expect.stringContaining('ctrl+shift+a') }));
});

test('doctor validates the installed pi theme with the actual pi schema', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.agent, 'themes/dracula-plus-glass.json'), theme = JSON.parse(await readFile(path, 'utf8'));
  delete theme.colors.accent; await writeFile(path, JSON.stringify(theme));
  expect((await (await f.ports.doctorParts(f.request)).inspect('pi-schema-contrast', f.request)).failures).toContainEqual(expect.objectContaining({ code: 'pi-theme-schema' }));
});

test('doctor never passes unresolved role-template inspection', async () => {
  const f = await offlineFixture();
  await writeFile(join(f.h.directories.global, 'config.json'), JSON.stringify({ 'models.defaults': { worker: 'unavailable', reviewer: 'unavailable', watcher: 'unavailable' } }));
  expect((await (await f.ports.doctorParts(f.request)).inspect('roles', f.request)).failures).toContainEqual(expect.objectContaining({ code: 'role-unresolved', repair: expect.stringContaining('Choose an available configured model') }));
});
