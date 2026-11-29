// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createBundledFixture } from './herdr-setup-bundled-writer.js';

const build = vi.hoisted(() => vi.fn<typeof import('vite').build>());
vi.mock('vite', async importOriginal => {
  const actual = await importOriginal<typeof import('vite')>();
  return { ...actual, build: build.mockImplementation(actual.build) };
});

test('independent generated writers with the same source reuse a build', async () => {
  const scratch = resolve('.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'shared-writer-'));
  try {
    const first = join(root, 'first'), second = join(root, 'second');
    await mkdir(first); await mkdir(second);
    const source = `import { sha256 } from ${JSON.stringify(resolve('packages/herdr/src/remote/runtime.ts'))}; console.log(sha256('hello'));`;
    const one = await createBundledFixture('writer', source)(first);
    const two = await createBundledFixture('writer', source)(second);
    const expected = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\n';
    expect(execFileSync(process.execPath, [one], { encoding: 'utf8' })).toBe(expected);
    expect(execFileSync(process.execPath, [two], { encoding: 'utf8' })).toBe(expected);
    expect(build).toHaveBeenCalledTimes(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
