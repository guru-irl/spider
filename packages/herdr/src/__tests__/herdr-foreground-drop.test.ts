// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { executeRemote } from '../remote/execute.js';
import { sha256 } from '../remote/runtime.js';
import { deferred, monitorFixture, on, program } from './herdr-monitor-fixture.js';
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';

const beforeWrite = vi.hoisted(() => ({ run: undefined as ((journal: { writer?: { shutdown: string | null } }) => Promise<void>) | undefined }));
vi.mock('../jobs/store.js', async importOriginal => {
  const original = await importOriginal<typeof import('../jobs/store.js')>();
  return { ...original, createJobStore: (...args: Parameters<typeof original.createJobStore>) => {
    const store = original.createJobStore(...args);
    return { ...store, write: async (journal: Parameters<typeof store.write>[0]) => { await beforeWrite.run?.(journal); await store.write(journal); } };
  } };
});
afterEach(() => { beforeWrite.run = undefined; });

it('returns an unknown outcome when the monitor shuts down during a log read', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'), reading = deferred();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  const monitor = h.monitor(), stop = new AbortController();
  const executing = executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: () => { reading.resolve(); return new Promise<never>(() => {}); }, dispose() {} }),
  });
  try {
    await reading.promise;
    await monitor.shutdown('reload');
    const result = await executing;
    expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
    expect(result.stderr).toMatch(/may (?:still )?be running/i);
    expect(result.stderr).not.toContain('Release acknowledgement was lost');
    expect(h.kills).toEqual([]);
    expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0].phase.kind).toBe('running');
  } finally { stop.abort(); await executing.catch(() => {}); }
});

it('releases an already stalled log read when the monitor detects a drop', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  const reading = deferred(), drop = deferred(), noticed = deferred(), stalled = deferred<{ stdout: string; stderr: string; stdoutBytes: number; stderrBytes: number; complete: boolean; capped: boolean; receipt: null }>();
  const empty = { stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, complete: false, capped: false, receipt: null };
  let online = false, now = 1000;
  const originalCollect = h.options.outputCollector.collect;
  h.options.outputCollector.collect = async job => { await drop.promise; if (!online) throw new Error('connection dropped'); return originalCollect(job); };
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  const monitor = h.monitor({ hc, clock: () => now, notifier: notice => { h.notices.push(notice); noticed.resolve(); } }), stop = new AbortController();
  const executing = executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: () => now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: () => { reading.resolve(); return stalled.promise; }, dispose() {} }),
  });
  try {
    await reading.promise; drop.resolve();
    const result = await executing;
    expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
    expect(result.warnings?.join('\n')).toMatch(/may still be running/i);
    expect(result.warnings?.join('\n')).toContain('spider.job_done');
    expect(h.notices).toEqual([]); expect(h.kills).toEqual([]);
    online = true; now += 300_001; h.complete(result.remote.address!);
    await monitor.reconcile(); await noticed.promise;
    await monitor.reconcile(); expect(h.notices.map(n => n.details.jobId)).toEqual([result.remote.jobId]);
  } finally { drop.resolve(); stalled.resolve(empty); stop.abort(); await executing.catch(() => {}); }
});

it('keeps the unknown result when detachment cannot be saved', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc });
  const result = await executeRemote({ on, owner: h.owner, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: { ...monitor, detach: async () => { throw new Error('journal unavailable'); } }, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => ({ stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, complete: false, capped: false, receipt: null }), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
  expect(result.warnings?.join('\n')).toMatch(/may still be running/i);
  expect(result.warnings?.join('\n')).toMatch(/notice.*not guaranteed/i);
  expect(result.backgroundJob?.id).toBe(result.remote.jobId);
  expect(h.kills).toEqual([]); expect(h.terminals.size).toBe(1);
});

it('keeps waiting while foreground logs are readable but incomplete', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'), reading = deferred();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes }), monitor = h.monitor({ hc }), stop = new AbortController();
  let done = false, reads = 0;
  const executing = executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async job => ({ collect: async () => {
      if (++reads === 2) reading.resolve();
      return { stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, complete: done, capped: false,
        receipt: done ? { version: 1 as const, jobId: job.id, nonce: 'nonce', requestSha256: 'a'.repeat(64), indexSha256: 'b'.repeat(64), outcome: 'exited' as const, exitCode: 23, signal: null, finishedAt: 1000, stdoutBytes: 0, stderrBytes: 0 } : null };
    }, dispose() {} }),
  });
  try {
    expect(await Promise.race([reading.promise.then(() => 'reading'), executing.then(() => 'returned')])).toBe('reading');
    done = true; h.complete([...h.terminals.keys()][0]); await monitor.reconcile();
    expect(await executing).toMatchObject({ outcome: 'exited', exitCode: 23 });
  } finally { stop.abort(); await executing.catch(() => {}); }
});

