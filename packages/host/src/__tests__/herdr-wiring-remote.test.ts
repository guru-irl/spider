import { afterEach, expect, it, vi } from 'vitest';
import { resolve, join } from 'node:path';
import { mountedFixture, heldObserverScenario, assertNoNativeNotes, launchScenario, installFixtureRuntime, closePaneScenario } from './herdr-wiring-fixture.js';

afterEach(async () => {
  const child = await import('node:child_process');
  console.log('FIXTURE_PS_MOCK', vi.isMockFunction(child.default.execFile));
  vi.unstubAllEnvs(); vi.resetModules();
});

it('a pane observer closed before startup returns zero without touching a core', async () => {
  const { runRemoteObserver } = await import('../../../herdr/src/jobs/observer.js'); const signal = new AbortController(); signal.abort();
  expect(await runRemoteObserver({ hcBinary: process.execPath, address: 'remote.invalid/t1' as never, nonce: 'closed', exitFile: resolve('.spider/scratch/no-observer-gate'), env: {}, signal: signal.signal, holdOpen: true })).toBe(0);
});

it('a naturally finished observer returns the attach exit code without a removal gate', async () => {
  const { createClientFixture } = await import('../../../herdr/src/__tests__/testutil.js');
  const { runRemoteObserver } = await import('../../../herdr/src/jobs/observer.js'); const { writeFile, chmod } = await import('node:fs/promises');
  const core = await createClientFixture(); const binary = join(core.root, 'attach');
  try {
    await writeFile(binary, '#!/bin/sh\nexit 23\n'); await chmod(binary, 0o700);
    expect(await runRemoteObserver({ hcBinary: binary, address: 'remote.invalid/t1' as never, nonce: 'finished', exitFile: join(core.root, 'removed.json'), env: core.localEnv })).toBe(23);
  } finally { await core.close(); }
}, 20000);

it('a short-job pane observer stays open after acknowledgement and exits zero when closed', async () => {
  const { createClientFixture } = await import('../../../herdr/src/__tests__/testutil.js');
  const { runRemoteObserver } = await import('../../../herdr/src/jobs/observer.js'); const { writeFile, chmod, access } = await import('node:fs/promises');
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

it.skipIf(process.env.SPIDER_HERDR_E2E !== '1').each(['before', 'after'] as const)('real isolated hc retains observer output when the job finishes %s acknowledgement; requires SPIDER_HERDR_E2E=1', timing => heldObserverScenario('hc', timing), 60000);

it('the launch checker rejects a recorded producer that omitted --no-notify', () => {
  expect(() => assertNoNativeNotes([{ argv: ['run', '--', 'node'] }])).toThrow();
  expect(() => assertNoNativeNotes([])).toThrow();
});

it.each(['observer', 'console'] as const)('closing a %s pane leaves the real payload running on fake hc', pane => closePaneScenario('fake', pane), 60000);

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
  const { HerdrError } = await import('../../../herdr/src/client/parse.js');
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
