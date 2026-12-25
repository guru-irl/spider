// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as processIdentity from '../../../subagents/src/process-identity';
import { claimMoveFolder, previewMoveFolder, previewMoveParent, verifyNativeReturn, withProvedMoveFolder, type MoveTargetRequest } from '../relocate/folder-registry.js';
import { MoveRefusal } from '../relocate/logical-path.js';
import type { MovePolicyV1 } from '../relocate/move-policy.js';
import type { RelocateId, SessionId } from '../relocate/types.js';

// macOS has no /proc/self/fd. Keep actual filesystem effects while translating
// descriptor-relative operations for these unit tests. Linux uses real procfs.
const fake = vi.hoisted(() => ({ fds: new Map<number, string>(), fault: '' }));
// Roam folds dotless i to i. APFS allows the two names side by side.
const lookalike = 'f\u0131xture';
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  function translate(path: unknown): any {
    if (process.platform === 'linux' || typeof path !== 'string') return path;
    const m = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(path);
    if (!m) return path;
    const base = fake.fds.get(Number(m[1])); if (!base) throw new Error('unknown fixture fd');
    return base + (m[2] ?? '');
  }
  async function moveParent(path: string): Promise<void> {
    const parent = await real.realpath(dirname(path)); const moved = parent + '-moved';
    await real.rename(parent, moved); await real.mkdir(parent);
    for (const [fd, held] of fake.fds) {
      const canonical = resolve(held);
      if (canonical === parent || canonical.startsWith(parent + '/')) fake.fds.set(fd, moved + canonical.slice(parent.length));
    }
  }
  return { ...real,
    open: async (path: any, ...args: any[]) => {
      const p = translate(path);
      const leaf = typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path) && basename(p) === 'fixture';
      if (leaf && fake.fault === 'swap-around-open') {
        fake.fault = '';
        await real.rename(p, p + '-old'); await real.mkdir(p, { mode: 0o700 });
        const h = await (real.open as any)(p, ...args);
        await real.rename(p, p + '-foreign'); await real.rename(p + '-old', p);
        fake.fds.set(h.fd, p); return h;
      }
      const h = await (real.open as any)(p, ...args);
      if (typeof p === 'string') fake.fds.set(h.fd, p);
      if (typeof p === 'string' && basename(p) === 'src' && fake.fault === 'foreign-parent-owner') {
        const stat = h.stat.bind(h);
        h.stat = async (...args: any[]) => {
          const info = await stat(...args);
          info.uid += 1n;
          return info;
        };
      }
      if (leaf && fake.fault === 'swap-after-open') {
        fake.fault = ''; await real.rename(p, p + '-old'); await real.mkdir(p, { mode: 0o700 });
      } else if (leaf && fake.fault === 'move-parent-after-leaf-open') {
        fake.fault = ''; await moveParent(p);
      }
      return h;
    },
    lstat: async (path: any, ...args: any[]) => {
      const p = translate(path);
      const st = await (real.lstat as any)(p, ...args);
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path) && fake.fault === 'swap-after-stat') {
        fake.fault = ''; await real.rename(p, p + '-old'); await real.mkdir(p, { mode: 0o700 });
      }
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path) && fake.fault === 'uid-on-created-stat') {
        fake.fault = ''; return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1n });
      }
      return st;
    },
    readdir: async (path: any, ...args: any[]) => {
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path) && fake.fault === 'read-leaf-error') {
        fake.fault = ''; throw Object.assign(new Error('cannot read leaf'), { code: 'EACCES' });
      }
      const p = translate(path);
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+$/.test(path) && fake.fault === 'replace-on-parent-list') {
        fake.fault = '';
        const leaf = join(p, 'fixture');
        await real.rename(leaf, leaf + '-old');
        await real.mkdir(leaf, { mode: 0o700 });
      }
      return (real.readdir as any)(p, ...args);
    },
    rmdir: (path: Parameters<typeof real.rmdir>[0]) => real.rmdir(translate(path)),
    mkdir: async (path: any, ...args: any[]) => {
      const p = translate(path);
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path) && ['compete', 'compete-content', 'before', 'after', 'mkdir-no-space'].includes(fake.fault)) {
        const fault = fake.fault; fake.fault = '';
        if (fault === 'compete' || fault === 'compete-content' || fault === 'after') {
          await real.mkdir(p, { mode: 0o700 });
          if (fault !== 'compete') await real.writeFile(join(p, 'foreign'), 'keep');
        }
        const code = fault.startsWith('compete') ? 'EEXIST' : fault === 'mkdir-no-space' ? 'ENOSPC' : 'EIO';
        throw Object.assign(new Error('simulated mkdir failure'), { code });
      }
      const result = await (real.mkdir as any)(p, ...args);
      if (typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/[^/]+$/.test(path)) {
        const fault = fake.fault;
        if (fault.startsWith('swap-before-stat-')) {
          fake.fault = ''; await real.rename(p, p + '-old');
          if (fault === 'swap-before-stat-link') {
            await real.mkdir(p + '-foreign', { mode: 0o700 });
            await real.writeFile(join(p + '-foreign', 'foreign'), 'keep');
            await real.symlink(basename(p) + '-foreign', p);
          } else {
            await real.mkdir(p, { mode: 0o700 });
            if (fault === 'swap-before-stat-mode') await real.chmod(p, 0o755);
            if (fault === 'swap-before-stat-special') await real.chmod(p, 0o1700);
            if (fault === 'swap-before-stat-content') await real.writeFile(join(p, 'foreign'), 'keep');
          }
        } else if (fault === 'lookalike-after-create' || fault === 'lookalike-and-replace') {
          const neighbor = join(dirname(p), lookalike);
          await real.mkdir(neighbor, { mode: 0o700 });
          await real.writeFile(join(neighbor, 'foreign'), 'keep');
          fake.fault = fault === 'lookalike-and-replace' ? 'replace-on-parent-list' : '';
        } else if (fault === 'replace-after-create') {
          fake.fault = 'replace-on-parent-list';
        } else if (fault === 'uid-after-create') {
          fake.fault = 'uid-on-created-stat';
        } else if (fault === 'move-parent-after-create' || fault === 'move-parent-and-change-mode') {
          fake.fault = '';
          if (fault === 'move-parent-and-change-mode') await real.chmod(p, 0o755);
          await moveParent(p);
        }
      }
      return result;
    },
  };
});
const roots: string[] = [];
afterEach(() => { fake.fault = ''; fake.fds.clear(); for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'move-folders-')); roots.push(base);
  const home = join(base, 'home'), root = join(home, 'state'), parent = join(home, 'src');
  mkdirSync(parent, { recursive: true }); mkdirSync(join(root, 'roam'), { recursive: true, mode: 0o700 }); chmodSync(root, 0o700); chmodSync(join(root, 'roam'), 0o700);
  const st = statSync(parent, { bigint: true });
  const policy: MovePolicyV1 = { version: 1, approvedParents: [{ path: parent, dev: String(st.dev), ino: String(st.ino), namePattern: '[a-z]+' }], protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [] };
  const request: MoveTargetRequest = { moveId: 'move' as RelocateId, sessionId: 'session' as SessionId, sourceMachine: 'hub', expectedEpoch: 1, logicalPath: ['src', 'fixture'], stores: ['worktree:repo:worktree', 'repo:repo'] };
  const input = { root, home, box: 'box', request, policy };
  const leaf = join(parent, 'fixture');
  const record = join(root, 'roam', 'move-folders', createHash('sha256').update('box\0' + leaf).digest('hex') + '.json');
  return { input, leaf, parent, record };
}
const code = (code: string) => expect.objectContaining({ code });

