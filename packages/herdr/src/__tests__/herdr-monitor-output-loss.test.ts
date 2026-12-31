// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HERDR_LABELS, type JobFinish, type RunId, type TerminalAddress } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { createCleanupSweep } from '../jobs/cleanup.js';
import { createJobMonitor, type JobOutput } from '../jobs/monitor.js';
import { createJobStore } from '../jobs/store.js';
import { cleanup, deferred, finish, jobId, monitorFixture, on, program } from './herdr-monitor-fixture.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  // Reconciliation needs a stable identity for this live writer, not a real ps process.
  execFile: Object.assign(() => { throw new Error('Unexpected subprocess'); }, {
    [promisify.custom]: async (file: string, args: string[]) => {
      expect([file, ...args]).toEqual(['/bin/ps', '-p', String(process.pid), '-o', 'stat=', '-o', 'lstart=']);
      return { stdout: 'S Thu Jan  1 00:00:00 2026\n', stderr: '' };
    },
  }),
}));

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  // Route the monitor's Promise backoff through the same fake clock as the deadline.
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }),
}));

const now = Date.UTC(2026, 0, 1);
const budget = 60_000;
const id = jobId('job-one');
const childRun = 'run-one' as RunId;
const missingOutput = { complete: false, summary: 'Partial output', receipt: null };

async function fixture() {
  cleanup(() => vi.useRealTimers());
  vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  const h = await monitorFixture(), reads: number[] = [];
  const get = h.hc.get;
  let terminalReads = 0;
  h.hc.get = address => { terminalReads++; return get(address); };
  h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => { reads.push(Date.now() - now); return missingOutput; };
  return { ...h, reads, terminalReads: () => terminalReads };
}

async function saveJob(h: Awaited<ReturnType<typeof fixture>>, updatedAt: number, runId?: RunId,
  { hasNativeFinish = true, ended = true, terminalExpired = true, finishedAt = updatedAt } = {}) {
  const store = createJobStore(h.f.root, h.owner.sessionId, runId);
  const journal = await store.read();
  if (runId) journal.child = { id: runId, pid: process.pid, startIdentity: 'exited-writer', ended };
  const address = `${on}/t1` as TerminalAddress;
  const originalFinish = hasNativeFinish ? { ...finish, finishedAt } : null;
  if (!terminalExpired && originalFinish) {
    h.terminals.set(address, { address, parent: h.owner.terminal.address, state: 'finished', status: null, ...originalFinish,
      labels: { [HERDR_LABELS.job]: id, [HERDR_LABELS.session]: h.owner.sessionId, [HERDR_LABELS.machine]: on, [HERDR_LABELS.kind]: 'exec',
        [HERDR_LABELS.ownerCore]: h.owner.terminal.coreId, [HERDR_LABELS.ownerTerminal]: h.owner.terminal.terminalId,
        ...(runId ? { [HERDR_LABELS.run]: runId } : {}) } });
  }
  journal.jobs.push({ version: 1, id, ...(runId ? { runId } : {}), owner: h.owner, machine: on, kind: 'exec',
    phase: { kind: 'disconnected', address, lastSeq: 0 }, viewer: null,
    remoteDirectory: '/fixture/program', localDirectory: join(store.directory, 'logs', id), detached: false,
    noticeMode: 'async', notice: 'pending', nonce: 'nonce', releaseDeadlineAt: updatedAt,
    originalFinish, output: null, callerOwned: false, uncertain: false,
    evidenceConflict: false, noticeDelivered: false, settledMarked: false, terminalExpired, updatedAt });
  await store.write(journal);
  return store;
}

function finalOutput(finishedAt: number): JobOutput {
  return { complete: true, summary: 'Final output', receipt: { jobId: id, nonce: 'nonce', finish: { ...finish, finishedAt } } };
}

const unknownExit = { kind: 'finished', result: { exitCode: null, signal: null, reason: 'unknown' } };

