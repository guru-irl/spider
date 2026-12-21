// SPDX-License-Identifier: MIT
import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';

export async function privateCacheBase(temp) {
  const uid = process.getuid?.();
  const parent = await realpath(temp);
  const parentInfo = await lstat(parent);
  if (uid !== undefined && (parentInfo.mode & 0o022) && !(parentInfo.mode & 0o1000)) {
    throw new Error('Test-bundle temporary parent is not private or sticky');
  }
  const base = join(parent, `spider-test-bundles-${uid ?? 'user'}`);
  try { await mkdir(base, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(base);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0 || (info.mode & 0o700) !== 0o700))) {
    throw new Error('Test-bundle cache base is not private');
  }
  return base;
}

export async function hashInputs(root, paths, extra) {
  const hash = createHash('sha256');
  const add = value => { const bytes = Buffer.from(value); hash.update(`${bytes.length}:`); hash.update(bytes); };
  add('test-bundle-inputs-v1'); add(extra);
  async function visit(path, name, ancestors) {
    const info = await lstat(path);
    add(name); add(String(info.mode & 0o777));
    if (info.isSymbolicLink()) {
      add('link'); add(await readlink(path));
      const target = await realpath(path);
      if (ancestors.has(target)) throw new Error('Cyclic test-bundle input');
      await visit(target, `${name}/target`, new Set([...ancestors, target]));
    } else if (info.isDirectory()) {
      add('directory');
      for (const child of (await readdir(path)).sort()) await visit(join(path, child), `${name}/${child}`, ancestors);
    } else if (info.isFile()) {
      add('file'); add(await readFile(path));
    } else throw new Error('Unsupported test-bundle input');
  }
  for (const path of [...paths].sort()) {
    const absolute = resolve(root, path), name = relative(root, absolute);
    if (!name || name === '..' || name.startsWith('../') || isAbsolute(name)) throw new Error('Invalid test-bundle input path');
    await visit(absolute, name, new Set());
  }
  return hash.digest('hex');
}

export async function workspaceFingerprint(root, paths, extra) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args, '--', ...paths], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  const index = git('ls-files', '--stage', '-z');
  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const hash = createHash('sha256');
  hash.update('test-bundle-workspace-v1\0').update(process.version).update('\0').update(extra).update('\0').update(index).update(status);
  for (const file of ['package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    if (paths.includes(file)) hash.update(`\0${file}\0`).update(await readFile(join(root, file)));
  }
  const records = status.toString('utf8').split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const name = record.slice(3), path = resolve(root, name);
    if (record[0] === 'R' || record[1] === 'R' || record[0] === 'C' || record[1] === 'C') i++;
    try {
      const info = await lstat(path);
      hash.update('\0').update(name).update('\0');
      if (info.isSymbolicLink()) hash.update(await readlink(path));
      else if (info.isFile()) hash.update(await readFile(path));
      else throw new Error('Unsupported dirty test-bundle input');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const dir of ['', 'packages/host/src/usage/web']) {
    let names;
    try { names = await readdir(join(root, dir)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of names.filter(name => name === '.env' || name.startsWith('.env.')).sort()) {
      hash.update('\0').update(dir).update('/').update(name).update('\0').update(await readFile(join(root, dir, name)));
    }
  }
  return hash.digest('hex');
}

export async function runFingerprint({ root, paths, cacheRoot, run, extra }) {
  const key = createHash('sha256').update(JSON.stringify(['fingerprint-v1', root, paths, run, extra, process.version])).digest('hex');
  const directory = await cachedBuild({ cacheRoot, key, build: async out => {
    await writeFile(join(out, 'fingerprint'), await workspaceFingerprint(root, paths, extra));
  } });
  return readFile(join(directory, 'fingerprint'), 'utf8');
}

export async function writeBuildStamp(stamp, output, key) {
  const digest = await hashInputs(dirname(output), [basename(output)], 'test-bundle-output');
  await mkdir(dirname(stamp), { recursive: true });
  const temporary = `${stamp}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify({ key, digest })); await rename(temporary, stamp); }
  finally { await rm(temporary, { force: true }); }
}

export async function stampedBuild(stamp, output, key) {
  try {
    const saved = JSON.parse(await readFile(stamp, 'utf8'));
    if (saved.key !== key) return;
    const digest = await hashInputs(dirname(output), [basename(output)], 'test-bundle-output');
    if (saved.digest === digest) return output;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

async function exists(path) {
  try { await access(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}
function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      return fields[19] ? `linux:${fields[19]}` : null;
    }
    const value = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    return value ? `ps:${value}` : null;
  } catch { return null; }
}

// SQLite guards lock transitions, not the build. Its kernel lock is released on
// process death, including death during a stale-owner takeover or release.
async function guarded(root, key, work) {
  const db = new Database(join(root, `${key}.sqlite`), { timeout: 0 });
  try {
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) { if (error.code !== 'SQLITE_BUSY') throw error; await delay(50); }
    }
    try { const result = await work(); db.exec('ROLLBACK'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}
async function lock(root, key, dest) {
  const path = join(root, `${key}.lock`);
  for (;;) {
    const result = await guarded(root, key, async () => {
      if (await exists(dest)) return { done: true };
      let stale;
      if (await exists(path)) {
        let owner;
        try {
          const value = JSON.parse(await readFile(join(path, 'owner'), 'utf8'));
          owner = typeof value === 'number' ? { pid: value } : value;
        } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
        if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && alive(owner.pid)) {
          const current = processStart(owner.pid);
          if (!owner.start || !current || owner.start === current) return {};
        }
        stale = join(root, `.stale-${randomUUID()}`);
        await rename(path, stale);
      }
      await mkdir(path);
      await writeFile(join(path, 'owner'), JSON.stringify({ pid: process.pid, start: processStart(process.pid) }));
      return { held: path, stale };
    });
    if (result.stale) await rm(result.stale, { recursive: true, force: true });
    if (result.done || result.held) return result.held;
    await delay(50);
  }
}

export async function cachedBuild({ cacheRoot, key, build }) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid test-bundle cache key');
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const dest = join(cacheRoot, key);
  if (await exists(dest)) return dest;
  const held = await lock(cacheRoot, key, dest);
  if (!held) return dest;
  try {
    const staging = await mkdtemp(join(held, 'build-'));
    try {
      await build(staging);
      await rename(staging, dest);
    } finally { await rm(staging, { recursive: true, force: true }); }
    return dest;
  } finally {
    const released = join(cacheRoot, `.released-${randomUUID()}`);
    await guarded(cacheRoot, key, () => rename(held, released));
    await rm(released, { recursive: true, force: true });
  }
}