it('checks the approved parent without needing store identities or creating a claim', async () => {
  const f = fixture();
  const before = readdirSync(join(f.input.root, 'roam'));
  expect(await previewMoveParent({ ...f.input, logicalPath: f.input.request.logicalPath })).toBe(f.parent);
  expect(readdirSync(join(f.input.root, 'roam'))).toEqual(before);
  expect(readdirSync(f.parent)).toEqual([]);
});

it.each([false, true])('previews the actual folder without a claim or write (occupied=%s)', async occupied => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  if (occupied) { mkdirSync(f.leaf); writeFileSync(join(f.leaf, 'keep'), 'unchanged'); }
  const before = readdirSync(join(f.input.root, 'roam'));
  const selected = await previewMoveFolder({ ...f.input, policy });
  expect(readdirSync(join(f.input.root, 'roam'))).toEqual(before);
  expect(readdirSync(f.parent)).toEqual(occupied ? ['fixture'] : []);
  const claimed = await claimMoveFolder({ ...f.input, policy });
  expect(selected).toBe(claimed.path);
  if (occupied) expect(readFileSync(join(f.leaf, 'keep'), 'utf8')).toBe('unchanged');
});

it.each(['required override', 'protected path', 'name pattern', 'occupied folder', 'occupied file'])(
  'chooses a separate folder for a %s without changing the requested path', async reason => {
    const f = fixture();
    const request = { ...f.input.request, verifiedHubProject: ['src', 'fixture'] as const };
    const pattern = reason === 'name pattern' ? '(?!fixture$)[a-z0-9-]+' : '[a-z0-9-]+';
    const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: pattern }],
      requireOverride: reason === 'required override' ? [{ hubAnchor: ['src', 'fixture'] as const }] : [],
      protectedEntries: reason === 'protected path' ? [f.leaf] : [] };
    if (reason === 'occupied folder') { mkdirSync(f.leaf); writeFileSync(join(f.leaf, 'keep'), 'unchanged'); }
    if (reason === 'occupied file') writeFileSync(f.leaf, 'unchanged');
    const input = { ...f.input, request, policy };
    const folder = await claimMoveFolder(input);
    expect(folder.path).toBe(join(f.parent, 'fixture-roam-19931eac'));
    expect(readdirSync(folder.path)).toEqual([]);
    if (reason === 'occupied folder') expect(readFileSync(join(f.leaf, 'keep'), 'utf8')).toBe('unchanged');
    else if (reason === 'occupied file') expect(readFileSync(f.leaf, 'utf8')).toBe('unchanged');
    else expect(() => lstatSync(f.leaf)).toThrow(code('ENOENT'));
    expect(await claimMoveFolder(input)).toEqual(folder);
    expect(await withProvedMoveFolder(input, folder, 0n, () => {}, async () => 'verified')).toBe('verified');
  },
);

