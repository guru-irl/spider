import { afterEach, expect, test, vi } from 'vitest';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { rm } from 'node:fs/promises';
import { createHerdrHarness } from './isolated.js';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});
afterEach(() => { vi.restoreAllMocks(); });

test('close reports a fixture directory removal failure', async ({ onTestFinished }) => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const h = await createHerdrHarness('fake');
  onTestFinished(async () => { vi.mocked(rm).mockImplementation(actual.rm); await actual.rm(h.root, { recursive: true, force: true }); });
  const failure = Object.assign(new Error('fixture removal failed'), { code: 'ENOTEMPTY' });
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (path === h.root) throw failure;
    return actual.rm(path, options);
  });
  await expect(h.close()).rejects.toBe(failure);
  expect(await h.remainingOwnedResources()).toEqual([]);
});

test('a following harness starts after the prior removal failure', async () => {
  const h = await createHerdrHarness('fake');
  try { await h.start(); expect(h.owner).not.toBeNull(); }
  finally { await h.close(); }
});

test('a failed clean-up names the process that is left', async ({ onTestFinished }) => {
  const h = await createHerdrHarness('fake');
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  onTestFinished(async () => { child.kill('SIGKILL'); await exited; await h.close(); });
  await once(child.stdout, 'data');
  h.trackProcess(child.pid!, 'stubborn job');
  await h.start();
  expect((await h.remainingOwnedResources()).filter(item => item.pid).map(item => item.label)).toEqual(['stubborn job', 'local core', 'remote core']);
  let tick = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick += 10_000);
  try {
    const error = await h.close().then(() => null, error => error);
    expect(error.message).toMatch(new RegExp(`survived cleanup:.*"pid":${child.pid},"label":"stubborn job","state":"[A-Z]`));
    expect(error.message).toContain(`"pid":${child.pid},"identity":"matched","signal":"sent"`);
  } finally { clock.mockRestore(); }
});

test('a survivor reports an identity lookup failure instead of a sent signal', async ({ onTestFinished }) => {
  const h = await createHerdrHarness('fake');
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  let restore = () => {};
  onTestFinished(async () => { restore(); child.kill('SIGKILL'); await exited; await h.close(); });
  await once(child.stdout, 'data');
  h.trackProcess(child.pid!, 'stubborn job');
  const original = childProcess.execFileSync;
  let snapshots = 0;
  const spy = vi.spyOn(childProcess, 'execFileSync').mockImplementation(((file: string, args: string[], ...rest: unknown[]) => {
    if (file === 'ps' && args?.[0] === '-p' && args[1] === String(child.pid) && ++snapshots === 2) {
      throw Object.assign(new Error('forced lookup failure'), { code: 'EAGAIN' });
    }
    return Reflect.apply(original, childProcess, [file, args, ...rest]);
  }) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  let tick = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick += 10_000);
  restore = () => { clock.mockRestore(); spy.mockRestore(); syncBuiltinESMExports(); restore = () => {}; };
  const error = await h.close().then(() => null, error => error);
  expect(error.message).toContain(`"pid":${child.pid},"identity":"error","signal":"not-sent","error":"EAGAIN"`);
});