it.each([true, false])('stops collecting at the budget for an expired terminal (native finish: %s)', async hasNativeFinish => {
  const h = await fixture(), store = await saveJob(h, now, childRun, { hasNativeFinish });
  // An adopted monitor has no periodic tick. Explicit reconciles control the ordering.
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  expect(h.reads).toEqual([0]);
  if (!hasNativeFinish) {
    const probing = deferred(), missing = deferred(), get = h.hc.get;
    cleanup(() => missing.resolve());
    h.hc.get = async address => { probing.resolve(); await missing.promise; return get(address); };
    const refresh = monitor.reconcile();
    // While an absence check is in flight, it must not erase the previous absence.
    await Promise.race([probing.promise, refresh]);
    await vi.advanceTimersByTimeAsync(100);
    missing.resolve();
    await refresh;
  }
  await vi.advanceTimersByTimeAsync(budget - 1 - (Date.now() - now));
  expect(h.reads.length).toBeGreaterThan(1);
  expect((await store.read()).jobs[0].phase.kind).toBe('disconnected');
  await vi.advanceTimersByTimeAsync(2);
  await monitor.reconcile();
  expect.soft((await store.read()).jobs[0]).toMatchObject({ phase: unknownExit, output: { complete: false } });
  await vi.advanceTimersByTimeAsync(5000);
  await monitor.reconcile();
  expect(h.reads.filter(at => at >= budget)).toEqual([budget]);
});

it.each([
  { journal: 'old session', runId: undefined, age: 25 * 86_400_000, ended: true, notices: 0 },
  { journal: 'old child', runId: childRun, age: 25 * 86_400_000, ended: true, notices: 0 },
  { journal: 'old crashed child', runId: childRun, age: 25 * 86_400_000, ended: false, notices: 0 },
  { journal: 'recent child', runId: childRun, age: 300_000, ended: true, notices: 1 },
])('retires a saved $journal journal after one confirmed miss', async ({ runId, age, ended, notices }) => {
  const h = await fixture(), store = await saveJob(h, now - age, runId, { ended });
  const monitor = h.monitor({ closeAgentConsoles: async () => {} });
  await monitor.activate(h.owner);
  await monitor.reconcile(runId ? { runId } : undefined);
  expect.soft(h.reads).toEqual([0]);
  const terminalReads = h.terminalReads();
  const saved = await store.read();
  expect.soft(saved.jobs[0]).toMatchObject({ phase: unknownExit, output: { complete: false } });
  if (runId) expect.soft(saved.child).toMatchObject({ settled: true });
  expect(h.notices).toHaveLength(notices);
  await monitor.shutdown('reload');

  const reloaded = h.monitor({ closeAgentConsoles: async () => {} });
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  await reloaded.reconcile(runId ? { runId } : undefined);
  expect(h.reads).toEqual([0]);
  expect(h.terminalReads()).toBe(terminalReads);
  expect(h.notices).toHaveLength(notices);
});

it.each([
  { journal: 'session', runId: undefined, ended: true },
  { journal: 'child', runId: childRun, ended: true },
  { journal: 'crashed child', runId: childRun, ended: false },
])('accepts a receipt on the first read of a disconnected $journal journal', async ({ runId, ended }) => {
  const h = await fixture(), finishedAt = now - 300_000;
  const store = await saveJob(h, finishedAt, runId, { ended, terminalExpired: false });
  h.options.outputCollector.collect = async () => { h.reads.push(Date.now() - now); return finalOutput(finishedAt); };
  const monitor = h.monitor({ closeAgentConsoles: async () => {} });
  await monitor.activate(h.owner);
  await monitor.reconcile(runId ? { runId } : undefined);
  expect.soft(h.reads).toEqual([0]);
  expect((await store.read()).jobs[0]).toMatchObject({ terminalExpired: false,
    phase: { kind: 'finished', result: { ...finish, finishedAt } }, output: { complete: true, summary: 'Final output' } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: 23, complete: true })]);
});