it('keeps a known exit when the foreground reader fails', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'); h.early();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes }), monitor = h.monitor({ hc });
  const jobs = { ...monitor, start: async (...args: Parameters<typeof monitor.start>) => { const handle = await monitor.start(...args); await handle.finished; return handle; } };
  const result = await executeRemote({ on, owner: h.owner, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => { throw new Error('read failed'); }, dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'exited', exitCode: 23 });
  expect(result.stderr).toContain('Output could not be read');
  expect(h.notices).toEqual([]);
});

it('waits for timeout cancellation to settle after a foreground read fails', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes }), monitor = h.monitor({ hc }), stop = new AbortController();
  const secondRead = deferred(), stalled = deferred<{ stdout: string; stderr: string; stdoutBytes: number; stderrBytes: number; complete: boolean; capped: boolean; receipt: null }>();
  let reads = 0;
  const executing = executeRemote({ on, owner: h.owner, signal: stop.signal, timeout: 20, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: () => 1000,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: () => { if (++reads === 1) return stalled.promise; secondRead.resolve(); return Promise.reject(new Error('read failed')); }, dispose() {} }),
  });
  try {
    await secondRead.promise;
    expect(h.kills).toHaveLength(1);
    h.complete(h.kills[0]); await monitor.reconcile();
    expect(await executing).toMatchObject({ outcome: 'exited', exitCode: 23, timedOut: true });
  } finally { stalled.resolve({ stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, complete: false, capped: false, receipt: null }); stop.abort(); await executing.catch(() => {}); }
});

it('waits for the real exit after one failed foreground read', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'), failed = deferred(), stop = new AbortController();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes }), monitor = h.monitor({ hc });
  const executing = executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => { failed.resolve(); throw new Error('read failed'); }, dispose() {} }),
  });
  try {
    await failed.promise;
    h.complete([...h.terminals.keys()][0]); await monitor.reconcile();
    const result = await executing;
    expect(result).toMatchObject({ outcome: 'exited', exitCode: 23 });
    expect(result.stderr).toContain('Output could not be read');
    expect(h.notices).toEqual([]);
  } finally { stop.abort(); await executing.catch(() => {}); }
});

it.each([false, true])('reports a dropped foreground call once (log read pending: %s)', async pending => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  let online = false, now = 1000;
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  const collect = h.options.outputCollector.collect;
  h.options.outputCollector.collect = async job => {
    if (!online) throw new Error('connection dropped');
    return collect(job);
  };
  const monitor = h.monitor({ hc, clock: () => now });
  const result = await executeRemote({ on, owner: h.owner, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: () => now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => pending ? new Promise<never>(() => {}) : { stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, complete: false, capped: false, receipt: null }, dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
  const store = createJobStore(h.f.root, h.owner.sessionId);
  expect((await store.read()).jobs[0]).toMatchObject({ detached: true, callerOwned: true, notice: 'pending' });
  expect(result.warnings?.join('\n')).toMatch(/connection.*(?:drop|lost)/i);
  expect(result.warnings?.join('\n')).toMatch(/may still be running/i);
  expect(result.warnings?.join('\n')).toContain('spider.job_done');
  expect(h.terminals.size).toBe(1);

  online = true; now += 300_001;
  h.complete(result.remote.address!);
  await monitor.reconcile();
  await vi.waitFor(() => expect(h.notices).toHaveLength(1));
  expect(h.notices[0].details).toMatchObject({ jobId: result.remote.jobId, reason: 'exited', exitCode: 23 });
  await monitor.reconcile();
  expect(h.notices).toHaveLength(1);
  expect(h.terminals.size).toBe(1);
});

it('tries to stop a dropped foreground call whose time limit has passed', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  let now = 1000;
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { now += 60_000; throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc, clock: () => now });
  const result = await executeRemote({ on, owner: h.owner, timeout: 30_000, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: () => now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null, timedOut: true });
  expect(result.warnings?.join('\n')).toMatch(/time limit.*notice is not guaranteed/i);
  expect(h.kills).toEqual([result.remote.address]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0]).toMatchObject({ detached: true, callerOwned: false });
});

