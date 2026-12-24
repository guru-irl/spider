import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { readUsageServerLock } from '../../host/src/usage/server-lock';
import { copy } from './deploy-min-data';
import type { Site } from './deploy-min-site';

type State = { file: string; phase: 'backing-up' | 'ready' | 'running' | 'changed' | 'restoring' | 'restored' | 'safe' };
const stateFile = (site: Site) => join(site.dir, 'usage-state.json');
const backupFile = (site: Site) => join(site.dir, 'backup/usage.db');
function state(site: Site): State | undefined {
  try {
    const value = JSON.parse(readFileSync(stateFile(site), 'utf8')) as State;
    if (!value || typeof value.file !== 'string' || !isAbsolute(value.file) ||
      !['backing-up', 'ready', 'running', 'changed', 'restoring', 'restored', 'safe'].includes(value.phase)) throw Error('invalid');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw Error('Cannot read usage recovery state');
  }
}
function save(site: Site, value: State): void {
  const file = stateFile(site), temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, file);
}
export function usageWarnings(site: Site): string[] {
  try { const rows: unknown = JSON.parse(readFileSync(join(site.dir, 'usage-warnings.json'), 'utf8')); return Array.isArray(rows) ? rows.filter((s): s is string => typeof s === 'string') : []; }
  catch { return []; }
}
function warn(site: Site, reason: string): void {
  const script = join(site.pkg, 'scripts/usage-upgrade.mjs').replaceAll("'", "'\\''");
  const message = `${site.alias}: usage ${reason}; stop Spider, back up the files, then run node '${script}' --backed-up`;
  console.warn(message);
  try {
    const file = join(site.dir, 'usage-warnings.json'), temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify([...new Set([...usageWarnings(site), message])]), { mode: 0o600 }); renameSync(temp, file);
  } catch { /* A full disk must not turn a warning into a deploy failure. */ }
}

/** Stop only the dashboard whose recorded birth identity still matches. */
export async function stopUsageDashboard(site: Site, limit = 10_000): Promise<void> {
  const file = join(site.root, 'usage-server/lock.json');
  if (!existsSync(file)) {
    if ([`${file}.guard`, join(site.root, 'usage-server/startup.json')].some(existsSync)) warn(site, 'dashboard may still be starting');
    return;
  }
  try {
    const lock = await readUsageServerLock(file);
    if (!lock?.processIdentity) throw Error('cannot identify dashboard');
    const identity = () => { const value = processStartIdentity(lock.pid); return value && (process.platform === 'linux' ? value.slice(6) : value.replace(/^posix:/, 'ps-utc:')); };
    if (identity() !== lock.processIdentity) throw Error('cannot identify dashboard');
    process.kill(lock.pid, 'SIGTERM');
    const end = Date.now() + limit;
    while (identity() === lock.processIdentity && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    if (identity() === lock.processIdentity) throw Error('dashboard did not exit');
  } catch (error) { warn(site, `dashboard stop failed: ${error instanceof Error ? error.message : String(error)}`); }
}

export function backupUsage(site: Site): void {
  if (site.trial) { console.log(`${site.alias}: trial usage conversion skipped`); return; }
  if (existsSync(stateFile(site))) return;
  let preparing = false;
  try {
    const file = realpathSync(join(site.root, 'usage.db'));
    save(site, { file, phase: 'backing-up' }); preparing = true;
    if (['lock.json', 'lock.json.guard', 'startup.json'].some(name => existsSync(join(site.root, 'usage-server', name))))
      throw Error('dashboard may still be running or starting');
    const check = () => { const held = holders(file); if (held) throw Error(held); };
    check(); copy(file, backupFile(site)); check();
    save(site, { file, phase: 'ready' });
  } catch (error) {
    let cleanup = '';
    if (preparing) try { for (const suffix of ['', '-wal', '-shm']) rmSync(backupFile(site) + suffix, { force: true }); }
    catch { cleanup = '; partial backup could not be removed'; }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(join(site.root, 'usage.db'))) console.log(`${site.alias}: usage missing`);
    else warn(site, `backup failed: ${(error as NodeJS.ErrnoException).code ?? String(error)}${cleanup}`);
  }
}