it('does not lose output when a saved expiry is contradicted by a live terminal', async () => {
  const h = await fixture(), store = await saveJob(h, now - 300_000, childRun, { hasNativeFinish: false });
  const run = await h.hc.run({ argv: ['node'], cwd: null, on, parent: null, outliveParent: true, background: true, noNotify: true,
    labels: { [HERDR_LABELS.job]: id, [HERDR_LABELS.session]: h.owner.sessionId, [HERDR_LABELS.machine]: on, [HERDR_LABELS.kind]: 'exec',
      [HERDR_LABELS.ownerCore]: h.owner.terminal.coreId, [HERDR_LABELS.ownerTerminal]: h.owner.terminal.terminalId, [HERDR_LABELS.run]: childRun } });
  // The job is caller-owned, so an adopted monitor must leave the live job running.
  const journal = await store.read();
  journal.jobs[0].callerOwned = true;
  await store.write(journal);
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  expect(h.kills).toEqual([]);
  expect(h.terminals.get(run.address)?.state).toBe('live');
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' }, terminalExpired: false });

  // A new absence starts a new collection window, even if the launch is old.
  h.terminals.delete(run.address);
  await monitor.reconcile();
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' }, terminalExpired: true });
  expect(h.notices).toEqual([]);
});

it('keeps a disconnected job when its first receipt read hangs', async () => {
  const h = await fixture(), finishedAt = now - 300_000, store = await saveJob(h, finishedAt, childRun);
  const reading = deferred(), response = deferred<JobOutput>(), noticed = deferred();
  h.options.outputCollector.collect = () => { h.reads.push(Date.now() - now); reading.resolve(); return response.promise; };
  const monitor = h.monitor({ adoptedRunId: childRun, notifier: () => { noticed.resolve(); } });
  cleanup(() => response.resolve(finalOutput(finishedAt)));
  const activation = monitor.activate(h.owner);
  await Promise.race([reading.promise, activation]);
  expect(h.reads).toEqual([0]);
  await vi.advanceTimersByTimeAsync(budget);
  await activation;
  const saved = (await store.read()).jobs[0];
  expect(saved.phase.kind).toBe('disconnected');
  expect(saved).not.toHaveProperty('outputLost');
  expect(saved.output).toBeNull();
  response.resolve(finalOutput(finishedAt));
  await noticed.promise;
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
  expect(h.reads).toEqual([0]);
});

