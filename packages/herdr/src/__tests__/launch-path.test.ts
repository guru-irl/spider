// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, onTestFinished, test } from 'vitest';
import { resumeLaunchEnvironment } from '../setup/local-node.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'launch-path-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const enrolled = join(root, 'enrolled'), plain = join(root, 'plain'), target = join(root, 'target');
  for (const dir of [enrolled, plain, target]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(target, 'node'), '#!/bin/sh\nprintf fallback\n', { mode: 0o700 });
  symlinkSync(target, join(enrolled, 'node-bin'));
  return { root, enrolled, plain, bin: join(enrolled, 'node-bin') };
}

test('enrolled launches find Node when the previous bin has gone', () => {
  const f = fixture(), oldPath = join(f.root, 'missing');
  const env = resumeLaunchEnvironment({ PATH: oldPath }, f.enrolled);
  if (process.platform !== 'darwin') { expect(env.PATH).toBe(oldPath); return; }
  expect(env.PATH).toBe(`${oldPath}${delimiter}${f.bin}`);
  expect(execFileSync('node', [], { env, encoding: 'utf8' })).toBe('fallback');
});

test('unenrolled launches preserve PATH byte for byte', () => {
  const f = fixture(), path = `:${join(f.root, 'missing')}::`;
  expect(resumeLaunchEnvironment({ PATH: path }, f.plain).PATH).toBe(path);
  expect('PATH' in resumeLaunchEnvironment({}, f.plain)).toBe(false);
  const enrolled = resumeLaunchEnvironment({ PATH: path }, f.enrolled);
  expect(enrolled.PATH).toBe(process.platform === 'darwin' ? `${path}${delimiter}${f.bin}` : path);
});

test('an earlier Node keeps precedence over the enrolled fallback', () => {
  const f = fixture(), earlier = join(f.root, 'earlier'); mkdirSync(earlier);
  writeFileSync(join(earlier, 'node'), '#!/bin/sh\nprintf earlier\n', { mode: 0o700 });
  const original = { PATH: earlier }, env = resumeLaunchEnvironment(original, f.enrolled);
  expect(original.PATH).toBe(earlier);
  expect(env.PATH).toBe(process.platform === 'darwin' ? `${earlier}${delimiter}${f.bin}` : earlier);
  expect(execFileSync('node', [], { env, encoding: 'utf8' })).toBe('earlier');
});
