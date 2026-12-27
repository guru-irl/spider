import { spawn, spawnSync } from 'node:child_process';
import nodeChild from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { openDb, openDbReadOnly } from '@spider/db-core';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { USAGE_MIGRATIONS } from '../../../host/src/usage/migrate';
import { HUB, nativeInput } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { usageProcessIdentity } from '../../../host/src/usage/server-runtime';
import * as siteModule from '../deploy-min-site';
import { deployFleet } from '../deploy-min';
import { backupStores, collectStores, convertStores } from '../deploy-min-data';
import * as usageModule from '../deploy-min-usage';
import * as ownerModule from '../deploy-min-owner';
import type { Site } from '../deploy-min-site';

// Linux sites run each step inside its own user service. Run the step as that service does.
beforeEach(() => { vi.stubEnv('SPIDER_DEPLOY_DETACHED', '1'); });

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
    db.pragma('user_version=7'); db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec("INSERT INTO counter_snapshots(ts,credits_used,raw) VALUES (123,17,'wal-only')");
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(seed + suffix)) copyFileSync(seed + suffix, join(root, 'usage.db') + suffix);
  } finally { db.close(); }
  const site: Site = { root, dir, pkg, agentDir: root, trial, alias: 'site-a', machine: 'fixture.invalid', controller: '', run: 'test' };
  return { root, dir, pkg, site, file: join(root, 'usage.db'), backup: join(dir, 'backup/usage/usage.db') };
}
function moduleFor(pkg: string, body: string) {
  writeFileSync(join(pkg, 'dist/extension.js'), `import Database from 'better-sqlite3';\n${body}`);
}
const upgrade = `export function upgradeUsage(file) { const db = new Database(file); db.pragma('user_version=10'); db.close(); return {status:'upgraded',from:7,to:10,seconds:0,checked:true}; }`;
const oldRows = [{ ts: 123, credits_used: 17, raw: 'wal-only' }];
function contents(file: string) {
  const db = openDbReadOnly(file)!;
  try { return { version: db.pragma('user_version'), rows: db.prepare('SELECT ts,credits_used,raw FROM counter_snapshots').all() }; }
  finally { db.close(); }
}
function warning(dir: string) { try { return readFileSync(join(dir, 'usage-warnings.json'), 'utf8'); } catch { return ''; } }
function image(file: string) { return ['', '-wal', '-shm'].map(s => existsSync(file + s) ? readFileSync(file + s) : null); }
function fsSpy(name: 'existsSync' | 'statSync' | 'statfsSync' | 'copyFileSync', replacement: unknown) {
  const spy = vi.spyOn(nodeFs, name).mockImplementation(replacement as never);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  return spy;
}
function cloneHook(from: string, afterCopy: (to: string) => void) {
  const original = nodeChild.spawnSync;
  const spy = vi.spyOn(nodeChild, 'spawnSync').mockImplementation(((command: string, args: string[], options: object) => {
    const result = Reflect.apply(original, nodeChild, [command, args, options]);
    if (command === '/bin/cp' && args[1] === from) afterCopy(args[2]);
    return result;
  }) as unknown as typeof original);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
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
  writeFileSync(lock, JSON.stringify({ version: 1, instanceId: 'a'.repeat(32), secret: 'b'.repeat(43), pid: child.pid, port: 1234, processIdentity: identity }), { mode: 0o600 });
  return { child, lock, signalFile };
}

it('backs up WAL-only rows during conversion and restores them on repeated rollback', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 10, rows: oldRows });
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
  operation('convertUsage', f.site); operation('restoreUsage', f.site); operation('restoreUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
});

it('converts and restores the real target of a usage symlink', () => {
  const f = fixture(), target = join(f.root, 'actual.db'); moduleFor(f.pkg, upgrade);
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(f.file + suffix)) renameSync(f.file + suffix, target + suffix);
  symlinkSync(target, f.file);
  operation('convertUsage', f.site); expect(contents(target).version).toBe(10);
  operation('restoreUsage', f.site);
  expect(lstatSync(f.file).isSymbolicLink()).toBe(true);
  expect(contents(target)).toEqual({ version: 7, rows: oldRows });
});

