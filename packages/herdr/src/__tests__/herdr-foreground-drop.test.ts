// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { executeRemote } from '../remote/execute.js';
import { sha256 } from '../remote/runtime.js';
import { monitorFixture, on, program } from './herdr-monitor-fixture.js';
import { withRuntimeLocationProbe } from './runtime-location-fixture.js';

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
  expect((await store.read()).jobs[0]).toMatchObject({ detached: true, notice: 'pending' });
  expect(result.stderr).toMatch(/connection.*(?:drop|lost)/i);
  expect(result.stderr).toMatch(/may still be running/i);
  expect(result.stderr).toContain('spider.job_done');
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
