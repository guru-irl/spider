// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';

const build = vi.hoisted(() => vi.fn<typeof import('vite').build>());
vi.mock('vite', async importOriginal => {
  const actual = await importOriginal<typeof import('vite')>();
  return { ...actual, build: build.mockImplementation(actual.build) };
});

test('usage process fixtures share one SSR build but own separate copies', async () => {
  const h = await import(/* @vite-ignore */ new URL('./fixtures/dashboard-process.mjs', import.meta.url).href);
  const first = await h.processFixtures(), second = await h.processFixtures();
  try {
    expect(first.built).not.toBe(second.built);
    expect(await readFile(first.built)).toEqual(await readFile(second.built));
    expect(build).toHaveBeenCalledTimes(1);
  } finally { await first.dispose(); await second.dispose(); }
});
