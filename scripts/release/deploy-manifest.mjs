import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseBuildId, readEmbeddedBoxPiPin } from '../build-id.mjs';
import { SCHEMA_VERSION } from '../../packages/db-core/src/schema-version.ts';
import { RELEASE_ENTRIES } from '../../packages/roam/src/release-request.ts';

const MAX_ARCHIVE = 256 * 1024 * 1024;
const MAX_UNPACKED = 512 * 1024 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Read and validate one inode, then confirm the name still refers to it.
export function readBounded(file, limit) {
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(file) !== file) throw new Error('unsafe-input');
  const parent = dirname(file), parentBefore = lstatSync(parent, { bigint: true });
  if (!parentBefore.isDirectory() || (typeof process.getuid === 'function' && parentBefore.uid !== BigInt(process.getuid())) ||
      (process.platform !== 'win32' && (parentBefore.mode & 0o7777n) !== 0o700n)) throw new Error('unsafe-input');
  const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const openedDir = fstatSync(directory, { bigint: true });
    if (openedDir.dev !== parentBefore.dev || openedDir.ino !== parentBefore.ino) throw new Error('input-changed');
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit) ||
        (typeof process.getuid === 'function' && before.uid !== BigInt(process.getuid())) ||
        (process.platform !== 'win32' && (before.mode & 0o7777n) !== 0o600n)) throw new Error('unsafe-input');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error('input-changed');
      const bytes = readFileSync(fd);
      const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true }), parentAfter = lstatSync(parent, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || named.dev !== before.dev ||
          named.ino !== before.ino || named.nlink !== 1n || bytes.length !== Number(before.size) ||
          parentAfter.dev !== parentBefore.dev || parentAfter.ino !== parentBefore.ino || parentAfter.mode !== parentBefore.mode ||
          parentAfter.uid !== parentBefore.uid || realpathSync(file) !== file) throw new Error('input-changed');
      return bytes;
    } finally { closeSync(fd); }
  } finally { closeSync(directory); }
}

function entries(bytes) {
  if (bytes.length > MAX_ARCHIVE) throw new Error('archive-too-large');
  const tar = gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED });
  const files = new Map(), names = new Set();
  let extendedPath, ended = false;
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (tar.length - offset < 1024 || (tar.length - offset) % 512 !== 0 || !tar.subarray(offset).every(byte => byte === 0)) throw new Error('invalid-archive');
      ended = true; break;
    }
    const text = (start, length) => {
      const field = header.subarray(start, start + length), end = field.indexOf(0);
      return decode(end < 0 ? field : field.subarray(0, end));
    };
    const number = (start, length) => {
      const raw = text(start, length).trim();
      if (!/^[0-7]*$/.test(raw)) throw new Error('invalid-archive');
      return parseInt(raw || '0', 8);
    };
    const checksum = number(148, 8);
    let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    const size = number(124, 12), type = text(156, 1);
    if (sum !== checksum || !Number.isSafeInteger(size) || offset + 512 + size > tar.length) throw new Error('invalid-archive');
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (type === 'x') {
      if (extendedPath !== undefined) throw new Error('invalid-archive');
      let at = 0;
      while (at < body.length) {
        const space = body.indexOf(32, at), lengthText = decode(body.subarray(at, space));
        if (space < at || !/^[1-9][0-9]*$/.test(lengthText)) throw new Error('invalid-archive');
        const length = Number(lengthText), end = at + length;
        if (!Number.isSafeInteger(length) || end > body.length || end <= space + 2 || body[end - 1] !== 10) throw new Error('invalid-archive');
        const record = decode(body.subarray(space + 1, end - 1)), eq = record.indexOf('=');
        if (eq < 1) throw new Error('invalid-archive');
        const key = record.slice(0, eq), value = record.slice(eq + 1);
        if (key === 'path') { if (extendedPath !== undefined) throw new Error('invalid-archive'); extendedPath = value; }
        else if (!['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key)) throw new Error('invalid-archive');
        at = end;
      }
    } else {
      const prefix = text(345, 155), raw = extendedPath ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
      extendedPath = undefined;
      const name = type === '5' && raw.endsWith('/') ? raw.slice(0, -1) : raw;
      if (!(name === 'package' && type === '5') && (!name.startsWith('package/') || name.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('invalid-archive');
      if (/[\\\u0000-\u001f\u007f]/.test(name) || names.has(name)) throw new Error('invalid-archive');
      names.add(name);
      if (type === '' || type === '0') files.set(name.slice(8), Buffer.from(body));
      else if (type !== '5' || size !== 0) throw new Error('invalid-archive');
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended || extendedPath !== undefined) throw new Error('invalid-archive');
  return files;
}

export function parseStrictJson(bytes, reviver) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes), value = JSON.parse(text, reviver), scopes = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') scopes.push(new Set());
    else if (text[i] === '[') scopes.push(null);
    else if (text[i] === '}' || text[i] === ']') scopes.pop();
    else if (text[i] === '"') {
      let end = i + 1;
      while (end < text.length) {
        if (text[end] === '\\') { end += 2; continue; }
        if (text[end] === '"') break;
        end++;
      }
      let next = end + 1; while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] === ':') {
        const key = JSON.parse(text.slice(i, end + 1)), keys = scopes.at(-1);
        if (!keys || keys.has(key)) throw new Error('release-json-invalid');
        keys.add(key);
      }
      i = end;
    }
  }
  return value;
}
export function inspectArchive(bytes) {
  const files = entries(bytes);
  const required = ['package.json', 'npm-shrinkwrap.json', 'dist/extension.js.ready', 'dist/roam/cli-main.mjs', ...RELEASE_ENTRIES];
  for (const name of required) if (!files.has(name)) throw new Error('release-entry-missing');
  const pkg = parseStrictJson(files.get('package.json')), lock = parseStrictJson(files.get('npm-shrinkwrap.json'));
  if (pkg?.name !== '@guru-irl/spider' || typeof pkg.version !== 'string' || lock?.name !== pkg.name || lock?.version !== pkg.version ||
      !lock.packages || typeof lock.packages !== 'object') throw new Error('release-package-invalid');
  const header = files.get('dist/extension.js').subarray(0, 16384).toString('utf8');
  const markers = [...header.matchAll(/^\/\/ (SPIDER_BUILD_ID=[^\r\n]+)$/gm)];
  const commits = [...header.matchAll(/^\/\/ SPIDER_BUILD_COMMIT=([^\r\n]+)$/gm)];
  const build = markers.length === 1 ? parseBuildId(markers[0][1]) : null;
  if (!build || build.dirty || build.sha === 'unknown' || build.version !== pkg.version || commits.length !== 1 ||
      !/^[0-9a-f]{40}$/.test(commits[0][1]) || !commits[0][1].startsWith(build.sha)) throw new Error('release-build-identity-unavailable');
  const readyBytes = files.get('dist/extension.js.ready');
  if (readyBytes.length > 4096 || readyBytes.toString('utf8').trim() !== markers[0][1]) throw new Error('release-ready-mismatch');
  const pi = readEmbeddedBoxPiPin(files.get('dist/roam/cli-main.mjs').toString('utf8'));
  if (!pi) throw new Error('release-pi-unavailable');
  const digestEntries = ['dist/roam/cli-main.mjs', 'dist/roam/cli.mjs'].map(path => ({ path, sha256: sha256(files.get(path)) }));
  const canonical = JSON.stringify({ entries: digestEntries.map(({ path, sha256 }) => ({ path, sha256 })), version: pkg.version });
  return { archiveSha256: sha256(bytes), releaseSha256: sha256(Buffer.from(canonical)),
    build: `${markers[0][1]}\nSPIDER_BUILD_COMMIT=${commits[0][1]}`, pi, lockSha256: sha256(files.get('npm-shrinkwrap.json')), files, header };
}