it.each([
  { journal: 'fresh session', startedAt: now, runId: undefined, ended: true },
  { journal: 'old crashed child', startedAt: now - 300_000, runId: childRun, ended: false },
])('retries unavailable output for a $journal no more than once every five minutes across reload', async ({ startedAt, runId, ended }) => {
  const h = await fixture(), store = await saveJob(h, startedAt, runId, { ended });
  let online = false;
  const get = h.hc.get;
  const offline = new HerdrError('machine-unavailable', 'Fixture machine is offline');
  h.hc.get = async address => { if (!online) throw offline; return get(address); };
  const terminalRead = vi.spyOn(h.hc, 'get');
  h.options.outputCollector.collect = async () => {
    h.reads.push(Date.now() - now);
    if (!online) throw offline;
    return finalOutput(startedAt);
  };
  const first = h.monitor({ closeAgentConsoles: async () => {} });
  const scope = runId ? { runId } : undefined;
  await first.activate(h.owner);
  await first.reconcile(scope);
  const firstTerminalReads = terminalRead.mock.calls.length;
  expect.soft(h.reads).toEqual([0]);
  vi.setSystemTime(now + 60_000);
  h.emit({ type: 'removed', terminal: `${on}/t1` as TerminalAddress, seq: 3 });
  await first.reconcile(scope);
  expect.soft(h.reads).toEqual([0]);
  await first.shutdown('reload');

  const reloaded = h.monitor({ closeAgentConsoles: async () => {} });
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  vi.setSystemTime(now + 299_999);
  await reloaded.reconcile(scope);
  expect.soft(h.reads).toEqual([0]);
  expect.soft(terminalRead).toHaveBeenCalledTimes(firstTerminalReads);
  expect.soft((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' }, output: null });
  expect.soft(h.notices).toEqual([]);

  vi.setSystemTime(now + 300_000);
  await reloaded.reconcile(scope);
  expect.soft(h.reads).toEqual([0, 300_000]);
  vi.setSystemTime(now + 599_999);
  online = true;
  await reloaded.reconcile(scope);
  expect.soft(h.reads).toEqual([0, 300_000]);
  vi.setSystemTime(now + 600_000);
  await reloaded.reconcile(scope);
  expect.soft(h.reads).toEqual([0, 300_000, 600_000]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
});

it('uses the receipt from a read still in flight at the deadline', async () => {
  const h = await fixture(), store = await saveJob(h, now, childRun, { terminalExpired: false });
  const response = deferred<JobOutput>(), noticed = deferred();
  const notify = h.options.notifier;
  h.options.outputCollector.collect = async () => {
    const at = Date.now() - now;
    h.reads.push(at);
    return at >= 55_000 ? response.promise : missingOutput;
  };
  const monitor = h.monitor({ adoptedRunId: childRun, notifier: notice => { notify(notice); noticed.resolve(); } });
  cleanup(() => response.resolve(finalOutput(now)));
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(budget - 1000);
  expect(h.reads).toContain(0);
  expect(h.reads.at(-1)).toBeGreaterThanOrEqual(55_000);
  await vi.advanceTimersByTimeAsync(1000);
  await monitor.reconcile();
  expect.soft((await store.read()).jobs[0]).not.toHaveProperty('outputLost');
  response.resolve(finalOutput(now));
  await noticed.promise;
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ exitCode: 23, complete: true })]);
});

it('returns the in-flight receipt to a waiting foreground caller', async () => {
  const h = await fixture(), response = deferred(), monitor = h.monitor();
  cleanup(() => response.resolve());
  h.early();
  h.options.outputCollector.collect = async job => {
    const at = Date.now() - now;
    h.reads.push(at);
    if (at < 55_000) return missingOutput;
    await response.promise;
    return { complete: true, summary: 'Final output', receipt: { jobId: job.id, nonce: 'nonce', finish } };
  };
  const handle = await monitor.start(program, h.owner, on, {});
  let result: JobFinish | undefined;
  void handle.finished.then(value => { result = value; });
  await monitor.reconcile();
  await vi.advanceTimersByTimeAsync(budget - 1000);
  expect(h.reads.at(-1)).toBeGreaterThanOrEqual(55_000);
  await vi.advanceTimersByTimeAsync(1000);
  await monitor.reconcile();
  expect.soft(result).toBeUndefined();
  response.resolve();
  await expect(handle.finished).resolves.toEqual(finish);
  expect(h.errors).toEqual([]);
});

it('makes a final receipt read at the deadline if it is waiting between reads', async () => {
  const h = await fixture(), store = await saveJob(h, now, childRun, { terminalExpired: false });
  h.options.outputCollector.collect = async () => {
    const at = Date.now() - now;
    h.reads.push(at);
    return at < budget ? missingOutput : finalOutput(now);
  };
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(budget);
  await monitor.reconcile();
  expect.soft(h.reads.filter(at => at >= budget)).toEqual([budget]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
});

it('notifies once when a job launched more than an hour ago loses output after a recent finish', async () => {
  const h = await fixture(), finishTime = now - 10_000;
  const store = await saveJob(h, now - 2 * 3_600_000, childRun, { finishedAt: finishTime, terminalExpired: false });
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(budget);
  await monitor.reconcile();
  expect((await store.read()).jobs[0]).toMatchObject({ terminalExpired: false, phase: unknownExit, outputLost: true });
  await monitor.reconcile();
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, complete: false })]);
});

