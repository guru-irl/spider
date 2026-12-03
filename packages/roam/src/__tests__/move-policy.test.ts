// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeLogicalPath, parseLogicalPath } from '../relocate/logical-path.js';
import { readMovePolicy, withPolicyWrite, type MovePolicyV1 } from '../relocate/move-policy.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), statfsSync: vi.fn(actual.statfsSync) };
});

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'move-policy-')); roots.push(base);
  const home = join(base, 'home'), root = join(home, 'state');
  mkdirSync(join(home, 'src', 'fixture'), { recursive: true }); mkdirSync(join(root, 'roam'), { recursive: true, mode: 0o700 }); chmodSync(root, 0o700); chmodSync(join(root, 'roam'), 0o700);
  const st = statSync(join(home, 'src'), { bigint: true });
  const policy: MovePolicyV1 = { version: 1, approvedParents: [{ path: join(home, 'src'), dev: String(st.dev), ino: String(st.ino), namePattern: '[a-z]+' }], protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [] };
  return { base, home, root, policy, json: join(root, 'roam', 'move-policy.json'), hash: join(root, 'roam', 'move-policy.sha256') };
}
function approve(f: ReturnType<typeof fixture>, policy: unknown = f.policy) {
  const bytes = Buffer.from(JSON.stringify(policy));
  writeFileSync(f.json, bytes, { mode: 0o600 }); chmodSync(f.json, 0o600);
  writeFileSync(f.hash, createHash('sha256').update(bytes).digest('hex') + '\n', { mode: 0o600 }); chmodSync(f.hash, 0o600);
}
const code = (code: string) => expect.objectContaining({ code });

