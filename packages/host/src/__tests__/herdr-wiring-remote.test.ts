import { afterEach, expect, it, vi } from 'vitest';
import { access, chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { invokeCli } from '../../../herdr/src/client/cli-transport.js';
import { readJobJournal } from '../herdr/ports.js';
import { runRemoteObserver } from '../../../herdr/src/jobs/observer.js';
import type { HerdrHarness } from '../../../herdr/src/__tests__/isolated.js';
import { createClientFixture } from '../../../herdr/src/__tests__/testutil.js';
import { installFastCoreTransport } from './herdr-setup-fast-core.js';
import { mountedFixture, heldObserverScenario, assertNoNativeNotes, closePaneScenario } from './herdr-wiring-fixture.js';

let restoreFixtureTransport: (() => void) | undefined;
vi.mock('./herdr-fixture-inventory.testutil.js', async importOriginal => {
  const fixture = await importOriginal<typeof import('./herdr-fixture-inventory.testutil.js')>();
  return {
    ...fixture,
    async createHostHerdrHarness(mode: 'fake' | 'hc') {
      const h = await fixture.createHostHerdrHarness(mode);
      if (mode === 'fake') {
        // Keep payloads, viewers and streams as subprocesses. Bounded cleanup
        // requests use the same fake core without a per-request CLI startup.
        // During overlapping cleanup the older harness goes back to processes.
        restoreFixtureTransport?.();
        restoreFixtureTransport = installFastCoreTransport(h, { boundedBinary: join(h.root, 'recorded-hc') });
      }
      return h;
    },
  };
});

const readyProbe = vi.hoisted(() => ({ active: undefined as {
  root: string; core: string; armed: string; seen: string; observed?: string; receipt?: string;
  overlap?: (address: string) => Promise<void>;
} | undefined }));

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const probeFor = (path: unknown) => readyProbe.active && typeof path === 'string' && path.startsWith(readyProbe.active.root + '/')
    && /\/observer-exit-[a-f0-9-]+\.json\.ready(?:\.partial)?$/.test(path) ? readyProbe.active : undefined;
  const viewerIn = async (core: string) => {
    const state = JSON.parse(await fs.readFile(core, 'utf8')) as { terminals: { address: string; labels: Record<string, string>; state: string }[] };
    return state.terminals.find(row => row.labels['spider.kind'] === 'remote-observer');
  };
  const beforeWrite = async (probe: NonNullable<typeof readyProbe.active>, path: string, create: () => ReturnType<typeof fs.open>) => {
    const viewer = await viewerIn(probe.core);
    if (!viewer) throw new Error('No observer at the ready write');
    probe.receipt = path.replace(/\.partial$/, '');
    if (probe.overlap) {
      await probe.overlap(viewer.address);
      expect(await viewerIn(probe.core)).toMatchObject({ address: viewer.address, labels: viewer.labels, state: 'live' });
      return create();
    }
    const file = await create();
    try {
      const sample = path === probe.receipt ? 'empty' : 'missing';
      await fs.writeFile(probe.armed, 'armed');
      await vi.waitFor(async () => expect((await fs.readFile(probe.seen, 'utf8')).split('\n')).toContain(sample), { timeout: 5000 });
      probe.observed = sample;
      if (sample === 'empty') {
        // Let the real observer exit and the real pane actor remove it before
        // the owner finishes the same write. Do not inject a get failure.
        await vi.waitFor(async () => expect(await viewerIn(probe.core)).toBeUndefined(), { timeout: 5000 });
      }
      console.info(`[openjob-ready] observer saw ${sample}; viewer ${viewer.address}; still present=${Boolean(await viewerIn(probe.core))}`);
      return file;
    } catch (error) { await file.close(); throw error; }
  };
  return { ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const probe = args[1] === 'wx' && probeFor(args[0]);
      return probe ? beforeWrite(probe, args[0] as string, () => fs.open(...args)) : fs.open(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      const [path, data, options] = args;
      const probe = probeFor(path);
      if (!probe || typeof options !== 'object' || options?.flag !== 'wx') return fs.writeFile(...args);
      const file = await beforeWrite(probe, path as string, () => fs.open(path as string, 'wx', options.mode));
      try { await file.writeFile(data as string); } finally { await file.close(); }
    },
  };
});

async function installReadyProbe(h: HerdrHarness, overlap?: (address: string) => Promise<void>): Promise<void> {
  const probe = { root: h.root, core: join(h.directories.local, 'core.json'), armed: join(h.root, 'ready-armed'), seen: join(h.root, 'ready-seen'), overlap };
  readyProbe.active = probe;
  if (overlap) return;
  const preload = join(h.root, 'ready-probe.mjs');
  await writeFile(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
if (process.argv.includes('--remote-observer')) {
  const path = process.argv[process.argv.indexOf('--exit-file') + 1] + '.ready';
  const armed = ${JSON.stringify(probe.armed)}, seen = ${JSON.stringify(probe.seen)};
  const { lstat, readFile } = fs.promises;
  fs.promises.lstat = async (...args) => {
    const observe = args[0] === path && fs.existsSync(armed);
    try { return await lstat(...args); }
    catch (error) { if (observe && error.code === 'ENOENT') fs.appendFileSync(seen, 'missing\\n'); throw error; }
  };
  fs.promises.readFile = async (...args) => {
    const bytes = await readFile(...args);
    if (args[0] === path && !bytes.length) fs.appendFileSync(seen, 'empty\\n');
    return bytes;
  };
  syncBuiltinESMExports();
}
`);
  vi.stubEnv('NODE_OPTIONS', `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim());
}

