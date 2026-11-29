import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { readRecordedLaunch } from '../../../herdr/src/sessions/registry.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { doctor, feedChecks, stop, writer } from './herdr-setup-doctor-feed-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

it('stale live-owner feeds fail, but the same unchanged feed is information after its writer dies', async () => {
  const f = await focusedSetupFixture({ coreTransport: 'process' }); await setupHerdr(f.request, f.parts);
  const w = await writer(f), bytes = await readFile(w.path);
  const live = await doctor(f);
  expect(live.code).toBe(1);
  expect(live.output).toContain('feed-stale:');
  await stop(w.child);
  const ended = await doctor(f);
  expect(ended.code, ended.output).toBe(0);
  expect(ended.output).toContain('left by a session that ended without quitting');
  expect(ended.output).not.toContain('feed-stale:');
  expect(ended.output).not.toContain('Run setup from a plain shell');
  expect(await readFile(w.path)).toEqual(bytes);
}, 60000);

it('information about an ended owner does not conceal another stale live owner', async () => {
  const f = await focusedSetupFixture({ coreTransport: 'socket' }); await setupHerdr(f.request, f.parts);
  const ended = await writer(f); await stop(ended.child);
  const live = await writer(f, true);
  const result = await doctor(f);
  expect(result.code).toBe(1);
  expect(result.output).toContain('feed-stale:');
  expect(result.output).toContain('left by a session that ended without quitting');
  await stop(live.child);
  const allEnded = await doctor(f);
  expect(allEnded.code, allEnded.output).toBe(0);
  expect(allEnded.output.match(/left by a session that ended without quitting/g)).toHaveLength(2);
  expect(allEnded.output).not.toContain('Run setup from a plain shell');
}, 60000);

it('audits current owners without changing superseded or inactive terminal history', async () => {
  const f = await feedChecks();
  // Keep the shell at the terminal root with no pi or other descendants.
  const shell = spawn('/bin/sh', ['-s'], { cwd: f.hc.root, env: f.hc.localEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  cleanup.push(() => stop(shell));
  const ready = once(shell.stdout, 'data'); shell.stdin.write('echo ready\n'); await ready;
  await f.hc.configure({ terminals: [f.terminal('current'), { ...f.terminal('shell'), pid: shell.pid }, f.hc.finishedTerminal('finished', 0)] });
  const current = f.owner('current', 'same-session'), previous = f.owner('old', 'same-session');
  const activityId = 'a'.repeat(32), launch = { program: process.execPath, cwd: f.hc.root, argv: [], variables: { FIXTURE_ONLY: 'value' } };
  const startIdentity = processStartTime(process.pid)!;
  // Make the older terminal's mapping newer by timestamp to rule out sorting as ownership proof.
  await f.registry.record({ ...f.mapping(previous), recordedAt: 2, activityId, launch }, { pid: process.pid, startIdentity });
  await f.registry.record(f.mapping(f.owner('shell', 'shell-session')));
  await f.registry.record(f.mapping(f.owner('finished', 'finished-session')));
  const live = await f.activate(current);
  const before = await f.registry.list(), old = (await f.registry.get(previous.terminal))!, currentMapping = await f.registry.get(current.terminal);
  const feedBytes = await readFile(live.path);

  const beforeChecks = (await f.hc.calls()).length;
  const results = await f.inspect();
  expect(results.flatMap(result => result.failures)).toEqual([]);
  // The three checks must agree on one terminal observation, even if hc changes later.
  const terminalReads = (await f.hc.calls()).slice(beforeChecks).filter(call => call.argv[0] === 'get');
  expect(terminalReads.filter(call => call.argv[1] === 'current')).toHaveLength(1);
  expect(results.flatMap(result => result.warnings ?? [])).toEqual([]);
  const information = results.flatMap(result => result.information ?? []);
  expect(information).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'feed-owner-superseded', message: expect.stringContaining('old') }),
    expect.objectContaining({ code: 'feed-owner-inactive', message: expect.stringContaining('shell') }),
    expect.objectContaining({ code: 'feed-owner-inactive', message: expect.stringContaining('finished') }),
  ]));
  expect(await f.registry.list()).toEqual(before);
  expect(await f.registry.get(current.terminal)).toEqual(currentMapping);
  expect(await f.registry.get(previous.terminal)).toEqual(old);
  expect(await f.registry.live(previous.terminal, activityId)).toBe(true);
  expect(await readRecordedLaunch(old)).toEqual(launch);
  expect(await readFile(live.path)).toEqual(feedBytes);
});

it('still checks a missing feed when its current owner replaces an older generation', async () => {
  const f = await feedChecks();
  await f.hc.configure({ terminals: [f.terminal('current')] });
  await f.registry.record(f.mapping(f.owner('old', 'same-session')));
  const { path } = await f.activate(f.owner('current', 'same-session'));
  await rm(path);
  for (const result of await f.inspect()) {
    expect(result.failures).toEqual([expect.objectContaining({ code: 'feed-stale', message: expect.stringMatching(/current.*missing/i) })]);
  }
});
