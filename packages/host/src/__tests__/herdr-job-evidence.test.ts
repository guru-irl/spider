// SPDX-License-Identifier: MIT
import { expect, it, onTestFinished, vi } from 'vitest';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { openDbAt } from '@spider/db-core';
import { seedFeedLedger } from './herdr-wiring-fixture.js';
import { createHerdrHarness } from '../../../herdr/src/__tests__/testutil.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { runtimeInstallPath } from '../../../herdr/src/setup/installer.js';
import { createJobMonitor } from '../../../herdr/src/jobs/monitor.js';
import { createJobStore } from '../../../herdr/src/jobs/store.js';
import { sha256 } from '../../../herdr/src/remote/runtime.js';
import { createRemoteExecutor } from '../../../herdr/src/remote/execute.js';
import { publishSessionFeed } from '../../../herdr/src/feed/publisher.js';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import { prepareRemoteProgram } from '../../../context/src/remote-plan.js';
import { runExec } from '../../../context/src/actions/exec.js';
import { createHostHerdrPorts } from '../herdr/ports.js';
import { createHerdrDataSource } from '../herdr/data-source.js';
import { installFastCoreTransport } from './herdr-setup-fast-core.js';
import type { RuntimeTarget, RemoteResult } from '../../../herdr/src/contracts.js';