it('uses the short name if the descriptive name is too long or forbidden', async () => {
  const f = fixture();
  const name = 'x'.repeat(255);
  const request = { ...f.input.request, logicalPath: ['src', name] as const, verifiedHubProject: ['src', name] as const };
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }],
    requireOverride: [{ hubAnchor: ['src', name] as const }] };
  expect((await claimMoveFolder({ ...f.input, request, policy })).path).toBe(join(f.parent, 'roam-19931eac'));
  const g = fixture();
  const restricted = { ...g.input.policy, approvedParents: [{ ...g.input.policy.approvedParents[0], namePattern: 'roam-[0-9a-f]{8}' }],
    requireOverride: [{ repoKey: 'repo' }] };
  expect((await claimMoveFolder({ ...g.input, policy: restricted })).path).toBe(join(g.parent, 'roam-19931eac'));
});

it('keeps an existing protected folder and its contents unchanged', async () => {
  const f = fixture();
  mkdirSync(f.leaf); writeFileSync(join(f.leaf, 'keep'), 'protected');
  const policy = { ...f.input.policy, protectedEntries: [f.leaf],
    approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const folder = await claimMoveFolder({ ...f.input, policy });
  expect(folder.path).toBe(join(f.parent, 'fixture-roam-19931eac'));
  expect(readFileSync(join(f.leaf, 'keep'), 'utf8')).toBe('protected');
  expect(() => lstatSync(f.record)).toThrow(code('ENOENT'));
  expect(readdirSync(folder.path)).toEqual([]);
});

it('refuses a fallback below a protected ancestor without touching it', async () => {
  const f = fixture();
  mkdirSync(f.leaf); writeFileSync(join(f.leaf, 'keep'), 'protected');
  const st = statSync(f.leaf, { bigint: true });
  const policy = { ...f.input.policy, protectedEntries: [f.leaf], approvedParents: [...f.input.policy.approvedParents,
    { path: f.leaf, dev: String(st.dev), ino: String(st.ino), namePattern: '[a-z0-9-]+' }] };
  const request = { ...f.input.request, logicalPath: ['src', 'fixture', 'child'] as const };
  await expect(claimMoveFolder({ ...f.input, request, policy })).rejects.toMatchObject({
    code: 'destination-folder-exists', message: expect.stringContaining('protected'),
  });
  expect(readdirSync(f.leaf)).toEqual(['keep']);
  expect(readFileSync(join(f.leaf, 'keep'), 'utf8')).toBe('protected');
});

it('uses a short fallback when a Unicode name would exceed 255 bytes', async () => {
  const f = fixture();
  const name = 'é'.repeat(121);
  const request = { ...f.input.request, logicalPath: ['src', name] as const };
  const policy = { ...f.input.policy, requireOverride: [{ repoKey: 'repo' }],
    approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[\\p{L}0-9-]+' }] };
  expect((await claimMoveFolder({ ...f.input, request, policy })).path).toBe(join(f.parent, 'roam-19931eac'));
  expect(() => lstatSync(join(f.parent, name))).toThrow(code('ENOENT'));
});

it('refuses different store pairs whose eight-character names collide', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }],
    requireOverride: [{ hubAnchor: ['src', 'fixture'] as const }] };
  const request = { ...f.input.request, verifiedHubProject: ['src', 'fixture'] as const,
    stores: ['worktree:fixture-51802:worktree', 'repo:fixture-51802'] as const };
  const input = { ...f.input, policy, request };
  const first = await claimMoveFolder(input);
  expect(first.path).toBe(join(f.parent, 'fixture-roam-fc855ce4'));
  const other = { ...request, moveId: 'other' as RelocateId,
    stores: ['worktree:fixture-67596:worktree', 'repo:fixture-67596'] as const };
  await expect(claimMoveFolder({ ...input, request: other })).rejects.toMatchObject({ code: 'store-link-conflict' });
  expect(readdirSync(first.path)).toEqual([]);
  expect(await claimMoveFolder(input)).toEqual(first);
});

