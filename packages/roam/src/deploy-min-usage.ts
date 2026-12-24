import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDbReadOnly, openSqliteRaw } from '@spider/db-core';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { USAGE_SCHEMA_VERSION } from '../../host/src/usage/schema';
import { readUsageServerLock } from '../../host/src/usage/server-lock';
import type { Site } from './deploy-min-site';
const suffixes = ['', '-wal', '-shm'], backup = (site: Site) => join(site.dir, 'backup/usage/usage.db');
export function usageWarnings(site: Site): string[] {
  try { const rows: unknown = JSON.parse(readFileSync(join(site.dir, 'usage-warnings.json'), 'utf8')); return Array.isArray(rows) ? rows.filter((s): s is string => typeof s === 'string') : []; }
  catch { return []; }
}
function warn(site: Site, reason: string, restoring = false): void {
  const script = join(site.pkg, 'scripts/usage-upgrade.mjs').replaceAll("'", "'\\''");
  const message = restoring ? `${site.alias}: usage restore ${reason}; backup: ${backup(site)}; stop Spider and repair usage; inspect with ls -l '${dirname(backup(site)).replaceAll("'", "'\\''")}'` :
    `${site.alias}: usage ${reason}; stop Spider, back up the files, then run node '${script}' --backed-up`;
  console.warn(message);
  try { const file = join(site.dir, 'usage-warnings.json'), temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify([...new Set([...usageWarnings(site), message])]), { mode: 0o600 }); renameSync(temp, file);
  } catch { /* Optional usage warnings must not fail the deploy. */ }
}
export async function stopUsageDashboard(site: Site, limit = 10_000): Promise<void> {
  const file = join(site.root, 'usage-server/lock.json'); if (!existsSync(file)) return;
  try {
    const lock = await readUsageServerLock(file); if (!lock) throw Error('cannot identify dashboard');
    const identity = () => { const value = processStartIdentity(lock.pid); return value && (process.platform === 'linux' ? value.slice(6) : value.replace(/^posix:/, 'ps-utc:')); };
    const current = identity(); if (!current) return; if (!lock.processIdentity) throw Error('cannot identify dashboard');
    if (current !== lock.processIdentity) return;
    process.kill(lock.pid, 'SIGTERM'); const end = Date.now() + limit;
    while (identity() === lock.processIdentity && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    if (identity() === lock.processIdentity) throw Error('dashboard did not exit');
  } catch (error) { warn(site, `dashboard stop failed: ${error instanceof Error ? error.message : String(error)}`); }
}
function holders(file: string): void {
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(existsSync); if (!lsof) throw Error('open-check-unavailable (install lsof first)');
  const result = spawnSync(lsof, ['-w', '-n', '-t', '-f', '--', ...suffixes.map(s => file + s).filter(existsSync)], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
  if (result.error || ![0, 1].includes(result.status ?? -1) || result.stderr.trim() || !/^(?:\d+(?:\s+\d+)*)?$/.test(result.stdout.trim())) throw Error('open-check-failed');
  if (result.stdout.trim()) throw Error(`held by PID ${result.stdout.trim().replace(/\s+/g, ', ')}`);
}
function version(file: string): number {
  const db = openDbReadOnly(file, { busyTimeoutMs: 0 }); if (!db) throw Error('file missing');
  try { return Number(db.pragma('user_version')); } finally { db.close(); }
}
function checkpoint(file: string, check = false): void {
  accessSync(file, constants.W_OK); const db = openSqliteRaw(file, { fileMustExist: true, timeout: 0 });
  try { if (check && db.pragma('integrity_check(1)', { simple: true }) !== 'ok') throw Error('backup integrity check failed');
    const rows = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]; if (rows[0]?.busy) throw Error('checkpoint busy');
  } finally { db.close(); }
  if (existsSync(file + '-wal') && statSync(file + '-wal').size) throw Error('checkpoint incomplete');
}
function room(file: string, dir: string, copy: boolean): void {
  const bytes = copy ? suffixes.reduce((sum, s) => sum + (existsSync(file + s) ? statSync(file + s).size : 0), 0) : 0;
  const free = (path: string) => { const s = statfsSync(path); return Number(s.bavail) * Number(s.bsize); };
  const reserve = 3_200_000_000; // Upgrade plus space for the remaining deploy steps.
  if (statSync(file).dev === statSync(dir).dev ? free(dir) < bytes + reserve : free(dir) < bytes + 1_000_000_000 || free(file) < reserve) throw Error('insufficient free space for usage backup and conversion');
}
const stamp = (file: string) => suffixes.slice(0, 2).map(s => { const v = statSync(file + s, { bigint: true, throwIfNoEntry: false }); return v && `${v.ino}:${v.size}:${v.mtimeNs}`; }).join('|');
function copyUsage(from: string, to: string, clone: boolean): void {
  for (const s of suffixes) if (existsSync(from + s)) {
    if (!clone || process.platform !== 'darwin') copyFileSync(from + s, to + s);
    else { const result = spawnSync('/bin/cp', ['-c', from + s, to + s], { timeout: 300_000, killSignal: 'SIGKILL' });
      if (result.error || result.status !== 0) throw result.error ?? Error(`clone failed: ${result.status}`); }
  }
}
const childScript = `import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); if (process.ppid !== Number(process.argv[3])) process.exit(1); const value = typeof m.upgradeUsage === 'function' ? m.upgradeUsage(process.argv[2]) : {status:'unavailable'}; process.stdout.write(JSON.stringify(value));`;
export function convertUsage(site: Site, limit = 300_000): void {
  if (site.trial) { console.log(`${site.alias}: trial usage conversion skipped`); return; }
  let temp = ''; try {
    const path = join(site.root, 'usage.db'); if (!statSync(path, { throwIfNoEntry: false })) { console.log(`${site.alias}: usage missing`); return; }
    const file = realpathSync(path), saved = backup(site);
    let current: number; try { current = version(file); } catch (error) { holders(file); throw error; }
    if (current === USAGE_SCHEMA_VERSION) { console.log(`${site.alias}: usage current`); return; }
    if (current > USAGE_SCHEMA_VERSION) throw Error(`unsupported version ${current}`);
    holders(file); room(file, site.dir, !existsSync(saved));
    if (!existsSync(saved)) {
      temp = mkdtempSync(join(site.dir, 'backup/.usage-')); const before = stamp(file);
      copyUsage(file, join(temp, 'usage.db'), true); holders(file);
      if (stamp(file) !== before) throw Error('usage changed while copying');
      renameSync(temp, dirname(saved)); temp = '';
    } else if (version(saved) !== current) throw Error('backup version differs from live file');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript, join(site.pkg, 'dist/extension.js'), file, String(process.pid)],
      { encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    if (child.error || child.status !== 0) throw Error((child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? 'conversion timeout' : `conversion child exit ${child.status ?? child.signal ?? 'failed'}`);
    let result: { status?: string; reason?: string }; try { result = JSON.parse(child.stdout); } catch { throw Error('unreadable conversion output'); }
    if (!['missing', 'current', 'upgraded'].includes(result?.status ?? '')) throw Error(result?.status === 'failed' ? `conversion failed: ${result.reason ?? 'unknown'}` : 'upgrade unavailable or unreadable conversion output');
    console.log(`${site.alias}: usage ${result.status}`);
  } catch (error) { warn(site, error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? error.message}` : String(error)); }
  finally { if (temp) try { rmSync(temp, { recursive: true, force: true }); } catch { /* Keep partial backup private. */ } }
}
export function restoreUsage(site: Site): void {
  const saved = backup(site); if (site.trial) return;
  let temp = ''; try {
    if (!statSync(saved, { throwIfNoEntry: false })) return; const file = realpathSync(join(site.root, 'usage.db')); holders(file);
    if (version(file) <= version(saved)) return;
    temp = mkdtempSync(join(dirname(file), '.usage-restore-')); const staged = join(temp, 'usage.db');
    copyUsage(saved, staged, false); checkpoint(staged, true);
    if (version(staged) !== version(saved)) throw Error('backup version check failed');
    const fd = openSync(staged, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
    holders(file); checkpoint(file); // Preserve the newer version if interrupted before the rename.
    for (const s of ['-wal', '-shm']) rmSync(file + s, { force: true }); renameSync(staged, file);
  } catch (error) { warn(site, error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? error.message}` : String(error), true); }
  finally { if (temp) try { rmSync(temp, { recursive: true, force: true }); } catch { /* Keep the backup for manual recovery. */ } }
}
