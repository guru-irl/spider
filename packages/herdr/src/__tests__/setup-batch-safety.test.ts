// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, lstat, mkdir, readdir, readFile, rmdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { applyFiles, atomicWrite, digest, prepareBackups, prepareModDirectories, readJournal, rejectSymlinks, snapshot } from '../setup/backup.js';
import { beginRunCheckpoint, recordCheckpointIntents, recordCheckpointWrites } from '../setup/checkpoint.js';
import { createClientFixture } from './testutil.js';

const skipPosix = process.platform === 'win32';

test.skipIf(skipPosix)('rejectSymlinks and snapshot still refuse a leaf symlink when verifiedParent is passed', async () => {
  const f = await createClientFixture();
  try {
    const dir = join(f.root, 'dir'), target = join(f.root, 'real.txt'), linkPath = join(dir, 'leaf.txt');
    await mkdir(dir, { recursive: true });
    await writeFile(target, 'real');
    await symlink(target, linkPath);
    await expect(rejectSymlinks(linkPath, dir)).rejects.toMatchObject({ code: 'destination-symlink' });
    await expect(snapshot(linkPath, dir)).rejects.toMatchObject({ code: 'destination-symlink' });
    // Even if verifiedParent equals path itself, the leaf is still checked.
    await expect(rejectSymlinks(linkPath, linkPath)).rejects.toMatchObject({ code: 'destination-symlink' });
  } finally { await f.close(); }
});

test.skipIf(skipPosix)('rejectSymlinks falls back to a full ancestor walk when verifiedParent is not an ancestor', async () => {
  const f = await createClientFixture();
  try {
    const realDir = join(f.root, 'real'), linkDir = join(f.root, 'link'), unrelated = join(f.root, 'other');
    await mkdir(realDir, { recursive: true });
    await mkdir(unrelated, { recursive: true });
    await symlink(realDir, linkDir);
    await expect(rejectSymlinks(join(linkDir, 'file.txt'), unrelated)).rejects.toMatchObject({ code: 'destination-symlink' });
  } finally { await f.close(); }
});

