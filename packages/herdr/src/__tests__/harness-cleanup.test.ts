import { afterEach, expect, test, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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
  try { await expect(h.close()).rejects.toThrow(new RegExp(`survived cleanup:.*"pid":${child.pid},"label":"stubborn job","state":"[A-Z]`)); }
  finally { clock.mockRestore(); }
});
