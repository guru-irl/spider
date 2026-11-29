// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Owner } from '@spider/herdr';
import { observeFeedWriter } from '../../../herdr/src/feed/writer.js';
import { createJobStore, type JournalJob } from '../../../herdr/src/jobs/store.js';
import { mountedFixture } from './herdr-wiring-fixture.js';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

const address = 'remote.invalid/t-gone';
const remoteGet = { argvPrefix: ['get', address], once: true };

async function seedJob(globalRoot: string, owner: Owner, validReceipt: boolean) {
  const store = createJobStore(join(globalRoot, 'herdr/jobs'), owner.sessionId), journal = await store.read();
  const localDirectory = join(store.directory, 'logs', 'saved-job'); await mkdir(localDirectory, { recursive: true });
  await writeFile(join(localDirectory, 'stdout.log'), 'retained output\n');
  await writeFile(join(localDirectory, 'stderr.log'), '');
  await writeFile(join(localDirectory, 'receipt.json'), JSON.stringify({ ...(validReceipt ? { version: 1 } : {}), exitCode: 0 }));
  const job = { version: 1, id: 'saved-job', owner: { ...owner, terminal: { ...owner.terminal, terminalId: 't-original', address: 't-original', socket: '/fixture/original.sock', sessionNamespace: 'former' } }, machine: 'remote.invalid', kind: 'exec', phase: { kind: 'finished', address, result: { exitCode: 0, reason: 'exited', signal: null, finishedAt: 1000 } }, viewer: null, localDirectory, remoteDirectory: '/fixture/old-job', detached: true, callerOwned: true, noticeMode: 'async', notice: 'observed', nonce: 'nonce', releaseDeadlineAt: 0, originalFinish: null, output: { complete: true, summary: 'retained output' }, noticeDelivered: true, settledMarked: true, terminalReleased: true, terminalExpired: true, uncertain: false, evidenceConflict: false, updatedAt: Date.now() } as JournalJob;
  journal.jobs.push(job); await store.write(journal);
  return { job, store };
}

async function pauseLookup(f: Awaited<ReturnType<typeof mountedFixture>>) {
  const path = join(f.h.directories.local, 'j.sock');
  let connection: Socket | undefined, entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const server = createServer(socket => { socket.on('error', () => {}); connection = socket; entered(); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  await f.h.scenario({ steps: [{ ...remoteGet, waitSocket: path }] });
  return {
    reached,
    release() { connection?.end(); },
    async close() { connection?.destroy(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
  };
}

it.each([
  'original fixture', 'valid receipt', 'preloaded journal', 'journal replaced after ownership read',
  'remote route lost after ownership check', 'observer marker missing',
] as const)('probes saved job open: %s', async mode => {
  const started = performance.now();
  let seeded: Awaited<ReturnType<typeof seedJob>> | undefined;
  const f = await mountedFixture('fake', 'tui', true, false, true, true, true, false, false, true, undefined,
    mode === 'preloaded journal' ? { beforeStart: async h => { seeded = await seedJob(h.directories.global, h.owner!, true); } } : {});
  const mounted = performance.now();
  let startedOpen = 0, endedOpen = 0;
  try {
    const { job, store } = seeded ?? await seedJob(f.config.globalRoot, f.owner!, mode === 'valid receipt');
    const old = await store.read();
    if (mode === 'remote route lost after ownership check') {
      await f.h.scenario({ steps: [remoteGet, { ...remoteGet, stderr: { error: { kind: 'server_stopped', message: 'Fixture route unavailable' } }, exitCode: 3 }] });
    }
    if (mode === 'observer marker missing') {
      await f.h.scenario({ steps: [{ argvPrefix: ['read'], argvIncludes: ['100'], reply: { text: '' } }] });
    }
    const gate = mode === 'journal replaced after ownership read' ? await pauseLookup(f) : undefined;
    startedOpen = performance.now();
    let opened: Awaited<ReturnType<NonNullable<typeof f.ipc>['openJob']>>;
    try {
      const opening = f.ipc!.openJob(job.id);
      if (gate) {
        await Promise.race([gate.reached, opening.then(() => { throw new Error('Opened without the lookup gate'); })]);
        await store.write({ ...old, revision: old.revision + 1, jobs: [] });
        gate.release();
      }
      opened = await opening;
    } finally { gate?.release(); await gate?.close(); }
    endedOpen = performance.now();
    const latest = await store.read();
    console.log('SAVED_JOB_PROBE', JSON.stringify({ mode, openMs: Math.round(endedOpen - startedOpen), reply: opened,
      oldIds: old.jobs.map(row => row.id), newIds: latest.jobs.map(row => row.id), writer: latest.writer,
      feedWriter: await observeFeedWriter(join(f.config.globalRoot, 'herdr'), job.owner.sessionId),
      errors: f.errors.map(error => error instanceof Error ? { ...error, message: error.message } : error),
      remoteGets: (await f.calls()).filter(call => call.argv[0] === 'get' && call.argv[1] === address).length,
    }));
    if (mode === 'journal replaced after ownership read' || mode === 'remote route lost after ownership check') {
      expect(opened).toMatchObject({ ok: false, code: 'unavailable', message: 'Session action failed.' });
    } else if (mode === 'observer marker missing') {
      expect(opened).toMatchObject({ ok: false, code: 'unavailable', message: 'observer-timeout' });
    } else {
      expect(opened).toMatchObject({ ok: true, op: 'openJob' });
      if (!opened.ok || opened.op !== 'openJob') throw new Error('Saved view did not open');
      expect((await f.h.hc.get(opened.viewer)).labels).toMatchObject({ 'spider.session': f.owner!.sessionId, 'spider.job': 'saved-job' });
    }
  } finally {
    const beforeClose = performance.now();
    await f.close();
    console.log('SAVED_JOB_TIMING', JSON.stringify({ mode, mountMs: Math.round(mounted - started),
      openMs: Math.round(endedOpen - startedOpen), closeMs: Math.round(performance.now() - beforeClose) }));
  }
}, 45000);