test('atomicWrite with a verifiedParent fails cleanly when the parent was removed and creates it when unmatched', async () => {
  const f = await createClientFixture();
  try {
    const missing = join(f.root, 'gone'), nested = join(f.root, 'created', 'sub');
    await mkdir(missing, { recursive: true });
    await rmdir(missing);
    await expect(atomicWrite(join(missing, 'a.txt'), Buffer.from('x'), 0o600, null, false, false, missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await atomicWrite(join(nested, 'b.txt'), Buffer.from('ok'), 0o600, null, false, false, f.root);
    expect(await readFile(join(nested, 'b.txt'), 'utf8')).toBe('ok');
  } finally { await f.close(); }
});

test.skipIf(skipPosix)('applyFiles refuses a symlinked subdirectory inside an independent mod stage without publishing', async () => {
  const f = await createClientFixture();
  try {
    const home = join(f.root, 'app-home'), mods = join(home, 'mods'), modDir = join(mods, 'spider-icons'), root = join(f.root, 'setup');
    const outside = join(f.root, 'outside');
    await mkdir(mods, { recursive: true });
    await mkdir(outside, { recursive: true });
    const files = [
      { path: join(modDir, 'mod.json'), expected: null, bytes: Buffer.from('{"place":"none"}\n') },
      { path: join(modDir, 'icons', 'a.svg'), expected: null, bytes: Buffer.from('<svg/>') },
    ];
    const journal = await readJournal(root);
    await prepareBackups(root, files, journal);
    await prepareModDirectories(root, home, files, journal);
    const stage = journal.modStages![0]!;
    await rmdir(join(stage.path, 'icons'));
    await symlink(outside, join(stage.path, 'icons'));
    await expect(applyFiles(root, files, journal)).rejects.toMatchObject({ code: 'destination-symlink' });
    await expect(lstat(modDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(outside)).toEqual([]);
  } finally { await f.close(); }
});

test('applyFiles publishes a staged mod even when the journal retains a retired after:null entry under it', async () => {
  const f = await createClientFixture();
  try {
    const home = join(f.root, 'app-home'), mods = join(home, 'mods'), modDir = join(mods, 'spider-retired'), root = join(f.root, 'setup');
    await mkdir(mods, { recursive: true });
    const files = [
      { path: join(modDir, 'mod.json'), expected: null, bytes: Buffer.from('{"place":"none"}\n') },
      { path: join(modDir, 'main.js'), expected: null, bytes: Buffer.from('export default 1;\n') },
    ];
    const journal = await readJournal(root);
    await prepareBackups(root, files, journal);
    await prepareModDirectories(root, home, files, journal);
    journal.entries.push({ path: join(modDir, 'retired.js'), before: digest(Buffer.from('old')), after: null, backup: null, mode: 0o600 });
    await applyFiles(root, files, journal);
    expect(await readFile(join(modDir, 'main.js'), 'utf8')).toBe('export default 1;\n');
    await expect(lstat(join(modDir, 'retired.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await f.close(); }
});

test('beginRunCheckpoint records all nested missing directories when deduplicating shared ancestors', async () => {
  const f = await createClientFixture();
  try {
    const root = join(f.root, 'setup'), x = join(f.root, 'x'), a = join(x, 'a'), b = join(a, 'b');
    const cp = await beginRunCheckpoint(root, [join(a, 'f1.txt'), join(b, 'f2.txt'), join(a, 'f3.txt')]);
    const dirs = cp.runs[0]!.directories.map(d => d.path).sort();
    expect(dirs).toEqual([x, a, b].sort());
  } finally { await f.close(); }
});

test.skipIf(skipPosix)('recordCheckpointWrites refuses a recorded missing directory that became a symlink', async () => {
  const f = await createClientFixture();
  try {
    const root = join(f.root, 'setup'), targetDir = join(f.root, 'real-dir'), created = join(f.root, 'created'), file = join(f.root, 'other.txt');
    await mkdir(targetDir, { recursive: true });
    const cp = await beginRunCheckpoint(root, [join(created, 'nested.txt'), file]);
    await symlink(targetDir, created);
    await writeFile(file, 'written');
    await expect(recordCheckpointWrites(root, cp, [file])).rejects.toMatchObject({ code: 'destination-symlink' });
  } finally { await f.close(); }
});

test.skipIf(skipPosix)('recordCheckpointIntents preserves its original error if orphan cleanup fails', async () => {
  const f = await createClientFixture();
  try {
    const root = join(f.root, 'setup'), fileA = join(f.root, 'a.txt'), fileB = join(f.root, 'b.txt');
    const bytesA = Buffer.from('good-payload'), bytesB = Buffer.from('corrupt-target');
    const cp = await beginRunCheckpoint(root, [fileA, fileB]);
    const journal = await readJournal(root);
    // Pre-seed a corrupt blob for fileB so saveBlob throws backup-verification-failed,
    // and place a symlink at checkpoint.json so collectCheckpointBlobs would fail if unguarded.
    const backups = join(root, 'backups');
    await mkdir(backups, { recursive: true, mode: 0o700 });
    await writeFile(join(backups, 'checkpoint-' + digest(bytesB)), Buffer.from('wrong-bytes'), { mode: 0o600 });
    // Force a corrupt checkpoint.json only for GC (after beginRunCheckpoint wrote a valid one).
    await writeFile(join(root, 'checkpoint.json'), '{not-json');
    await chmod(join(root, 'checkpoint.json'), 0o600);
    await expect(recordCheckpointIntents(root, cp, [
      { path: fileA, bytes: bytesA, expected: null, mode: 0o600 },
      { path: fileB, bytes: bytesB, expected: null, mode: 0o600 },
    ], journal)).rejects.toMatchObject({ code: 'backup-verification-failed' });
  } finally { await f.close(); }
});
