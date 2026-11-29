// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, it, expect, afterAll } from 'vitest';
import { cpSync, rmSync, mkdirSync, existsSync, readFileSync, readdirSync, readlinkSync, lstatSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createFixtureRoot, checkoutRoot } from '../environment.js';
import { stagePackedBuild, verifyPackedRoot, PACKED_ENTRIES, PACKED_ROOT_ENV } from '../pack.js';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe('packed build staging', () => {
  const staged = stagePackedBuild({});

  it('stages the npm-packed package under scratch with every entry and digest', () => {
    expect(staged.root.startsWith(join(checkoutRoot(), '.spider/scratch/e2/_pack/'))).toBe(true);
    for (const entry of PACKED_ENTRIES) { expect(existsSync(join(staged.root, entry))).toBe(true); expect(staged.digests[entry]).toMatch(/^[0-9a-f]{64}$/); }
    expect(staged.roamCli).toBe(join(staged.root, 'dist/roam/cli.mjs'));
    expect(staged.roamSupervisor).toBe(join(staged.root, 'dist/roam/supervisor.mjs'));
    expect(existsSync(join(staged.root, 'node_modules', '@spider'))).toBe(false);
    expect(existsSync(join(staged.root, 'packages/herdr/src'))).toBe(false);
    // Dependencies resolve through the private clone, never through workspace links.
    const link = join(staged.root, 'node_modules', '@earendil-works', 'pi-ai');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).not.toMatch(/\/packages\//);
  });

  it('runs cold packed CLI help without changing the owned home, agent, or global roots', async () => {
    const root = await createFixtureRoot(); roots.push(root);
    const directories = ['home', 'agent', 'global', 'config', 'data', 'state', 'cache', 'tmp'];
    for (const name of directories) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'sentinel'), `unchanged ${name}`);
    }
    const snapshot = () => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
      const file = join(root, name), stat = lstatSync(file);
      return { name, mode: stat.mode, bytes: stat.isFile() ? readFileSync(file, 'utf8') : null };
    });
    const before = snapshot();
    const env = { PATH: process.env.PATH, HOME: join(root, 'home'), PI_CODING_AGENT_DIR: join(root, 'agent'),
      SPIDER_GLOBAL_ROOT: join(root, 'global'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
      XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'), TMPDIR: join(root, 'tmp') };
    const result = spawnSync(process.execPath, [staged.roamCli, '--help'], { cwd: root, env, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^Usage: spider /);
    expect(snapshot()).toEqual(before);
  });

  it('reuses the same staged root for the same build', () => {
    expect(stagePackedBuild({}).root).toBe(staged.root);
  });

  it('reuses an exported runner root after verification', () => {
    expect(stagePackedBuild({ [PACKED_ROOT_ENV]: staged.root }).root).toBe(staged.root);
  });

  it('fails closed on an exported root outside scratch, a missing root, or a copy that lacks an entry', async () => {
    expect(() => stagePackedBuild({ [PACKED_ROOT_ENV]: checkoutRoot() })).toThrow(/packed-root-outside-scratch/);
    expect(() => stagePackedBuild({ [PACKED_ROOT_ENV]: join(checkoutRoot(), '.spider/scratch/e2/none') })).toThrow(/packed-root-missing/);
    const root = await createFixtureRoot(); roots.push(root);
    for (const entry of ['dist/herdr/remote-runtime.mjs', 'packages/herdr/assets/mods/spider/main.js']) {
      const copy = join(root, entry.replaceAll('/', '_'));
      cpSync(staged.root, copy, { recursive: true, verbatimSymlinks: true, filter: src => !src.includes('/node_modules') });
      rmSync(join(copy, entry));
      expect(() => verifyPackedRoot(copy)).toThrow(new RegExp(`packed-entry-missing: packed build lacks ${entry}`));
    }
    const sourceLinked = join(root, 'linked');
    cpSync(staged.root, sourceLinked, { recursive: true, verbatimSymlinks: true, filter: src => !src.includes('/node_modules') });
    mkdirSync(join(sourceLinked, 'node_modules'));
    symlinkSync(join(checkoutRoot(), 'packages'), join(sourceLinked, 'node_modules', '@spider'));
    expect(() => verifyPackedRoot(sourceLinked)).toThrow(/packed-source-link/);
  });
});