it('does not make a backup for a current file', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const db = openDb(f.file); try { db.pragma('user_version=10'); } finally { db.close(); }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {}); onTestFinished(() => log.mockRestore());
  operation('convertUsage', f.site);
  expect(existsSync(join(f.dir, 'backup/usage'))).toBe(false);
  expect(warning(f.dir)).toBe(''); expect(log).toHaveBeenCalledTimes(1);
});

it('leaves a missing file missing, and a trial untouched', () => {
  const f = fixture(true); moduleFor(f.pkg, upgrade);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {}); onTestFinished(() => log.mockRestore());
  const before = image(f.file); operation('convertUsage', f.site);
  expect(image(f.file)).toEqual(before); expect(existsSync(f.backup)).toBe(false); expect(log).toHaveBeenCalledTimes(1);
  for (const s of ['', '-wal', '-shm']) rmSync(f.file + s, { force: true });
  log.mockClear(); operation('convertUsage', { ...f.site, trial: false });
  expect(existsSync(f.file)).toBe(false); expect(existsSync(f.backup)).toBe(false); expect(log).toHaveBeenCalledTimes(1);
});

it('warns if the live file is inaccessible instead of treating it as missing', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const exists = nodeFs.existsSync, original = nodeFs.statSync;
  fsSpy('existsSync', (path: Parameters<typeof nodeFs.existsSync>[0]) => String(path) === f.file ? false : exists(path));
  fsSpy('statSync', ((path: Parameters<typeof original>[0], options?: Parameters<typeof original>[1]) => {
    if (String(path) === f.file) throw Object.assign(Error('permission denied'), { code: 'EACCES' });
    return original(path, options as never);
  }) as typeof original);
  operation('convertUsage', f.site);
  expect(warning(f.dir)).toContain('EACCES'); expect(existsSync(f.backup)).toBe(false);
});

it('warns and skips a held file', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const reader = openDbReadOnly(f.file)!;
  try { operation('convertUsage', f.site); expect(reader.pragma('user_version')).toBe(7); }
  finally { reader.close(); }
  expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toContain(String(process.pid));
});

it('needs lsof only on macOS', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); const original = nodeFs.existsSync;
  fsSpy('existsSync', (path: Parameters<typeof nodeFs.existsSync>[0]) => ['/usr/sbin/lsof', '/usr/bin/lsof'].includes(String(path)) ? false : original(path));
  operation('convertUsage', f.site);
  if (process.platform === 'linux') { expect(contents(f.file).version).toBe(10); expect(warning(f.dir)).toBe(''); return; }
  expect(contents(f.file).version).toBe(7); expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toMatch(/open-check-unavailable/);
});

it('skips conversion if space cannot cover the backup and upgrade', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); const original = nodeFs.statfsSync;
  fsSpy('statfsSync', ((path: Parameters<typeof original>[0], options?: Parameters<typeof original>[1]) => {
    const value = original(path, options as never); return { ...value, bavail: 0, bsize: 4096 };
  }) as typeof original);
  operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(7); expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toMatch(/space/i);
});

it('clones usage backups on macOS and copies normally elsewhere', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const original = nodeChild.spawnSync, calls: string[][] = [];
  const spy = vi.spyOn(nodeChild, 'spawnSync').mockImplementation(((command: string, args: string[], options: object) => {
    if (command === '/bin/cp') calls.push(args);
    return Reflect.apply(original, nodeChild, [command, args, options]);
  }) as unknown as typeof original);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('convertUsage', f.site);
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
  if (process.platform === 'darwin') expect(calls.some(args => args[0] === '-c' && args[1] === f.file)).toBe(true);
  else expect(calls).toEqual([]);
});

it('clones the backup when restoring usage on macOS', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const original = nodeChild.spawnSync, calls: string[][] = [];
  const spy = vi.spyOn(nodeChild, 'spawnSync').mockImplementation(((command: string, args: string[], options: object) => {
    if (command === '/bin/cp') calls.push(args);
    return Reflect.apply(original, nodeChild, [command, args, options]);
  }) as unknown as typeof original);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  operation('restoreUsage', f.site);
  expect(contents(f.file).version).toBe(7);
  if (process.platform === 'darwin') expect(calls.some(args => args[0] === '-c' && args[1] === f.backup)).toBe(true);
  else expect(calls).toEqual([]);
});