describe('move policy', () => {
  it('rejects invalid names and unapproved policy before any write', () => {
    const f = fixture();
    expect(nativeLogicalPath(join(f.home, 'src', 'fixture'), f.home)).toEqual(['src', 'fixture']);
    expect(() => nativeLogicalPath(f.base, f.home)).toThrow(code('source-outside-home'));
    for (const name of ['', '.', '..', '-foo', 'a/b', 'a\u0000b', 'a\u007fb', 'e\u0301', '\ud800', 'a'.repeat(256)]) {
      expect(() => parseLogicalPath([name]), JSON.stringify(name)).toThrow(code('destination-name-unsafe'));
    }
    approve(f); expect(readMovePolicy(f.root, f.home).policy).toEqual(f.policy);
    for (const invalid of [{ ...f.policy, version: 2 }, { ...f.policy, unexpected: true }]) {
      approve(f, invalid); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
    }
    approve(f); unlinkSync(f.hash); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
    approve(f); writeFileSync(f.hash, '0'.repeat(64) + '\n'); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
    approve(f); const digest = Buffer.from(createHash('sha256').update(JSON.stringify(f.policy)).digest('hex') + '\n'); digest[0] |= 0x80; writeFileSync(f.hash, digest); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
    approve(f); chmodSync(f.json, 0o644); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
    approve(f); chmodSync(f.hash, 0o640); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
  });
  it.each([
    { kind: 'bidirectional override', character: '\u202e' },
    { kind: 'zero-width space', character: '\u200b' },
    { kind: 'joiner', character: '\u200d' },
    { kind: 'line separator', character: '\u2028' },
    { kind: 'paragraph separator', character: '\u2029' },
  ])('refuses a folder name with a $kind', ({ character }) => {
    expect(() => parseLogicalPath(['src', `fix${character}ture`])).toThrow(code('destination-name-unsafe'));
  });
  it('refuses a leading BOM in a native folder name', () => {
    const f = fixture();
    const folder = join(f.home, 'src', '\ufeffnative');
    mkdirSync(folder);
    expect(() => nativeLogicalPath(folder, f.home)).toThrow(code('destination-name-unsafe'));
  });
  it('rejects malformed or ambiguous nested policy and paths outside home', () => {
    const f = fixture();
    const cases = [
      { ...f.policy, approvedParents: [{ ...f.policy.approvedParents[0], extra: 1 }] },
      { ...f.policy, approvedParents: [f.policy.approvedParents[0], f.policy.approvedParents[0]] },
      { ...f.policy, approvedParents: [{ ...f.policy.approvedParents[0], path: join(f.home, 'straße') }, { ...f.policy.approvedParents[0], path: join(f.home, 'strasse') }] },
      { ...f.policy, protectedEntries: [f.base] },
      { ...f.policy, blockedWindows: [{ days: [0], start: '12:00', end: '12:00', offset: '+00:00' }] },
      { ...f.policy, freeBytesFloor: -1 },
      { ...f.policy, installLock: join(f.home, 'missing.lock') },
      { ...f.policy, approvedParents: [{ ...f.policy.approvedParents[0], namePattern: '[' }] },
    ];
    for (const policy of cases) { approve(f, policy); expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing')); }
  });
  it('rejects an approved name pattern that is invalid on its own', () => {
    const f = fixture();
    const policy = { ...f.policy, approvedParents: [{ ...f.policy.approvedParents[0], namePattern: '[a-z]+)|(?:.*' }] };
    approve(f, policy);
    expect(() => readMovePolicy(f.root, f.home)).toThrow(code('destination-policy-missing'));
  });
  it('enforces midnight windows, exact free floor and missing lock before writes', async () => {
    const f = fixture(); const run = vi.fn(async () => 'written');
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const blocked = { ...f.policy, blockedWindows: [{ days: [1], start: '23:00', end: '01:00', offset: '+00:00' }] };
    await expect(withPolicyWrite(blocked, 0n, f.home, run)).rejects.toThrow(code('destination-window-blocked'));
    expect(run).not.toHaveBeenCalled();
    vi.useRealTimers();
    // Pinned: a real read here and the policy's own read can differ when
    // other work frees disk space in between, and then the write fits.
    vi.mocked(statfsSync).mockReturnValueOnce({ bavail: 100n, bsize: 1n } as ReturnType<typeof statfsSync>);
    await expect(withPolicyWrite({ ...f.policy, freeBytesFloor: 0 }, 101n, f.home, run)).rejects.toThrow(code('destination-space-low'));
    await expect(withPolicyWrite({ ...f.policy, installLock: join(f.home, 'missing.lock') }, 0n, f.home, run)).rejects.toThrow(code('destination-install-locked'));
    expect(run).not.toHaveBeenCalled();
    vi.mocked(statfsSync).mockReturnValueOnce({ bavail: 100n, bsize: 1n } as ReturnType<typeof statfsSync>);
    await expect(withPolicyWrite({ ...f.policy, freeBytesFloor: 80 }, 20n, f.home, run)).resolves.toBe('written');
  });
  it('accepts a blocked window with no selected days', () => {
    const f = fixture(); const policy = { ...f.policy, blockedWindows: [{ days: [], start: '01:00', end: '02:00', offset: '+00:00' }] };
    approve(f, policy); expect(readMovePolicy(f.root, f.home).policy).toEqual(policy);
  });
  it('includes the start and excludes the end of an offset window', async () => {
    const f = fixture(); const run = vi.fn(async () => 'ok');
    const policy = { ...f.policy, blockedWindows: [{ days: [1], start: '23:00', end: '01:00', offset: '+02:00' }] };
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T21:00:00Z'));
    await expect(withPolicyWrite(policy, 0n, f.home, run)).rejects.toThrow(code('destination-window-blocked'));
    vi.setSystemTime(new Date('2026-11-30T23:00:00Z'));
    await expect(withPolicyWrite(policy, 0n, f.home, run)).resolves.toBe('ok');
  });
  it.each(['held', 'free', 'write fails'] as const)('uses the configured install lock descriptor when %s', async state => {
    const f = fixture();
    const installLock = join(f.home, 'install.lock');
    const target = join(f.home, 'src', 'created');
    writeFileSync(installLock, state === 'held' ? 'held\n' : 'free\n', { mode: 0o600 });
    const flockPath = join(f.base, 'flock');
    writeFileSync(flockPath, `#!/bin/sh
printf '%s\\n' "$@" > "\${0%/*}/flock-args"
IFS= read -r state <&3 || exit 2
[ "$state" = free ]
`, { mode: 0o700 });
    const lockOpens = vi.mocked(openSync).mock;
    function lockFd(): number {
      const index = lockOpens.calls.findIndex(([path]) => path === installLock);
      expect(index).toBeGreaterThanOrEqual(0);
      return lockOpens.results[index].value as number;
    }
    const cwd = join(f.base, 'cwd');
    mkdirSync(cwd);
    const originalCwd = process.cwd();
    const writeError = new Error('test write failed');
    // The held case never enters run, so use the lock file's identity there.
    let lockIdentity = statSync(installLock, { bigint: true });
    try {
      process.chdir(cwd);
      const write = withPolicyWrite({ ...f.policy, installLock }, 0n, f.home, async () => {
        const opened = fstatSync(lockFd(), { bigint: true });
        expect([opened.dev, opened.ino]).toEqual([lockIdentity.dev, lockIdentity.ino]);
        lockIdentity = opened;
        if (state === 'write fails') throw writeError;
        mkdirSync(target, { mode: 0o700 });
      }, flockPath);
      if (state === 'held') await expect(write).rejects.toThrow(code('destination-install-locked'));
      else if (state === 'write fails') await expect(write).rejects.toBe(writeError);
      else await expect(write).resolves.toBeUndefined();
      expect(existsSync(target)).toBe(state === 'free');
      expect(existsSync(join(f.base, 'flock-args'))).toBe(true);
      expect(readFileSync(join(f.base, 'flock-args'), 'utf8')).toBe('-n\n3\n');
      expect(readdirSync(cwd)).toEqual([]);
      let after: typeof lockIdentity | undefined;
      try { after = fstatSync(lockFd(), { bigint: true }); }
      catch (error) { expect(error).toMatchObject({ code: 'EBADF' }); }
      if (after) expect([after.dev, after.ino]).not.toEqual([lockIdentity.dev, lockIdentity.ino]);
    } finally { process.chdir(originalCwd); }
  });
  it.skipIf(process.platform !== 'linux')('lowers departure work to nice 19 and idle I/O on Linux', () => {
    // Run in a disposable process: a worker cannot restore its CPU priority.
    const module = new URL('../relocate/box-departure-priority.ts', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { getPriority } from 'node:os';
      import { execFileSync } from 'node:child_process';
      import { lowerBoxDeparturePriority } from ${JSON.stringify(module)};
      const issue = lowerBoxDeparturePriority();
      const io = execFileSync('/usr/bin/ionice', ['-p', String(process.pid)], { encoding: 'utf8' }).trim();
      const missing = lowerBoxDeparturePriority('/nonexistent/ionice');
      process.stdout.write(JSON.stringify({ nice: getPriority(), io, issue: issue ?? null, missing }));
    `], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ nice: 19, io: 'idle', issue: null, missing: 'ionice-missing' });
  });
  it.skipIf(process.platform !== 'linux')('does not write while the install lock is held', async () => {
    const f = fixture(); const lock = join(f.home, 'install.lock');
    writeFileSync(lock, '', { mode: 0o600 });
    const cwd = join(f.base, 'cwd');
    mkdirSync(cwd);
    const originalCwd = process.cwd();
    const owner = spawn('/usr/bin/flock', ['-n', lock, process.execPath, '-e', "process.stdout.write('ready\\n'); process.stdin.resume()"], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      process.chdir(cwd);
      await once(owner.stdout, 'data');
      const tryLock = () => spawnSync('/usr/bin/flock', ['-n', lock, '/bin/true']).status;
      const run = vi.fn(async () => {
        expect(tryLock()).toBe(1);
        return 'written';
      });
      await expect(withPolicyWrite({ ...f.policy, installLock: lock }, 0n, f.home, run)).rejects.toThrow(code('destination-install-locked'));
      expect(run).not.toHaveBeenCalled();
      expect(readdirSync(cwd)).toEqual([]);
      owner.stdin.end(); await once(owner, 'close');
      await expect(withPolicyWrite({ ...f.policy, installLock: lock }, 0n, f.home, run)).resolves.toBe('written');
      expect(readdirSync(cwd)).toEqual([]);
      expect(tryLock()).toBe(0);
    } finally { process.chdir(originalCwd); owner.kill(); }
  });
  it.skipIf(process.platform !== 'linux')('refuses a real native name with invalid UTF-8 bytes', () => {
    const f = fixture();
    const raw = Buffer.concat([Buffer.from(join(f.home, 'src') + '/'), Buffer.from([0xff])]);
    mkdirSync(raw);
    const link = join(f.home, 'link');
    symlinkSync(raw, link);
    expect(() => nativeLogicalPath(link, f.home)).toThrow(code('destination-name-unsafe'));
  });
});