// Compare the packed bytes with the same source files whose modes are recorded.
export function sourceInventory(source, files) {
  if (!isAbsolute(source) || resolve(source) !== source || realpathSync(source) !== source || !lstatSync(source).isDirectory()) throw new Error('source-invalid');
  const entries = [];
  for (const path of [...files.keys()].sort()) {
    const file = join(source, path), wanted = files.get(path);
    if (!file.startsWith(source + '/') || realpathSync(file) !== file) throw new Error('source-invalid');
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(wanted.length)) throw new Error('source-invalid');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('input-changed');
      const contents = readFileSync(fd), after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
      if (!contents.equals(wanted) || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
          before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
          after.dev !== named.dev || after.ino !== named.ino || named.nlink !== 1n || realpathSync(file) !== file) throw new Error('input-changed');
      entries.push({ path, size: contents.length, sha256: sha256(contents), exec: (before.mode & 0o111n) !== 0n });
    } finally { closeSync(fd); }
  }
  return entries;
}

// The entry list is approval-bound; never infer a missing flag from staged modes.
export function validateManifestEntries(files, entries) {
  if (!Array.isArray(entries) || entries.length !== files.size || entries.length > 20000) throw new Error('manifest-invalid');
  let previous = '';
  for (const row of entries) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).sort().join(',') !== 'exec,path,sha256,size' ||
        typeof row.path !== 'string' || row.path <= previous || !files.has(row.path) || typeof row.exec !== 'boolean' ||
        !Number.isSafeInteger(row.size) || row.size < 0 || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('manifest-invalid');
    const content = files.get(row.path);
    if (content.length !== row.size || sha256(content) !== row.sha256) throw new Error('manifest-mismatch');
    previous = row.path;
  }
}

export function manifestInventorySha256(entries) {
  if (!Array.isArray(entries)) throw new Error('manifest-invalid');
  return sha256(Buffer.from(JSON.stringify(entries.map(({ path, size, sha256, exec }) => ({ path, size, sha256, exec })))));
}

export async function writeDeployManifest(tgz, verifiedAt, sourceRoot) {
  if (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0) throw new Error('invalid-readiness');
  const { files, header: _header, ...identity } = inspectArchive(readBounded(tgz, MAX_ARCHIVE));
  const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const git = args => execFileSync('git', args, { cwd: source, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 }).trim();
  const commit = identity.build.split('\n')[1].slice('SPIDER_BUILD_COMMIT='.length);
  if (git(['rev-parse', '--verify', 'HEAD^{commit}']) !== commit ||
      git(['show', 'HEAD:packages/db-core/src/schema-version.ts']) !== readFileSync(resolve(source, 'packages/db-core/src/schema-version.ts'), 'utf8').trim()) {
    throw new Error('release-source-mismatch');
  }
  const entries = sourceInventory(sourceRoot ?? source, files);
  const bytes = Buffer.from(JSON.stringify({ version: 1, ...identity, readyAt: verifiedAt, schema: SCHEMA_VERSION, entries }));
  const handle = await open(`${tgz}.deploy.json`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  const directory = await open(dirname(tgz), constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
  if (!readBounded(`${tgz}.deploy.json`, bytes.length).equals(bytes)) throw new Error('input-changed');
}
