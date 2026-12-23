// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstatSync } from 'node:fs';
import { migrate, openDb, type Db } from '@spider/db-core';
import { ensurePrivateStoreLink } from '@spider/db-core/roam/repo-map';
import { associateFolder, linkVerifiedStore, verifyStoreLink } from '@spider/db-core/roam/store-links';
import type { MoveStores } from '../../../roam/src/relocate/folder-registry.js';
import { access, cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Install only fixture-owned state; the CLI, SDK and release remain the actual packaged artifacts. */
export async function stageRoamDestination(input: { root: string; sourceAgent: string; box: string; home: string; release: string; sourceRelease?: string; checkout: string; cli: string }): Promise<{ agent: string; cli: string }> {
  const { root, sourceAgent, box, home, release, sourceRelease = release, checkout, cli } = input;
  const sdk = join(checkout, 'node_modules/@earendil-works/pi-coding-agent');
  await Promise.all(['dist/extension.js', 'scripts/intercom-switchover.mjs', 'scripts/extension-shim.mjs'].map(path => access(join(release, path))));
  await access(join(sdk, 'dist/index.js')); await access(cli);
  const cliPath = relative(release, cli);
  if (!cliPath || cliPath.startsWith('..') || isAbsolute(cliPath)) throw new Error('fixture CLI is outside the release');
  const agent = join(root, 'ba'), wrapper = join(root, 'box-cli.mjs');
  const prefix = join(home, '.local'), sdkLink = join(prefix, 'lib/node_modules/@earendil-works/pi-coding-agent');
  const installedModules = join(prefix, 'spider-releases', 'a'.repeat(64), 'node_modules');
  const stagedRelease = join(installedModules, '@guru-irl/spider');
  const settings = JSON.parse(await readFile(join(sourceAgent, 'settings.json'), 'utf8')) as { packages?: unknown; [key: string]: unknown };
  if (!Array.isArray(settings.packages)) throw new Error('fixture settings lack packages');
  let matches = 0;
  settings.packages = settings.packages.map(item => item === sourceRelease ? (matches++, stagedRelease) : item);
  if (matches !== 1) throw new Error('fixture settings must declare the release once');
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await mkdir(join(box, 'roam'), { recursive: true, mode: 0o700 });
  await mkdir(dirname(sdkLink), { recursive: true, mode: 0o700 });
  await mkdir(dirname(stagedRelease), { recursive: true, mode: 0o700 });
  const pinned = release !== sourceRelease;
  const sqlitePackages = ['better-sqlite3', 'bindings', 'file-uri-to-path', 'sqlite-vec'];
  // Pinned packs link their whole dependency tree outside the release. Copy
  // it into the install prefix, as an installed release has its own modules.
  const skip = new Set(pinned ? [join(release, 'node_modules')] : sqlitePackages.map(name => join(release, 'node_modules', name)));
  await cp(release, stagedRelease, { recursive: true, verbatimSymlinks: true, filter: file => !skip.has(file) });
  if (pinned) {
    await cp(await realpath(join(release, 'node_modules')), installedModules, { recursive: true, verbatimSymlinks: true });
  } else {
    for (const name of sqlitePackages) {
      await cp(join(checkout, 'node_modules', name), join(installedModules, name), { recursive: true, dereference: true });
    }
  }
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  await symlink(sdk, sdkLink, 'dir');
  await writeFile(join(box, 'roam/active-release.json'), JSON.stringify(stagedRelease), { mode: 0o600 });
  await writeFile(wrapper, `process.env.HOME = ${JSON.stringify(home)};\nprocess.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agent)};\nawait import(${JSON.stringify(pathToFileURL(join(stagedRelease, cliPath)).href)});\n`, { mode: 0o600 });
  return { agent, cli: wrapper };
}

export interface FixtureStores { project: string; repo: string }

export function linkedFixtureStores(catalog: Db, [worktree, repo]: MoveStores): FixtureStores {
  return { project: verifyStoreLink(catalog, worktree).file, repo: verifyStoreLink(catalog, repo).file };
}

/** Seed only links and their association; the caller owns the session and home rows. */
export function associatePrivateFixtureFolder(catalog: Db, machineId: string, cwd: string, stores: MoveStores): FixtureStores {
  const [worktreeKey, repoKey] = stores;
  for (const key of stores) ensurePrivateStoreLink(catalog, key, machineId);
  const { dev, ino } = lstatSync(cwd, { bigint: true });
  associateFolder(catalog, { path: cwd, dev: String(dev), ino: String(ino), worktreeKey, repoKey });
  return linkedFixtureStores(catalog, stores);
}

/** The hub fixture is not a Git checkout, so both native stores live in its .spider directory. */
export async function associateNativeFixtureFolder(catalog: Db, machineId: string, cwd: string, stores: MoveStores): Promise<FixtureStores> {
  const state = join(cwd, '.spider');
  const [worktreeKey, repoKey] = stores;
  await mkdir(state, { recursive: true, mode: 0o700 });
  for (const [scope, key, file] of [['worktree', worktreeKey, join(state, 'project.db')], ['repo', repoKey, join(state, 'repo.db')]] as const) {
    const db = openDb(file);
    let streamId: unknown;
    try {
      migrate(db, scope, { machineId, globalRoot: dirname(catalog.raw.name) });
      db.prepare('UPDATE roam_meta SET store_key=? WHERE id=1').run(key);
      streamId = db.prepare('SELECT stream_id FROM roam_meta WHERE id=1').pluck().get();
    } finally { db.close(); }
    if (typeof streamId !== 'string') throw new Error('fixture store did not get a stream identity');
    const { dev, ino } = lstatSync(file, { bigint: true });
    linkVerifiedStore(catalog, { key, file, storage: 'native', machineId, streamId, dev: String(dev), ino: String(ino) });
  }
  const { dev, ino } = lstatSync(cwd, { bigint: true });
  associateFolder(catalog, { path: cwd, dev: String(dev), ino: String(ino), worktreeKey, repoKey });
  return linkedFixtureStores(catalog, stores);
}
