// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assertFixtureRefusal, ledgerFixture, verifyFleetV14 } from '../fixtures/roam-deploy-ledger.js';
import { HarnessError, scratchRoot } from '../harness/environment.js';
import type { Suite } from '../harness/suite.js';

const revision = '1234567890abcdef1234567890abcdef12345678';
const files = [
  'package.tgz', 'package/package.json', 'package/dist/extension.js',
  'package/dist/roam/cli.mjs', 'package/scripts/package-extension.ts',
  'stores.mjs', 'v14-sync.mjs',
] as const;
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

async function directory(): Promise<string> {
  const parent = join(scratchRoot(), 'e2-tests');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, 'fleet-contract-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function seed(root: string) {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true, mode: 0o700 });
    const bytes = `fixture ${file}\n`;
    await writeFile(join(root, file), bytes, { flag: 'wx', mode: 0o600 });
    hashes[file] = sha(bytes);
  }
  const manifest = JSON.stringify({ version: 1, revision, node: process.version, files: hashes });
  await writeFile(join(root, 'manifest.json'), manifest, { flag: 'wx', mode: 0o600 });
  return sha(manifest);
}

it('holds the fixture when required fleet inputs are missing', async () => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv('SPIDER_HERDR_E2E_FLEET_V14_MANIFEST_SHA256', '');
  const refusal = await assertFixtureRefusal(() => ledgerFixture({} as Suite));
  expect(refusal).toBeInstanceOf(HarnessError);
  expect(refusal.code).toBe('missing-prerequisite');
});

it('recognizes the unjoined adapter as a refusal', async () => {
  const refusal = new HarnessError('missing-adapter', 'fixture unavailable');
  await expect(assertFixtureRefusal(async () => { throw refusal; })).resolves.toBe(refusal);
});

it('closes a fixture that unexpectedly starts instead of reporting a hold', async () => {
  let closed = false;
  const start = async () => ({ close: async () => { closed = true; } });
  await expect(assertFixtureRefusal(start)).rejects.toThrow('unexpectedly started');
  expect(closed).toBe(true);
});

it('does not classify unrelated errors as a fixture refusal', async () => {
  const failure = new Error('unrelated failure');
  await expect(assertFixtureRefusal(async () => { throw failure; })).rejects.toBe(failure);
});

it('missing fleet archive fails rather than skips', async () => {
  const root = await directory();
  await expect(verifyFleetV14(root, revision, '0'.repeat(64))).rejects.toThrow();
});

it('accepts a complete pinned fleet and refuses altered or missing bytes', async () => {
  const root = await directory();
  const pin = await seed(root);
  await expect(verifyFleetV14(root, revision, pin)).resolves.toBeUndefined();
  for (const file of files) {
    await writeFile(join(root, file), 'altered bytes');
    await expect(verifyFleetV14(root, revision, pin), file).rejects.toThrow();
    await writeFile(join(root, file), `fixture ${file}\n`);
  }
  await rm(join(root, 'v14-sync.mjs'));
  await expect(verifyFleetV14(root, revision, pin)).rejects.toThrow();
});

it('refuses an altered manifest even if it matches the altered archive', async () => {
  const root = await directory();
  const pin = await seed(root);
  const path = join(root, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  const replacement = 'replacement archive';
  await writeFile(join(root, 'package.tgz'), replacement);
  manifest.files['package.tgz'] = sha(replacement);
  await writeFile(path, JSON.stringify(manifest));
  await expect(verifyFleetV14(root, revision, pin)).rejects.toThrow();
});

it('rejects a restored artifact built with a different Node version', async () => {
  const root = await directory();
  await seed(root);
  const path = join(root, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.node = 'v0.0.0';
  const bytes = JSON.stringify(manifest);
  await writeFile(path, bytes);
  await expect(verifyFleetV14(root, revision, sha(bytes))).rejects.toThrow();
});

it('refuses to build fleet artifacts outside CI before touching inputs', async () => {
  const root = await directory();
  const output = join(root, 'output');
  const result = spawnSync('bash', ['scripts/ci/build-fleet-v14.sh', root, output], {
    cwd: process.cwd(), env: { ...process.env, CI: 'false' }, encoding: 'utf8',
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('CI only');
  await expect(lstat(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not publish a fleet artifact when the required source is missing', async () => {
  const root = await directory();
  const output = join(root, 'output');
  const result = spawnSync('bash', ['scripts/ci/build-fleet-v14.sh', join(root, 'missing'), output], {
    cwd: process.cwd(), env: { ...process.env, CI: 'true' }, encoding: 'utf8',
  });
  expect(result.status).not.toBe(0);
  await expect(lstat(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses a different revision or a symlinked restored entry', async () => {
  const root = await directory();
  const pin = await seed(root);
  await expect(verifyFleetV14(root, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', pin)).rejects.toThrow();
  const entry = join(root, 'stores.mjs');
  await rm(entry);
  await symlink(join(root, 'v14-sync.mjs'), entry);
  await expect(verifyFleetV14(root, revision, pin)).rejects.toThrow();
});