it('does not publish a backup if a reader arrives during the copy', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const originalChild = nodeChild.spawnSync, originalCopy = nodeFs.copyFileSync;
  let reader: ReturnType<typeof openDbReadOnly>;
  const child = vi.spyOn(nodeChild, 'spawnSync').mockImplementation(((command: string, args: string[], options: object) => {
    const result = Reflect.apply(originalChild, nodeChild, [command, args, options]);
    if (command === '/bin/cp' && args[1] === f.file) reader = openDbReadOnly(f.file);
    return result;
  }) as unknown as typeof originalChild);
  const copy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation(((from, to, flags) => {
    const result = originalCopy(from, to, flags);
    if (String(from) === f.file) reader = openDbReadOnly(f.file);
    return result;
  }) as typeof originalCopy);
  syncBuiltinESMExports();
  onTestFinished(() => { reader?.close(); child.mockRestore(); copy.mockRestore(); syncBuiltinESMExports(); });
  operation('convertUsage', f.site);
  expect(reader?.pragma('user_version')).toBe(7); expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toContain(String(process.pid));
});

it('does not publish an incomplete backup and can retry after a copy error', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade);
  const originalChild = nodeChild.spawnSync, originalCopy = nodeFs.copyFileSync;
  const child = vi.spyOn(nodeChild, 'spawnSync').mockImplementation(((command: string, args: string[], options: object) => {
    const result = Reflect.apply(originalChild, nodeChild, [command, args, options]);
    if (command === '/bin/cp') throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    return result;
  }) as unknown as typeof originalChild);
  const copy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation(((from, to, flags) => {
    const result = originalCopy(from, to, flags);
    if (String(from) === f.file) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    return result;
  }) as typeof originalCopy);
  syncBuiltinESMExports();
  onTestFinished(() => { child.mockRestore(); copy.mockRestore(); syncBuiltinESMExports(); });
  operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows }); expect(existsSync(f.backup)).toBe(false);
  expect(warning(f.dir)).toContain('ENOSPC');
  child.mockRestore(); copy.mockRestore(); syncBuiltinESMExports();
  operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 10, rows: oldRows });
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
});

