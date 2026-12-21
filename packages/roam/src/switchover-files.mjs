import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

async function regularOwned(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Refusing unsafe switchover file');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function writeAtomic(file, text) {
  await regularOwned(file);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(file), `.${randomUUID()}.stage`);
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, file);
  const directory = await open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Fixture/file-pointer adapter. A maintainer supplies the actual release activator. */
export function filesystemSwitchoverPorts(activeFile) {
  const read = async file => await regularOwned(file) ? readFile(file, 'utf8') : null;
  return { read, writeAtomic,
    async compareAndSwap(file, expected, next) {
      // Pi's file settings storage uses proper-lockfile with realpath:false.
      // Its lock is the exclusive directory beside the settings file.
      const lock = file + '.lock';
      try { await mkdir(lock, { mode: 0o700 }); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Error(`Settings lock held; retry switchover: ${file}`);
        throw error;
      }
      try {
        if (await read(file) !== expected) return false;
        await writeAtomic(file, next);
        return true;
      } finally { await rmdir(lock); }
    },
    async backup(file, text) {
      if (await regularOwned(file)) {
        if (await readFile(file, 'utf8') !== text) throw new Error('Backup does not match original settings');
        return;
      }
      const handle = await open(file, 'wx', 0o600);
      try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    },
    async validateRelease(release) {
      for (const file of ['dist/extension.js', 'dist/intercom/broker.mjs']) if (!await regularOwned(join(resolve(release), file))) throw new Error('Incomplete spider release');
    },
    async activeRelease() { const value = await read(activeFile); return value === null ? null : JSON.parse(value); },
    async activate(release) { await writeAtomic(activeFile, JSON.stringify(release)); },
  };
}
