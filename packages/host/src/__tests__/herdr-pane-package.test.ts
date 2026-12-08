// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { open, rename, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { PANE_PACKAGE_FILES } from '../../../herdr/src/panes/package-layout.js';
import { panePackageKey, parsePanePackageHeader, readPanePackage } from '../herdr/pane-package.js';

const paths = PANE_PACKAGE_FILES;
const body = (path: string) => Buffer.from(`fixture ${path}\n`);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
async function installedPackage() {
  const base = resolve('.spider/scratch/pane-package-tests');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'p-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dist/herdr'), { recursive: true });
  await Promise.all(paths.map(path => writeFile(join(root, path), body(path))));
  return root;
}

test('keys the sorted manifest, not just the endpoint', async () => {
  const a = '0'.repeat(64), b = 'f'.repeat(64);
  const rows = [{ path: 'Z', size: 2, sha256: a }, { path: 'a', size: 4, sha256: b }];
  const reversed = [...rows].reverse();
  const expected = hash(`[["Z",2,"${a}"],["a",4,"${b}"]]`);
  expect(panePackageKey(reversed)).toBe(expected);
  expect(reversed).toEqual([rows[1], rows[0]]);

  const root = await installedPackage();
  const before = await readPanePackage(root);
  const next = join(root, 'viewer-next');
  await writeFile(next, 'changed companion');
  await rename(next, join(root, 'dist/herdr/viewer.mjs'));
  const after = await readPanePackage(root);
  expect(after.header.packageKey).not.toBe(before.header.packageKey);
  expect(after.endpointDigest).toBe(before.endpointDigest);
});

test('frame contains exactly the files the source runs', async () => {
  const root = await installedPackage();
  await writeFile(join(root, 'dist/herdr/extra.mjs'), 'ignored');
  mkdirSync(join(root, 'node_modules'));
  await writeFile(join(root, 'node_modules/addon.node'), 'not shipped');
  const { header, stdin, endpointDigest } = await readPanePackage(root);
  expect(header.files.map(f => f.path)).toEqual([
    'dist/herdr/pane-endpoint.mjs', 'dist/herdr/remote-runtime.mjs',
    'dist/herdr/viewer-pi.mjs', 'dist/herdr/viewer.mjs', 'package.json',
  ]);
  expect(stdin.length).toBe(4 + Buffer.byteLength(JSON.stringify(header)) + header.files.reduce((sum, f) => sum + f.size, 0));
  expect(endpointDigest).toBe(hash(body('dist/herdr/pane-endpoint.mjs')));
  const headerBytes = Buffer.from(JSON.stringify(header));
  expect(stdin.readUInt32BE(0)).toBe(headerBytes.length);
  expect(stdin.subarray(4, 4 + headerBytes.length)).toEqual(headerBytes);
  expect(parsePanePackageHeader(JSON.parse(headerBytes.toString()))).toEqual(header);
  let offset = 4 + headerBytes.length;
  for (const { path, size, sha256 } of header.files) {
    expect(size).toBe(body(path).length);
    expect(stdin.subarray(offset, offset + size)).toEqual(body(path));
    expect(sha256).toBe(hash(body(path)));
    offset += size;
  }
  expect(offset).toBe(stdin.length);
  await unlink(join(root, 'dist/herdr/viewer.mjs'));
  await expect(readPanePackage(root)).rejects.toMatchObject({ code: 'pane-package-source-invalid' });
});

test.each(['file', 'dist', 'dist/herdr'])('refuses a linked %s in the source build', async target => {
  const root = await installedPackage();
  const path = join(root, target === 'file' ? 'dist/herdr/viewer.mjs' : target);
  const moved = join(root, 'moved');
  await rename(path, moved);
  await symlink(moved, path);
  await expect(readPanePackage(root)).rejects.toMatchObject({ code: 'pane-package-source-invalid' });
});

test('refuses a source file replaced between opening and reading', async () => {
  const root = await installedPackage();
  const viewer = 'dist/herdr/viewer.mjs', replacement = join(root, 'viewer-next');
  await writeFile(replacement, Buffer.alloc(body(viewer).length, 'x'));
  let opened = 0;
  const frame = readPanePackage(root, async (path: Parameters<typeof open>[0], flags: Parameters<typeof open>[1]) => {
    const handle = await open(path, flags);
    if (++opened === paths.length) {
      try { await rename(replacement, join(root, viewer)); }
      catch (error) { await handle.close(); throw error; }
    }
    return handle;
  });
  await expect(frame).rejects.toMatchObject({ code: 'pane-package-source-invalid' });
});

test('rejects a sparse input that would exceed the whole-frame limit', async () => {
  const root = await installedPackage();
  await truncate(join(root, 'dist/herdr/viewer.mjs'), 6 * 1024 * 1024);
  await expect(readPanePackage(root)).rejects.toMatchObject({ code: 'pane-package-too-large' });
});

test('rejects headers that do not describe exactly one bounded frame', () => {
  const files = paths.map(path => ({ path, size: 0, sha256: hash('') }));
  const header = { version: 1, packageKey: panePackageKey(files), files };
  const withFirst = (patch: Record<string, unknown>) => [{ ...files[0], ...patch }, ...files.slice(1)];
  const extra = [...files, { path: 'dist/herdr/cli.mjs', size: 0, sha256: hash('') }].sort((a, b) => a.path < b.path ? -1 : 1);
  expect(() => parsePanePackageHeader({ ...header, files: extra, packageKey: panePackageKey(extra) })).toThrow('pane-package-invalid');
  const invalidFiles = [files.slice(1), [...files].reverse(), withFirst({ path: files[1].path }),
    withFirst({ extra: true }), withFirst({ size: -1 }), withFirst({ size: 1.5 }),
    withFirst({ size: Number.MAX_SAFE_INTEGER + 1 }), withFirst({ sha256: hash('').toUpperCase() })];
  for (const value of [null, [], { ...header, version: 2 }, { ...header, extra: true },
    { ...header, packageKey: '0'.repeat(64) }, ...invalidFiles.map(files => ({ ...header, files }))]) {
    expect(() => parsePanePackageHeader(value)).toThrow('pane-package-invalid');
  }
  const over = withFirst({ size: 6 * 1024 * 1024 - 4 }) as typeof files;
  expect(() => parsePanePackageHeader({ ...header, files: over, packageKey: panePackageKey(over) })).toThrow('pane-package-too-large');
});