it.each([
  ['checkpoint-failed', `const db=new Database(file); db.pragma('user_version=10'); db.close(); return {status:'failed',reason:'checkpoint-failed'};`],
  ['child exit', `const db=new Database(file); db.pragma('user_version=10'); db.close(); process.exit(7);`],
  ['output', `const db=new Database(file); db.pragma('user_version=10'); db.close(); return 'bad';`],
] as const)('keeps a committed upgrade and warns on %s', (reason, body) => {
  const f = fixture(); moduleFor(f.pkg, `export function upgradeUsage(file) { ${body} }`);
  operation('convertUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 10, rows: oldRows });
  expect(contents(f.backup).version).toBe(7);
  expect(warning(f.dir)).toContain(reason); expect(warning(f.dir)).toContain('site-a');
  expect(warning(f.dir)).toContain('installed release');
});

it('kills a timed-out converter with SIGKILL and does not restore', () => {
  const f = fixture();
  moduleFor(f.pkg, `import {writeFileSync} from 'node:fs'; export function upgradeUsage(file) { process.on('SIGTERM', () => {}); const db=new Database(file); db.pragma('user_version=10'); db.close(); writeFileSync(file+'.entered',String(process.pid)); for (;;) {} }`);
  operation('convertUsage', f.site, 1500);
  const pid = Number(readFileSync(f.file + '.entered', 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
  expect(contents(f.file).version).toBe(10); expect(warning(f.dir)).toMatch(/timeout/i);
}, 30_000);

it('leaves an older package without an upgrade function usable', () => {
  const f = fixture(); moduleFor(f.pkg, 'export const older = true;');
  expect(() => operation('convertUsage', f.site)).not.toThrow();
  expect(contents(f.file).version).toBe(7); expect(warning(f.dir)).toContain('unavailable');
});

it('warns on a held rollback, retains the backup, and can retry', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const reader = openDbReadOnly(f.file)!;
  try { expect(() => operation('restoreUsage', f.site)).not.toThrow(); expect(reader.pragma('user_version')).toBe(10); }
  finally { reader.close(); }
  expect(warning(f.dir)).toContain(String(process.pid)); expect(warning(f.dir)).toContain(f.backup);
  expect(warning(f.dir)).toContain('sidecars');
  operation('restoreUsage', f.site);
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
});

it('keeps the newer file if a process opens it while the backup is copied back', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const original = nodeFs.copyFileSync;
  let reader: ReturnType<typeof openDbReadOnly>;
  cloneHook(f.backup, () => { reader = openDbReadOnly(f.file); });
  fsSpy('copyFileSync', ((from, to, flags) => {
    const result = original(from, to, flags);
    if (String(from) === f.backup) reader = openDbReadOnly(f.file);
    return result;
  }) as typeof original);
  onTestFinished(() => { reader?.close(); });
  operation('restoreUsage', f.site);
  expect(reader?.pragma('user_version')).toBe(10);
  expect(contents(f.file).version).toBe(10); expect(contents(f.backup).version).toBe(7);
  expect(warning(f.dir)).toContain(String(process.pid));
});

it('does not lose the live file if rollback runs out of space', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const original = nodeFs.copyFileSync;
  cloneHook(f.backup, to => { rmSync(to, { force: true }); throw Object.assign(Error('disk full'), { code: 'ENOSPC' }); });
  fsSpy('copyFileSync', ((from, to, flags) => {
    if (String(from) === f.backup) { original(from, to, flags); rmSync(to, { force: true }); throw Object.assign(Error('disk full'), { code: 'ENOSPC' }); }
    return original(from, to, flags);
  }) as typeof original);
  expect(() => operation('restoreUsage', f.site)).not.toThrow();
  expect(contents(f.file).version).toBe(10); expect(contents(f.backup).version).toBe(7);
  expect(warning(f.dir)).toContain('ENOSPC'); expect(warning(f.dir)).toContain(f.backup);
});

it('warns if the finished backup cannot be inspected on rollback', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const exists = nodeFs.existsSync, original = nodeFs.statSync;
  fsSpy('existsSync', (path: Parameters<typeof nodeFs.existsSync>[0]) => String(path) === f.backup ? false : exists(path));
  fsSpy('statSync', ((path: Parameters<typeof original>[0], options?: Parameters<typeof original>[1]) => {
    if (String(path) === f.backup) throw Object.assign(Error('permission denied'), { code: 'EACCES' });
    return original(path, options as never);
  }) as typeof original);
  expect(() => operation('restoreUsage', f.site)).not.toThrow();
  expect(contents(f.file).version).toBe(10);
  expect(warning(f.dir)).toContain('EACCES'); expect(warning(f.dir)).toContain(f.backup);
});

it('warns and leaves a read-only live file on rollback', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  chmodSync(f.file, 0o444); onTestFinished(() => chmodSync(f.file, 0o600));
  expect(() => operation('restoreUsage', f.site)).not.toThrow();
  expect(contents(f.file).version).toBe(10); expect(warning(f.dir)).toContain(f.backup);
});

it('stops the detached dashboard only when its identity matches', async () => {
  const f = fixture(), server = await dashboard(f.root);
  const exited = once(server.child, 'exit'); await operation('stopUsageDashboard', f.site); await exited;
  expect(readFileSync(server.signalFile, 'utf8')).toBe('x');
});

it('does not signal a different process and still converts', async () => {
  const f = fixture(), server = await dashboard(f.root, true); moduleFor(f.pkg, upgrade);
  const record = JSON.parse(readFileSync(server.lock, 'utf8'));
  writeFileSync(server.lock, JSON.stringify({ ...record, processIdentity: 'wrong' }));
  await operation('stopUsageDashboard', f.site, 300); operation('convertUsage', f.site);
  expect(existsSync(server.signalFile)).toBe(false); expect(contents(f.file).version).toBe(10);
});