it('names the rule that blocks a separate folder', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, requireOverride: [{ repoKey: 'repo' }],
    approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: 'fixture' }] };
  await expect(claimMoveFolder({ ...f.input, policy })).rejects.toMatchObject({ code: 'destination-name-unsafe',
    message: expect.stringMatching(/approved parent.*generated folder name/i) });
  const protectedPolicy = { ...policy, approvedParents: [{ ...policy.approvedParents[0], namePattern: '[a-z0-9-]+' }],
    protectedEntries: [f.parent] };
  await expect(claimMoveFolder({ ...f.input, policy: protectedPolicy })).rejects.toMatchObject({ code: 'destination-folder-exists',
    message: expect.stringContaining('protected') });
  expect(readdirSync(f.parent)).toEqual([]);
});

it('still refuses an explicit override before creating a folder', async () => {
  const f = fixture();
  const policy: MovePolicyV1 = { ...f.input.policy, overrides: [{ match: { repoKey: 'repo' },
    referenceClone: { path: f.parent, dev: '0', ino: '1' }, worktreeParent: { path: f.parent, dev: '0', ino: '1' }, removeWorktree: ['/bin/true'] }] };
  await expect(claimMoveFolder({ ...f.input, policy })).rejects.toMatchObject({ code: 'destination-override-required' });
  expect(readdirSync(f.parent)).toEqual([]);
});

it('creates a separate claimed child when the source works in the approved parent', async () => {
  const f = fixture();
  const sentinel = join(f.parent, 'existing');
  mkdirSync(sentinel); writeFileSync(join(sentinel, 'keep'), 'unchanged');
  const request = { ...f.input.request, sourceMachine: 'hub.fixture.invalid', logicalPath: ['src'] as const };
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, box: 'box.fixture.invalid', request, policy };
  const folder = await claimMoveFolder(input);
  expect(folder.path).toBe(join(f.parent, 'roam-19931eac'));
  expect(folder.path).not.toBe(f.parent);
  expect(readdirSync(folder.path)).toEqual([]);
  expect(readFileSync(join(sentinel, 'keep'), 'utf8')).toBe('unchanged');
  expect(await claimMoveFolder(input)).toEqual(folder);
  expect(await withProvedMoveFolder(input, folder, 0n, () => {}, async () => 'verified')).toBe('verified');
  renameSync(folder.path, folder.path + '-old'); mkdirSync(folder.path);
  await expect(withProvedMoveFolder(input, folder, 0n, () => {}, async () => 'incorrect')).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readFileSync(join(sentinel, 'keep'), 'utf8')).toBe('unchanged');
});

it('does not bypass naming or protection policy for the selected parent child', async () => {
  const f = fixture();
  const request = { ...f.input.request, sourceMachine: 'hub.fixture.invalid', logicalPath: ['src'] as const };
  const input = { ...f.input, box: 'box.fixture.invalid', request };
  await expect(claimMoveFolder(input)).rejects.toMatchObject({ code: 'destination-name-unsafe',
    message: expect.stringMatching(/approved parent.*does not allow.*generated folder name.*Ask the box owner/i) });
  const policy = { ...input.policy, approvedParents: [{ ...input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }], protectedEntries: [f.parent] };
  await expect(claimMoveFolder({ ...input, policy })).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.parent)).toEqual([]);
});

it('claims a separate sibling when an existing checkout cannot be adopted', async () => {
  const f = fixture();
  mkdirSync(join(f.leaf, '.git'), { recursive: true });
  mkdirSync(join(f.leaf, '.spider'));
  writeFileSync(join(f.leaf, '.spider', 'project.db'), 'foreign fixture database');
  writeFileSync(join(f.leaf, 'tracked.txt'), 'existing work');
  const request = { ...f.input.request, sourceMachine: 'hub.fixture.invalid' };
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, box: 'box.fixture.invalid', request, policy };
  const folder = await claimMoveFolder(input);
  expect(folder.path).toBe(join(f.parent, 'fixture-roam-19931eac'));
  expect(folder.path).not.toBe(f.leaf);
  expect(readdirSync(folder.path)).toEqual([]);
  expect(readFileSync(join(f.leaf, '.spider', 'project.db'), 'utf8')).toBe('foreign fixture database');
  expect(readFileSync(join(f.leaf, 'tracked.txt'), 'utf8')).toBe('existing work');
  expect(await claimMoveFolder(input)).toEqual(folder);
  expect(await withProvedMoveFolder(input, folder, 0n, () => {}, async () => 'verified')).toBe('verified');
});