afterEach(() => {
  restoreFixtureTransport?.();
  restoreFixtureTransport = undefined;
  readyProbe.active = undefined;
  vi.unstubAllEnvs();
});

it('a pane observer closed before startup returns zero without touching a core', async () => {
  const signal = new AbortController(); signal.abort();
  expect(await runRemoteObserver({ hcBinary: process.execPath, address: 'remote.invalid/t1' as never, nonce: 'closed', exitFile: resolve('.spider/scratch/no-observer-gate'), env: {}, signal: signal.signal, holdOpen: true })).toBe(0);
});

it('a naturally finished observer returns the attach exit code without a removal gate', async () => {
  const core = await createClientFixture(); const binary = join(core.root, 'attach');
  try {
    await writeFile(binary, '#!/bin/sh\nexit 23\n'); await chmod(binary, 0o700);
    expect(await runRemoteObserver({ hcBinary: binary, address: 'remote.invalid/t1' as never, nonce: 'finished', exitFile: join(core.root, 'removed.json'), env: core.localEnv })).toBe(23);
  } finally { await core.close(); }
}, 20000);

it('a short-job pane observer stays open after acknowledgement and exits zero when closed', async () => {
  const core = await createClientFixture(); const binary = join(core.root, 'attach'), closed = join(core.root, 'closed'), exitFile = join(core.root, 'removed.json');
  const abort = new AbortController(); let settled = false;
  try {
    await writeFile(binary, '#!/bin/sh\n[ "$1" = attach ] || exit 1\nprintf done > "$CLOSED_FILE"\nexit 23\n'); await chmod(binary, 0o700);
    const pending = runRemoteObserver({ hcBinary: binary, address: 'remote.invalid/t1' as never, nonce: 'finished', exitFile, env: { ...core.localEnv, CLOSED_FILE: closed }, holdOpen: true, signal: abort.signal }).then(code => { settled = true; return code; });
    void pending.catch(() => {});
    await vi.waitFor(async () => { await access(closed); });
    expect(settled).toBe(false);
    await writeFile(exitFile + '.ready', JSON.stringify({ version: 1, nonce: 'finished' }));
    expect(settled).toBe(false); abort.abort();
    expect(await pending).toBe(0);
  } finally { abort.abort(); await core.close(); }
}, 20000);

it.each(['before', 'after'] as const)('a job finishing %s pane acknowledgement keeps its complete observer output until closed', timing => heldObserverScenario('fake', timing), 60000);

