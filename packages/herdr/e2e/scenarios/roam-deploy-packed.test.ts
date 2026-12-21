// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { deployFixture, type DeployFixture, type Snapshot } from '../fixtures/roam-deploy.js';
import { checkoutRoot } from '../harness/environment.js';
import { spawnOwned } from '../harness/processes.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { InvokeResult, Suite } from '../harness/suite.js';

type Package = { archive: string; manifest: string; cli: string; sha256: string; readyAt: number };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// The release packer requires the checkout as cwd; the owned process and all
// package output still belong to this suite's ledger and private root.
async function seal(suite: Suite, state: string): Promise<{ sha256: string; readyAt: number }> {
  const child = spawnOwned(suite.ledger, { label: 'pack-deploy', command: process.execPath,
    args: [join(checkoutRoot(), 'scripts/release/pack-deploy.mjs'), '--state-root', state],
    cwd: checkoutRoot(), env: { ...suite.env }, stdio: 'pipe' });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.child.stdout!.on('data', chunk => out.push(chunk));
  child.child.stderr!.on('data', chunk => err.push(chunk));
  const closed = once(child.child, 'close');
  child.child.stdin!.end();
  const [code] = await closed;
  if (code !== 0) throw new Error(`deploy pack failed: ${Buffer.concat(err).toString('utf8')}`);
  const value = JSON.parse(Buffer.concat(out).toString('utf8')) as { archiveSha256: string; readyAt: number };
  expect(value.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(Number.isSafeInteger(value.readyAt)).toBe(true);
  return { sha256: value.archiveSha256, readyAt: value.readyAt };
}

async function packed(suite: Suite): Promise<Package> {
  const state = suite.ownPath(join(suite.root, 'release-state'));
  await mkdir(state, { mode: 0o700 });
  const { sha256: hash, readyAt } = await seal(suite, state);
  const directory = suite.ownPath(join(state, 'roam/deploy/packages', hash));
  const archive = suite.ownPath(join(directory, 'package.tgz'));
  const manifest = suite.ownPath(`${archive}.deploy.json`);
  const sidecar = JSON.parse(await readFile(manifest, 'utf8')) as { archiveSha256: string; readyAt: number };
  expect(sha256(await readFile(archive))).toBe(hash);
  expect(sidecar).toMatchObject({ archiveSha256: hash, readyAt });
  const extraction = suite.ownPath(join(suite.root, 'candidate'));
  await mkdir(extraction, { mode: 0o700 });
  const result = await suite.invoke('/bin/tar', ['-xzf', archive, '-C', extraction]);
  expect(result.exitCode, result.stderr).toBe(0);
  const cli = suite.ownPath(join(extraction, 'package/dist/roam/cli.mjs'));
  return { archive, manifest, cli, sha256: hash, readyAt };
}

async function run(suite: Suite, fixture: DeployFixture, pkg: Package, args: readonly string[]): Promise<InvokeResult> {
  const hub = fixture.sites[0];
  return suite.invoke(process.execPath, [pkg.cli, 'roam', 'deploy', ...args], hub.env, hub.home);
}

function flags(trial: boolean): string[] {
  const now = Date.now();
  return ['--migration', 'ledger-v15', ...(trial ? ['--trial'] : []), '--scope-sha256', 'a'.repeat(64),
    '--context-sha256', 'b'.repeat(64), '--environment', 'isolated',
    '--window-start', String(now - 60_000), '--window-end', String(now + 600_000)];
}
function refusal(result: InvokeResult): { exit: number; reason: string } {
  const error = result.stderr.trim();
  const reason = error.startsWith('trial-snapshot-missing: ') ? 'trial-snapshot-missing' :
    error === 'Migration provider unavailable.' ? 'migration-unavailable' :
    error === 'Deploy resume unavailable.' ? 'resume-unavailable' : error;
  return { exit: result.exitCode, reason };
}
function unchanged(before: Snapshot, after: Snapshot): void {
  expect(after.machineIds).toEqual(before.machineIds);
  expect(after.databaseIds).toEqual(before.databaseIds);
  expect(after.dbVersions).toEqual(before.dbVersions);
  expect(after.liveIds).toEqual(before.liveIds);
  expect(after.owners).toEqual(before.owners);
  expect(after.fileHashes).toEqual(before.fileHashes);
  expect(after.jobs).toEqual(before.jobs);
  expect(after.actionCounts).toEqual(before.actionCounts);
  expect(after.pauses).toBe(0);
  expect(after.run).toBeNull();
}

async function withFleet(suite: Suite, body: (pkg: Package, fixture: DeployFixture) => Promise<void>): Promise<void> {
  const pkg = await packed(suite);
  const fixture = await deployFixture(suite, { boxes: 3 });
  try { await body(pkg, fixture); } finally { await fixture.close(); }
}

async function packedStartup(suite: Suite): Promise<void> {
  await withFleet(suite, async (pkg, fixture) => {
    const hub = fixture.sites[0];
    const help = await suite.invoke(process.execPath, [pkg.cli, 'roam', '--help'], hub.env, hub.home);
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toContain('spider roam deploy --release');
    const copied = suite.ownPath(join(suite.root, 'copied.deploy.json'));
    await copyFile(pkg.manifest, copied);
    expect(JSON.parse(await readFile(copied, 'utf8')).readyAt).toBe(pkg.readyAt);
    const again = await seal(suite, suite.ownPath(join(suite.root, 'release-state')));
    expect(again).toEqual({ sha256: pkg.sha256, readyAt: pkg.readyAt });
    const snapshot = await fixture.inspect();
    expect(snapshot.machineIds).toHaveLength(4);
    expect(snapshot.databaseIds).toEqual(snapshot.machineIds);
    expect(snapshot.liveIds).toHaveLength(4);
  });
}

async function trialRefusal(suite: Suite, fault: boolean): Promise<void> {
  await withFleet(suite, async (pkg, fixture) => {
    const before = await fixture.inspect();
    if (fault) await fixture.fault('hold');
    const result = await run(suite, fixture, pkg, ['--release', pkg.archive, ...flags(true)]);
    // JOIN: replace this named refusal with trial-complete or trial-restored.
    expect(refusal(result)).toEqual({ exit: 1, reason: 'trial-snapshot-missing' });
    const after = await fixture.inspect();
    unchanged(before, after);
    if (fault) expect(existsSync(join(fixture.sites[0].ports, 'fault'))).toBe(true);
  });
}

async function applyRefusal(suite: Suite, resume: boolean): Promise<void> {
  await withFleet(suite, async (pkg, fixture) => {
    const before = await fixture.inspect();
    const start = await run(suite, fixture, pkg, ['--release', pkg.archive, ...flags(false)]);
    const results = [refusal(start)];
    if (resume) results.push(refusal(await run(suite, fixture, pkg, ['--resume', randomUUID()])));
    // JOIN: replace these refusals with interrupted apply and resume outcomes.
    expect(results).toEqual(resume
      ? [{ exit: 1, reason: 'migration-unavailable' }, { exit: 1, reason: 'resume-unavailable' }]
      : [{ exit: 1, reason: 'migration-unavailable' }]);
    unchanged(before, await fixture.inspect());
  });
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R25-pack'), title: 'the sealed deploy package starts on the isolated fleet', tiers: ['headless'], run: packedStartup },
  { id: storyId('R26-trial-refusal'), title: 'the packed trial refuses missing snapshot bindings', tiers: ['headless'], run: suite => trialRefusal(suite, false) },
  { id: storyId('R26-fault-refusal'), title: 'the packed trial refuses before the armed fault', tiers: ['headless'], run: suite => trialRefusal(suite, true) },
  { id: storyId('R26-apply-refusal'), title: 'the packed apply refuses an unavailable provider', tiers: ['headless'], run: suite => applyRefusal(suite, false) },
  { id: storyId('R26-resume-refusal'), title: 'the packed apply and absent resume both refuse', tiers: ['headless'], run: suite => applyRefusal(suite, true) },
];
registerScenarios(scenarios);