it('ignores stale dashboard records', async () => {
  const f = fixture(), server = await dashboard(f.root); moduleFor(f.pkg, upgrade);
  const exited = once(server.child, 'exit'); server.child.kill('SIGKILL'); await exited;
  writeFileSync(join(f.root, 'usage-server/startup.json'), '{}');
  writeFileSync(join(f.root, 'usage-server/lock.json.guard'), '{}');
  await operation('stopUsageDashboard', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(10); expect(warning(f.dir)).toBe('');
});

it('ignores a dead dashboard from a release without process identity', async () => {
  const f = fixture(), server = await dashboard(f.root); moduleFor(f.pkg, upgrade);
  const exited = once(server.child, 'exit'); server.child.kill('SIGKILL'); await exited;
  const { processIdentity: _, ...record } = JSON.parse(readFileSync(server.lock, 'utf8'));
  writeFileSync(server.lock, JSON.stringify(record));
  await operation('stopUsageDashboard', f.site); operation('convertUsage', f.site);
  expect(contents(f.file).version).toBe(10); expect(warning(f.dir)).toBe('');
});

it('warns rather than killing a dashboard that does not exit', async () => {
  const f = fixture(), server = await dashboard(f.root, true);
  await operation('stopUsageDashboard', f.site, 300);
  expect(readFileSync(server.signalFile, 'utf8')).toBe('x');
  expect(server.child.signalCode).toBeNull(); expect(warning(f.dir)).toMatch(/dashboard/i);
});

it('reports a detached usage upgrade on the convert reply only', () => {
  const f = fixture(), module = join(f.pkg, 'step.mjs'); moduleFor(f.pkg, upgrade);
  operation('convertUsage', f.site);
  writeFileSync(module, 'export async function runDeploySite() {}');
  const reply = (step: string) => spawnSync(process.execPath, ['--input-type=module', '-e', siteModule.stepScript,
    module, JSON.stringify(f.site), step, 'fixture'], { encoding: 'utf8' });
  expect(reply('convert').stdout).toContain('site-a: usage upgraded');
  expect(reply('restart').stdout).not.toContain('usage upgraded');
});

it('gives release-neutral guidance for a newer usage file', () => {
  const f = fixture(), db = openDb(f.file);
  try { db.pragma('user_version=999'); } finally { db.close(); }
  operation('convertUsage', f.site);
  expect(warning(f.dir)).toContain('installed release');
  expect(warning(f.dir)).not.toContain('usage-upgrade.mjs');
});

it('explains how to recover a usage backup after a failed restore', () => {
  const f = fixture(); moduleFor(f.pkg, upgrade); operation('convertUsage', f.site);
  const reader = openDbReadOnly(f.file)!;
  try { operation('restoreUsage', f.site); } finally { reader.close(); }
  expect(warning(f.dir)).toContain('sidecars');
  expect(warning(f.dir)).toContain('stop Spider');
  expect(warning(f.dir)).toContain(f.backup);
});

it('returns detached site warnings with the completed step reply', () => {
  const f = fixture(), module = join(f.pkg, 'step.mjs');
  writeFileSync(module, `import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; export async function runDeploySite(site) { writeFileSync(join(site.dir,'usage-warnings.json'),JSON.stringify(['site-a: usage check failed'])); }`);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', siteModule.stepScript, module, JSON.stringify(f.site), 'convert', 'token'], { encoding: 'utf8' });
  expect(result.status).toBe(0); expect(result.stdout).toContain('site-a: usage check failed');
  expect(ownerModule.usageReplyWarnings(result.stdout)).toEqual(['site-a: usage check failed']);
});

it('repeats all site usage warnings next to the Complete line', () => {
  const lines: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { lines.push(args.join(' ')); });
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
  onTestFinished(() => { warn.mockRestore(); log.mockRestore(); });
  ownerModule.completeDeploy('run-1', {}, ['site-a: usage locked', 'site-b: usage timeout']);
  expect(lines).toEqual(['site-a: usage locked', 'site-b: usage timeout', 'Complete run-1 Stopped children: {}']);
});

it('repeats usage warnings at the end without claiming success after rollback', () => {
  const lines: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { lines.push(args.join(' ')); });
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
  onTestFinished(() => { warn.mockRestore(); log.mockRestore(); });
  (ownerModule.completeDeploy as (...args: unknown[]) => void)('run-1', {}, ['site-a: usage timeout'], false);
  expect(lines).toEqual(['site-a: usage timeout']);
});