it('re-proves an interrupted sibling claim when the checkout disappears', async () => {
  const f = fixture(); mkdirSync(join(f.leaf, '.git'), { recursive: true });
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, box: 'box.fixture.invalid', policy };
  const folder = await claimMoveFolder(input);
  renameSync(f.leaf, `${f.leaf}-old`);
  expect(await claimMoveFolder(input)).toEqual(folder);
  renameSync(folder.path, `${folder.path}-old`);
  await expect(claimMoveFolder(input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
});

it('creates a deleted sibling again for a later move', async () => {
  const f = fixture(); mkdirSync(join(f.leaf, '.git'), { recursive: true });
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, box: 'box.fixture.invalid', policy };
  const folder = await claimMoveFolder(input);
  rmSync(folder.path, { recursive: true });
  await expect(claimMoveFolder(input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const later = { ...input, request: { ...input.request, moveId: 'later' as RelocateId } };
  await expect(claimMoveFolder(later)).resolves.toMatchObject({ path: folder.path });
  expect(readdirSync(folder.path)).toEqual([]); expect(readdirSync(f.leaf)).toEqual(['.git']);
});

it('never switches to a sibling when an earlier claimed folder is replaced by a checkout', async () => {
  const f = fixture(); await claimMoveFolder(f.input);
  renameSync(f.leaf, `${f.leaf}-old`); mkdirSync(join(f.leaf, '.git'), { recursive: true });
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  await expect(claimMoveFolder({ ...f.input, policy })).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.parent).sort()).toEqual(['fixture', 'fixture-old']);
});

it('refuses an occupied sibling rather than adopting it', async () => {
  const f = fixture(); mkdirSync(join(f.leaf, '.git'), { recursive: true });
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const name = 'fixture-roam-19931eac';
  const neighbor = join(f.parent, name); mkdirSync(neighbor); writeFileSync(join(neighbor, 'foreign'), 'keep');
  await expect(claimMoveFolder({ ...f.input, policy })).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readFileSync(join(neighbor, 'foreign'), 'utf8')).toBe('keep');
});