it('submits one notice for a recent lost job even if the session reloads before saving the notice', async () => {
  const h = await fixture(), sessionFile = join(h.f.root, 'session.jsonl');
  h.owner.sessionFile = sessionFile;
  await writeFile(sessionFile, JSON.stringify({ type: 'session', id: h.owner.sessionId }) + '\n', { flag: 'wx' });
  const store = await saveJob(h, now - 300_000);
  const monitor = h.monitor();
  await monitor.activate(h.owner);
  await monitor.reconcile();
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, reason: 'unknown', signal: null, complete: false })]);
  expect((await store.read()).jobs[0].notice).toBe('submitted');
  await monitor.shutdown('reload');

  const sweep = createCleanupSweep(Date.now, error => { h.errors.push(error); });
  cleanup(() => sweep.dispose());
  const reloaded = createJobMonitor(h.options, sweep);
  cleanup(() => reloaded.shutdown('reload'));
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  // Wait for any saved-notice recovery the reload queued, without simulating a saved message.
  await sweep.flush([`${h.owner.sessionId}/notices`]);
  await reloaded.reconcile();
  expect(h.notices).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

it('backs off after receipt misses and completes with output when the receipt appears in budget', async () => {
  const h = await fixture();
  const store = await saveJob(h, now - 20_000, childRun);
  const receiptFinish = { ...finish, finishedAt: now - 20_000 };
  h.options.outputCollector.collect = async job => {
    h.reads.push(Date.now() - now);
    if (h.reads.length < 3) return missingOutput;
    return { complete: true, summary: 'Final output', receipt: { jobId: job.id, nonce: 'nonce', finish: receiptFinish } };
  };
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(300);
  await monitor.reconcile();
  expect.soft(h.reads).toEqual([0, 100, 300]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: receiptFinish }, output: { complete: true, summary: 'Final output' } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: 23, reason: 'exited', signal: null, complete: true })]);
});

async function saveLiveJob(h: Awaited<ReturnType<typeof fixture>>) {
  const store = await saveJob(h, now, childRun, { hasNativeFinish: false, terminalExpired: false });
  const journal = await store.read();
  journal.jobs[0].callerOwned = true;
  await store.write(journal);
  await h.hc.run({ argv: ['node'], cwd: null, on, parent: null, outliveParent: true, background: true, noNotify: true,
    labels: { [HERDR_LABELS.job]: id, [HERDR_LABELS.session]: h.owner.sessionId, [HERDR_LABELS.machine]: on, [HERDR_LABELS.kind]: 'exec',
      [HERDR_LABELS.ownerCore]: h.owner.terminal.coreId, [HERDR_LABELS.ownerTerminal]: h.owner.terminal.terminalId, [HERDR_LABELS.run]: childRun } });
  return store;
}

it('N1 rereads after a pre-finish missing response arrives past the deadline', async () => {
  const h = await fixture(), store = await saveLiveJob(h);
  const reading = deferred(), response = deferred<JobOutput>(), noticed = deferred();
  const notify = h.options.notifier;
  h.options.outputCollector.collect = async () => {
    h.reads.push(Date.now() - now);
    if (h.reads.length === 1) { reading.resolve(); return response.promise; }
    return finalOutput(finish.finishedAt);
  };
  const monitor = h.monitor({ adoptedRunId: childRun, notifier: notice => { notify(notice); noticed.resolve(); } });
  cleanup(() => response.resolve(missingOutput));
  const activation = monitor.activate(h.owner);
  await Promise.race([reading.promise, activation]);
  expect(h.reads).toEqual([0]);
  await vi.advanceTimersByTimeAsync(10_000);
  h.complete(`${on}/t1` as TerminalAddress);
  await vi.advanceTimersByTimeAsync(110_000);
  await activation;
  await monitor.reconcile();
  response.resolve(missingOutput);
  await noticed.promise;
  expect(h.reads).toEqual([0, 120_000]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ exitCode: 23, complete: true })]);
});

