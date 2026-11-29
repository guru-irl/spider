// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { registerHerdrJobs } from '../jobs/register.js';
import { createJobStore } from '../jobs/store.js';
import { HerdrError } from '../client/parse.js';
import type { RunId, TerminalAddress } from '../contracts.js';
import { processStartIdentity } from '../jobs/handoff.js';
import { createCleanupSweep } from '../jobs/cleanup.js';
import { bounded, deferred, monitorFixture, on, program } from './herdr-monitor-fixture.js';

async function backlog(count = 1) {
  const f = await monitorFixture(), jobs = f.monitor();
  const handles = [];
  for (let i = 0; i < count; i++) {
    const handle = await jobs.start(program, f.owner, on, {});
    f.complete(handle.address); await jobs.reconcile(); handles.push(handle);
  }
  await jobs.shutdown('reload');
  const store = createJobStore(f.f.root, f.owner.sessionId), journal = await store.read();
  for (const job of journal.jobs) { job.notice = 'observed'; job.noticeDelivered = true; job.settledMarked = true; delete job.terminalReleased; }
  await store.write(journal);
  return { ...f, handles, store };
}

it('activates and reconciles a large backlog without waiting for unreachable cleanup', async () => {
  const f = await backlog(24), stuck = deferred<never>(), get = vi.spyOn(f.hc, 'get').mockImplementation(() => stuck.promise);
  const jobs = f.monitor();
  await expect(bounded(jobs.activate(f.owner))).resolves.toBeUndefined();
  await expect(bounded(jobs.reconcile())).resolves.toBeUndefined();
  await vi.waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(0));
  expect(get.mock.calls.length).toBeLessThanOrEqual(4);
  await expect(bounded(jobs.shutdown('reload'))).resolves.toBeUndefined();
  const calls = get.mock.calls.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(get).toHaveBeenCalledTimes(calls);
});

it('a timed out get does not block later jobs and failed jobs back off without repeated reports', async () => {
  const f = await backlog(6), original = f.hc.get, stuck = deferred<never>(), attempts = [deferred(), deferred()];
  let now = 1000, count = 0;
  const get = vi.spyOn(f.hc, 'get').mockImplementation(address => {
    if (address !== f.handles[0].address) return original(address);
    attempts[count++]?.resolve(); return stuck.promise;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const jobs = f.monitor({ clock: () => now });
  try {
    await expect(bounded(jobs.activate(f.owner))).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1); await attempts[0].promise;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(f.terminals.has(f.handles[5].address)).toBe(false));
    await vi.waitFor(async () => expect((await f.store.read()).jobs[0].cleanupFailure).toMatchObject({ code: 'cleanup-timeout', attempts: 1 }), { timeout: 6500 });
    for (let i = 0; i < 3; i++) await jobs.reconcile();
    expect(get.mock.calls.filter(([address]) => address === f.handles[0].address)).toHaveLength(1);
    expect(f.errors).toEqual([]);
    now += 60000; await jobs.reconcile();
    await vi.advanceTimersByTimeAsync(1); await attempts[1].promise;
    expect(get.mock.calls.filter(([address]) => address === f.handles[0].address)).toHaveLength(2);
  } finally { await jobs.shutdown('reload'); vi.useRealTimers(); }
});

it('notice consumption preserves the command result while removal is stuck or fails', async () => {
  const f = await monitorFixture(), jobs = f.monitor(), stuck = deferred<void>();
  const handle = await jobs.start(program, f.owner, on, {});
  f.complete(handle.address); await jobs.reconcile();
  vi.spyOn(f.hc, 'rm').mockImplementation(() => stuck.promise);
  await expect(bounded(jobs.consumeNotice(handle.id))).resolves.toBeUndefined();
  expect(await handle.finished).toMatchObject({ exitCode: 23, reason: 'exited' });
  await vi.waitFor(async () => expect((await createJobStore(f.f.root, f.owner.sessionId).read()).jobs[0].cleanupFailure).toMatchObject({ code: 'cleanup-timeout', attempts: 1 }), { timeout: 9500 });
  expect((await createJobStore(f.f.root, f.owner.sessionId).read()).jobs[0].terminalReleased).not.toBe(true);
});

