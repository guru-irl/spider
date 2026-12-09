// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { RUNTIME_LOCATION_CHECK } from '../remote/runtime-location.js';

function fixture() {
  const base = resolve('.spider/scratch/runtime-location'); mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, 'case-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const parent = join(home, 'runtime'), directory = join(parent, 'programs'), file = join(parent, 'runtime.mjs');
  mkdirSync(parent, { mode: 0o700 });
  const check = (create = true) => {
    const child = spawnSync(process.execPath, ['-e', RUNTIME_LOCATION_CHECK, file, directory, create ? 'create' : 'check'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout) as { ok: boolean; message?: string };
  };
  return { home, parent, directory, file, check };
}

test('creates a private runtime root under a safe home', () => {
  const f = fixture();
  expect(f.check()).toEqual({ ok: true });
});

test('refuses a group-writable ancestor and names its mode', () => {
  const f = fixture(); chmodSync(f.parent, 0o770);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.parent) });
  expect(f.check().message).toContain('770');
});

test('refuses a symlink runtime and a writable runtime file', () => {
  const f = fixture(); const target = join(f.home, 'other'); writeFileSync(target, 'x'); symlinkSync(target, f.file);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining(f.file) });
  rmSync(f.file); writeFileSync(f.file, 'x'); chmodSync(f.file, 0o666);
  expect(f.check()).toMatchObject({ ok: false, message: expect.stringContaining('666') });
});

test('read-only checks do not create missing directories', () => {
  const f = fixture();
  expect(f.check(false).ok).toBe(false);
  expect(f.check().ok).toBe(true);
});
