import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { openDb, openDbReadOnly } from '@spider/db-core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { USAGE_MIGRATIONS } from '../../../host/src/usage/migrate';
import { HUB, nativeInput } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { usageProcessIdentity } from '../../../host/src/usage/server-runtime';
import * as siteModule from '../deploy-min-site';
import * as usageModule from '../deploy-min-usage';
import * as ownerModule from '../deploy-min-owner';
import type { Site } from '../deploy-min-site';

const operation = (name: string, ...args: unknown[]) => {
  const fn: unknown = Reflect.get(usageModule, name);
  if (typeof fn !== 'function') throw Error(`Missing usage operation ${name}`);
  return fn(...args);
};

function fixture(trial = false) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'usage-deploy-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'run'), pkg = join(root, 'package');
  mkdirSync(join(dir, 'backup'), { recursive: true }); mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"type":"module"}');
  const seed = join(root, 'seed.db'), db = openDb(seed);
  try {
    for (const migration of USAGE_MIGRATIONS.filter(m => m.version <= 7)) {
      db.exec(migration.sql); migration.apply?.(db.raw);
    }
    db.pragma('user_version=7');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (123,17,'wal-only')");
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(seed + suffix)) copyFileSync(seed + suffix, join(root, 'usage.db') + suffix);
  } finally { db.close(); }
  const site: Site = { root, dir, pkg, agentDir: root, trial, alias: 'site-a', machine: 'site-a', controller: '', run: 'test' };
  return { root, dir, pkg, site, file: join(root, 'usage.db'), backup: join(dir, 'backup/usage.db') };
}
async function dashboard(root: string, stubborn = false) {
  const signalFile = join(root, 'signal');
  const code = `const fs=require('node:fs'); process.on('SIGTERM',()=>{ fs.appendFileSync(${JSON.stringify(signalFile)},'x'); ${stubborn ? '' : 'process.exit(0)'} }); process.stdout.write('ready'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  });
  await once(child.stdout!, 'data');
  const identity = await usageProcessIdentity(child.pid!);
  expect(identity).toBeTruthy();
  const lockDir = join(root, 'usage-server'); mkdirSync(lockDir, { mode: 0o700 });
  const lock = join(lockDir, 'lock.json');
  writeFileSync(lock, JSON.stringify({ version: 1, instanceId: 'a'.repeat(32), secret: 'a'.repeat(43), pid: child.pid, port: 1234, processIdentity: identity }), { mode: 0o600 });
  return { child, lock, signalFile };
}
function moduleFor(pkg: string, body: string) {
  writeFileSync(join(pkg, 'dist/extension.js'), `import Database from 'better-sqlite3';\n${body}`);
}
const upgrade = `export function upgradeUsage(file) { const db = new Database(file); db.pragma('user_version=10'); db.close(); return {status:'upgraded',from:7,to:10,seconds:0,checked:true}; }`;
function contents(file: string) {
  const db = openDbReadOnly(file)!;
  try { return { version: db.pragma('user_version'), rows: db.prepare('SELECT ts,credits_used,raw FROM counter_snapshots').all() }; }
  finally { db.close(); }
}
function warning(dir: string) {
  try { return readFileSync(join(dir, 'usage-warnings.json'), 'utf8'); } catch { return ''; }
}

it('backs up WAL-only rows and converts the live v7 file', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site);
  expect(existsSync(f.backup + '-wal')).toBe(true);
  operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 10, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(contents(f.backup)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
});

it.each([
  ['failed status', `export function upgradeUsage(file) { const db=new Database(file); db.pragma('user_version=10'); db.close(); return {status:'failed',reason:'check-failed'}; }`, 'check-failed'],
  ['crash', `export function upgradeUsage(file) { const db=new Database(file); db.pragma('user_version=10'); db.close(); process.exit(7); }`, 'exit'],
  ['unreadable output', `export function upgradeUsage(file) { const db=new Database(file); db.pragma('user_version=10'); db.close(); return 'bad'; }`, 'output'],
  ['broken JSON', `export function upgradeUsage(file) { const db=new Database(file); db.pragma('user_version=10'); db.close(); process.stdout.write('broken'); return {status:'upgraded'}; }`, 'output'],
] as const)('restores all files after %s and records the reason and recovery command', (_label, body, reason) => {
  const f = fixture(); moduleFor(f.pkg, body); operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(warning(f.dir)).toContain(reason);
  expect(warning(f.dir)).toContain('site-a');
  expect(warning(f.dir)).toContain('usage-upgrade.mjs');
  expect(warning(f.dir)).toContain('--backed-up');
});

it('kills a converter that ignores SIGTERM, waits for exit and then restores', () => {
  const f = fixture();
  moduleFor(f.pkg, `import {writeFileSync} from 'node:fs'; export function upgradeUsage(file) { process.on('SIGTERM', () => {}); const db=new Database(file); db.pragma('user_version=10'); db.close(); writeFileSync(file+'.entered',String(process.pid)); for (;;) {} }`);
  operation('backupUsage', f.site); operation('convertUsage', f.site, 1000);
  expect(existsSync(f.file + '.entered')).toBe(true);
  const childPid = Number(readFileSync(f.file + '.entered', 'utf8'));
  expect(() => process.kill(childPid, 0)).toThrow();
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(warning(f.dir)).toMatch(/timeout/i);
});

it.each(['locked', 'open-check-unavailable', 'open-check-failed'])('leaves the live files alone after the pre-open failure %s', reason => {
  const f = fixture(); moduleFor(f.pkg, `export function upgradeUsage() { return {status:'failed',reason:${JSON.stringify(reason)}}; }`);
  operation('backupUsage', f.site);
  const before = ['', '-wal', '-shm'].map(suffix => readFileSync(f.file + suffix));
  operation('convertUsage', f.site);
  expect(['', '-wal', '-shm'].map(suffix => readFileSync(f.file + suffix))).toEqual(before);
  expect(warning(f.dir)).toContain(reason);
});

it.each(['current', 'missing'])('accepts a converter result of %s', status => {
  const f = fixture(); moduleFor(f.pkg, `export function upgradeUsage() { return {status:${JSON.stringify(status)}}; }`);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(log.mock.calls.flat().join(' ')).toContain(`usage ${status}`);
  expect(warning(f.dir)).toBe('');
});

it('skips the usage backup when an unregistered reader still holds the file', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const reader = openDbReadOnly(f.file)!;
  try {
    operation('backupUsage', f.site); operation('convertUsage', f.site);
    expect(existsSync(f.backup)).toBe(false);
    expect(warning(f.dir)).toContain(String(process.pid));
    expect(reader.pragma('user_version')).toBe(7);
  } finally { reader.close(); }
});

it('does not convert if a reader arrives while the usage backup is copied', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  const holder: { reader?: ReturnType<typeof openDbReadOnly> } = {};
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    original(from, to, flags);
    if (String(to) === f.backup) holder.reader = openDbReadOnly(f.file);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { holder.reader?.close(); spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(warning(f.dir)).toContain(String(process.pid));
  expect(holder.reader?.pragma('user_version')).toBe(7);
});

it('skips the usage backup when it cannot check for open files', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.existsSync;
  const spy = vi.spyOn(nodeFs, 'existsSync').mockImplementation(path =>
    ['/usr/sbin/lsof', '/usr/bin/lsof'].includes(String(path)) ? false : original(path));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toContain('open-check-unavailable');
  expect(contents(f.file).version).toBe(7);
});

it('removes a partial usage backup after the disk fills', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    original(from, to, flags);
    if (String(to) === f.backup) throw Object.assign(Error('full'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(existsSync(f.backup)).toBe(false);
  expect(contents(f.file).version).toBe(7);
  expect(warning(f.dir)).toContain('ENOSPC');
});

it('does not convert when the backup copy fails', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (String(to) === f.backup) throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(from, to, flags);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(7);
  expect(warning(f.dir)).toMatch(/backup.*(?:ENOSPC|full)/i);
});

it('skips a missing usage file without creating it', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  for (const suffix of ['', '-wal', '-shm']) rmSync(f.file + suffix, { force: true });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(existsSync(f.file)).toBe(false);
  expect(existsSync(f.backup)).toBe(false);
  expect(log.mock.calls.flat().join(' ')).toMatch(/usage.*missing/i);
});

it('keeps the original and logs that a trial skips usage', () => {
  const f = fixture(true); moduleFor(f.pkg, upgrade);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const before = ['', '-wal', '-shm'].map(suffix => readFileSync(f.file + suffix));
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(['', '-wal', '-shm'].map(suffix => readFileSync(f.file + suffix))).toEqual(before);
  expect(log.mock.calls.flat().join(' ')).toMatch(/trial.*usage.*skip/i);
});

it('skips an older package without an upgrade function', () => {
  const f = fixture(); moduleFor(f.pkg, 'export const older = true;');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(7);
  expect(log.mock.calls.flat().join(' ')).toMatch(/usage.*(?:skip|unavailable)/i);
});

it('restores the original WAL on rollback, even when called again', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(10);
  operation('restoreUsage', f.site); operation('restoreUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
});

it('does not overwrite the original backup when backup or conversion repeats', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  operation('restoreUsage', f.site);
  expect(existsSync(f.backup)).toBe(true);
  expect(contents(f.file).version).toBe(7);
  expect(contents(f.backup).version).toBe(7);
});

it('stops the detached dashboard once by its recorded identity', async () => {
  const f = fixture(), server = await dashboard(f.root);
  const exited = once(server.child, 'exit');
  await operation('stopUsageDashboard', f.site);
  expect(existsSync(server.signalFile)).toBe(true);
  expect(readFileSync(server.signalFile, 'utf8')).toBe('x');
  await exited;
});

it('does not signal a different dashboard process and skips its usage backup', async () => {
  const f = fixture(), server = await dashboard(f.root, true);
  const record = JSON.parse(readFileSync(server.lock, 'utf8'));
  writeFileSync(server.lock, JSON.stringify({ ...record, processIdentity: 'wrong' }));
  await operation('stopUsageDashboard', f.site, 300);
  operation('backupUsage', f.site);
  expect(existsSync(server.signalFile)).toBe(false);
  expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toMatch(/dashboard/i);
});

it('warns instead of killing a dashboard that does not exit', async () => {
  const f = fixture(), server = await dashboard(f.root, true);
  await operation('stopUsageDashboard', f.site, 300);
  expect(existsSync(server.signalFile)).toBe(true);
  expect(readFileSync(server.signalFile, 'utf8')).toBe('x');
  expect(server.child.signalCode).toBeNull();
  expect(warning(f.dir)).toMatch(/dashboard/i);
});

it('skips usage while a dashboard is still starting without a lock', async () => {
  const f = fixture();
  mkdirSync(join(f.root, 'usage-server'));
  writeFileSync(join(f.root, 'usage-server/startup.json'), '{}');
  await operation('stopUsageDashboard', f.site);
  operation('backupUsage', f.site);
  expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toMatch(/dashboard/i);
});

it('returns detached site warnings with the completed step reply', () => {
  const f = fixture(), module = join(f.pkg, 'step.mjs');
  writeFileSync(module, `import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; export async function runDeploySite(site) { writeFileSync(join(site.dir,'usage-warnings.json'),JSON.stringify(['site-a: usage check failed'])); }`);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', siteModule.stepScript, module, JSON.stringify(f.site), 'convert', 'token'], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('site-a: usage check failed');
  const parse: unknown = Reflect.get(ownerModule, 'usageReplyWarnings');
  expect(typeof parse).toBe('function');
  if (typeof parse === 'function') expect(parse(result.stdout)).toEqual(['site-a: usage check failed']);
});

it('repeats all site usage warnings next to the Complete line', () => {
  const lines: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { lines.push(args.join(' ')); });
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
  onTestFinished(() => { warn.mockRestore(); log.mockRestore(); });
  const finish: unknown = Reflect.get(ownerModule, 'completeDeploy');
  if (typeof finish === 'function') finish('run-1', {}, ['site-a: usage locked', 'site-b: usage timeout']);
  expect(lines).toEqual(['site-a: usage locked', 'site-b: usage timeout', 'Complete run-1 Stopped children: {}']);
});

it('fences a repeated step when an interrupted converter may still be alive', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('backupUsage', f.site);
  const stateFile = join(f.dir, 'usage-state.json');
  expect(existsSync(stateFile)).toBe(true);
  const previous = JSON.parse(readFileSync(stateFile, 'utf8'));
  writeFileSync(stateFile, JSON.stringify({ ...previous, phase: 'running' }));
  expect(() => operation('convertUsage', f.site)).toThrow(/child.*exit/i);
  expect(() => operation('restoreUsage', f.site)).toThrow(/child.*exit/i);
  expect(contents(f.file).version).toBe(7);
});

it('keeps recovery stopped when the usage state record is unreadable', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('backupUsage', f.site);
  writeFileSync(join(f.dir, 'usage-state.json'), '{');
  expect(() => operation('convertUsage', f.site)).toThrow(/usage.*state/i);
  expect(() => operation('restoreUsage', f.site)).toThrow(/usage.*state/i);
  expect(contents(f.file).version).toBe(7);
});

it('keeps recovery stopped if the conversion result cannot be recorded', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('backupUsage', f.site);
  const original = nodeFs.writeFileSync;
  const spy = vi.spyOn(nodeFs, 'writeFileSync').mockImplementation((path, data, options) => {
    if (String(path).includes('usage-state.json') && String(data).includes('"phase":"changed"'))
      throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(path, data, options);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => operation('convertUsage', f.site)).toThrow(/record/i);
  expect(() => operation('restoreUsage', f.site)).toThrow(/child.*exit/i);
  expect(warning(f.dir)).toMatch(/record/i);
});

it('warns and skips usage after a process dies during backup', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  writeFileSync(join(f.dir, 'usage-state.json'), JSON.stringify({ file: f.file, phase: 'backing-up' }));
  expect(() => { operation('backupUsage', f.site); operation('convertUsage', f.site); }).not.toThrow();
  expect(warning(f.dir)).toMatch(/backup.*interrupted/i);
  expect(contents(f.file).version).toBe(7);
});

it('does not convert later in the run after a backup failure', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (String(to) === f.backup) throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(from, to, flags);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site);
  spy.mockRestore(); syncBuiltinESMExports();
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(7);
  expect(warning(f.dir)).toMatch(/backup.*ENOSPC/i);
});

it('does not reuse a failed partial backup on replay', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (String(to) === f.backup + '-wal') throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(from, to, flags);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('backupUsage', f.site);
  expect(existsSync(f.file + '-wal')).toBe(true);
  spy.mockRestore(); syncBuiltinESMExports();
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  expect(existsSync(f.backup)).toBe(false);
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(warning(f.dir)).toMatch(/backup.*ENOSPC/i);
});

it('repeats a restore interrupted after newer sidecars were removed', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (String(to) === f.file) throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(from, to, flags);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => operation('restoreUsage', f.site)).toThrow(/full/);
  spy.mockRestore(); syncBuiltinESMExports();
  operation('restoreUsage', f.site); operation('restoreUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
});

it('retains the backup if a missing live file prevents a safe restore check', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  for (const suffix of ['', '-wal', '-shm']) rmSync(f.file + suffix, { force: true });
  operation('restoreUsage', f.site);
  expect(existsSync(f.file)).toBe(false);
  expect(existsSync(f.backup)).toBe(true);
  expect(warning(f.dir)).toContain('open-check-failed');
});

it('leaves converted usage untouched when the restore open check is unavailable', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  const original = nodeFs.existsSync;
  const spy = vi.spyOn(nodeFs, 'existsSync').mockImplementation(path =>
    ['/usr/sbin/lsof', '/usr/bin/lsof'].includes(String(path)) ? false : original(path));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('restoreUsage', f.site);
  expect(warning(f.dir)).toContain('open-check-unavailable');
  expect(contents(f.file).version).toBe(10);
});

it('continues the real data steps when only the usage backup is full', async () => {
  vi.stubEnv('GIT_CEILING_DIRECTORIES', process.env.SPIDER_GLOBAL_ROOT!);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture(), input = nativeInput(false), source = input.sources[0];
  moduleFor(f.pkg, upgrade);
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(f.file + suffix, join(source.globalRoot, 'usage.db') + suffix);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  try { global.exec('UPDATE roam_meta SET capture_enabled=1'); } finally { global.close(); }
  const site: Site = { ...f.site, root: source.globalRoot, dir: input.control, machine: HUB };
  const original = nodeFs.copyFileSync;
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (String(to) === join(site.dir, 'backup/usage.db')) throw Object.assign(Error('full'), { code: 'ENOSPC' });
    return original(from, to, flags);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(siteModule.runDeploySite(site, 'backup')).resolves.toBeUndefined();
  spy.mockRestore(); syncBuiltinESMExports();
  await siteModule.runDeploySite(site, 'collect');
  const part = siteModule.decode(readFileSync(join(site.dir, 'part.gz')));
  writeFileSync(join(site.dir, 'parts.gz'), siteModule.encode([part]));
  await siteModule.runDeploySite(site, 'convert');
  expect(contents(join(site.root, 'usage.db')).version).toBe(7);
  expect(warning(site.dir)).toMatch(/backup.*ENOSPC/i);
});

it('backs up, converts and rolls back usage in the actual deploy site steps', async () => {
  vi.stubEnv('GIT_CEILING_DIRECTORIES', process.env.SPIDER_GLOBAL_ROOT!);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture(), input = nativeInput(false), source = input.sources[0];
  moduleFor(f.pkg, upgrade);
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(f.file + suffix, join(source.globalRoot, 'usage.db') + suffix);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  try { global.exec('UPDATE roam_meta SET capture_enabled=1'); } finally { global.close(); }
  const site: Site = { ...f.site, root: source.globalRoot, dir: input.control, machine: HUB };
  await siteModule.runDeploySite(site, 'backup');
  await siteModule.runDeploySite(site, 'collect');
  const part = siteModule.decode(readFileSync(join(site.dir, 'part.gz')));
  writeFileSync(join(site.dir, 'parts.gz'), siteModule.encode([part]));
  await siteModule.runDeploySite(site, 'convert');
  expect(contents(join(site.root, 'usage.db')).version).toBe(10);
  await siteModule.runDeploySite(site, 'restore');
  expect(contents(join(site.root, 'usage.db'))).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
});

it('never reapplies a skipped restore over writes made after restart', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  const reader = openDbReadOnly(f.file)!;
  try { operation('restoreUsage', f.site); } finally { reader.close(); }
  const writer = openDb(f.file);
  try { writer.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (456,18,'later')"); } finally { writer.close(); }
  operation('restoreUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 10, rows: [
    { ts: 123, credits_used: 17, raw: 'wal-only' }, { ts: 456, credits_used: 18, raw: 'later' },
  ] });
});

it('does not restore over a reader and names the holder', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('backupUsage', f.site); operation('convertUsage', f.site);
  const reader = openDbReadOnly(f.file)!;
  try {
    operation('restoreUsage', f.site);
    expect(reader.pragma('user_version')).toBe(10);
    expect(warning(f.dir)).toContain(String(process.pid));
  } finally { reader.close(); }
  operation('restoreUsage', f.site);
  expect(contents(f.file).version).toBe(10);
});
