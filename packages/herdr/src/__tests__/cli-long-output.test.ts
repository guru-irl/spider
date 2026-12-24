// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

// A pipe on macOS holds 64 KiB and is written asynchronously.
test('the built CLI delivers a report list longer than one pipe buffer', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-output-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 500; i++) {
    const id = i.toString(16).padStart(64, '0'), folder = join(root, 'reports', id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, 'metadata.json'), JSON.stringify({ id, title: `Report ${i} ${'x'.repeat(100)}`, agent: 'fixture',
      spaceId: null, createdAt: i, extension: '.md', sha256: '0'.repeat(64) }));
  }
  const { status, stdout } = spawnSync(process.execPath, [resolve('dist/herdr/cli.mjs'), 'reports', 'list'],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 1 << 20, env: { ...process.env, SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: root } });
  expect(status).toBe(0);
  expect(Buffer.byteLength(stdout)).toBeGreaterThan(65_536);
  expect(JSON.parse(stdout)).toHaveLength(500);
});
