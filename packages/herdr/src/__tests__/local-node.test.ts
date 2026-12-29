// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, onTestFinished, test } from 'vitest';
import { localNodePath } from '../setup/local-node.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'node-path-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'first'), second = join(root, 'second');
  mkdirSync(first); mkdirSync(second);
  symlinkSync(process.execPath, join(first, 'node')); symlinkSync(process.execPath, join(second, 'node'));
  return { root, first, second, link: join(root, 'node-bin'), stable: join(root, 'node-bin', 'node') };
}

test('enrollment keeps the link spelling after switching the bin directory', () => {
  const { root, first, second, link, stable } = fixture();
  symlinkSync(first, link);
  expect(localNodePath(root, process.execPath, 'darwin')).toBe(stable);
  symlinkSync(second, join(root, 'next'));
  renameSync(join(root, 'next'), link);
  rmSync(first, { recursive: true });
  expect(localNodePath(root, process.execPath, 'darwin')).toBe(stable);
});

test('an absent link or a non-Mac installation keeps the existing executable', () => {
  const { root, first, link } = fixture();
  expect(localNodePath(root, process.execPath, 'darwin')).toBe(process.execPath);
  symlinkSync(first, link);
  expect(localNodePath(root, process.execPath, 'linux')).toBe(process.execPath);
  expect(localNodePath(root, process.execPath, 'win32')).toBe(process.execPath);
  rmSync(link); symlinkSync(join(root, 'missing'), link);
  expect(localNodePath(root, process.execPath, 'linux')).toBe(process.execPath);
  expect(localNodePath(root, process.execPath, 'win32')).toBe(process.execPath);
});

test('a dangling link, directory collision or different Node refuses enrollment', () => {
  const { root, first, link } = fixture();
  symlinkSync(join(root, 'missing'), link);
  expect(() => localNodePath(root, process.execPath, 'darwin')).toThrow(/node-bin/);
  rmSync(link); mkdirSync(link);
  expect(() => localNodePath(root, process.execPath, 'darwin')).toThrow(/node-bin/);
  rmSync(link, { recursive: true });
  const other = join(root, 'other-node'); writeFileSync(other, '#!/bin/sh\n', { mode: 0o700 });
  symlinkSync(first, link);
  expect(() => localNodePath(root, other, 'darwin')).toThrow(/node-bin/);
  rmSync(join(first, 'node')); writeFileSync(join(first, 'node'), '#!/bin/sh\n', { mode: 0o600 });
  expect(() => localNodePath(root, process.execPath, 'darwin')).toThrow(/node-bin/);
});
