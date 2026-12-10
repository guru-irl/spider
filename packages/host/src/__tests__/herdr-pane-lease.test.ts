// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { expect, test } from 'vitest';
import { CONSOLE_BINDING_WRITER, PANE_LEASE_WRITER } from '../herdr/pane-lease.js';
import { openPaneConsole, type PaneViewPorts } from '../herdr/pane-views.js';
import type { ConsoleId, Owner, TerminalAddress } from '../../../herdr/src/contracts.js';
test('console binding publication stays within the runtime root', async () => {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-lease-tests'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'r-'));
  try {
    const directory = join(root, '.consoles', 'a'.repeat(32)); await mkdir(directory, { recursive: true });
    const file = join(directory, 'view-lease.json'), outside = join(root, 'outside');
    const run = (target: string, input = 'binding') => spawnSync(process.execPath, ['-e', CONSOLE_BINDING_WRITER, root, target], { input, encoding: 'utf8' });
    const expectUnsafe = async (target: string, input?: string) => {
      const result = run(target, input);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('console-binding-unsafe\n');
      expect((await readdir(directory)).filter(name => name.endsWith('.new'))).toEqual([]);
    };
    expect(run(file, 'first').status).toBe(0); expect(await readFile(file, 'utf8')).toBe('first');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(run(file, 'second').status).toBe(0); expect(await readFile(file, 'utf8')).toBe('second');
    await writeFile(outside, 'untouched'); await rm(file); await symlink(outside, file);
    expect(run(file, 'third').status).toBe(0); expect(await readFile(outside, 'utf8')).toBe('untouched'); expect(await readFile(file, 'utf8')).toBe('third');
    await expectUnsafe(outside); await expectUnsafe(`${directory}/../${'a'.repeat(32)}/view-lease.json`);
    await expectUnsafe(file, 'x'.repeat(4097));
    await chmod(root, 0o775); await expectUnsafe(file); await chmod(root, 0o700);
    await rm(directory, { recursive: true }); await symlink(root, directory); await expectUnsafe(file);
    await rm(directory); await mkdir(directory);
    const consoles = join(root, '.consoles'), realConsoles = join(root, 'real-consoles');
    await rename(consoles, realConsoles); await symlink(realConsoles, consoles);
    await expectUnsafe(file);
    await rm(consoles); await rename(realConsoles, consoles);
    await mkdir(file); await expectUnsafe(file);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test.each(['lease', 'binding'] as const)('%s writer accepts a 0755 root but refuses unsafe root modes', async writer => {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-lease-tests'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'r-'));
  try {
    const directory = join(root, '.consoles', 'a'.repeat(32)); await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'view-lease.json');
    const run = () => writer === 'lease'
      ? spawnSync(process.execPath, ['-e', PANE_LEASE_WRITER, root, 'lease-1'], { input: JSON.stringify({ version: 1, leaseId: 'lease-1', expiresAt: 123 }), encoding: 'utf8' })
      : spawnSync(process.execPath, ['-e', CONSOLE_BINDING_WRITER, root, file], { input: 'binding', encoding: 'utf8' });
    await chmod(root, 0o755); expect(run().status).toBe(0);
    for (const mode of [0o775, 0o757, 0o555]) { await chmod(root, mode); expect(run().status).toBe(1); }
    await chmod(root, 0o700);
    if (writer === 'lease') {
      expect((await stat(join(root, '.view-leases'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, '.view-leases/lease-1.json'))).mode & 0o777).toBe(0o600);
    } else expect((await stat(file)).mode & 0o777).toBe(0o600);
  } finally { await chmod(root, 0o700); await rm(root, { recursive: true, force: true }); }
});
test('opens a retained pane console with a 0755 runtime root', async () => {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-lease-tests'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'r-'));
  try {
    const runtime = join(root, 'runtime'), directory = join(runtime, '.consoles', 'a'.repeat(32));
    await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(runtime, 0o755);
    const consoleId = ('console-' + 'c'.repeat(64)) as ConsoleId;
    const owner = { sessionId: 'session-one', generation: 'generation-one', terminal: { coreId: 'box-core', terminalId: 't7' } } as Owner;
    const address = 'box-core/t8' as TerminalAddress;
    const ports: PaneViewPorts = {
      leaseRoot: join(root, 'local-leases'), clock: () => 100000,
      readOwner: async () => owner, ownsRun: async () => true,
      viewerLauncher: () => { throw new Error('not a subagent view'); }, stopTarget: async () => {},
      consoleSource: async () => ({ consoleId, runId: null, launch: async file => {
        const mirror = spawnSync(process.execPath, ['-e', PANE_LEASE_WRITER, runtime, 'lease-one'], { input: await readFile(file), encoding: 'utf8' });
        if (mirror.status !== 0) throw new Error(mirror.stderr);
        const binding = spawnSync(process.execPath, ['-e', CONSOLE_BINDING_WRITER, runtime, join(directory, 'view-lease.json')], { input: 'binding', encoding: 'utf8' });
        if (binding.status !== 0) throw new Error(binding.stderr);
        return address;
      } }),
      readTarget: async () => ({ coreId: owner.terminal.coreId, terminalId: 't8', address, createdMs: 1, identityLabels: {}, alias: null, machineId: null,
        kind: 'console', sessionId: owner.sessionId, generation: owner.generation, homeEpoch: null, runId: null, consoleId, name: null, cwd: null } as Awaited<ReturnType<PaneViewPorts['readTarget']>>),
    };
    const result = await openPaneConsole({ sessionId: owner.sessionId, generation: owner.generation, machineKey: 'box-core', consoleId, leaseId: 'lease-one' }, ports);
    expect(result).toMatchObject({ kind: 'console', address, consoleId });
    expect((await stat(join(runtime, '.view-leases'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(runtime, '.view-leases/lease-one.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(runtime, '.consoles'))).mode & 0o777).toBe(0o700);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, 'view-lease.json'))).mode & 0o777).toBe(0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('a stopped console lease removes its mirror and repeated removal is safe', async () => {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-lease-tests'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'r-'));
  try {
    const run = (state: string, expiresAt: number) => spawnSync(process.execPath, ['-e', PANE_LEASE_WRITER, root, 'lease-1'], { input: JSON.stringify({ version: 1, leaseId: 'lease-1', expiresAt, state }), encoding: 'utf8' });
    expect(run('active', Date.now() + 20000).status).toBe(0);
    expect(run('stopped', 0).status).toBe(0);
    await expect(stat(join(root, '.view-leases/lease-1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(run('stopped', 0).status).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('qualified console lease mirror is private, atomic and refuses a symlink', async () => {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-lease-tests'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'r-'));
  try {
    const lease = { version: 1, leaseId: 'lease-1', expiresAt: Date.now() + 20000 };
    const run = () => spawnSync(process.execPath, ['-e', PANE_LEASE_WRITER, root, lease.leaseId], { input: JSON.stringify(lease), encoding: 'utf8' });
    expect(run().status).toBe(0); const file = join(root, '.view-leases/lease-1.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600); expect((await stat(join(root, '.view-leases'))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(lease);
    await chmod(join(root, '.view-leases'), 0o755); expect(run().status).toBe(1); await chmod(join(root, '.view-leases'), 0o700);
    await rm(file); await symlink(join(root, 'outside'), file); expect(run().status).toBe(1); await expect(stat(join(root, 'outside'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