it('keeps observer output when the fake cleanup executable stalls before contacting the core', async () => {
  await heldObserverScenario('fake', 'after', {
    async afterMount(f) {
      const script = join(f.h.root, 'recorded-hc.mjs'), held = join(f.h.root, 'held-cleanup-cli');
      const source = await readFile(script, 'utf8');
      const marker = "const argv = process.argv.slice(2);";
      expect(source).toContain(marker);
      const replacement = source.replace(marker, `${marker}
if (argv[0] === 'file' && argv[1] === 'write' && argv.at(-1).endsWith('/.spider-settled')) {
  (await import('node:fs')).writeFileSync(${JSON.stringify(held)}, 'held');
  await new Promise(() => setInterval(() => {}, 1000));
}`);
      await writeFile(script + '.next', replacement);
      await rename(script + '.next', script);
      // Prove the executable really stalls before sending the request.
      const abort = new AbortController();
      const probe = invokeCli(f.config.core.binary, ['file', 'write', '--json', '--on', 'remote.invalid', join(f.h.directories.remote, '.spider-settled')], process.env, undefined, Buffer.from('probe'), { signal: abort.signal, timeoutMs: 15000 });
      void probe.catch(() => {});
      try {
        await vi.waitFor(() => access(held), { timeout: 10000 });
        abort.abort();
        await expect(probe).rejects.toMatchObject({ code: 'cli-aborted' });
        await unlink(held);
      } finally { abort.abort(); await probe.catch(() => {}); }
    },
    async afterFinish(f, id) {
      const root = join(f.config.globalRoot, 'herdr/jobs');
      const state: { job?: Awaited<ReturnType<typeof readJobJournal>>[number] } = {};
      await vi.waitFor(async () => {
        state.job = (await readJobJournal(root, f.owner!)).find(row => row.id === id);
        expect(Boolean(state.job?.settledMarked || state.job?.cleanupFailure)).toBe(true);
      }, { timeout: 10000 });
      if (state.job?.cleanupFailure) {
        // The journal write precedes the sweep's diagnostic callback.
        await vi.waitFor(() => expect(f.errors.length).toBeGreaterThan(0), { timeout: 10000 });
      } else {
        expect(JSON.parse(await readFile(join(state.job!.remoteDirectory, '.spider-settled'), 'utf8'))).toMatchObject({ version: 1, jobId: id });
        await expect(access(join(f.h.root, 'held-cleanup-cli'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  });
}, 60000);

it.skipIf(process.env.SPIDER_HERDR_E2E !== '1').each(['before', 'after'] as const)('real isolated hc retains observer output when the job finishes %s acknowledgement; requires SPIDER_HERDR_E2E=1', timing => heldObserverScenario('hc', timing), 60000);

it('the launch checker rejects a recorded producer that omitted --no-notify', () => {
  expect(() => assertNoNativeNotes([{ argv: ['run', '--', 'node'] }])).toThrow();
  expect(() => assertNoNativeNotes([])).toThrow();
});

it.each(['observer', 'console'] as const)('closing a %s pane leaves the real payload running on fake hc', pane => closePaneScenario('fake', pane), 60000);

it.each(['observer', 'console'] as const)('publishes the %s ready file without exposing partial JSON', async pane => {
  await closePaneScenario('fake', pane, undefined, undefined, {
    beforeStart: installReadyProbe,
    async afterOpen() {
      expect(readyProbe.active?.observed).toBe('missing');
      const receipt = readyProbe.active!.receipt!;
      expect(JSON.parse(await readFile(receipt, 'utf8'))).toMatchObject({ version: 1, jobId: expect.any(String), nonce: expect.stringMatching(/^[a-f0-9]{32}$/), acknowledgedAt: expect.any(Number) });
      expect((await stat(receipt)).mode & 0o777).toBe(0o600);
      await expect(access(receipt + '.partial')).rejects.toMatchObject({ code: 'ENOENT' });
    },
  });
}, 60000);

it.each(['observer', 'console'] as const)('opens a %s while an earlier fixture removes the same terminal ID', async pane => {
  const prior = await mountedFixture('fake');
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const held = new Promise<void>(resolve => { entered = resolve; });
  let closing: Promise<void> | undefined;
  try {
    const old = await prior.h.hc.run({ argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd: prior.h.root, labels: {}, parent: null, outliveParent: true, background: true, noNotify: true });
    const cli = prior.h.cli;
    prior.h.cli = async (args, side) => {
      if (args[0] === 'kill' && args[1] === old.address && side === 'local') { entered(); await hold; }
      return cli(args, side);
    };
    closing = prior.close();
    await Promise.race([held, closing.then(() => { throw new Error('Prior cleanup did not wait at the terminal'); })]);
    await closePaneScenario('fake', pane, undefined, undefined, { beforeStart: h => installReadyProbe(h, async viewer => {
      expect(viewer).toBe(old.address);
      expect(h.localSocket).not.toBe(prior.h.localSocket);
      expect(h.localCoreId).not.toBe(prior.h.localCoreId);
      release();
      await closing;
      expect(prior.h.cleanupProof).toMatchObject({ remaining: [], defaultCoreUnchanged: true });
      console.info(`[openjob-isolation] previous fixture removed ${viewer} on a different core while the new open was pending`);
    }) });
    expect(prior.h.cleanupProof).toMatchObject({ remaining: [], defaultCoreUnchanged: true });
    expect(readyProbe.active?.receipt).toBeDefined();
  } finally { release(); await (closing ?? prior.close()); }
}, 60000);

it.each(['inventory', 'viewer-get', 'viewer-rm', 'actor-removes'] as const)('closing an observer survives %s', order => closePaneScenario('fake', 'observer', undefined, order), 60000);

it('a missing payload remains an error with the hc command and address', async () => {
  await expect(closePaneScenario('fake', 'observer', undefined, 'payload-get')).rejects.toMatchObject({
    code: 'not_found', message: expect.stringMatching(/^No such terminal \(hc get remote\.invalid\/[^)]+\)$/),
  });
}, 60000);

it.each([
  ['inventory-error', /^Injected inventory error \(hc get t\d+\)$/],
  ['viewer-error', /^Injected viewer error \(hc rm t\d+\)$/],
] as const)('reports an unrelated %s', async (order, message) => {
  let caught: unknown;
  try { await closePaneScenario('fake', 'observer', undefined, order); }
  catch (error) { caught = error; }
  if (!(caught instanceof HerdrError)) throw caught ?? new Error('Expected an hc error');
  expect(caught).toMatchObject({ code: 'fixture-error', message: expect.stringMatching(message) });
}, 60000);

it('closing a console pane reports the first error after the payload starts', async () => {
  const firstError = new Error('Console metadata read failed');
  await expect(closePaneScenario('fake', 'console', () => { throw firstError; })).rejects.toBe(firstError);
}, 30_000);

it.skipIf(process.env.SPIDER_HERDR_E2E !== '1').each(['observer', 'console'] as const)('real isolated hc: closing a %s pane leaves the payload running; requires SPIDER_HERDR_E2E=1', pane => closePaneScenario('hc', pane), 60000);