async function deployFixture() {
  vi.stubEnv('GIT_CEILING_DIRECTORIES', process.env.SPIDER_GLOBAL_ROOT!);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture(), input = nativeInput(false), source = input.sources[0];
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(f.file + suffix, join(source.globalRoot, 'usage.db') + suffix);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  try { global.exec('UPDATE roam_meta SET capture_enabled=1'); } finally { global.close(); }
  // Convert the separate Ledger fixture first so a replay tests only optional usage.
  const stores = backupStores(source.globalRoot, input.control, false);
  const partBefore = collectStores(source.globalRoot, input.control, HUB, stores, false);
  const homes = convertStores([partBefore], HUB, 'fixture', null);
  convertStores([partBefore], HUB, 'fixture', homes);
  const dir = join(input.root, 'usage-run'); mkdirSync(dir);
  const site: Site = { ...f.site, root: source.globalRoot, dir, machine: HUB };
  await siteModule.runDeploySite(site, 'backup');
  await siteModule.runDeploySite(site, 'collect');
  const part = siteModule.decode(readFileSync(join(site.dir, 'part.gz')));
  writeFileSync(join(site.dir, 'parts.gz'), siteModule.encode([part]));
  return { ...f, site, file: join(site.root, 'usage.db'), backup: join(site.dir, 'backup/usage/usage.db') };
}

it.each(['disk full', 'read only'])('continues fleet recovery after a usage restore is %s', async mode => {
  const f = await deployFixture(); moduleFor(f.pkg, upgrade);
  const original = nodeFs.copyFileSync;
  if (mode === 'disk full') {
    cloneHook(f.backup, () => { throw Object.assign(Error('disk full'), { code: 'ENOSPC' }); });
    fsSpy('copyFileSync', ((from, to, flags) => {
      if (String(from) === f.backup) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
      return original(from, to, flags);
    }) as typeof original);
  }
  onTestFinished(() => { if (existsSync(f.file)) chmodSync(f.file, 0o600); });
  const steps: string[] = [];
  await expect(deployFleet([f.site], false, async (site, step) => {
    steps.push(step);
    if (step === 'convert') await siteModule.runDeploySite(site, step);
    if (step === 'repos') { if (mode === 'read only') chmodSync(f.file, 0o444); throw Error('repository failed'); }
    if (step === 'restore') await siteModule.runDeploySite(site, step);
  })).rejects.toThrow('repository failed');
  expect(steps).toEqual(['warm-sync', 'hub-check', 'stop', 'sync', 'quiet', 'backup', 'install', 'collect', 'convert', 'repos', 'restore', 'revert', 'services', 'restart', 'controller']);
  expect(contents(f.file).version).toBe(10); expect(contents(f.backup).version).toBe(7);
  expect(warning(f.site.dir)).toContain(f.backup);
});