// A restore must not overwrite an open SQLite image, including either sidecar.
function holders(file: string): string | undefined {
  if (!existsSync(file)) return 'open-check-failed';
  const paths = ['', '-wal', '-shm'].map(suffix => file + suffix).filter(existsSync);
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(existsSync);
  if (!lsof) return 'open-check-unavailable';
  const result = spawnSync(lsof, ['-w', '-n', '-t', '-f', '--', ...paths], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
  if (result.error || ![0, 1].includes(result.status ?? -1) || result.stderr.trim()) return 'open-check-failed';
  const pids = result.stdout.trim();
  if (pids && !/^\d+(?:\s+\d+)*$/.test(pids)) return 'open-check-failed';
  if (pids) return `held by PID ${pids.replace(/\s+/g, ', ')}`;
}

export function restoreUsage(site: Site): void {
  const current = state(site);
  if (!current || ['backing-up', 'ready', 'safe', 'restored'].includes(current.phase)) return;
  if (current.phase === 'running') { warn(site, 'conversion interrupted; child exit is unconfirmed, backup retained'); throw Error('Usage conversion child exit is unconfirmed'); }
  const held = holders(current.file);
  if (held) { save(site, { ...current, phase: 'safe' }); warn(site, `restore skipped: ${held}; backup retained`); return; }
  save(site, { ...current, phase: 'restoring' });
  for (const suffix of ['-wal', '-shm']) rmSync(current.file + suffix, { force: true });
  copy(backupFile(site), current.file, true);
  save(site, { ...current, phase: 'restored' });
}

const childScript = `import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); const value = typeof m.upgradeUsage === 'function' ? m.upgradeUsage(process.argv[2]) : {status:'unavailable'}; process.stdout.write(JSON.stringify(value));`;
export function convertUsage(site: Site, limit = 300_000): void {
  const current = state(site);
  if (!current || site.trial) return;
  if (current.phase === 'backing-up') { if (!usageWarnings(site).length) warn(site, 'backup interrupted; conversion skipped'); return; }
  if (current.phase === 'running') { warn(site, 'conversion interrupted; child exit is unconfirmed, backup retained'); throw Error('Usage conversion child exit is unconfirmed'); }
  if (current.phase === 'restoring') { restoreUsage(site); return; }
  if (current.phase !== 'ready') return;
  try { save(site, { ...current, phase: 'running' }); }
  catch { warn(site, 'conversion skipped: cannot record its start'); return; }
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript, join(site.pkg, 'dist/extension.js'), current.file],
    { encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
  let result: { status?: string; reason?: string } = {}, reason = '';
  if ((child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') reason = 'conversion timeout';
  else if (child.error || child.status !== 0) reason = `conversion child exit ${child.status ?? child.signal ?? 'failed'}`;
  else try { result = JSON.parse(child.stdout); } catch { reason = 'unreadable conversion output'; }
  if (!reason && !['missing', 'current', 'upgraded', 'failed', 'unavailable'].includes(result?.status ?? '')) reason = 'unreadable conversion output';
  if (result?.status === 'failed') reason = `conversion failed: ${typeof result.reason === 'string' ? result.reason : 'unknown'}`;
  const safe = result?.status === 'unavailable' || result?.status === 'missing' ||
    result?.status === 'failed' && ['locked', 'open-check-unavailable', 'open-check-failed'].includes(result.reason ?? '');
  try { save(site, { ...current, phase: safe ? 'safe' : reason ? 'restoring' : 'changed' }); }
  catch { warn(site, 'conversion result could not be recorded; backup retained'); throw Error('Usage conversion result could not be recorded'); }
  if (reason) { warn(site, reason); if (!safe) restoreUsage(site); }
  else console.log(`${site.alias}: usage ${result.status === 'unavailable' ? 'upgrade unavailable; skipped' : result.status}`);
}