it('does not adopt a competing mkdir after reservation', async () => {
  const f = fixture(); fake.fault = 'compete';
  const before: string[] = [];
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
  expect(readdirSync(f.leaf)).toEqual(before);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.leaf)).toEqual(before);
});
it('leaves a non-empty competing mkdir unchanged', async () => {
  const f = fixture(); fake.fault = 'compete-content';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
  expect(readdirSync(f.leaf)).toEqual(['foreign']);
  expect(readFileSync(join(f.leaf, 'foreign'), 'utf8')).toBe('keep');
});
it('serializes same and different store claims and reuses a proved folder', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, policy };
  const [a, b] = await Promise.all([claimMoveFolder(input), claimMoveFolder({ ...input, request: { ...input.request, moveId: 'other' as RelocateId } })]);
  expect(a).toEqual(b); expect(readdirSync(f.leaf)).toEqual([]);
  expect(statSync(f.leaf).mode & 0o7777).toBe(0o700);
  expect(statSync(f.leaf).uid).toBe(process.getuid!());
  const other = { ...input, request: { ...input.request, stores: ['worktree:other:worktree', 'repo:other'] as const } };
  const separated = await claimMoveFolder(other);
  expect(separated.path).not.toBe(a.path);
  expect(readdirSync(separated.path)).toEqual([]);
  expect(await claimMoveFolder(other)).toEqual(separated);
  expect(await claimMoveFolder(input)).toEqual(a);
});
it('accepts a paired store identity with colons in its existing repo key', async () => {
  const start = vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === process.pid ? 'fixture-process' : null);
  onTestFinished(() => { start.mockRestore(); });
  const f = fixture();
  const request = { ...f.input.request, stores: ['worktree:fixture:origin:worktree', 'repo:fixture:origin'] as const };
  await expect(claimMoveFolder({ ...f.input, request })).resolves.toMatchObject({ path: f.leaf });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).stores).toEqual(request.stores);
});
it('serializes competing claims with different store keys', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[a-z0-9-]+' }] };
  const input = { ...f.input, policy };
  const other = { ...input, request: { ...input.request, stores: ['worktree:other:worktree', 'repo:other'] as const } };
  const [first, second] = await Promise.all([claimMoveFolder(input), claimMoveFolder(other)]);
  expect(first.path).not.toBe(second.path);
  expect(readdirSync(first.path)).toEqual([]);
  expect(readdirSync(second.path)).toEqual([]);
  expect(await claimMoveFolder(input)).toEqual(first);
  expect(await claimMoveFolder(other)).toEqual(second);
});
it('serializes concurrent claims for the same case-folded name', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: '[A-Za-z]+' }] };
  const inputs = ['Fixture', 'fixture'].map(name => ({
    ...f.input, policy, request: { ...f.input.request, moveId: name as RelocateId, logicalPath: ['src', name] as const },
  }));
  const results = await Promise.allSettled(inputs.map(claimMoveFolder));
  expect(readdirSync(join(f.input.root, 'roam', 'move-folder-locks', 'locks'))).toHaveLength(1);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'destination-folder-similar' } });
  expect(readdirSync(f.parent)).toHaveLength(1);
  expect(readdirSync(join(f.input.root, 'roam', 'move-folders'))).toHaveLength(1);
});
it('removes only the created directory when a lookalike appears during mkdir', async () => {
  const f = fixture(); fake.fault = 'lookalike-after-create';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-similar' });
  expect(readdirSync(f.parent)).toEqual([lookalike]);
  expect(readFileSync(join(f.parent, lookalike, 'foreign'), 'utf8')).toBe('keep');
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
});
it('preserves a replaced directory when a lookalike appears during mkdir', async () => {
  const f = fixture(); fake.fault = 'lookalike-and-replace';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-similar' });
  expect(readdirSync(f.leaf)).toEqual([]);
  expect(readdirSync(f.leaf + '-old')).toEqual([]);
  expect(readFileSync(join(f.parent, lookalike, 'foreign'), 'utf8')).toBe('keep');
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
});
it('does not publish a leaf replaced during the post-create parent listing', async () => {
  const f = fixture(); fake.fault = 'replace-after-create';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
  expect(readdirSync(f.leaf)).toEqual([]);
  expect(readdirSync(f.leaf + '-old')).toEqual([]);
});
it('refuses a setgid parent before reserving or creating its leaf', async () => {
  const f = fixture();
  chmodSync(f.parent, 0o2700);
  expect(statSync(f.parent).mode & 0o7777).toBe(0o2700);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-parent-setgid' });
  expect(readdirSync(f.parent)).toEqual([]);
  expect(() => lstatSync(f.record)).toThrow(code('ENOENT'));
});
it('refuses a parent owned by another user', async () => {
  const f = fixture(); fake.fault = 'foreign-parent-owner';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({
    code: 'destination-parent-foreign',
    message: `The folder ${f.parent} on box belongs to someone else. No workspace files were changed.`,
  });
  expect(readdirSync(f.parent)).toEqual([]);
  expect(() => lstatSync(f.record)).toThrow(code('ENOENT'));
});
it.each([
  { writer: 'group', mode: 0o770 },
  { writer: 'others', mode: 0o707 },
])('refuses a parent writable by $writer', async ({ mode }) => {
  const f = fixture();
  chmodSync(f.parent, mode);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-parent-foreign' });
  expect(readdirSync(f.parent)).toEqual([]);
  expect(() => lstatSync(f.record)).toThrow(code('ENOENT'));
});
it('does not fall back when a more specific approved parent is unpinned', async () => {
  const f = fixture(); const nested = join(f.parent, 'nested'); mkdirSync(nested);
  const specific = { path: nested, dev: f.input.policy.approvedParents[0].dev, ino: '1', namePattern: '[a-z]+' };
  const input = { ...f.input, request: { ...f.input.request, logicalPath: ['src', 'nested', 'fixture'] as const }, policy: { ...f.input.policy, approvedParents: [...f.input.policy.approvedParents, specific] } };
  await expect(claimMoveFolder(input)).rejects.toMatchObject({ code: 'destination-parent-missing' });
  expect(readdirSync(nested)).toEqual([]);
});
it.each([
  { fault: 'before', systemCode: 'EIO' },
  { fault: 'mkdir-no-space', systemCode: 'ENOSPC' },
])('preserves $systemCode in a typed mkdir refusal', async ({ fault, systemCode }) => {
  const f = fixture(); fake.fault = fault;
  const result = claimMoveFolder(f.input);
  await expect(result).rejects.toBeInstanceOf(MoveRefusal);
  await expect(result).rejects.toMatchObject({
    code: 'destination-folder-create-failed', systemCode,
    message: expect.stringContaining(systemCode),
  });
  expect(readdirSync(f.parent)).toEqual([]);
});
it('reclaims an absent reservation for different stores', async () => {
  const f = fixture(); fake.fault = 'before';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-create-failed', systemCode: 'EIO' });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
  expect(readdirSync(f.parent)).toEqual([]);

  const request = { ...f.input.request, moveId: 'retry' as RelocateId, stores: ['worktree:next:worktree', 'repo:next'] as const };
  await expect(claimMoveFolder({ ...f.input, request })).resolves.toMatchObject({ path: f.leaf });
  expect(readdirSync(f.leaf)).toEqual([]);
  expect(JSON.parse(readFileSync(f.record, 'utf8'))).toMatchObject({ state: 'proven', moveId: 'retry', stores: request.stores, retired: [] });
});
it('retires an absent proven folder when different stores claim the path', async () => {
  const f = fixture();
  const first = await claimMoveFolder(f.input);
  rmSync(f.leaf, { recursive: true });
  const request = { ...f.input.request, moveId: 'next' as RelocateId, stores: ['worktree:next:worktree', 'repo:next'] as const };
  await expect(claimMoveFolder({ ...f.input, request })).resolves.toMatchObject({ path: f.leaf });
  expect(readdirSync(f.leaf)).toEqual([]);
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record).toMatchObject({ state: 'proven', moveId: 'next', stores: request.stores });
  expect(record.retired).toEqual([expect.objectContaining({ state: 'retired', dev: first.dev, ino: first.ino, stores: f.input.request.stores })]);
});
it('refuses an unproved or replaced directory without changing it', async () => {
  const f = fixture(); fake.fault = 'after';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-create-failed', systemCode: 'EIO' });
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.leaf)).toEqual(['foreign']);
  rmSync(f.leaf, { recursive: true }); await claimMoveFolder(f.input);
  renameSync(f.leaf, f.leaf + '-old'); mkdirSync(f.leaf); writeFileSync(join(f.leaf, 'foreign'), 'keep');
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.leaf)).toEqual(['foreign']);
});
it.each([
  { label: '0755 directory', fault: 'swap-before-stat-mode', kind: 'empty' },
  { label: 'non-empty directory', fault: 'swap-before-stat-content', kind: 'content' },
  { label: 'symlink', fault: 'swap-before-stat-link', kind: 'link' },
  { label: 'directory with special mode bits', fault: 'swap-before-stat-special', kind: 'empty' },
])('does not adopt a $label replaced before the first identity read', async ({ fault, kind }) => {
  const f = fixture(); fake.fault = fault;
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined();
  if (kind === 'link') {
    expect(lstatSync(f.leaf).isSymbolicLink()).toBe(true);
    expect(readlinkSync(f.leaf)).toBe('fixture-foreign');
  } else {
    expect(lstatSync(f.leaf).isDirectory()).toBe(true);
  }
  expect(readdirSync(f.leaf)).toEqual(kind === 'empty' ? [] : ['foreign']);
  if (kind !== 'empty') expect(readFileSync(join(f.leaf, 'foreign'), 'utf8')).toBe('keep');
});
it('refuses a first identity read owned by another uid', async () => {
  const f = fixture(); fake.fault = 'uid-after-create';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined();
  expect(readdirSync(f.leaf)).toEqual([]);
});
it('refuses when it cannot read the newly created directory', async () => {
  const f = fixture(); fake.fault = 'read-leaf-error';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined();
  expect(readdirSync(f.leaf)).toEqual([]);
});
it('names and leaves the possibly stray folder when the parent moves after mkdir', async () => {
  const f = fixture(); fake.fault = 'move-parent-after-create';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-parent-missing', message: expect.stringContaining(f.leaf) });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined();
  expect(readdirSync(f.parent)).toEqual([]);
  expect(readdirSync(f.parent + '-moved')).toEqual(['fixture']);
  expect(readdirSync(join(f.parent + '-moved', 'fixture'))).toEqual([]);
});
it.each([
  { timing: 'parent moves with mode change', fault: 'move-parent-and-change-mode', mode: 0o755 },
  { timing: 'parent moves after pin', fault: 'move-parent-after-leaf-open', mode: 0o700 },
])('names and leaves the possibly stray folder when $timing', async ({ fault, mode }) => {
  const f = fixture(); fake.fault = fault;
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-parent-missing', message: expect.stringContaining(f.leaf) });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined();
  expect(readdirSync(f.parent)).toEqual([]);
  expect(readdirSync(f.parent + '-moved')).toEqual(['fixture']);
  const stray = join(f.parent + '-moved', 'fixture');
  expect(readdirSync(stray)).toEqual([]); expect(statSync(stray).mode & 0o7777).toBe(mode);
});
it('does not publish a replaced leaf after creation', async () => {
  const f = fixture(); fake.fault = 'swap-after-stat';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(JSON.parse(readFileSync(f.record, 'utf8')).state).toBe('reserved');
  expect(readdirSync(f.leaf)).toEqual([]);
});
it('does not reuse a leaf replaced while its identity is checked', async () => {
  const f = fixture(); await claimMoveFolder(f.input); fake.fault = 'swap-after-stat';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  expect(readdirSync(f.leaf)).toEqual([]);
});
it.each([{ state: 'new', proven: false }, { state: 'proven', proven: true }])('refuses a $state leaf when the pinned inode differs from the first identity', async ({ proven }) => {
  const f = fixture(); const original = proven ? await claimMoveFolder(f.input) : undefined;
  fake.fault = 'swap-around-open';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  if (original) expect(record).toMatchObject({ state: 'proven', dev: original.dev, ino: original.ino });
  else { expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined(); }
  expect(readdirSync(f.leaf)).toEqual([]); expect(readdirSync(f.leaf + '-foreign')).toEqual([]);
  expect(statSync(f.leaf).ino).not.toBe(statSync(f.leaf + '-foreign').ino);
});
it.each([{ state: 'new', proven: false }, { state: 'proven', proven: true }])('refuses a $state leaf when its name changes after the pin', async ({ proven }) => {
  const f = fixture(); const original = proven ? await claimMoveFolder(f.input) : undefined;
  fake.fault = 'swap-after-open';
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-exists' });
  const record = JSON.parse(readFileSync(f.record, 'utf8'));
  if (original) expect(record).toMatchObject({ state: 'proven', dev: original.dev, ino: original.ino });
  else { expect(record.state).toBe('reserved'); expect(record.dev).toBeUndefined(); expect(record.ino).toBeUndefined(); }
  expect(readdirSync(f.leaf)).toEqual([]); expect(readdirSync(f.leaf + '-old')).toEqual([]);
  expect(statSync(f.leaf).ino).not.toBe(statSync(f.leaf + '-old').ino);
});
it('names the existing lookalike in the folder refusal', async () => {
  const f = fixture(); mkdirSync(join(f.parent, 'Fixture'));
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-folder-similar', message: expect.stringContaining('Fixture') });
});
it('explains when the name pattern blocks a fallback beside an existing folder', async () => {
  const f = fixture(); mkdirSync(f.leaf);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({
    code: 'destination-name-unsafe', message: expect.stringContaining('does not allow the generated folder name'),
  });
  expect(readdirSync(f.leaf)).toEqual([]);
});
it('keeps a missing protected folder absent when the fallback name is disallowed', async () => {
  const f = fixture();
  await expect(claimMoveFolder({ ...f.input, policy: { ...f.input.policy, protectedEntries: [f.leaf] } })).rejects.toMatchObject({
    code: 'destination-name-unsafe', message: expect.stringContaining('does not allow the generated folder name'),
  });
  expect(readdirSync(f.parent)).toEqual([]);
});
it('applies each policy alternative to the whole folder name', async () => {
  const f = fixture();
  const policy = { ...f.input.policy, approvedParents: [{ ...f.input.policy.approvedParents[0], namePattern: 'fix|ture' }] };
  await expect(claimMoveFolder({ ...f.input, policy })).rejects.toMatchObject({ code: 'destination-name-unsafe' });
  expect(readdirSync(f.parent)).toEqual([]);
  const request = { ...f.input.request, logicalPath: ['src', 'fix'] as const };
  await expect(claimMoveFolder({ ...f.input, policy, request })).resolves.toMatchObject({ path: join(f.parent, 'fix') });
});
it('names the path that exceeds the allowed depth', async () => {
  const f = fixture();
  await expect(claimMoveFolder({ ...f.input, request: { ...f.input.request, logicalPath: ['src', 'fixture', 'nested'] } })).rejects.toMatchObject({
    code: 'destination-parent-missing',
    message: `The folder ${join(f.leaf, 'nested')} on box exceeds the allowed depth. No workspace files were changed.`,
  });
});
it('names the missing approved parent and how to retry', async () => {
  const f = fixture(); rmSync(f.parent, { recursive: true });
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({
    code: 'destination-parent-missing',
    message: `The folder ${f.parent} does not exist on box. Ask the box owner to create or approve it, then retry. No workspace files were changed.`,
  });
});
it('reports an unsafe move policy directory as a policy refusal', async () => {
  const f = fixture(); chmodSync(join(f.input.root, 'roam'), 0o770);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({
    code: 'destination-policy-missing', message: 'The local move policy is missing, unsafe, or unapproved.',
  });
  expect(readdirSync(f.parent)).toEqual([]);
});
it('refuses a required-override fallback if its name is disallowed', async () => {
  const f = fixture();
  await expect(claimMoveFolder({ ...f.input, policy: { ...f.input.policy, requireOverride: [{ repoKey: 'repo' }] } })).rejects.toMatchObject({
    code: 'destination-name-unsafe', message: expect.stringContaining('does not allow the generated folder name'),
  });
  expect(readdirSync(f.parent)).toEqual([]);
});
it('refuses a symlink substituted for the approved parent', async () => {
  const f = fixture(); renameSync(f.parent, f.parent + '-old'); symlinkSync(f.parent + '-old', f.parent);
  await expect(claimMoveFolder(f.input)).rejects.toMatchObject({ code: 'destination-parent-missing' });
  expect(readdirSync(f.parent + '-old')).toEqual([]);
});
it.each([['darwin', true], ['linux', false]] as const)('compares a return folder saved before a restart on %s', (platform, accepted) => {
  const f = fixture(), st = statSync(f.parent, { bigint: true });
  // macOS can number the same volume differently after a restart.
  const origin = { machineId: 'hub', folder: { path: f.parent, dev: String(st.dev + 1n), ino: String(st.ino) }, file: 'session' };
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    if (accepted) expect(verifyNativeReturn(origin)).toEqual(origin.folder);
    else expect(() => verifyNativeReturn(origin)).toThrow('no longer matches');
    expect(() => verifyNativeReturn({ ...origin, folder: { ...origin.folder, ino: String(st.ino + 1n) } })).toThrow('no longer matches');
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
it('rejects a missing or replaced native return folder', () => {
  const f = fixture(); const st = statSync(f.parent, { bigint: true });
  const origin = { machineId: 'hub', folder: { path: f.parent, dev: String(st.dev), ino: String(st.ino) }, file: 'session' };
  expect(verifyNativeReturn(origin)).toEqual(origin.folder);
  renameSync(f.parent, f.parent + '-old'); mkdirSync(f.parent);
  const refused = expect.objectContaining({
    code: 'return-folder-missing',
    message: `The original folder ${f.parent} on hub is missing or no longer matches. No workspace files were changed.`,
  });
  expect(() => verifyNativeReturn(origin)).toThrow(refused);
  rmSync(f.parent, { recursive: true });
  expect(() => verifyNativeReturn(origin)).toThrow(refused);
});