it('does not open usage if its parent dies during the package import', async () => {
  const f = await deployFixture(), marker = join(f.root, 'opened');
  const server = createServer(); let socket: Socket | undefined, converterPid = 0;
  const ready = new Promise<void>(resolve => server.once('connection', connection => {
    socket = connection;
    connection.once('data', data => { converterPid = Number(String(data)); resolve(); });
  }));
  onTestFinished(() => { if (converterPid) try { process.kill(converterPid, 'SIGKILL'); } catch { /* Already exited. */ } socket?.destroy(); server.close(); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); if (!address || typeof address === 'string') throw Error('Missing fixture address');
  moduleFor(f.pkg, `import {createConnection} from 'node:net'; import {once} from 'node:events'; import {writeFileSync} from 'node:fs';
    const socket = createConnection(${address.port}, '127.0.0.1'); await once(socket, 'connect'); socket.write(String(process.pid));
    await once(socket, 'data'); socket.unref();
    export function upgradeUsage(file) { writeFileSync(${JSON.stringify(marker)}, 'opened'); const db=new Database(file); db.pragma('user_version=10'); db.close(); return {status:'upgraded'}; }`);
  const parent = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/usage-deploy-step-child.mjs', import.meta.url)), JSON.stringify(f.site)],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = once(parent, 'exit');
  onTestFinished(async () => { if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL'); await exited; });
  await Promise.race([ready, exited.then(([code, signal]) => { throw Error(`Step exited early: ${code ?? signal}`); })]);
  const closed = once(socket!, 'close'); parent.kill('SIGKILL'); expect((await exited)[1]).toBe('SIGKILL');
  socket!.write('continue'); await closed; converterPid = 0;
  expect(existsSync(marker)).toBe(false); expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
});

// The first child pauses at a real upgrade boundary; retries run the real upgrade unpaused.
async function interruptConversion(f: Awaited<ReturnType<typeof deployFixture>>, stage: 'before' | 'during' | 'after', killParent = true) {
  let socket: Socket | undefined, converterPid = 0;
  const server = createServer();
  const ready = new Promise<number>(resolve => server.once('connection', connection => {
    socket = connection;
    let pending = '';
    connection.on('data', data => {
      pending += data.toString();
      let end: number;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        if (line.startsWith('pid:')) converterPid = Number(line.slice(4));
        if (line === 'paused') resolve(converterPid);
      }
    });
  }));
  onTestFinished(() => { socket?.destroy(); server.close(); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing fixture server address');
  moduleFor(f.pkg, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { createConnection } from 'node:net';
    import { once } from 'node:events';
    import { createServer } from 'vite';
    const first = !existsSync(${JSON.stringify(join(f.site.dir, 'first-child'))});
    if (first) writeFileSync(${JSON.stringify(join(f.site.dir, 'first-child'))}, 'started', { flag: 'wx' });
    const socket = first ? createConnection(${address.port}, '127.0.0.1') : null;
    if (socket) { await once(socket, 'connect'); socket.write('pid:' + process.pid + '\\n'); }
    const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent',
      server: { middlewareMode: true, hmr: false, watch: null }, ssr: { noExternal: ['@spider/db-core'] } });
    const { upgradeUsage: realUpgrade } = await vite.ssrLoadModule('/packages/host/src/usage/migrate.ts');
    function pause() { socket.write('paused\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
    export function upgradeUsage(file) {
      if (first && ${JSON.stringify(stage)} === 'before') pause();
      if (first && ${JSON.stringify(stage)} === 'during') {
        const exec = Database.prototype.exec;
        Database.prototype.exec = function(sql) {
          const result = exec.call(this, sql);
          if (this.name === file && this.inTransaction && sql.includes('CREATE TABLE poll_attempts')) pause();
          return result;
        };
      }
      const result = realUpgrade(file);
      if (first && ${JSON.stringify(stage)} === 'after') pause();
      void vite.close();
      return result;
    }
  `);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/usage-deploy-step-child.mjs', import.meta.url)), JSON.stringify(f.site)],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const exited = once(child, 'exit');
  onTestFinished(async () => {
    if (converterPid) try { process.kill(converterPid, 'SIGKILL'); } catch { /* Already exited. */ }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  converterPid = await Promise.race([ready, exited.then(([code, signal]) => { throw Error(`Step exited early: ${code ?? signal}\n${stderr}`); })]);
  expect(converterPid).toBeGreaterThan(0);
  const converterClosed = once(socket!, 'close');
  if (killParent) {
    expect(child.kill('SIGKILL')).toBe(true);
    expect((await exited)[1]).toBe('SIGKILL');
  }
  async function stopConverter() {
    process.kill(converterPid, 'SIGKILL');
    await converterClosed;
    converterPid = 0;
    if (!killParent) expect((await exited)[0]).toBe(0);
  }
  return { pid: converterPid, stopConverter };
}

it.each(['before', 'during', 'after'] as const)('finishes a repeated convert after the step dies %s child work', async stage => {
  const f = await deployFixture(), interrupted = await interruptConversion(f, stage);
  await interrupted.stopConverter();
  await expect(siteModule.runDeploySite(f.site, 'convert', 'retry')).resolves.toBeUndefined();
  expect(existsSync(join(f.site.dir, 'step-retry.done'))).toBe(true);
  expect(contents(f.file)).toEqual({ version: 10, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(contents(f.backup).version).toBe(7);
});

it.each(['before', 'during', 'after'] as const)('finishes rollback after the step dies %s child work', async stage => {
  const f = await deployFixture(), interrupted = await interruptConversion(f, stage);
  await interrupted.stopConverter();
  await expect(siteModule.runDeploySite(f.site, 'restore', 'rollback')).resolves.toBeUndefined();
  expect(existsSync(join(f.site.dir, 'step-rollback.done'))).toBe(true);
  expect(contents(f.file)).toEqual({ version: 7, rows: [{ ts: 123, credits_used: 17, raw: 'wal-only' }] });
  expect(contents(f.backup).version).toBe(7);
});

it.each(['convert', 'restore'] as const)('finishes %s while the interrupted child still holds the file', async step => {
  const f = await deployFixture(), interrupted = await interruptConversion(f, 'during');
  const before = image(f.file), backup = image(f.backup);
  await expect(siteModule.runDeploySite(f.site, step, 'held')).resolves.toBeUndefined();
  expect(existsSync(join(f.site.dir, 'step-held.done'))).toBe(true);
  expect(image(f.file)).toEqual(before);
  expect(image(f.backup)).toEqual(backup);
  expect(warning(f.site.dir)).toContain(String(interrupted.pid));
  await interrupted.stopConverter();
});


it.each(['before', 'during', 'after'] as const)('leaves a usable file when the converter dies %s its work', async stage => {
  const f = await deployFixture(), interrupted = await interruptConversion(f, stage, false);
  await interrupted.stopConverter();
  expect(contents(f.file)).toEqual({ version: stage === 'after' ? 10 : 7, rows: oldRows });
  expect(warning(f.site.dir)).toMatch(/child|exit/i);
  await expect(siteModule.runDeploySite(f.site, 'restore', 'rollback')).resolves.toBeUndefined();
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
});

async function killAt(f: Awaited<ReturnType<typeof deployFixture>>, step: 'convert' | 'restore', point: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/usage-deploy-step-child.mjs', import.meta.url)), JSON.stringify(f.site), step],
    { env: { ...process.env, USAGE_TEST_KILL: point }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const exited = once(child, 'exit');
  onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const [code, signal] = await exited;
  expect({ code, signal, stderr }).toEqual({ code: null, signal: 'SIGKILL', stderr: '' });
}

it.each(['before-backup', 'after-backup'])('retries conversion after SIGKILL at %s', async point => {
  const f = await deployFixture(); moduleFor(f.pkg, upgrade);
  await killAt(f, 'convert', point);
  expect(existsSync(f.backup)).toBe(point === 'after-backup');
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
  await siteModule.runDeploySite(f.site, 'convert', 'retry');
  expect(contents(f.file)).toEqual({ version: 10, rows: oldRows });
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
});

it.each(['before-live-checkpoint', 'before-sidecars', 'after-wal', 'after-sidecars'])('keeps WAL-only rows if rollback dies at %s', async point => {
  const f = await deployFixture();
  moduleFor(f.pkg, `export function upgradeUsage(file) { const db=new Database(file); db.pragma('user_version=10'); process.kill(process.pid, 'SIGKILL'); }`);
  await siteModule.runDeploySite(f.site, 'convert');
  expect(readFileSync(f.file).readUInt32BE(60)).toBe(7);
  expect(readFileSync(f.file + '-wal').length).toBeGreaterThan(0);
  await killAt(f, 'restore', point);
  expect(contents(f.file)).toEqual({ version: 10, rows: oldRows });
  await siteModule.runDeploySite(f.site, 'restore', 'retry');
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
});

it.each(['after-copy', 'after-sidecars', 'after-swap'])('retries rollback after SIGKILL at %s', async point => {
  const f = await deployFixture(); moduleFor(f.pkg, upgrade);
  await siteModule.runDeploySite(f.site, 'convert');
  await killAt(f, 'restore', point);
  expect(contents(f.file)).toEqual({ version: point === 'after-swap' ? 7 : 10, rows: oldRows });
  await siteModule.runDeploySite(f.site, 'restore', 'retry');
  expect(contents(f.file)).toEqual({ version: 7, rows: oldRows });
  expect(contents(f.backup)).toEqual({ version: 7, rows: oldRows });
});