it.each(['confirmed', 'saved, but not confirmed'])('tries to stop a dropped foreground call that is cancelled while it is handed over: %s', async outcome => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'), stop = new AbortController();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const store = createJobStore(h.f.root, h.owner.sessionId), keptWhenKilled: unknown[] = [], kill = hc.kill;
  hc.kill = async (...args) => { keptWhenKilled.push((await store.read()).jobs[0].callerOwned); return kill(...args); };
  const monitor = h.monitor({ hc });
  const jobs = { ...monitor, detach: async (...args: Parameters<typeof monitor.detach>) => {
    const first = !stop.signal.aborted;
    stop.abort(); await monitor.detach(...args);
    if (first && outcome !== 'confirmed') throw new Error('directory sync failed');
  } };
  const result = await executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'aborted', aborted: true });
  expect(keptWhenKilled).toEqual([false]);
  expect(result.remoteAbortInfo).toMatch(/may still be running/);
  expect(h.kills).toEqual([result.remote.address]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0]).toMatchObject({ detached: true, callerOwned: false });
});

it('tries to stop a dropped foreground call whose time limit passes while it is handed over', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  let now = 1000;
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc, clock: () => now });
  const jobs = { ...monitor, detach: async (...args: Parameters<typeof monitor.detach>) => { now = 100_000; await monitor.detach(...args); } };
  const result = await executeRemote({ on, owner: h.owner, timeout: 30_000, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs, prepare: program, environmentPolicy: env => env, clock: () => now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null, timedOut: true });
  expect(h.kills).toEqual([result.remote.address]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0]).toMatchObject({ detached: true, callerOwned: false });
});

it('leaves the job list alone when a dropped call is handed over after a reload', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc }), store = createJobStore(h.f.root, h.owner.sessionId);
  let saved: Awaited<ReturnType<typeof store.read>> | undefined;
  const jobs = { ...monitor, detach: async (...args: Parameters<typeof monitor.detach>) => {
    await monitor.shutdown('reload'); saved = await store.read();
    await monitor.detach(...args);
  } };
  const result = await executeRemote({ on, owner: h.owner, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
  expect(result.warnings?.join('\n')).toMatch(/notice.*not guaranteed/i);
  expect(saved?.jobs).toHaveLength(1); expect(await store.read()).toEqual(saved);
});

it('refuses a handover that arrives during the last write of a reload', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime');
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc }), store = createJobStore(h.f.root, h.owner.sessionId);
  let saved: Awaited<ReturnType<typeof store.read>> | undefined;
  const jobs = { ...monitor, detach: async (...args: Parameters<typeof monitor.detach>) => {
    let late: Promise<void> | undefined;
    beforeWrite.run = async journal => {
      if (late || journal.writer?.shutdown !== 'reload') return;
      late = monitor.detach(...args); void late.catch(() => {});
      await new Promise(resolve => setImmediate(resolve));
    };
    await monitor.shutdown('reload'); saved = await store.read();
    expect(late).toBeDefined(); await late;
  } };
  const result = await executeRemote({ on, owner: h.owner, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  expect(result).toMatchObject({ outcome: 'unknown', exitCode: null });
  expect(result.warnings?.join('\n')).toMatch(/notice.*not guaranteed/i);
  expect(saved?.jobs[0]).toMatchObject({ detached: false }); expect(await store.read()).toEqual(saved);
});

it('writes nothing for late tool results and notices after a reload', async () => {
  const h = await monitorFixture(), bytes = Buffer.from('fixture runtime'), stop = new AbortController();
  const hc = withRuntimeLocationProbe({ ...h.hc, fileRead: async () => bytes });
  h.options.outputCollector.collect = async () => { throw new Error('connection dropped'); };
  const monitor = h.monitor({ hc }), store = createJobStore(h.f.root, h.owner.sessionId);
  const result = await executeRemote({ on, owner: h.owner, signal: stop.signal, source: { kind: 'code', language: 'javascript', code: '0' } }, {
    hc, jobs: monitor, prepare: program, environmentPolicy: env => env, clock: Date.now,
    target: async () => ({ on, cwd: null, directory: '/fixture/programs', commands: { javascript: ['node'] }, environment: {}, nodePath: 'node', runtimePath: '/fixture/runtime.mjs', runtimeSha256: sha256(bytes) }),
    logSink: async () => ({ collect: async () => new Promise<never>(() => {}), dispose() {} }),
  });
  await monitor.shutdown('reload');
  const saved = await store.read(); expect(saved.jobs).toHaveLength(1);
  await monitor.toolReturned(result.remote.jobId!); await monitor.consumeNotice(result.remote.jobId!);
  expect(await store.read()).toEqual(saved);
});