const binary = process.env.SPIDER_HERDR_HC_BINARY || join(homedir(), '.local/bin/hc');
const real = process.env.SPIDER_HERDR_E2E === '1' && await access(binary).then(() => true, () => false);
if (!real) console.info('SKIP real exit-evidence proof: requires hc and SPIDER_HERDR_E2E=1; isolated cores only, no app');
async function prove(mode: 'fake' | 'hc', kind: 'conflict' | 'delayed-receipt' | 'slow-observable' = 'conflict', callLatencyMs = 0) {
  const delayedReceipt = kind === 'delayed-receipt', slowObservable = kind === 'slow-observable';
  let restoreDeadline = () => {};
  // A complete receipt must not settle a tool before the monitor compares it to native exit evidence.
  const h = await createHerdrHarness(mode);
  const restoreTransport = mode === 'fake' && !callLatencyMs ? installFastCoreTransport(h) : undefined;
  let output: ReturnType<typeof createHostHerdrPorts> | undefined, jobs: ReturnType<typeof createJobMonitor> | undefined;
  let source: ReturnType<typeof createHerdrDataSource> | undefined;
  let release!: () => void, seen!: () => void, collected!: () => void;
  const evidenceGate = new Promise<void>(r => { release = r; }), evidenceSeen = new Promise<void>(r => { seen = r; }), toolCollected = new Promise<void>(r => { collected = r; });
  let collecting!: () => void;
  const collectionStarted = new Promise<void>(resolve => { collecting = resolve; });
  // Vitest can time out while release is still pending. Cancel that launch and
  // wait for the fixture's finally block before another case installs its spy.
  const launch = new AbortController();
  let cleaned!: () => void;
  const cleanup = new Promise<void>(resolve => { cleaned = resolve; });
  if (slowObservable) onTestFinished(async () => { launch.abort(); await cleanup; });
  let executing: ReturnType<typeof runExec> | undefined;
  let receiptVisible = !delayedReceipt, intervalExpired = false, collectionIntervals = 0;
  const receiptReads: { durationMs: number; nativeFinished: boolean }[] = [];
  const exitFile = join(h.directories.remote, 'allow-exit');
  try {
    if (callLatencyMs) {
      const preload = join(h.root, 'latency.mjs');
      await writeFile(preload, `import { setTimeout as delay } from 'node:timers/promises';\nif (process.argv[1]?.endsWith('/fake-hc.mjs')) await delay(${callLatencyMs});`);
      h.localEnv.NODE_OPTIONS = h.remoteEnv.NODE_OPTIONS = `--import=${preload}`;
    }
    await h.start(); vi.stubEnv('SPIDER_GLOBAL_ROOT', h.directories.global); vi.stubEnv('HC_TERMINAL_ID', '');
    const file = join(h.directories.global, 'herdr/config.json'); await mkdir(join(file, '..'), { recursive: true });
    const config = parseHerdrConfig({ enabled: true, app: { binary: h.appBinary, home: h.directories.app }, core: { binary: h.hcBinary, config: join(h.localEnv.XDG_CONFIG_HOME!, 'herdr-core/config.toml') },
      agentDirectory: h.directories.agent, globalRoot: h.directories.global, shellRc: join(h.root, 'shellrc'), spaces: [], machines: [{ name: 'remote.invalid', nodePath: process.execPath, runtime: { directory: join(h.directories.remote, 'runtime'), cwd: null, commands: {} } }] });
    await writeFile(file, JSON.stringify(config));
    const runtime = await readFile(resolve('dist/herdr/remote-runtime.mjs')), runtimePath = runtimeInstallPath(config.machines[0].runtime.directory, runtime);
    await mkdir(config.machines[0].runtime.directory, { recursive: true, mode: 0o700 });
    await writeFile(runtimePath, runtime);
    expect((await h.hc.fileRead('remote.invalid' as never, runtimePath)).equals(runtime)).toBe(true);
    const collectionHc = { ...h.hc, fileRead: async (on: Parameters<typeof h.hc.fileRead>[0], path: string) => {
      if (!receiptVisible && path.endsWith('/receipt.json')) throw Object.assign(new Error('Receipt publication is delayed'), { code: 'ENOENT' });
      return h.hc.fileRead(on, path);
    } };
    output = createHostHerdrPorts({ hc: collectionHc, config, runtimeBytes: runtime, runtimePath: () => runtimePath });
    const journalRoot = join(h.directories.global, 'herdr/jobs');
    jobs = createJobMonitor({ hc: h.hc, journalRoot, clock: Date.now, notifier() {}, observedJobMessages: async () => [], outputCollector: {
      prepare: async (program, job) => {
        const launch = await output!.outputCollector.prepare(program, job);
        if (delayedReceipt || slowObservable) return launch;
        // The installed runtime records the payload's real 23; its terminal wrapper exits 0.
        return { ...launch, program: { ...launch.program, argv: [process.execPath, '-e', 'const child=require("node:child_process").spawn(process.execPath,process.argv.slice(1),{stdio:"inherit"}); child.on("exit",()=>{process.exitCode=0});', runtimePath, join(job.remoteDirectory, 'request.json')] } };
      },
      collect: async job => {
        if (slowObservable) { collecting(); await evidenceGate; }
        const readStartedAt = Date.now(), nativeFinished = 'originalFinish' in job && job.originalFinish !== null;
        const logs = await output!.outputCollector.collect(job);
        if (slowObservable && logs.complete) receiptReads.push({ durationMs: Date.now() - readStartedAt, nativeFinished });
        if (slowObservable) collected();
        if (logs.complete && kind === 'conflict') { seen(); await evidenceGate; }
        return logs;
      },
    } });
    const target: RuntimeTarget = { on: 'remote.invalid' as never, ...config.machines[0].runtime, environment: {}, nodePath: process.execPath, runtimePath, runtimeSha256: sha256(runtime) };
    const remote = createRemoteExecutor({ hc: h.hc, jobs, prepare: prepareRemoteProgram, target: async () => target, environmentPolicy: env => env, clock: Date.now,
      logSink: async job => { const reader = output!.logReader(job.id); return { ...reader, collect: async () => { const logs = await reader.collect(); if (logs.complete && kind === 'conflict') { await evidenceSeen; collected(); } return logs; } }; } });
    if (slowObservable) {
      const timeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms !== 60000) return timeout(callback, ms, ...args);
        collectionIntervals++;
        return timeout(() => { intervalExpired = true; callback(...args); }, 500);
      }) as typeof setTimeout);
      restoreDeadline = () => { spy.mockRestore(); };
    }
    executing = runExec({ language: 'shell', code: (slowObservable ? `while [ ! -f '${exitFile}' ]; do sleep 0.1; done; ` : 'sleep 0.2; ') + 'printf "conflict-output\\n"; exit 23', on: target.on }, { cwd: h.root, remote, owner: h.owner!, signal: slowObservable ? launch.signal : undefined });
    const store = createJobStore(journalRoot, h.owner!.sessionId);
    if (slowObservable) {
      // CLI startup can outlast the old setup poll. The monitor persists running
      // before entering the collector, which is held until we observe the renewal.
      const premature = executing.then(({ details }) => {
        const result = details as RemoteResult;
        throw new Error(`Execution settled before the live command was allowed to exit: ${result.outcome}, exit ${result.exitCode}`);
      });
      await Promise.race([collectionStarted, premature]);
      expect((await store.read()).jobs[0]?.phase.kind).toBe('running');
      await Promise.race([expect.poll(() => collectionIntervals, { timeout: 5000 }).toBeGreaterThanOrEqual(2), premature]);
      expect(intervalExpired).toBe(true);
      const job = (await store.read()).jobs[0];
      if (job.phase.kind !== 'running') throw new Error('Healthy command stopped being observable');
      expect(await h.hc.get(job.phase.address)).toMatchObject({ state: 'live' });
      restoreDeadline(); release();
      await Promise.race([toolCollected, premature]);
      await Promise.race([expect.poll(async () => (await store.read()).jobs[0]?.output?.complete, { timeout: 10000 }).toBe(false), premature]);
      await writeFile(exitFile, 'exit');
      const action = await executing;
      expect(action.details).toMatchObject({ outcome: 'exited', exitCode: 23, stdout: 'conflict-output\n' });
      await writeFile(resolve(`.spider/scratch/fx5-slow-${mode}-${callLatencyMs}-evidence.json`), JSON.stringify({ localSocket: h.localSocket, remoteSocket: h.remoteSocket, callLatencyMs, collectionIntervals, receiptReads, action, journal: await store.read() }, null, 2));
      return;
    }
    if (delayedReceipt) {
      await expect.poll(async () => (await store.read()).jobs[0]?.originalFinish?.exitCode, { timeout: 5000 }).toBe(23);
      const job = (await store.read()).jobs[0];
      await expect(access(join(job.localDirectory, 'receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      const premature = await Promise.race([executing, delay(1500).then(() => null)]);
      expect(premature).toBeNull();
      receiptVisible = true;
      const action = await executing, result = action.details as RemoteResult;
      expect(result).toMatchObject({ outcome: 'exited', exitCode: 23, stdout: 'conflict-output\n' });
      expect(JSON.parse(await readFile(join(job.localDirectory, 'receipt.json'), 'utf8'))).toMatchObject({ outcome: 'exited', exitCode: 23 });
      await writeFile(resolve(`.spider/scratch/fx5-delayed-${mode}-evidence.json`), JSON.stringify({ localSocket: h.localSocket, remoteSocket: h.remoteSocket, result, journal: await store.read() }, null, 2));
      return;
    }
    await Promise.race([toolCollected, executing.then(() => { throw new Error('Execution settled before evidence collection'); })]);
    const early = await Promise.race([executing, delay(200).then(() => null)]);
    expect(early).toBeNull();
    release(); const action = await executing, result = action.details as RemoteResult;
    expect(action.text).not.toContain('no exit receipt was ever written');
    expect(action.text).toMatch(/exit uncertain.*native.*0.*receipt.*23/i);
    expect(action.isError).toBe(false);
    expect(result).toMatchObject({ exitCode: null, outcome: 'unknown', evidenceConflict: true, stdout: 'conflict-output\n', exitEvidence: { native: { exitCode: 0, signal: null }, receipt: { exitCode: 23, signal: null } } });
    expect(result.stderr).toMatch(/uncertain.*native.*0.*receipt.*23/i);
    const journal = await store.read();
    expect(journal.jobs[0]).toMatchObject({ evidenceConflict: true, phase: { kind: 'finished', result: { reason: 'unknown', exitCode: null } }, exitEvidence: { native: { exitCode: 0 }, receipt: { exitCode: 23 } } });
    const dbPath = join(h.root, 'runs.db'), globalPath = join(h.root, 'global.db');
    seedFeedLedger(dbPath, h.owner!.sessionId); openDbAt(globalPath, 'global').close();
    source = createHerdrDataSource({ resolveRunDb: () => ({ db: openDbAt(dbPath, 'worktree'), dbPath }), openApprovalDbs: () => ({ global: openDbAt(globalPath, 'global'), repo: null }), runEvents: { on: () => () => {} },
      scheduler: { listTriggers: () => [], subscribe: () => () => {} }, readConfig: () => config,
      readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }), clock: Date.now });
    const feed = await source.snapshot(h.owner!); await publishSessionFeed(join(h.directories.global, 'herdr'), feed);
    const wire = await readFile(join(h.directories.global, 'herdr/sessions', h.owner!.sessionId, 'session.json'), 'utf8'), decoded = parseFeed(wire)!;
    expect(decoded).not.toBeNull();
    const notice = decoded.notifications.find(n => n.kind === 'job-result');
    expect(notice).toBeUndefined();
    expect(journal.jobs[0].exitEvidence).toMatchObject({ native: { exitCode: 0 }, receipt: { exitCode: 23 } });
    await writeFile(resolve(`.spider/scratch/fx5-exit-${mode}-evidence.json`), JSON.stringify({ localSocket: h.localSocket, remoteSocket: h.remoteSocket, result, journal, feed: decoded }, null, 2));
  } finally {
    try {
      restoreDeadline(); receiptVisible = true; release(); await writeFile(exitFile, 'exit'); await jobs?.reconcile(); await executing?.catch(() => {}); source?.dispose(); await jobs?.shutdown('reload'); output?.dispose(); vi.unstubAllEnvs(); await h.close();
      expect(await h.remainingOwnedResources()).toEqual([]);
    } finally { cleaned(); restoreTransport?.(); }
  }
}
it('a plain local command keeps its pre-fix result text byte-identical', async () => {
  const result = await runExec({ language: 'javascript', code: 'console.log("local exact"); console.error("diagnostic")' }, { cwd: process.cwd() });
  expect(Buffer.from(result.text)).toEqual(Buffer.from('local exact\n\n[stderr]\ndiagnostic\n'));
});
it('fake: a healthy observable command outlives the collection bound and returns its actual exit', () => prove('fake', 'slow-observable'), 45000);
it.each([60, 150])('fake: a healthy command returns exit 23 with %i ms extra per CLI call', latency => prove('fake', 'slow-observable', latency), 45000);
it.skipIf(!real)('real hc: a healthy observable command outlives the collection bound and returns its actual exit', () => prove('hc', 'slow-observable'), 60000);
it('fake: a native exit waits for delayed receipt collection before reporting exit 23', () => prove('fake', 'delayed-receipt'), 45000);
it.skipIf(!real)('real hc: a native exit waits for delayed receipt collection before reporting exit 23', () => prove('hc', 'delayed-receipt'), 60000);
it('fake: the tool and published feed disclose native/receipt conflicts instead of trusting an early receipt', () => prove('fake'), 45000);
it.skipIf(!real)('real hc: the tool and published feed disclose native/receipt conflicts instead of trusting an early receipt', () => prove('hc'), 60000);
