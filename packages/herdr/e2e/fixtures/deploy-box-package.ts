// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { inspectArchive, readBounded, validateManifestEntries } from '../../../../scripts/release/deploy-manifest.mjs';
// @ts-ignore The release tool has no TypeScript declarations.
import { describePack } from '../../../../scripts/release/deploy-platforms.mjs';
import type { Platform } from '../../../roam/src/deploy-platform-types.js';
import { parseReleaseManifest } from '../../../roam/src/deploy-release.js';
import { publishStage } from '../../../roam/src/deploy-route.js';
import { withVerifiedProbe } from '../../../roam/src/preflight-launch.js';
import { stagingChannel } from '../../../roam/src/transport.js';
import { HarnessError, scratchRoot } from '../harness/environment.js';
import { verifyPreviousIntercomRoot, type IntercomBuild } from '../harness/pack.js';
import type { Suite } from '../harness/suite.js';
import { verifyFleetV14 } from './roam-deploy-ledger.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const digest = (file: string) => sha(readFileSync(file));
const limit = 256 * 1024 * 1024;

export interface BoxPackages {
  old: string; revision: string; installed: IntercomBuild; node: string;
  archiveSha256: string; nodeSha256: string;
  stage(root: string): Promise<string>;
  verify(root: string): Promise<void>;
}

// Only the transport changes. Execute every stat, tar, dd, hash and rename in
// the same OS as the target, returning the actual bytes and exit status.
function localChannel(root: string) {
  return stagingChannel(root, async ([file, ...argv], input, maxBuffer) => {
    const result = spawnSync(file, argv, { cwd: root, input, maxBuffer, timeout: 30_000, env: { LC_ALL: 'C' } });
    if (result.error) throw result.error;
    return { exit: result.status, signal: result.signal, stdout: result.stdout };
  }, async file => !lstatSync(file, { throwIfNoEntry: false }));
}

export async function boxPackages(suite: Suite): Promise<BoxPackages> {
  const hash = process.env.SPIDER_HERDR_E2E_BOX_INPUTS_SHA256;
  if (process.platform !== 'linux' || process.arch !== 'x64' || !hash) throw new HarnessError('missing-prerequisite', 'R26-box needs the test-files Linux build');
  const base = join(scratchRoot(), 'deploy-boxes'), old = join(base, 'v14'), node = join(base, 'bin/node');
  const inputs = readBounded(join(base, 'inputs.json'), 4096);
  expect(sha(inputs)).toBe(hash);
  const pins = JSON.parse(inputs.toString());
  expect(pins.archive).toMatch(/^[a-f0-9]{64}$/);
  await verifyFleetV14(old, pins.revision, pins.v14);
  const installed = verifyPreviousIntercomRoot(join(old, 'package'));
  const tgz = join(base, 'candidate/roam/deploy/packages', pins.archive, 'package.tgz');
  const archive = readBounded(tgz, limit), manifest = readBounded(`${tgz}.deploy.json`, 4 * 1024 * 1024);
  const deps = `${tgz}.linux-x64-127.deps`, pack = readBounded(deps, limit), runtime = readBounded(`${deps}.json`, 4 * 1024 * 1024);
  expect([sha(archive), sha(manifest), sha(runtime)]).toEqual([pins.archive, pins.manifest, pins.linux]);
  const candidate = inspectArchive(archive), release = parseReleaseManifest(manifest);
  expect(release).toMatchObject({ archiveSha256: pins.archive, releaseSha256: candidate.releaseSha256, schema: 15 });
  const entries: unknown = JSON.parse(manifest.toString()).entries;
  validateManifestEntries(candidate.files, entries);
  const row = JSON.parse(runtime.toString());
  const platform: Platform = describePack(archive, pack, row);
  expect(platform).toEqual(row);
  expect(platform).toMatchObject({ os: 'linux', arch: 'x64', abi: '127', nodeSha256: digest(node) });
  const cli = 'dist/roam/cli.mjs', cliHash = sha(candidate.files.get(cli)!);
  expect(cliHash).toBe(suite.packed.digests[cli]);
  expect(candidate.build).not.toContain(pins.revision);
  const tree = [...entries, ...platform.inventory];
  const depsFiles = platform.inventory.map(({ path, size, sha256 }) => ({ path: path.slice('node_modules/'.length), size, sha256 }));
  await suite.evidence('linux-inputs.json', { ...pins, build: candidate.build, cliHash, native: platform.native });
  return {
    installed, old, node, nodeSha256: platform.nodeSha256, revision: pins.revision, archiveSha256: pins.archive,
    async stage(root) {
      const channel = localChannel(root);
      await publishStage(channel, archive, pack, tree);
      const pkg = suite.ownPath(join(channel.base, pins.archive, 'package'));
      expect(digest(join(pkg, cli))).toBe(cliHash);
      // This is the same checked-copy boundary as probeLaunch. No global
      // module search or inherited Node startup hooks in either child.
      await withVerifiedProbe(pkg, join(pkg, 'node_modules'), entries, depsFiles, async copy => {
        for (const entry of [cli, 'dist/roam/supervisor.mjs']) {
          const result = await suite.invoke(node, ['--no-global-search-paths', join(copy, entry), '--help'], { HOME: root, PATH: '/usr/bin:/bin' }, root);
          expect(result.exitCode, `${entry}: ${result.stderr}`).toBe(0);
        }
      });
      return join(pkg, cli);
    },
    async verify(root) {
      const channel = localChannel(root);
      await channel.verify(join(channel.base, pins.archive), tree, platform.sha256);
    },
  };
}
