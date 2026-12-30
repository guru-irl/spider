// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, onTestFinished, test } from 'vitest';
import { localNodePath, resumeLaunchEnvironment } from '../setup/local-node.js';
import { usePlatform } from './fake-platform.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'node-path-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'first'), second = join(root, 'second');
  mkdirSync(first); mkdirSync(second);
  symlinkSync(process.execPath, join(first, 'node')); symlinkSync(process.execPath, join(second, 'node'));
  return { root, first, second, link: join(root, 'node-bin'), stable: join(root, 'node-bin', 'node') };
}

test('enrollment keeps the link spelling after switching the bin directory', () => {
  const { root, first, second, link, stable } = fixture(); usePlatform('darwin');
  symlinkSync(first, link);
  expect(localNodePath(root, true)).toBe(stable);
  symlinkSync(second, join(root, 'next')); renameSync(join(root, 'next'), link); rmSync(first, { recursive: true });
  expect(localNodePath(root, true)).toBe(stable);
});

test('an absent link keeps the existing executable', () => {
  const { root } = fixture(); usePlatform('darwin');
  expect(localNodePath(root, true)).toBe(process.execPath);
  expect(localNodePath(root)).toBe(process.execPath);
});

test.each(['linux', 'win32'] as const)('%s keeps the existing executable even with a link', platform => {
  const { root, first, link } = fixture(); usePlatform(platform); symlinkSync(first, link);
  expect(localNodePath(root, true)).toBe(process.execPath);
  expect(localNodePath(root)).toBe(process.execPath);
});

test('a different Node is preferred by ordinary sessions but refused for enrollment', () => {
  const { root, first, link, stable } = fixture(); usePlatform('darwin');
  rmSync(join(first, 'node')); writeFileSync(join(first, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  symlinkSync(first, link);
  expect(localNodePath(root)).toBe(stable);
  expect(() => localNodePath(root, true)).toThrow(/node-bin/);
});

test.each(['broken', 'directory', 'non-executable', 'unprivate'] as const)('a %s link falls back except for enrollment', kind => {
  const { root, first, link } = fixture(); usePlatform('darwin');
  if (kind === 'broken') symlinkSync(join(root, 'missing'), link);
  else if (kind === 'directory') mkdirSync(link);
  else {
    if (kind === 'non-executable') { rmSync(join(first, 'node')); writeFileSync(join(first, 'node'), '#!/bin/sh\n', { mode: 0o600 }); }
    if (kind === 'unprivate') chmodSync(root, 0o755);
    symlinkSync(first, link);
  }
  expect(localNodePath(root)).toBe(process.execPath);
  expect(() => localNodePath(root, true)).toThrow(/node-bin/);
});

test('a folder that PATH cannot hold is never added to it', () => {
  const base = fixture(), root = join(base.root, 'with:colon'); usePlatform('darwin');
  mkdirSync(root, { mode: 0o700 }); symlinkSync(base.first, join(root, 'node-bin'));
  expect(localNodePath(root)).toBe(process.execPath);
  expect(resumeLaunchEnvironment({ PATH: '/usr/bin' }, root)).toEqual({ PATH: '/usr/bin' });
  expect(() => localNodePath(root, true)).toThrow(/node-bin/);
});
