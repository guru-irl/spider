// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { entries } from '../../../../scripts/assert-bundle-herdr.mjs';
import { HerdrError } from '../../../herdr/src/client/parse.js';

export type PanePackageFile = { path: string; size: number; sha256: string };
export type PanePackageHeader = { version: 1; packageKey: string; files: PanePackageFile[] };
export type PanePackage = { header: PanePackageHeader; endpointDigest: string; stdin: Buffer };

export const PANE_PACKAGE_PATHS: readonly string[] = Object.freeze([...entries.map(name => `dist/herdr/${name}`), 'package.json'].sort());
export const PANE_PACKAGE_MARKER = '.complete.json';
export const PANE_PACKAGE_LIMIT: number = 6 * 1024 * 1024;
export const PANE_PACKAGE_HEADER_LIMIT = 4096;
const ENDPOINT = 'dist/herdr/pane-endpoint.mjs';
const HEX = /^[a-f0-9]{64}$/;
const EMPTY_DIGEST = '0'.repeat(64);
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const invalidHeader = () => new HerdrError('pane-package-invalid', 'pane-package-invalid');
const invalidSource = () => new HerdrError('pane-package-source-invalid', 'pane-package-source-invalid');
const tooLarge = () => new HerdrError('pane-package-too-large', 'pane-package-too-large');

export function panePackageKey(files: readonly PanePackageFile[]): string {
  const sorted = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return hash(JSON.stringify(sorted.map(({ path, size, sha256 }) => [path, size, sha256])));
}

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function checkFrameSize(headerSize: number, bodySize: number): void {
  if (headerSize > PANE_PACKAGE_HEADER_LIMIT || 4 + headerSize + bodySize > PANE_PACKAGE_LIMIT) throw tooLarge();
}

export function parsePanePackageHeader(value: unknown): PanePackageHeader {
  if (!hasKeys(value, ['version', 'packageKey', 'files']) || value.version !== 1 ||
    typeof value.packageKey !== 'string' || !HEX.test(value.packageKey) ||
    !Array.isArray(value.files) || value.files.length !== PANE_PACKAGE_PATHS.length) throw invalidHeader();
  const rows: unknown[] = value.files;
  const files = PANE_PACKAGE_PATHS.map((path, index): PanePackageFile => {
    const row = rows[index];
    if (!hasKeys(row, ['path', 'size', 'sha256']) || row.path !== path ||
      typeof row.size !== 'number' || !Number.isSafeInteger(row.size) || row.size < 0 ||
      typeof row.sha256 !== 'string' || !HEX.test(row.sha256)) throw invalidHeader();
    return { path, size: row.size, sha256: row.sha256 };
  });
  if (panePackageKey(files) !== value.packageKey) throw invalidHeader();
  const header: PanePackageHeader = { version: 1, packageKey: value.packageKey, files };
  checkFrameSize(Buffer.byteLength(JSON.stringify(header)), files.reduce((total, row) => total + row.size, 0));
  return header;
}

export async function readPanePackage(packageRoot: string, openFile: typeof open = open): Promise<PanePackage> {
  const handles: FileHandle[] = [];
  const identities: { dev: bigint; ino: bigint; size: bigint }[] = [];
  try {
    const root = await realpath(packageRoot);
    for (const part of ['dist', 'dist/herdr']) if (!(await lstat(join(root, part))).isDirectory()) throw invalidSource();
    if (!constants.O_NOFOLLOW) throw invalidSource();
    let bodySize = 0;
    const files: PanePackageFile[] = [];
    for (const path of PANE_PACKAGE_PATHS) {
      const handle = await openFile(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      handles.push(handle);
      const info = await handle.stat({ bigint: true });
      const size = Number(info.size);
      if (!info.isFile() || !Number.isSafeInteger(size) || size < 0) throw invalidSource();
      bodySize += size;
      if (bodySize > PANE_PACKAGE_LIMIT - 4) throw tooLarge();
      identities.push(info);
      files.push({ path, size, sha256: EMPTY_DIGEST });
    }
    const header: PanePackageHeader = { version: 1, packageKey: EMPTY_DIGEST, files };
    // Digest fields have fixed widths. Reserve the exact header size before reading bodies.
    const headerSize = Buffer.byteLength(JSON.stringify(header));
    checkFrameSize(headerSize, bodySize);
    const stdin = Buffer.alloc(4 + headerSize + bodySize);
    stdin.writeUInt32BE(headerSize);
    let offset = 4 + headerSize;
    const extra = Buffer.alloc(1);
    for (const [index, file] of files.entries()) {
      const handle = handles[index], body = stdin.subarray(offset, offset + file.size);
      let read = 0;
      while (read < body.length) {
        const { bytesRead } = await handle.read(body, read, body.length - read, null);
        if (!bytesRead) throw invalidSource();
        read += bytesRead;
      }
      if ((await handle.read(extra, 0, 1, null)).bytesRead) throw invalidSource();
      file.sha256 = hash(body);
      offset += body.length;
    }
    // A rename can replace a pathname while its open handle still reads old bytes.
    for (const [index, file] of files.entries()) {
      const current = await lstat(join(root, file.path), { bigint: true });
      const opened = identities[index];
      if (current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size) throw invalidSource();
    }
    header.packageKey = panePackageKey(files);
    stdin.write(JSON.stringify(header), 4, headerSize, 'utf8');
    return { header, endpointDigest: files.find(file => file.path === ENDPOINT)!.sha256, stdin };
  } catch (error) {
    if (error instanceof HerdrError) throw error;
    throw invalidSource();
  } finally {
    await Promise.allSettled(handles.map(handle => handle.close()));
  }
}
