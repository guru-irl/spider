// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { setupHerdr, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { doctorHerdr } from '../../../herdr/src/setup/doctor.js';
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

// A fixture must not inventory unrelated host sessions.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test('setup refuses a broken Node link without changing the shell', async () => {
  const f = await focusedSetupFixture(); usePlatform('darwin');
  const shellRc = f.request.config.shellRc;
  await writeFile(shellRc, 'export ORIGINAL=kept\n');
  await chmod(f.request.config.globalRoot, 0o700);
  await symlink(join(f.h.root, 'missing-bin'), join(f.request.config.globalRoot, 'node-bin'));
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow(/node-bin/);
  expect(await readFile(shellRc, 'utf8')).toBe('export ORIGINAL=kept\n');
});

test('rollback restores managed files when the Node link is broken', async () => {
  const f = await focusedSetupFixture(); usePlatform('darwin');
  const shellRc = f.request.config.shellRc;
  await writeFile(shellRc, 'export ORIGINAL=kept\n');
  await setupHerdr(f.request, f.parts);
  await chmod(f.request.config.globalRoot, 0o700);
  await symlink(join(f.h.root, 'missing-bin'), join(f.request.config.globalRoot, 'node-bin'));
  const restored = await rollbackHerdr(f.request, await f.ports.setupParts(f.request));
  expect(restored).toContain(shellRc);
  expect(await readFile(shellRc, 'utf8')).toBe('export ORIGINAL=kept\n');
});

test('doctor continues its checks when the Node link is broken', async () => {
  const f = await focusedSetupFixture(); usePlatform('darwin');
  await setupHerdr(f.request, f.parts);
  await chmod(f.request.config.globalRoot, 0o700);
  await symlink(join(f.h.root, 'missing-bin'), join(f.request.config.globalRoot, 'node-bin'));
  const report = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
  expect(report.failures, JSON.stringify(report.failures)).toEqual([]);
});

test('doctor accepts installed mod and resume paths after switching the link', async () => {
  const f = await focusedSetupFixture(); usePlatform('darwin');
  const global = f.request.config.globalRoot, first = join(f.h.root, 'first-bin'), second = join(f.h.root, 'second-bin'), link = join(global, 'node-bin');
  await chmod(global, 0o700); await mkdir(first); await mkdir(second);
  await symlink(process.execPath, join(first, 'node'));
  await writeFile(join(second, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
  await symlink(first, link);
  const setupParts = await f.ports.setupParts(f.request);
  // Check doctor below, after the switch, rather than during fixture setup.
  await setupHerdr(f.request, { ...setupParts, verify: async () => ({ failures: [], warnings: [], probes: [] }) });
  await rm(link); await symlink(second, link);
  const parts = await f.ports.doctorParts(f.request);
  for (const item of ['mods', 'resume'] as const) {
    const result = await parts.inspect(item, f.request);
    expect(result.failures, JSON.stringify(result.failures)).toEqual([]);
  }
});
