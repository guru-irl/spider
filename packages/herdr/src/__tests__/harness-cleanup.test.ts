import { afterEach, expect, test, vi } from 'vitest';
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