it.each(['uncertain', 'foreign', 'unmarked'])('prunes seven day logs independently of %s terminal release', async mode => {
  const f = await backlog(), journal = await f.store.read(), job = journal.jobs[0];
  job.updatedAt = 0;
  if (mode === 'uncertain') { job.uncertain = true; job.originalFinish = null; job.settledMarked = false; job.terminalExpired = true; }
  if (mode === 'unmarked') { job.settledMarked = false; vi.spyOn(f.hc, 'fileWrite').mockRejectedValue(new Error('machine removed')); }
  if (mode === 'foreign') f.terminals.get(f.handles[0].address)!.labels = {};
  await writeFile(join(job.localDirectory, 'stdout.log'), 'old output'); await f.store.write(journal);
  const jobs = f.monitor({ clock: () => 8 * 86400000 }); await jobs.activate(f.owner); await jobs.reconcile();
  await vi.waitFor(async () => expect((await f.store.read()).jobs).toEqual([]));
  await expect(readFile(join(job.localDirectory, 'stdout.log'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not recheck a relabelled terminal on every reconcile', async () => {
  const f = await backlog(), get = vi.spyOn(f.hc, 'get'), removed = vi.spyOn(f.hc, 'rm');
  f.terminals.get(f.handles[0].address)!.labels = {};
  const journal = await f.store.read();
  journal.jobs[0].cleanupFailure = { code: 'machine-unavailable', attempts: 2, firstAt: 1000, lastAt: 31000 };
  await f.store.write(journal);
  const jobs = f.monitor(); await jobs.activate(f.owner);
  await vi.waitFor(() => expect(get).toHaveBeenCalled());
  for (let i = 0; i < 4; i++) await jobs.reconcile();
  expect(get).toHaveBeenCalledTimes(1);
  expect(removed).not.toHaveBeenCalled();
  await vi.waitFor(async () => expect((await f.store.read()).jobs[0].cleanupFailure).toBeUndefined());
});

it('does not release a parent job terminal carrying a child run label', async () => {
  const f = await backlog(), removed = vi.spyOn(f.hc, 'rm');
  f.terminals.get(f.handles[0].address)!.labels = { ...f.terminals.get(f.handles[0].address)!.labels, 'spider.run': 'another-run' };
  const jobs = f.monitor(); await jobs.activate(f.owner); await jobs.reconcile();
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(removed).not.toHaveBeenCalled();
  expect(f.terminals.has(f.handles[0].address)).toBe(true);
});

it('does not mistake a disconnected machine not_found reply for a released terminal', async () => {
  const f = await backlog();
  vi.spyOn(f.hc, 'get').mockRejectedValue(new HerdrError('not_found', 'No such terminal'));
  vi.spyOn(f.hc, 'machines').mockResolvedValue([{ id: 'remote-core' as never, name: on, aliases: [], state: 'disconnected', sessionNamespace: 'r', runtime: null }]);
  const jobs = f.monitor(); await jobs.activate(f.owner); await jobs.reconcile();
  await new Promise(resolve => setTimeout(resolve, 30));
  expect((await f.store.read()).jobs[0].terminalReleased).not.toBe(true);
  expect(f.terminals.has(f.handles[0].address as TerminalAddress)).toBe(true);
});

it('keeps final output visible for two seconds after foreground consumption', async () => {
  const f = await monitorFixture(), removed = vi.spyOn(f.hc, 'rm'), jobs = f.monitor({ testTiming: { finalOutputHoldMs: 300 } });
  const handle = await jobs.start(program, f.owner, on, {});
  f.complete(handle.address); await jobs.reconcile();
  const finishedAt = Date.now(); await jobs.consumeNotice(handle.id);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(removed).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(removed.mock.calls.map(([address]) => [address])).toEqual([[handle.address]]), { timeout: 1000 });
  expect(Date.now() - finishedAt).toBeGreaterThanOrEqual(280);
});

it('settled legacy child journals release terminals without resending stale tool notices', async () => {
  const f = await backlog(), source = await f.store.read(), childStore = createJobStore(f.f.root, f.owner.sessionId, 'legacy-child' as never);
  source.child = { id: 'legacy-child' as never, pid: process.pid, startIdentity: 'ended', ended: true, settled: true };
  const job = source.jobs[0]; job.runId = source.child.id; job.notice = 'pending'; job.noticeMode = 'tool'; job.terminalExpired = true;
  f.terminals.get(f.handles[0].address)!.labels = { ...f.terminals.get(f.handles[0].address)!.labels, 'spider.run': job.runId };
  await childStore.write(source); const empty = await f.store.read(); empty.jobs = []; await f.store.write(empty);
  const removed = vi.spyOn(f.hc, 'rm'), jobs = f.monitor({ closeAgentConsoles: async () => {} });
  await jobs.activate(f.owner);
  await vi.waitFor(() => expect(removed.mock.calls.map(([address]) => [address])).toEqual([[f.handles[0].address]]));
  expect(f.notices).toEqual([]);
  await vi.waitFor(async () => expect((await childStore.read()).jobs[0].terminalReleased).toBe(true));
});

it('releases a child terminal after an earlier adoption stopped with a queued release', async () => {
  const f = await monitorFixture(), runId = 'retry-child' as RunId;
  const child = f.monitor({ child: { id: runId, pid: process.pid, startIdentity: processStartIdentity(process.pid)! } });
  const a = await child.start(program, f.owner, on, { background: true }), b = await child.start(program, f.owner, on, { background: true });
  await child.detach(a.id); await child.detach(b.id); f.complete(a.address);
  await vi.waitFor(() => expect(f.notices).toHaveLength(1)); await child.shutdown('quit');
  const store = createJobStore(f.f.root, f.owner.sessionId, runId), journal = await store.read();
  Object.assign(journal.jobs.find(job => job.id === a.id)!, { settledMarked: true, notice: 'observed', noticeDelivered: true, terminalReleased: false });
  await store.write(journal);
  const events = f.hc.events; let fail = true, failures = 0, now = 1000;
  vi.spyOn(f.hc, 'events').mockImplementation(() => {
    const view = events();
    return { ...view, lookup: async address => {
      if (address === b.address && fail) { failures++; throw new HerdrError('core-unavailable', 'Core is unavailable'); }
      return view.lookup(address);
    } };
  });
  const parent = f.monitor({ closeAgentConsoles: async () => {}, clock: () => now }); await parent.activate(f.owner);
  await vi.waitFor(() => expect({ failures, views: f.liveViews() }).toEqual({ failures: 1, views: 1 }));
  fail = false; now += 7200000; await parent.reconcile();
  await vi.waitFor(async () => expect((await store.read()).jobs.find(job => job.id === a.id)?.terminalReleased).toBe(true));
  expect(f.terminals.has(a.address)).toBe(false);
  expect(f.errors).toEqual([]);
});

it('a cancelled active cleanup cannot remove or report against its replacement', async () => {
  const blocked = deferred<void>(), reports: unknown[] = [], sweep = createCleanupSweep(() => 0, error => { reports.push(error); });
  let started = false, replacement = false;
  sweep.enqueue('job', async () => { started = true; await blocked.promise; throw new HerdrError('disposed', 'Stopped'); }); sweep.start();
  try {
    await vi.waitFor(() => expect(started).toBe(true));
    sweep.cancel('job'); sweep.enqueue('job', async () => { replacement = true; }); blocked.resolve();
    await vi.waitFor(() => expect(replacement).toBe(true));
    expect(reports).toEqual([]);
  } finally { blocked.resolve(); await sweep.dispose(); }
});

it('records transient cleanup failures without UI warnings and clears them after a successful retry', async () => {
  const f = await backlog(2), original = f.hc.get;
  const get = vi.spyOn(f.hc, 'get').mockRejectedValue(new HerdrError('machine-unavailable', 'Machine is offline'));
  let now = 1000; const jobs = f.monitor({ clock: () => now }); await jobs.activate(f.owner);
  await vi.waitFor(async () => expect((await f.store.read()).jobs.map(job => job.cleanupFailure)).toEqual([
    { code: 'machine-unavailable', attempts: 1, firstAt: 1000, lastAt: 1000 },
    { code: 'machine-unavailable', attempts: 1, firstAt: 1000, lastAt: 1000 },
  ]));
  expect(f.errors).toEqual([]);
  get.mockImplementation(original); now += 60000; await jobs.reconcile();
  await vi.waitFor(async () => expect((await f.store.read()).jobs.map(job => ({ released: job.terminalReleased, failure: job.cleanupFailure }))).toEqual([
    { released: true, failure: undefined }, { released: true, failure: undefined },
  ]));
});

it('keeps repeated cleanup failures quiet across long delays and reload', async () => {
  const f = await backlog(3), started = Array.from({ length: 10 }, () => deferred<void>()), calls = new Map<TerminalAddress, number>();
  vi.spyOn(f.hc, 'get').mockImplementation(async address => {
    const count = (calls.get(address) ?? 0) + 1; calls.set(address, count);
    if (f.handles.every(handle => (calls.get(handle.address) ?? 0) >= count)) started[count - 1]?.resolve();
    throw new HerdrError('machine-unavailable', 'Machine is offline');
  });
  let now = 1000; const jobs = f.monitor({ clock: () => now }); await jobs.activate(f.owner);
  const waitForAttempt = async (monitor: typeof jobs, attempt: number) => {
    await started[attempt - 1].promise;
    // Journal writes can be visible before the sweep schedules the retry.
    await monitor.finishCleanup();
    expect((await f.store.read()).jobs.map(job => job.cleanupFailure?.attempts)).toEqual([attempt, attempt, attempt]);
  };
  for (let attempt = 1; attempt <= 8; attempt++) {
    await waitForAttempt(jobs, attempt);
    if (attempt < 8) { expect(f.errors).toEqual([]); now += 4 * 3600000; await jobs.reconcile(); }
  }
  expect(f.errors).toEqual([]);
  now += 4 * 3600000; await jobs.reconcile();
  await waitForAttempt(jobs, 9); expect(f.errors).toEqual([]);
  await jobs.shutdown('reload'); f.errors.length = 0;
  const resumed = f.monitor({ clock: () => now + 4 * 3600000 }); await resumed.activate(f.owner);
  await waitForAttempt(resumed, 10);
  expect(f.errors).toEqual([]);
});

it('retries cleanup on its backoff timer and does not delay newly queued work', async () => {
  vi.useFakeTimers(); let attempts = 0, fresh = false;
  const sweep = createCleanupSweep(Date.now, () => {});
  try {
    sweep.enqueue('retry', async () => { if (++attempts === 1) throw new Error('Try again'); }); sweep.start();
    await vi.advanceTimersByTimeAsync(0); expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(10000);
    sweep.enqueue('fresh', async () => { fresh = true; }); await vi.advanceTimersByTimeAsync(0);
    expect(fresh).toBe(true); expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(19999); expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1); expect(attempts).toBe(2);
  } finally { await sweep.dispose(); vi.useRealTimers(); }
});

it('backs off after an initial failure and wakes only the requested cleanup', async () => {
  vi.useFakeTimers(); const calls: string[] = [];
  const sweep = createCleanupSweep(Date.now, () => {});
  try {
    sweep.enqueue('alpha', async () => { calls.push('alpha'); }, { afterFailure: true });
    sweep.enqueue('beta', async () => { calls.push('beta'); }, { afterFailure: true });
    sweep.start(); await vi.advanceTimersByTimeAsync(0); expect(calls).toEqual([]);
    sweep.retry(['alpha']); await vi.advanceTimersByTimeAsync(0); expect(calls).toEqual(['alpha']);
    await vi.advanceTimersByTimeAsync(29999); expect(calls).toEqual(['alpha']);
    await vi.advanceTimersByTimeAsync(1); expect(calls).toEqual(['alpha', 'beta']);
  } finally { await sweep.dispose(); vi.useRealTimers(); }
});

it('retries promptly if reconnect occurs during an in-flight failed cleanup', async () => {
  vi.useFakeTimers(); let attempts = 0, reject!: (error: Error) => void;
  const held = new Promise<void>((_resolve, fail) => { reject = fail; });
  const sweep = createCleanupSweep(Date.now, () => {});
  try {
    sweep.enqueue('alpha', async () => { if (++attempts === 1) await held; }); sweep.start();
    await vi.advanceTimersByTimeAsync(0); expect(attempts).toBe(1);
    sweep.retry(['alpha']); reject(new Error('offline')); await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
  } finally { reject(new Error('fixture cleanup')); await sweep.dispose(); vi.useRealTimers(); }
}, 5000);

it('binds remote execution before any backlog cleanup starts', async () => {
  const f = await backlog(12), get = vi.spyOn(f.hc, 'get').mockRejectedValue(new Error('unreachable'));
  const hooks = new Map<string, Function>(); let bound = false;
  const registration = registerHerdrJobs({ on(name: string, handler: Function) { hooks.set(name, handler); return () => {}; }, sendMessage() {} } as never, {
    currentOwner: () => f.owner, monitorOptions: () => f.options, jobIdsForToolResult: () => [],
    bind(value) { if (value) { expect(get).not.toHaveBeenCalled(); bound = true; } },
  });
  try {
    await bounded(hooks.get('session_start')!({}, {}));
    expect(bound).toBe(true);
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
  } finally { await registration.dispose(); }
});
