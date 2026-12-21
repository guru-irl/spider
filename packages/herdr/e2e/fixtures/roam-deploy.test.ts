// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { identityAlive, type ProcessIdentity } from '../harness/resources.js';
import { storyId } from '../harness/scenario.js';
import { createSuite } from '../harness/suite.js';
import { deployFixture, type DeployFixture } from './roam-deploy.js';

async function setup(boxes: number) {
  const started = performance.now();
  const suite = await createSuite({ tier: 'headless', story: storyId(`H-deploy-${boxes}`) });
  let fixture: DeployFixture | undefined;
  const workers: ProcessIdentity[] = [];
  onTestFinished(async () => {
    const closing = performance.now();
    try {
      await fixture?.close();
      expect(workers.filter(identityAlive)).toHaveLength(0);
    } finally {
      const proof = await suite.close({ removeRoot: true });
      expect(proof.clean).toBe(true);
      expect(proof.survivors).toEqual([]);
      await suite.evidence('deploy-cost.json', { boxes, setupMs, cleanupMs: Math.round(performance.now() - closing) });
    }
  });
  let setupMs = 0;
  fixture = await deployFixture(suite, { boxes });
  setupMs = Math.round(performance.now() - started);
  return { suite, fixture, workers };
}

it('the fixture detects the wrong box', async () => {
  const { suite, fixture } = await setup(2);
  const actual = await fixture.inspect();
  expect(actual.machineIds).toHaveLength(3);
  expect(new Set(actual.machineIds).size).toBe(3);
  expect(actual.databaseIds).toEqual(actual.machineIds);
  expect(actual.owners.map(owner => owner.machine)).toEqual(actual.machineIds);
  expect(new Set(actual.liveIds).size).toBe(3);
  expect(new Set(actual.owners.map(owner => owner.pid)).size).toBe(3);
  expect(actual.dbVersions.every(version => version > 0)).toBe(true);
  expect(actual.buildStamps.every(stamp => stamp !== fixture.candidateStamp)).toBe(true);
  expect(actual.fileHashes).toHaveLength(3);

  const before = actual.owners;
  const readAfterSwap = async () => {
    const [a, b] = fixture.sites.slice(1).map(site => join(site.root, 'roam', 'machine.json'));
    const swap = async () => {
      const temp = suite.ownPath(join(suite.root, randomUUID()));
      await rename(a, temp); await rename(b, a); await rename(temp, b);
    };
    await swap();
    try {
      const after = await fixture.inspect();
      expect(after.databaseIds).toEqual(actual.databaseIds);
      expect(after.machineIds).toEqual([actual.machineIds[0], actual.machineIds[2], actual.machineIds[1]]);
      expect(after.liveIds).toEqual(actual.liveIds);
      return after.owners;
    } finally { await swap(); }
  };
  expect(await readAfterSwap()).not.toEqual(before);

  const sentinel = `deploy-argv-${randomUUID()}`;
  const literal = `$(touch ${sentinel});`;
  const paths = [...fixture.sites.map(site => site.home), suite.root, process.cwd()].map(dir => join(dir, sentinel));
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const box of fixture.sites.slice(1)) {
    const result = await suite.hc(['exec', '--on', box.alias, '--timeout', '15', '--', process.execPath,
      '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', literal]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(JSON.stringify([literal]));
  }
  expect(await fixture.approvalEcho(literal)).toBe(literal);
  for (const path of paths) expect(existsSync(path)).toBe(false);
});

it('reaps a detached worker even after a manager request fails', async () => {
  const { suite, fixture, workers } = await setup(1);
  const [hub, box] = fixture.sites;
  const timer = (await fixture.inspect()).jobs.find(job => job.machine === box.machineId)!;
  expect(timer).toMatchObject({ active: false, enabled: false, masked: false });
  const unit = (...args: string[]) => suite.invoke(box.systemctl, ['--user', ...args, timer.label], suite.env);
  expect((await unit('mask', '--runtime')).exitCode).toBe(0);
  expect((await unit('start')).exitCode).not.toBe(0);
  expect((await unit('unmask', '--runtime')).exitCode).toBe(0);
  expect((await unit('daemon-reload')).exitCode).toBe(0);
  expect((await fixture.inspect()).jobs).toContainEqual(timer);
  const label = `com.spider.deploy.${randomUUID()}`;
  const entry = suite.ownPath(join(suite.root, 'worker.mjs'));
  await writeFile(entry, "import { createServer } from 'node:net'; createServer().listen(process.argv[1] + '.s');", { mode: 0o600, flag: 'wx' });
  const plist = suite.ownPath(join(suite.root, 'worker.plist'));
  await writeFile(plist, `<plist><dict><key>Label</key><string>${label}</string>` +
    `<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${entry}</string></array>` +
    `<key>WorkingDirectory</key><string>${hub.home}</string><key>EnvironmentVariables</key><dict></dict></dict></plist>`,
    { mode: 0o600, flag: 'wx' });
  const domain = `gui/${process.getuid!()}`;
  const manage = (...args: string[]) => suite.invoke(hub.launchctl, args, suite.env);
  expect((await manage('bootstrap', domain, plist)).exitCode).toBe(0);
  const { jobs } = await fixture.inspect();
  const worker = jobs.find(job => job.label === label)?.identity;
  if (!worker) throw new Error('detached job has no owner');
  workers.push(worker);
  expect(identityAlive(worker)).toBe(true);
  const ledger = JSON.parse(await readFile(suite.ledger.path, 'utf8'));
  expect(ledger.processes).toContainEqual(expect.objectContaining({ ...worker, group: true }));
  expect((await manage('print', `${domain}/${label}`)).stdout).toContain(`pid = ${worker.pid}`);
  expect((await manage('bootstrap', domain, plist)).exitCode).not.toBe(0);
  await fixture.close();
  expect(identityAlive(worker)).toBe(false);
});
