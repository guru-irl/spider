// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DeployFixture } from './roam-deploy.js';
import { checkoutRoot, HarnessError, scratchRoot } from '../harness/environment.js';
import type { Suite } from '../harness/suite.js';

const fleetFiles = [
  'package.tgz', 'package/package.json', 'package/dist/extension.js',
  'package/dist/roam/cli.mjs', 'package/scripts/package-extension.ts',
  'stores.mjs', 'v14-sync.mjs',
] as const;
const hex = /^[a-f0-9]{64}$/;
const fullRevision = /^[a-f0-9]{40}$/;
const missing = () => new HarnessError('missing-prerequisite', 'the pinned v14 fleet artifact is missing or invalid');

async function physicalFile(root: string, name: string): Promise<string> {
  const path = join(root, name);
  const suffix = relative(root, path);
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw missing();
  let current = root;
  for (const component of suffix.split(sep)) {
    current = join(current, component);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw missing();
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1) throw missing();
  return path;
}

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Checks the extracted artifact after the CI transport has verified its archive hash. */
export async function verifyFleetV14(directory: string, revision: string, manifestSha256: string): Promise<void> {
  try {
    if (!fullRevision.test(revision) || !hex.test(manifestSha256) || !isAbsolute(directory) || resolve(directory) !== directory || await realpath(directory) !== directory) throw missing();
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink() || (process.getuid && root.uid !== process.getuid())) throw missing();
    const manifestFile = await physicalFile(directory, 'manifest.json');
    const bytes = await readFile(manifestFile);
    if (bytes.length > 16_384 || createHash('sha256').update(bytes).digest('hex') !== manifestSha256) throw missing();
    const manifest = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || Object.keys(manifest).sort().join(',') !== 'files,node,revision,version' ||
        manifest.version !== 1 || manifest.revision !== revision || manifest.node !== process.version || !manifest.files ||
        typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw missing();
    const hashes = manifest.files as Record<string, unknown>;
    if (Object.keys(hashes).sort().join('\n') !== [...fleetFiles].sort().join('\n')) throw missing();
    for (const file of fleetFiles) {
      const expected = hashes[file];
      if (typeof expected !== 'string' || !hex.test(expected) || await digest(await physicalFile(directory, file)) !== expected) throw missing();
    }
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw missing();
  }
}

export async function assertFixtureRefusal(start: () => Promise<{ close(): Promise<void> }>): Promise<HarnessError> {
  let fixture: { close(): Promise<void> };
  try { fixture = await start(); }
  catch (error) {
    if (error instanceof HarnessError && (error.code === 'missing-prerequisite' || error.code === 'missing-adapter')) return error;
    throw error;
  }
  await fixture.close();
  throw new Error('unjoined trial fixture unexpectedly started');
}

/** A24 currently selects a different legacy package and cannot accept this fleet pin. */
export async function ledgerFixture(_suite: Suite): Promise<DeployFixture> {
  let revision: unknown;
  try {
    const config = JSON.parse(await readFile(join(checkoutRoot(), 'packages/herdr/e2e/controls/ci-stories.json'), 'utf8'));
    revision = config?.fleetV14?.revision;
  } catch { throw missing(); }
  const manifestSha256 = process.env.SPIDER_HERDR_E2E_FLEET_V14_MANIFEST_SHA256;
  if (typeof revision !== 'string' || !manifestSha256) throw missing();
  await verifyFleetV14(join(scratchRoot(), 'fleet-v14'), revision, manifestSha256);
  throw new HarnessError('missing-adapter', 'the deploy fixture does not yet accept the pinned v14 package and writers');
}
