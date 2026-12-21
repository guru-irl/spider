// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import manifest from '../../../../package.json' with { type: 'json' };
import { stageOfflineNpm } from '../fixtures/roam-hosting.js';
import type { Suite } from '../harness/suite.js';

it('launches the offline Pi wrapper both directly and through Node', async () => {
  const scratch = join(process.cwd(), '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'offline-pi-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), prefix = join(root, 'prefix');
  mkdirSync(bin);
  const probe = join(root, 'probe.mjs'), launcher = join(root, 'launcher');
  writeFileSync(probe, 'console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));\n');
  writeFileSync(launcher, `#!/bin/sh\nexec '${process.execPath}' '${probe}' "$@"\n`);
  chmodSync(launcher, 0o700);
  await stageOfflineNpm({ pi: { launcher } } as Suite, bin, root, prefix, 'digest', 'install');
  const npm = join(bin, 'npm');
  const install = spawnSync(npm, ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund',
    `@earendil-works/pi-coding-agent@${manifest.devDependencies['@earendil-works/pi-coding-agent']}`], { encoding: 'utf8', timeout: 10_000 });
  expect(install.status, install.stderr).toBe(0);
  const pi = join(prefix, 'bin/pi');
  for (const [command, args] of [[pi, []], [process.execPath, [pi]]] as const) {
    const version = spawnSync(command, [...args, '--version'], { encoding: 'utf8', timeout: 10_000 });
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout.trim()).toBe(manifest.devDependencies['@earendil-works/pi-coding-agent']);
    const child = spawnSync(command, [...args, '--mode', 'rpc'], { encoding: 'utf8', timeout: 10_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ pid: child.pid, args: ['--mode', 'rpc'] });
  }
});