it('N2 retries promptly on a finish after an earlier read error', async () => {
  const h = await fixture(), store = await saveLiveJob(h);
  h.options.outputCollector.collect = async () => {
    h.reads.push(Date.now() - now);
    if (h.reads.length === 1) throw new HerdrError('machine-unavailable', 'Fixture offline');
    return finalOutput(finish.finishedAt);
  };
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await monitor.reconcile();
  expect(h.reads).toEqual([0]);
  vi.setSystemTime(now + 30_000);
  h.complete(`${on}/t1` as TerminalAddress);
  await monitor.reconcile();
  expect(h.reads).toEqual([0, 30_000]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ exitCode: 23, complete: true })]);
});

it('N3 notifies for a long-running job whose terminal vanishes while watched', async () => {
  const h = await fixture(), store = await saveJob(h, now - 2 * 3_600_000, childRun, { hasNativeFinish: false, terminalExpired: false });
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(budget);
  await monitor.reconcile();
  expect((await store.read()).jobs[0]).toMatchObject({ phase: unknownExit, outputLost: true });
  await monitor.reconcile();
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, complete: false })]);
});

it('N3 keeps the notice when a recent saved loss ages during an outage', async () => {
  const h = await fixture(), store = await saveJob(h, now - 59 * 60_000, childRun);
  h.options.outputCollector.collect = async () => {
    h.reads.push(Date.now() - now);
    if (h.reads.length === 1) throw new HerdrError('machine-unavailable', 'Fixture offline');
    return missingOutput;
  };
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  expect(h.reads).toEqual([0]);
  vi.setSystemTime(now + 300_000);
  await monitor.reconcile();
  expect(h.reads).toEqual([0, 300_000]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: unknownExit, outputLost: true });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, complete: false })]);
});

it('notifies when recent finish evidence arrives during an old job recovery probe', async () => {
  const h = await fixture(), store = await saveJob(h, now - 2 * 3_600_000, childRun, { hasNativeFinish: false });
  const reading = deferred(), response = deferred<JobOutput>(), reconciled = deferred();
  cleanup(() => response.resolve(missingOutput));
  h.options.outputCollector.collect = () => { h.reads.push(Date.now() - now); reading.resolve(); return response.promise; };
  let observations = 0;
  h.options.observedJobMessages = async () => { if (++observations === 2) reconciled.resolve(); return []; };
  const monitor = h.monitor({ adoptedRunId: childRun });
  const activation = monitor.activate(h.owner);
  await Promise.race([reading.promise, activation]);
  expect(h.reads).toEqual([0]);
  const recentFinish = { ...finish, finishedAt: now - 120_000 };
  h.emit({ type: 'finished', terminal: `${on}/t1` as TerminalAddress, data: recentFinish, seq: 2 });
  const refresh = monitor.reconcile();
  await reconciled.promise;
  response.resolve(missingOutput);
  await activation;
  await refresh;
  await monitor.reconcile();
  expect((await store.read()).jobs[0]).toMatchObject({ originalFinish: recentFinish, phase: unknownExit, outputLost: true });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, complete: false })]);
});

it('N4 bounds a saved future retry to five minutes even across reload', async () => {
  const h = await fixture(), store = await saveJob(h, now - 300_000, childRun);
  const journal = await store.read();
  journal.jobs[0].outputRetryAt = now + 86_400_000;
  await store.write(journal);
  h.options.outputCollector.collect = async () => { h.reads.push(Date.now() - now); return finalOutput(now - 300_000); };
  const first = h.monitor({ adoptedRunId: childRun });
  await first.activate(h.owner);
  expect(h.reads).toEqual([]);
  await first.shutdown('reload');
  vi.setSystemTime(now + 299_999);
  const reloaded = h.monitor({ adoptedRunId: childRun });
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  expect(h.reads).toEqual([]);
  vi.setSystemTime(now + 300_000);
  await reloaded.reconcile();
  expect(h.reads).toEqual([300_000]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { exitCode: 23 } }, output: { complete: true } });
});
