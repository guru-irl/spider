import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import nodeChildProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { migrate, openDb, openDbAt, openDbReadOnly, resolveProjectReadOnlyIn } from '@spider/db-core';
import { assertStartupUpgradeSafe, readPlan, readUpgrade } from '@spider/db-core/roam/upgrade-state';
import { canonicalScopedJson } from '@spider/db-core/roam/scoped-prefix';
import { evidenceDigest } from '@spider/db-core/roam/upgrade-evidence';
import { HUB, BOX, nativeInput, WORK_KEY } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { createReplica } from '../../../db-core/src/__tests__/roam-v14-replica';
import { commitChange, readWork } from '../../../ledger/src/store';
import { createLedgerAuthority } from '../../../host/src/ledger/authority';
import { deployFleet } from '../deploy-min';
import * as agentModule from '../deploy-min-agents';
import * as usageModule from '../deploy-min-usage';
import { stagePi, switchPi } from '../deploy-min-pi';
import { backupStores, collectStores, convertStores, restoreStores } from '../deploy-min-data';
import type { MigratedStore } from '../deploy-min-facts';
import { proveStore, upgradePlan } from '../ledger-upgrade-sync';
import { decode, encode, runDeploySite, writeMigratedReport, type Site } from '../deploy-min-site';

beforeAll(() => vi.stubEnv('GIT_CEILING_DIRECTORIES', process.env.SPIDER_GLOBAL_ROOT!));
afterAll(() => vi.unstubAllEnvs());

function rows(path: string) {
  const db = openDbReadOnly(path)!;
  try {
    const tables = (db.prepare('PRAGMA table_list').all() as { schema: string; name: string; type: string }[])
      .filter(table => table.schema === 'main' && (table.type === 'table' || table.type === 'virtual') &&
        (table.name.startsWith('ledger_') || ['roam_ledger_upgrade', 'session_bindings', 'roam_store_links',
          'roam_folder_associations', 'roam_workspace_maps', 'roam_repo_maps'].includes(table.name)));
    return Object.fromEntries(tables.map(({ name }) => [name,
      db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort()]));
  } finally { db.close(); }
}

function rowDigest(path: string) {
  return createHash('sha256').update(JSON.stringify(rows(path))).digest('hex');
}

function migrated(invalidHeldText = false) {
  const { sources: [source], control, root, workFiles: [work] } = nativeInput(true);
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  catalog.exec('UPDATE roam_meta SET capture_enabled=1');
  catalog.close();
  const old = openDb(work);
  old.exec(`INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'b'.repeat(32)}','orphan',1,${invalidHeldText ? "CAST(X'618062' AS TEXT)" : "'held'"},2)`);
  old.close();
  const repo = openDb(source.repos[0].path);
  repo.exec(`CREATE TABLE todos(id INTEGER PRIMARY KEY,uuid TEXT,session_id TEXT,seq INTEGER,text TEXT,done INTEGER,created_at INTEGER,updated_at INTEGER);
    INSERT INTO todos VALUES (1,'${'c'.repeat(32)}','orphan',1,'held in repo',0,2,NULL)`);
  repo.close();
  const originals = backupStores(source.globalRoot, control, false);
  const part = collectStores(source.globalRoot, control, HUB, originals, false);
  const homes = convertStores([part], HUB, 'fixture', null);
  convertStores([part], HUB, 'fixture', homes);
  const db = openDb(work);
  try {
    const project = readUpgrade(db).key;
    const id = db.prepare('SELECT id FROM ledger_work').pluck().get() as string;
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    try {
      commitChange(db, { project, sessionId: 'parent' },
        { op: 'update', id, expectedRevision: 1, operationId: 'later', reason: 'Edit', next: 'Next' });
    } finally { vi.useRealTimers(); }
  } finally { db.close(); }
  const dir = join(root, 'redeploy');
  mkdirSync(dir);
  return { source, work, dir, originals };
}

function files(path: string, ignoreEmptyWal = false) {
  return ['', '-wal'].map(suffix => {
    try {
      const bytes = readFileSync(path + suffix);
      if (ignoreEmptyWal && suffix && !bytes.length) return null;
      return createHash('sha256').update(bytes).digest('hex');
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  });
}

type Report = MigratedStore;

it.each([false, true])('reports and leaves migrated stores unchanged through all data steps (trial=%s)', async trial => {
  const { source, work, dir } = migrated();
  const stores = backupStores(source.globalRoot, dir, trial);
  const site: Site = { root: source.globalRoot, dir, trial, machine: HUB, alias: 'hub', pkg: dir,
    agentDir: dir, controller: '', run: 'redeploy' };
  writeFileSync(join(dir, 'stores.json'), JSON.stringify(stores));
  const before = stores.map(store => ({ live: rowDigest(store.path), target: rowDigest(store.target), bytes: files(store.path) }));
  const unchanged = () => {
    for (const [index, store] of stores.entries()) {
      expect(rowDigest(store.path)).toBe(before[index].live);
      expect(rowDigest(store.target)).toBe(before[index].target);
      expect(files(store.path)).toEqual(before[index].bytes);
    }
  };
  await runDeploySite(site, 'collect');
  unchanged();
  const part = decode<{ alreadyMigrated: Report[] }>(readFileSync(join(dir, 'part.gz')));
  expect(part.alreadyMigrated).toHaveLength(stores.length);
  expect(part.alreadyMigrated.find(store => store.path === work)).toEqual({ path: work, scope: 'worktree',
    status: 'already migrated', openWork: 1, heldRows: 1, events: 2, newestEvent: '2026-01-02T03:04:05.000Z' });
  for (const store of stores.filter(store => store.path !== work)) expect(part.alreadyMigrated).toContainEqual({
    path: store.path, scope: store.scope, status: 'already migrated', openWork: 0,
    heldRows: store.scope === 'repo' ? 1 : 0, events: 0, newestEvent: null });
  writeFileSync(join(dir, 'parts.gz'), encode([part]));
  await runDeploySite(site, 'convert');
  unchanged();
  writeFileSync(join(dir, 'all-homes.gz'), readFileSync(join(dir, 'homes.gz')));
  await runDeploySite(site, 'repos');
  unchanged();
});

const writerIndex = 'idx_roam_changes_ledger_writer';

function unindexed(blocked = false) {
  const fixture = migrated();
  const db = openDb(fixture.work);
  try {
    db.exec(`DROP INDEX IF EXISTS ${writerIndex};
      CREATE TABLE padding (bytes BLOB);
      INSERT INTO padding VALUES (zeroblob(${8 * 1024 * 1024}));
      DROP TABLE padding;`);
    if (blocked) db.exec(`CREATE TABLE ${writerIndex} (x)`);
  } finally { db.close(); }
  return fixture;
}

function hasIndex(file: string, name: string) {
  const db = openDbReadOnly(file)!;
  try { return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name); }
  finally { db.close(); }
}

function hasWriterIndex(file: string) { return hasIndex(file, writerIndex); }

function redeploySite({ source, dir }: ReturnType<typeof migrated>, trial: boolean): Site {
  return { root: source.globalRoot, dir, trial, machine: HUB, alias: 'hub', pkg: dir,
    agentDir: dir, controller: '', run: 'redeploy' };
}

async function dataStep(site: Site, step: 'backup' | 'collect' | 'convert' | 'repos' | 'restore', token?: string) {
  if (step === 'convert') writeFileSync(join(site.dir, 'parts.gz'), encode([decode(readFileSync(join(site.dir, 'part.gz')))]));
  if (step === 'repos') writeFileSync(join(site.dir, 'all-homes.gz'), readFileSync(join(site.dir, 'homes.gz')));
  await runDeploySite(site, step, token);
}

// Missing exchanges, toggled retries and mixed package trees must all fail here.
function piFixture(trial = true) {
  const fixture = migrated(), { dir } = fixture;
  const site = { ...redeploySite(fixture, trial), pkg: join(dir, 'spider'), agentDir: join(dir, 'agent'),
    pi: { sha256: 'a'.repeat(64) } };
  const target = join(dir, 'pi'), candidate = join(dir, 'pi-candidate'), bin = join(dir, 'bin/pi');
  for (const [path, version, byte] of [[target, '1.0.0', 'old'], [candidate, '2.0.0', 'new']]) {
    mkdirSync(join(path, 'dist'), { recursive: true });
    mkdirSync(join(path, 'node_modules/dependency'), { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version }));
    writeFileSync(join(path, 'dist/cli.js'), `#!/usr/bin/env node\nconsole.log('${version}')\n`, { mode: 0o755 });
    writeFileSync(join(path, 'node_modules/dependency/sentinel'), byte);
  }
  mkdirSync(join(dir, 'bin'));
  symlinkSync('../pi/dist/cli.js', bin);
  const id = (path: string) => { const s = lstatSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; };
  const original = id(target), replacement = id(candidate), before = `${target}.before-${site.run}`;
  writeFileSync(join(dir, 'pi.json'), JSON.stringify({ target, candidate, bin, entry: 'dist/cli.js',
    original: { id: original, version: '1.0.0' }, replacement: { id: replacement, version: '2.0.0' } }));
  mkdirSync(join(site.pkg, 'node_modules/dep'), { recursive: true });
  mkdirSync(join(site.dir, 'package'), { recursive: true });
  mkdirSync(join(site.agentDir, 'extensions'), { recursive: true });
  writeFileSync(join(site.pkg, 'node_modules/dep/sentinel'), 'old spider dependency');
  writeFileSync(join(site.pkg, 'version'), 'old');
  writeFileSync(join(site.dir, 'package/version'), 'new');
  writeFileSync(join(site.agentDir, 'extensions/spider.ts'), 'old shim');
  const active = () => readFileSync(join(target, 'node_modules/dependency/sentinel'), 'utf8');
  return { ...fixture, site, target, candidate, before, bin, original, replacement, id, active };
}

async function switchFixturePi(site: Site, revert: boolean) {
  switchPi(site, revert);
}

it.each(['untouched', 'between renames', 'switched'] as const)(
  'repeats install and revert from the %s exchange state without mixing trees', async state => {
    for (const revert of [false, true]) {
      const f = piFixture();
      if (state !== 'untouched') renameSync(f.target, f.before);
      if (state === 'switched') renameSync(f.candidate, f.target);
      await switchFixturePi(f.site, revert);
      await switchFixturePi(f.site, revert);
      expect(f.id(f.target)).toBe(revert ? f.original : f.replacement);
      expect(f.active()).toBe(revert ? 'old' : 'new');
      expect(f.id(revert ? f.candidate : f.before)).toBe(revert ? f.replacement : f.original);
      if (!revert) {
        await switchFixturePi(f.site, true);
        expect(f.id(f.target)).toBe(f.original);
        expect(f.active()).toBe('old');
      }
    }
    if (state === 'between renames') {
      const f = piFixture();
      const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e',
        "import {renameSync} from 'node:fs'; renameSync(process.argv[1],process.argv[2]); process.kill(process.pid,'SIGKILL')", f.target, f.before]);
      expect(interrupted.signal).toBe('SIGKILL');
      // The fresh process must load the actual module after the fixture process dies.
      const entry = pathToFileURL(join(process.cwd(), 'packages/roam/src/deploy-min-pi.ts')).href;
      for (let attempt = 0; attempt < 2; attempt++) {
        const recovered = spawnSync(process.execPath, ['--input-type=module', '-e',
          'const pi = await import(process.argv[1]); pi.switchPi(JSON.parse(process.argv[2]), true)', entry, JSON.stringify(f.site)], { encoding: 'utf8' });
        expect(recovered.status, recovered.stderr).toBe(0);
        expect(f.id(f.target)).toBe(f.original);
        expect(f.active()).toBe('old');
      }
    }
  });

it('switches Pi even when Node is not available on PATH', async () => {
  const f = piFixture();
  const path = process.env.PATH;
  onTestFinished(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  process.env.PATH = '';
  await switchFixturePi(f.site, false);
  expect(f.active()).toBe('new');
  await switchFixturePi(f.site, true);
  expect(f.active()).toBe('old');
});

it('rechecks the active Pi when retrying an already restored exchange', async () => {
  const f = piFixture();
  writeFileSync(join(f.target, 'dist/cli.js'), "#!/usr/bin/env node\nconsole.log('wrong')\n");
  await expect(switchFixturePi(f.site, true)).rejects.toThrow(/version/i);
  expect(f.id(f.target)).toBe(f.original);
  expect(f.active()).toBe('old');
});

it('leaves an independently replaced Pi alone when the exchange never started', async () => {
  const f = piFixture(false);
  cpSync(f.target, `${f.target}.other`, { recursive: true });
  writeFileSync(`${f.target}.other/package.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${f.target}/package.json`, 'utf8')) as object, version: '9.9.9' }));
  writeFileSync(`${f.target}.other/dist/cli.js`, "console.log('9.9.9')\n");
  renameSync(f.target, `${f.target}.displaced`);
  renameSync(`${f.target}.other`, f.target);
  const replaced = f.id(f.target);
  await expect(switchFixturePi(f.site, false)).rejects.toThrow(/identities/);
  await switchFixturePi(f.site, true);
  expect(f.id(f.target)).toBe(replaced);
  expect(f.active()).toBe('old');
  expect(existsSync(f.before)).toBe(false);
});

it('warns only when a revert version check times out', async () => {
  const f = piFixture(false), timeout = Object.assign(Error('timed out'), { code: 'ETIMEDOUT' });
  const exec = vi.spyOn(nodeChildProcess, 'execFileSync').mockImplementation(() => { throw timeout; });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  syncBuiltinESMExports();
  onTestFinished(() => { exec.mockRestore(); warn.mockRestore(); syncBuiltinESMExports(); });
  await expect(switchFixturePi(f.site, false)).rejects.toBe(timeout);
  await expect(switchFixturePi(f.site, true)).resolves.toBeUndefined();
  expect(f.active()).toBe('old');
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/original Pi.*version check timed out/));
  const denied = Object.assign(Error('denied'), { code: 'EACCES' });
  exec.mockImplementation(() => { throw denied; });
  await expect(switchFixturePi(f.site, true)).rejects.toBe(denied);
});

it('leaves a foreign occupied exchange path untouched', async () => {
  const f = piFixture();
  renameSync(f.target, f.before);
  mkdirSync(f.target);
  writeFileSync(join(f.target, 'foreign'), 'do not overwrite');
  await expect(switchFixturePi(f.site, false)).rejects.toThrow(/Pi.*exchange/i);
  expect(readFileSync(join(f.target, 'foreign'), 'utf8')).toBe('do not overwrite');
  expect(f.id(f.before)).toBe(f.original);
  expect(f.id(f.candidate)).toBe(f.replacement);
});

it.each(['trial', 'repos failure', 'apply', 'restart failure'] as const)(
  'keeps the correct package and Ledger through %s', async mode => {
    const f = piFixture(mode === 'trial'), starts: string[] = [], before = rows(f.work);
    const run = deployFleet([f.site], mode === 'trial', async (site, step) => {
      if (step === 'backup' || step === 'collect' || step === 'convert' || step === 'repos' || step === 'restore')
        await dataStep(site, step);
      if (step === 'install' || step === 'revert') await runDeploySite(site, step);
      if (step === 'install') expect(f.active()).toBe('new');
      if (step === 'repos' && mode === 'repos failure') throw Error('repos interrupted');
      if (step === 'services' || step === 'restart' || step === 'controller') starts.push(f.active());
      if (step === 'restart' && mode === 'restart failure') throw Error('restart interrupted');
    });
    if (mode === 'repos failure') await expect(run).rejects.toThrow('repos interrupted');
    else if (mode === 'restart failure') await expect(run).rejects.toThrow('restart interrupted');
    else await run;
    const wanted = mode === 'trial' || mode === 'repos failure' ? 'old' : 'new';
    expect(starts).toEqual([wanted, wanted, wanted]);
    expect(f.active()).toBe(wanted);
    expect(readFileSync(join(f.site.pkg, 'node_modules/dep/sentinel'), 'utf8')).toBe('old spider dependency');
    expect(rows(f.work)).toEqual(before);
    if (wanted === 'old') {
      expect(readFileSync(join(f.site.pkg, 'version'), 'utf8')).toBe('old');
      expect(readFileSync(join(f.site.agentDir, 'extensions/spider.ts'), 'utf8')).toBe('old shim');
    }
  });

it('tries Pi and Spider rollback even when database restoration fails, reporting both errors', async () => {
  const f = piFixture(false), starts: string[] = [];
  const run = deployFleet([f.site], false, async (site, step) => {
    if (step === 'backup' || step === 'collect' || step === 'convert' || step === 'repos' || step === 'restore')
      await dataStep(site, step);
    if (step === 'install' || step === 'revert') await runDeploySite(site, step);
    if (step === 'repos') { mkdirSync(f.candidate); writeFileSync(join(f.candidate, 'foreign'), 'do not overwrite'); throw Error('repos interrupted'); }
    if (step === 'restore') throw Error('database restore failed');
    if (step === 'services' || step === 'restart' || step === 'controller') starts.push(step);
  }, undefined, undefined, true);
  await expect(run).rejects.toThrow(/database restore failed.*Pi/s);
  expect(starts).toEqual([]);
  expect(readFileSync(join(f.site.pkg, 'version'), 'utf8')).toBe('old');
  expect(f.active()).toBe('new'); // The foreign candidate path prevents a destructive Pi revert.
  expect(readFileSync(join(f.candidate, 'foreign'), 'utf8')).toBe('do not overwrite');

  const other = piFixture();
  await runDeploySite(other.site, 'install');
  unlinkSync(join(other.site.dir, 'spider.ts'));
  await expect(runDeploySite(other.site, 'revert')).rejects.toThrow();
  expect(other.active()).toBe('old');
  expect(other.id(other.target)).toBe(other.original);

  const both = piFixture();
  await runDeploySite(both.site, 'install');
  mkdirSync(both.candidate);
  unlinkSync(join(both.site.dir, 'spider.ts'));
  await expect(runDeploySite(both.site, 'revert')).rejects.toThrow(/Pi.*ENOENT/s);
});

function archiveFixture(oldByte = 'old') {
  const { root } = nativeInput(false), run = '11111111-1111-4111-8111-111111111111';
  const dir = join(root, 'roam/deploy', run), prefix = join(root, 'runtime');
  const target = join(prefix, 'lib/node_modules/@earendil-works/pi-coding-agent'), bin = join(prefix, 'bin/pi');
  const source = join(root, 'input/pi-coding-agent');
  const packageTree = (path: string, version: string, sentinel: string) => {
    mkdirSync(join(path, 'dist/bundle'), { recursive: true });
    mkdirSync(join(path, 'node_modules/dependency'), { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version }));
    for (const entry of ['dist/cli.js', 'dist/bundle/cli.js']) {
      const file = join(path, entry);
      writeFileSync(file, `#!/usr/bin/env node\nconsole.log('${version}')\n`);
      chmodSync(file, 0o755);
    }
    writeFileSync(join(path, 'node_modules/dependency/sentinel'), sentinel);
    symlinkSync('dependency', join(path, 'node_modules/link'));
  };
  packageTree(target, '1.0.0', oldByte); packageTree(source, '2.0.0', 'new');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  symlinkSync('../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', bin);
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, 'pi.tgz');
  const pack = () => execFileSync('/usr/bin/tar', ['-czf', archive, '-C', join(root, 'input'), 'pi-coding-agent']);
  const hash = () => createHash('sha256').update(readFileSync(archive)).digest('hex');
  pack();
  const site: Site = { root, dir, run, pkg: join(root, 'spider'), agentDir: join(root, 'agent'),
    controller: '', alias: 'site', machine: HUB, trial: false, pi: { sha256: hash() } };
  const active = () => readFileSync(join(target, 'node_modules/dependency/sentinel'), 'utf8');
  return { root, site, target, bin, source, pack, hash, active };
}

async function stageFixturePi(site: Site, bin: string) {
  stagePi(site, bin);
}

it('stages an archive with executable modes and relative links before switching it', async () => {
  const f = archiveFixture(), log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await stageFixturePi(f.site, f.bin);
  const receipt = JSON.parse(readFileSync(join(f.site.dir, 'pi.json'), 'utf8'));
  expect(receipt.source).toEqual({ sha256: f.hash() });
  expect(statSync(join(receipt.candidate, 'dist/bundle/cli.js')).mode & 0o777).toBe(0o755);
  expect(readlinkSync(join(receipt.candidate, 'node_modules/link'))).toBe('dependency');
  expect(f.active()).toBe('old');
  await switchFixturePi(f.site, false);
  expect(f.active()).toBe('new');
  await switchFixturePi(f.site, true);
  expect(f.active()).toBe('old');
  expect(log.mock.calls).toEqual([['site: Pi 1.0.0 -> 2.0.0'], ['site: Pi 2.0.0 -> 1.0.0']]);
});

it('passes the Pi switch flag to site stop only when Pi was requested', async () => {
  const f = archiveFixture(), flags: boolean[] = [];
  vi.spyOn(agentModule, 'agents').mockReturnValue({
    async stop(switchingPi?: boolean) { flags.push(!!switchingPi); },
    async quiet() {}, async services() {}, async restart() {},
  });
  vi.spyOn(usageModule, 'stopUsageDashboard').mockResolvedValue();
  vi.spyOn(nodeChildProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: '', stderr: '' } as never);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await runDeploySite({ ...f.site, pi: undefined }, 'stop');
  await runDeploySite(f.site, 'stop');
  expect(flags).toEqual([false, true]);
});

it('rejects a Pi CLI whose version differs from its package', async () => {
  const f = archiveFixture();
  writeFileSync(join(f.source, 'dist/bundle/cli.js'), "#!/usr/bin/env node\nconsole.log('9.9.9')\n", { mode: 0o755 });
  f.pack(); f.site.pi = { sha256: f.hash() };
  await expect(stageFixturePi(f.site, f.bin)).rejects.toThrow(/version/i);
  expect(f.active()).toBe('old');
});

it('rejects a package whose active entry is not executable before stopping', async () => {
  const f = archiveFixture();
  chmodSync(join(f.source, 'dist/bundle/cli.js'), 0o644);
  f.pack(); f.site.pi = { sha256: f.hash() };
  await expect(stageFixturePi(f.site, f.bin)).rejects.toThrow(/executable/i);
  expect(f.active()).toBe('old');
});

it('rejects an archive that contains more than the Pi package tree', async () => {
  const f = archiveFixture();
  writeFileSync(join(f.root, 'input/extra'), 'unexpected');
  execFileSync('/usr/bin/tar', ['-czf', join(f.site.dir, 'pi.tgz'), '-C', join(f.root, 'input'), 'pi-coding-agent', 'extra']);
  f.site.pi = { sha256: f.hash() };
  await expect(stageFixturePi(f.site, f.bin)).rejects.toThrow(/package/i);
  expect(f.active()).toBe('old');
});

it('checks an archive hash before creating an extraction directory', async () => {
  const f = archiveFixture();
  f.site.pi = { sha256: '0'.repeat(64) };
  const before = readdirSync(join(f.target, '..'));
  await expect(stageFixturePi(f.site, f.bin)).rejects.toThrow(/hash/i);
  expect(readdirSync(join(f.target, '..'))).toEqual(before);
  expect(f.active()).toBe('old');
  const full = archiveFixture(), disk = vi.spyOn(nodeFs, 'statfsSync').mockReturnValue({ bavail: 0, bsize: 4096 } as never);
  syncBuiltinESMExports();
  onTestFinished(() => { disk.mockRestore(); syncBuiltinESMExports(); });
  await expect(stageFixturePi(full.site, full.bin)).rejects.toThrow(/room/i);
  expect(full.active()).toBe('old');
});

it.each(['package', 'bin'] as const)('rejects a wrong Pi %s before switching', async wrong => {
  const f = archiveFixture();
  if (wrong === 'package') {
    writeFileSync(join(f.source, 'package.json'), JSON.stringify({ name: 'wrong-package', version: '2.0.0' }));
    f.pack(); f.site.pi = { sha256: f.hash() };
  } else {
    unlinkSync(f.bin); symlinkSync('../other', f.bin);
  }
  await expect(stageFixturePi(f.site, f.bin)).rejects.toThrow(new RegExp(wrong, 'i'));
  expect(f.active()).toBe('old');
});

it('cleans only this trial’s staged archive and package after rollback', async () => {
  for (const trial of [true, false]) {
    const f = archiveFixture(); f.site.trial = trial;
    await stageFixturePi(f.site, f.bin);
    await switchFixturePi(f.site, false);
    if (trial) await switchFixturePi(f.site, true);
    const stage = `${f.target}.stage-${f.site.run}`, other = `${f.target}.stage-22222222-2222-4222-8222-222222222222`;
    mkdirSync(other); writeFileSync(join(other, 'keep'), 'other run');
    const retained = `${f.target}.before-${f.site.run}`;
    if (trial) { mkdirSync(retained); writeFileSync(join(retained, 'keep'), 'retained'); }
    await runDeploySite(f.site, 'cleanup');
    expect(existsSync(stage)).toBe(!trial);
    expect(existsSync(join(f.site.dir, 'pi.tgz'))).toBe(!trial);
    expect(readFileSync(join(other, 'keep'), 'utf8')).toBe('other run');
    expect(existsSync(retained)).toBe(true);
    expect(f.active()).toBe(trial ? 'old' : 'new');
  }
});

it('keeps the staged package after a failed trial undo, so a second undo can finish', async () => {
  const f = archiveFixture(); f.site.trial = true;
  await stageFixturePi(f.site, f.bin);
  await switchFixturePi(f.site, false);
  const before = `${f.target}.before-${f.site.run}`, original = nodeFs.renameSync.bind(nodeFs);
  const rename = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
    if (from === before) throw Error('fixture rename denied');
    return original(from, to);
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  syncBuiltinESMExports();
  onTestFinished(() => { rename.mockRestore(); log.mockRestore(); syncBuiltinESMExports(); });
  await expect(switchFixturePi(f.site, true)).rejects.toThrow(/fixture rename denied/);
  await runDeploySite(f.site, 'cleanup');
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/original Pi is not back/));
  rename.mockRestore(); syncBuiltinESMExports();
  await switchFixturePi(f.site, true);
  expect(f.active()).toBe('old');
});

it('finds the package from a configured CLI file and removes write access for others', async () => {
  const f = archiveFixture();
  chmodSync(join(f.source, 'package.json'), 0o666); f.pack(); f.site.pi = { sha256: f.hash() };
  await stageFixturePi(f.site, join(f.target, 'dist/cli.js'));
  const receipt = JSON.parse(readFileSync(join(f.site.dir, 'pi.json'), 'utf8'));
  expect(receipt).toMatchObject({ target: f.target, entry: 'dist/cli.js' });
  expect(statSync(join(receipt.candidate, 'package.json')).mode & 0o777).toBe(0o644);
  await switchFixturePi(f.site, false);
  expect(f.active()).toBe('new');
});

it('warns if trial Pi cleanup fails but still removes its archive', async () => {
  const f = archiveFixture(); f.site.trial = true;
  await stageFixturePi(f.site, f.bin);
  const stage = `${f.target}.stage-${f.site.run}`, original = nodeFs.rmSync.bind(nodeFs);
  const remove = vi.spyOn(nodeFs, 'rmSync').mockImplementation((path, options) => {
    if (String(path) === stage) throw Error('fixture cleanup denied');
    return original(path, options);
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  syncBuiltinESMExports();
  onTestFinished(() => { remove.mockRestore(); log.mockRestore(); syncBuiltinESMExports(); });
  await runDeploySite(f.site, 'cleanup');
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/Pi.*cleanup.*fixture cleanup denied/));
  expect(existsSync(stage)).toBe(true);
  expect(existsSync(join(f.site.dir, 'pi.tgz'))).toBe(false);
});

it('accepts a previous package when device numbers changed since the apply', async () => {
  const f = archiveFixture();
  await stageFixturePi(f.site, f.bin);
  await switchFixturePi(f.site, false);
  const file = join(f.site.dir, 'pi.json'), receipt = JSON.parse(readFileSync(file, 'utf8'));
  receipt.original.id = `999999:${receipt.original.id.split(':')[1]}`;
  receipt.replacement.id = `999998:${receipt.replacement.id.split(':')[1]}`;
  writeFileSync(file, JSON.stringify(receipt));
  const run = '22222222-2222-4222-8222-222222222222', dir = join(f.root, 'roam/deploy', run);
  mkdirSync(dir, { recursive: true });
  const back: Site = { ...f.site, run, dir, pi: { previous: f.site.run } };
  await stageFixturePi(back, f.bin);
  await switchFixturePi(back, false);
  expect(f.active()).toBe('old');
});

it.each(['target', 'original', 'replacement'] as const)('rejects a previous receipt with a mismatched %s', async field => {
  const f = archiveFixture();
  await stageFixturePi(f.site, f.bin);
  await switchFixturePi(f.site, false);
  const file = join(f.site.dir, 'pi.json'), receipt = JSON.parse(readFileSync(file, 'utf8'));
  if (field === 'target') receipt.target += '-other';
  else receipt[field].id = '1:0';
  writeFileSync(file, JSON.stringify(receipt));
  const run = '22222222-2222-4222-8222-222222222222', dir = join(f.root, 'roam/deploy', run);
  mkdirSync(dir, { recursive: true });
  await expect(stageFixturePi({ ...f.site, run, dir, pi: { previous: f.site.run } }, f.bin)).rejects.toThrow(/previous/i);
  expect(f.active()).toBe('new');
});

it('restores each site’s own previous package and refuses to consume it twice', async () => {
  const sites = [archiveFixture('first'), archiveFixture('second')];
  const restored: string[] = [];
  for (const f of sites) {
    await stageFixturePi(f.site, f.bin);
    await switchFixturePi(f.site, false);
    const run = '22222222-2222-4222-8222-222222222222', dir = join(f.root, 'roam/deploy', run);
    mkdirSync(dir, { recursive: true });
    const back: Site = { ...f.site, run, dir, pi: { previous: f.site.run } };
    await stageFixturePi(back, f.bin);
    expect(JSON.parse(readFileSync(join(back.dir, 'pi.json'), 'utf8')).source).toEqual({ previous: f.site.run });
    await switchFixturePi(back, false);
    restored.push(f.active());
    await switchFixturePi(back, false);
    const again: Site = { ...back, run: '33333333-3333-4333-8333-333333333333',
      dir: join(f.root, 'roam/deploy/33333333-3333-4333-8333-333333333333') };
    mkdirSync(again.dir, { recursive: true });
    await expect(stageFixturePi(again, f.bin)).rejects.toThrow(/previous/i);
  }
  expect(restored).toEqual(['first', 'second']);
  expect(sites.map(f => f.active())).toEqual(restored);
  const missing = archiveFixture();
  missing.site.pi = { previous: '44444444-4444-4444-8444-444444444444' };
  await expect(stageFixturePi(missing.site, missing.bin)).rejects.toThrow(/previous/i);
  expect(missing.active()).toBe('old');
});

async function collectAndConvert(site: Site) {
  for (const step of ['backup', 'collect', 'convert'] as const) await dataStep(site, step);
}

it.each([false, true])('builds a missing index after repos checks (trial=%s)', async trial => {
  const fixture = unindexed();
  const { work, dir } = fixture;
  const site = redeploySite(fixture, trial);
  // Read-only collection can create an empty WAL, but must not change data.
  const live = files(work, true);
  const detached = process.env.SPIDER_DEPLOY_DETACHED;
  onTestFinished(() => { vi.stubEnv('SPIDER_DEPLOY_DETACHED', detached); });
  vi.stubEnv('SPIDER_DEPLOY_DETACHED', '1');
  await collectAndConvert(site);
  const stores = JSON.parse(readFileSync(join(dir, 'stores.json'), 'utf8')) as ReturnType<typeof backupStores>;
  const target = stores.find(store => store.path === work)!.target;
  expect(hasWriterIndex(target)).toBe(false);
  await runDeploySite(site, 'convert'); // Both conversion passes still see the original pins.
  await dataStep(site, 'repos', 'index-test');
  expect(hasWriterIndex(target)).toBe(true);
  const indexed = files(target);
  await runDeploySite(site, 'repos', 'index-test'); // A retry after a lost reply uses the done marker.
  expect(files(target)).toEqual(indexed);
  if (trial) expect(files(work, true)).toEqual(live);
});

it('leaves the index missing if a store changed after convert', async () => {
  const fixture = unindexed();
  const site = redeploySite(fixture, false);
  await collectAndConvert(site);
  const db = openDb(fixture.work);
  try { db.exec("UPDATE ledger_work SET goal='changed after convert'"); } finally { db.close(); }
  await expect(dataStep(site, 'repos')).rejects.toThrow('Store changed');
  expect(hasWriterIndex(fixture.work)).toBe(false);
});

it('warns and finishes repos when SQLite cannot build the index', async () => {
  const fixture = unindexed(true);
  const site = redeploySite(fixture, false);
  await collectAndConvert(site);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await dataStep(site, 'repos');
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/Could not create Ledger writer index:.*already a table/));
  expect(hasWriterIndex(fixture.work)).toBe(false);
});

it('continues past a locked store and builds its index on a later open', async () => {
  const fixture = unindexed();
  const { work, source, dir } = fixture;
  const repo = source.repos[0].path, repoIndex = 'idx_vector_map_owner';
  const db = openDb(repo);
  try {
    db.exec(`DROP INDEX IF EXISTS ${repoIndex};
      CREATE TABLE padding (bytes BLOB);
      INSERT INTO padding VALUES (zeroblob(${8 * 1024 * 1024}));
      DROP TABLE padding;`);
  } finally { db.close(); }
  expect(statSync(work).size).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  expect(statSync(repo).size).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  expect(hasWriterIndex(work)).toBe(false);
  expect(hasIndex(repo, repoIndex)).toBe(false);

  const site = redeploySite(fixture, false);
  await collectAndConvert(site);
  const part = decode<{ migratedPins: { path: string }[] }>(readFileSync(join(dir, 'part.gz')));
  expect(part.migratedPins.map(pin => pin.path).filter(path => path === work || path === repo)).toEqual([work, repo]);
  const lock = openDb(work, { checkpointOnClose: false });
  try {
    lock.pragma('locking_mode = EXCLUSIVE');
    lock.exec('BEGIN EXCLUSIVE');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await dataStep(site, 'repos');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Could not prepare query indexes for ${work}:`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
      expect(hasIndex(repo, repoIndex)).toBe(true);
    } finally { warn.mockRestore(); }
  } finally {
    if (lock.raw.inTransaction) lock.exec('ROLLBACK');
    lock.close();
  }
  expect(hasWriterIndex(work)).toBe(false);
  openDbAt(work, 'worktree').close();
  expect(hasWriterIndex(work)).toBe(true);
});

it('rolls back after a repos interruption and accepts fresh pins on redeploy', async () => {
  const fixture = unindexed();
  const site = redeploySite(fixture, false);
  const digest = rowDigest(fixture.work);
  const recovery: string[] = [];
  // Use real data steps, but no package switch or service calls. Interrupt the reply
  // after SQLite has written, before the fleet has committed the release.
  await expect(deployFleet([site], false, async (local, step) => {
    if (step === 'backup' || step === 'collect' || step === 'convert' || step === 'repos' || step === 'restore')
      await dataStep(local, step);
    if (step === 'repos') {
      expect(hasWriterIndex(fixture.work)).toBe(true);
      throw Error('repos interrupted');
    }
    if (step === 'restore' || step === 'revert' || step === 'services') recovery.push(step);
  })).rejects.toThrow('repos interrupted');
  expect(recovery).toEqual(['restore', 'revert', 'services']);
  expect(rowDigest(fixture.work)).toBe(digest);
  expect(hasWriterIndex(fixture.work)).toBe(true); // Same-schema rollback keeps the index.
  const fresh = { ...site, dir: join(site.dir, 'retry'), run: 'retry' };
  mkdirSync(fresh.dir);
  await collectAndConvert(fresh);
  const indexed = files(fixture.work, true);
  await dataStep(fresh, 'repos');
  expect(files(fixture.work, true)).toEqual(indexed);
});

function registerForeign(root: string, dir: string) {
  const project = join(dir, 'foreign'), path = join(project, '.spider/project.db');
  mkdirSync(join(project, '.spider'), { recursive: true });
  const foreign = openDb(path);
  try { migrate(foreign, 'worktree', { machineId: BOX, globalRoot: root }); }
  finally { foreign.close(); }
  const global = openDb(join(root, 'spider.db'));
  try {
    global.prepare('INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)')
      .run(project, project, path);
  } finally { global.close(); }
  return path;
}

it.each([[false, null], [true, null], [false, WORK_KEY]] as const)(
  'backs up but skips a valid unlinked foreign store (trial=%s, key=%s)', (trial, key) => {
    const { source: { globalRoot }, dir } = migrated();
    const path = registerForeign(globalRoot, dir);
    if (key) {
      const db = openDb(path);
      try { db.prepare('UPDATE roam_meta SET store_key=?').run(key); }
      finally { db.close(); }
    }
    const stores = backupStores(globalRoot, dir, trial);
    const foreign = stores.find(store => store.path === path)!;
    const before = files(path);
    expect(files(foreign.backup)).toEqual(before);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const part = collectStores(globalRoot, dir, HUB, stores, trial);
      expect(warn.mock.calls).toEqual([[expect.stringContaining(path)]]);
      expect(part.alreadyMigrated.map(store => store.path)).toEqual(stores.filter(store => store !== foreign).map(store => store.path));
      const report = writeMigratedReport(dir, [part], [HUB]);
      expect(readFileSync(report, 'utf8')).not.toContain(path);
      const homes = convertStores([part], HUB, 'fixture', null, stores);
      convertStores([part], HUB, 'fixture', homes, stores);
      restoreStores(stores);
      // SQLite can create an empty WAL on read-only opens; only compare data bytes.
      const empty = createHash('sha256').digest('hex');
      expect(files(path).map(hash => hash === empty ? null : hash)).toEqual(before);
    } finally { warn.mockRestore(); }
  },
);

it.each(['linked file', 'planned key', 'sync key', 'partial migration', 'held-row mismatch', 'damaged layout', 'changed trial copy'])(
  'still refuses a foreign store with a %s', reason => {
    const { source: { globalRoot }, work, dir } = migrated();
    const path = registerForeign(globalRoot, dir);
    const global = openDb(join(globalRoot, 'spider.db')), foreign = openDb(path);
    try {
      if (reason === 'linked file') {
        global.prepare(`INSERT INTO roam_store_links VALUES (?,?,'native',?,'stream','dev','ino')`).run(WORK_KEY, path, HUB);
      } else if (reason === 'planned key' || reason === 'sync key') {
        foreign.prepare('UPDATE roam_meta SET store_key=?').run(WORK_KEY);
        if (reason === 'planned key') {
          const plan = readPlan(global);
          const holders = [...plan.holders, { key: WORK_KEY, machine: HUB, instance: '0'.repeat(64), stream: HUB }];
          global.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?')
            .run(canonicalScopedJson({ version: 1, value: { ...plan, holders } }), '["plan"]');
        } else {
          const local = openDb(work);
          try { local.prepare('UPDATE roam_meta SET store_key=?').run(WORK_KEY); }
          finally { local.close(); }
        }
      } else if (reason === 'partial migration') foreign.exec('DELETE FROM roam_ledger_upgrade');
      else if (reason === 'damaged layout') foreign.exec('DROP TABLE roam_cursors');
      else if (reason === 'held-row mismatch') {
        foreign.prepare('ATTACH DATABASE ? AS original').run(work);
        foreign.exec('CREATE TABLE main.ledger_held_todos AS SELECT * FROM original.ledger_held_todos');
      }
    } finally { foreign.close(); global.close(); }
    const trial = reason === 'changed trial copy';
    const stores = backupStores(globalRoot, dir, trial);
    if (trial) {
      const target = openDb(stores.find(store => store.path === path)!.target);
      try { target.exec("INSERT INTO sessions(id,started_at) VALUES ('changed',1)"); }
      finally { target.close(); }
    }
    expect(() => collectStores(globalRoot, dir, HUB, stores, trial)).toThrow(path);
  },
);

it('refuses a skipped foreign store changed after collection', () => {
  const { source: { globalRoot }, dir } = migrated();
  const path = registerForeign(globalRoot, dir);
  const stores = backupStores(globalRoot, dir, false);
  const part = collectStores(globalRoot, dir, HUB, stores, false);
  const db = openDb(path);
  try { db.exec("INSERT INTO sessions(id,started_at) VALUES ('changed',1)"); }
  finally { db.close(); }
  expect(() => convertStores([part], HUB, 'fixture', null, stores)).toThrow(path);
});

it('refuses a legacy foreign store before converting a legacy cohort', () => {
  const { sources: [{ globalRoot }], control, workFiles: [work] } = nativeInput(false);
  const db = openDb(work);
  try { db.prepare('UPDATE roam_meta SET machine_id=?').run(BOX); }
  finally { db.close(); }
  const stores = backupStores(globalRoot, control, false);
  expect(() => collectStores(globalRoot, control, HUB, stores, false)).toThrow(`Cannot collect store ${work}: Store identity changed`);
});

it.each([false, true])('keeps committed Ledger WAL frames intact (trial=%s)', trial => {
  const { source, work, dir } = migrated();
  const reader = openDbReadOnly(work)!;
  try {
    reader.raw.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM ledger_work').get();
    const writer = openDb(work, { checkpointOnClose: false });
    try {
      const project = readUpgrade(writer).key;
      const id = writer.prepare('SELECT id FROM ledger_work').pluck().get() as string;
      commitChange(writer, { project, sessionId: 'parent' },
        { op: 'update', id, expectedRevision: 2, operationId: 'in-wal', reason: 'Edit', next: 'Later' });
    } finally { writer.close(); }
    expect(statSync(work + '-wal').size).toBeGreaterThan(0);
    const stores = backupStores(source.globalRoot, dir, trial);
    const before = files(work), logical = rows(work);
    const part = collectStores(source.globalRoot, dir, HUB, stores, trial);
    expect(part.alreadyMigrated.find(item => item.path === work)?.events).toBe(3);
    const homes = convertStores([part], HUB, 'fixture', null, stores);
    convertStores([part], HUB, 'fixture', homes, stores);
    expect(rows(work)).toEqual(logical);
    expect(files(work)).toEqual(before);
  } finally { if (reader.raw.inTransaction) reader.raw.exec('ROLLBACK'); reader.close(); }
});

it('checks an uncheckpointed WAL without a surviving SQLite connection', () => {
  const { source, work, dir } = migrated();
  const reader = openDbReadOnly(work)!;
  try {
    reader.raw.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM ledger_work').get();
    const writer = openDb(work, { checkpointOnClose: false });
    try {
      const project = readUpgrade(writer).key;
      const id = writer.prepare('SELECT id FROM ledger_work').pluck().get() as string;
      commitChange(writer, { project, sessionId: 'parent' },
        { op: 'update', id, expectedRevision: 2, operationId: 'orphan-wal', reason: 'Edit', next: 'Later' });
    } finally { writer.close(); }
    copyFileSync(work, join(dir, 'saved-main'));
    copyFileSync(work + '-wal', join(dir, 'saved-wal'));
  } finally { if (reader.raw.inTransaction) reader.raw.exec('ROLLBACK'); reader.close(); }
  copyFileSync(join(dir, 'saved-main'), work);
  copyFileSync(join(dir, 'saved-wal'), work + '-wal');
  if (existsSync(work + '-shm')) unlinkSync(work + '-shm');
  const before = files(work), stores = backupStores(source.globalRoot, dir, true);
  const part = collectStores(source.globalRoot, dir, HUB, stores, true);
  expect(part.alreadyMigrated.find(item => item.path === work)?.events).toBe(3);
  const homes = convertStores([part], HUB, 'fixture', null, stores);
  convertStores([part], HUB, 'fixture', homes, stores);
  expect(files(work)).toEqual(before);
});

it('leaves a migrated roaming worktree and its later Ledger event unchanged', async () => {
  const { sources: [source], control, root, workFiles: [work] } = nativeInput(false);
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  catalog.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('parent','${HUB}',1,1,'running')`);
  catalog.close();
  const old = openDb(work);
  old.exec(`UPDATE roam_meta SET store_key='${WORK_KEY}',capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active');
    INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'a'.repeat(32)}','parent',1,'roaming work',2)`);
  old.close();
  const originals = backupStores(source.globalRoot, control, false);
  const initial = collectStores(source.globalRoot, control, HUB, originals, false);
  const homes = convertStores([initial], HUB, 'fixture', null);
  convertStores([initial], HUB, 'fixture', homes);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  const db = openDb(work);
  try {
    const plan = upgradePlan(global)!;
    await proveStore({ globalDb: global, open: key => key === 'global' ? global : db,
      async exchange() { throw Error('unexpected remote'); }, async transfer() { throw Error('unexpected remote'); } }, plan, WORK_KEY);
    const id = db.prepare('SELECT id FROM ledger_work').pluck().get() as string;
    vi.setSystemTime(new Date('2026-01-03T03:04:05.000Z'));
    try { commitChange(db, { project: WORK_KEY, sessionId: 'parent' },
      { op: 'update', id, expectedRevision: 1, operationId: 'later', reason: 'Edit', next: 'Next' }); }
    finally { vi.useRealTimers(); }
  } finally { db.close(); global.close(); }
  const before = rows(work), dir = join(root, 'again');
  mkdirSync(dir);
  const stores = backupStores(source.globalRoot, dir, false);
  const part = collectStores(source.globalRoot, dir, HUB, stores, false);
  expect(part.alreadyMigrated.find(store => store.path === work)).toEqual({ path: work, scope: 'worktree',
    status: 'already migrated', openWork: 1, heldRows: 0, events: 2, newestEvent: '2026-01-03T03:04:05.000Z' });
  const nextHomes = convertStores([part], HUB, 'later release', null, stores);
  convertStores([part], HUB, 'later release', nextHomes, stores);
  expect(rows(work)).toEqual(before);
});

it('keeps stale native work visible and writable without repair', () => {
  const { sources: [source], control, root, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project, stale = join(project, '.git');
  execFileSync('git', ['init', '-q', project], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.prepare('UPDATE projects SET project_key=?,git_common_dir=? WHERE db_path=?').run(stale, stale, work);
  global.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
    VALUES (?,?,?,?,?,1,2)`).run(project, project, stale, stale, work);
  global.close();
  const stores = backupStores(source.globalRoot, control, false);
  const initial = collectStores(source.globalRoot, control, HUB, stores, false);
  initial.files.find(item => item.path === work)!.project = stale;
  const homes = convertStores([initial], HUB, 'fixture', null);
  convertStores([initial], HUB, 'fixture', homes);
  const before = rowDigest(work), dir = join(root, 'again');
  mkdirSync(dir);
  const current = backupStores(source.globalRoot, dir, false);
  const part = collectStores(source.globalRoot, dir, HUB, current, false);
  const nextHomes = convertStores([part], HUB, 'later release', null, current);
  convertStores([part], HUB, 'later release', nextHomes, current);
  expect(rowDigest(work)).toBe(before);
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  const db = openDb(work);
  try {
    const selected = resolveProjectReadOnlyIn(catalog, project, 'parent');
    expect(selected).toMatchObject({ projectKey: project, dbPath: work });
    let session = 'parent';
    const ctx = { cwd: project, sessionManager: { getSessionId: () => session } };
    const currentGrant = createLedgerAuthority(() => ({ kind: 'parent', ctx, db, project: selected }));
    const grant = currentGrant()!;
    expect(grant.owner.project).toBe(stale);
    const id = db.prepare('SELECT id FROM ledger_work WHERE session_id=?').pluck().get('parent') as string;
    expect(readWork(db, grant.owner, id).goal).toBe('local work');
    commitChange(db, grant.owner, { op: 'record', id, operationId: 'native-edit', expectedRevision: 1, checkpoint: 'Checked' });
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('second',1,?)").run(HUB);
    session = 'second';
    commitChange(db, currentGrant()!.owner, { op: 'add', operationId: 'second', goal: 'Second', doneWhen: 'Verified', next: 'Check' });
    expect(db.prepare('SELECT DISTINCT project FROM ledger_owners').pluck().all()).toEqual([stale]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); catalog.close(); }
});

it('writes the counts from all sites to a private per-store report', () => {
  const { dir } = migrated();
  const store: Report = { path: '/fixture/store.db', scope: 'worktree', status: 'already migrated',
    openWork: 3, heldRows: 2, events: 4, newestEvent: '2026-01-02T03:04:05.000Z' };
  const second: Report = { path: '/fixture/second.db', scope: 'repo', status: 'already migrated',
    openWork: 0, heldRows: 1, events: 0, newestEvent: null };
  const untrusted = { ...second, machine: 'other-site.invalid' };
  expect(() => writeMigratedReport(dir, [{ machine: HUB, alreadyMigrated: [store] }], [BOX])).toThrow(/machine/i);
  const file = writeMigratedReport(dir, [{ machine: HUB, alreadyMigrated: [store] }, { machine: BOX, alreadyMigrated: [untrusted] }], [HUB, BOX]);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ machine: HUB, ...store }, { machine: BOX, ...second }]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it('refuses a schema 15 store with an unfinished native proof and names its path', () => {
  const { source, work, dir } = migrated();
  const db = openDb(work);
  db.prepare('DELETE FROM roam_ledger_upgrade WHERE k=?').run('["native-readback"]');
  db.close();
  const before = rowDigest(work);
  const stores = backupStores(source.globalRoot, dir, false);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, false)).toThrow(work);
  expect(rowDigest(work)).toBe(before);
});

it('excludes delivered work from the open Ledger count', () => {
  const { source, work, dir } = migrated();
  const db = openDb(work);
  db.exec("UPDATE ledger_work SET state='delivered'");
  db.close();
  const stores = backupStores(source.globalRoot, dir, false);
  const part = collectStores(source.globalRoot, dir, HUB, stores, false);
  expect(part.alreadyMigrated.find(store => store.path === work)).toMatchObject({ openWork: 0, events: 2 });
});

it('accepts and preserves held originals containing invalid UTF-8 bytes', () => {
  const { source, work, dir } = migrated(true);
  const stores = backupStores(source.globalRoot, dir, true);
  const part = collectStores(source.globalRoot, dir, HUB, stores, true);
  expect(part.alreadyMigrated.find(store => store.path === work)?.heldRows).toBe(1);
  const copy = openDbReadOnly(stores.find(store => store.path === work)!.target)!;
  try { expect(copy.prepare('SELECT hex(text) FROM ledger_held_todos').pluck().get()).toBe('618062'); }
  finally { copy.close(); }
});

it.each(['worktree', 'repo'] as const)('refuses missing held rows in a migrated %s store', scope => {
  const { source, work, dir } = migrated();
  const path = scope === 'worktree' ? work : source.repos[0].path;
  const db = openDb(path);
  db.exec('DROP TABLE ledger_held_todos');
  db.close();
  const stores = backupStores(source.globalRoot, dir, false);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, false)).toThrow(path);
});

it('refuses a locally valid native proof bound to a different catalog generation', () => {
  const { source, work, dir } = migrated();
  const db = openDb(work);
  try {
    const proof = JSON.parse(db.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["store"]') as string);
    proof.binding.generation = 'a'.repeat(64);
    db.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson(proof), '["store"]');
    db.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?')
      .run(canonicalScopedJson({ version: 1, digest: evidenceDigest(proof) }), '["native-readback"]');
    expect(() => assertStartupUpgradeSafe(db, 15, HUB, 'worktree')).not.toThrow();
  } finally { db.close(); }
  const stores = backupStores(source.globalRoot, dir, false);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, false)).toThrow(work);
});

it('refuses a trial copy that changed after backup and names its store', () => {
  const { source, work, dir } = migrated();
  const stores = backupStores(source.globalRoot, dir, true);
  const copy = stores.find(store => store.path === work)!;
  const db = openDb(copy.target);
  db.exec("UPDATE ledger_work SET goal='different copy'");
  db.close();
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, true)).toThrow(work);
});

it.each([false, true])('refuses a migrated store changed after collection (trial=%s)', trial => {
  const { source, work, dir } = migrated();
  const stores = backupStores(source.globalRoot, dir, trial);
  const part = collectStores(source.globalRoot, dir, HUB, stores, trial);
  const copy = stores.find(store => store.path === work)!;
  const db = openDb(copy.target);
  db.exec("UPDATE ledger_work SET goal='different after collection'");
  db.close();
  expect(() => convertStores([part], HUB, 'fixture', null, stores)).toThrow(work);
  if (!trial) {
    restoreStores(stores);
    const after = openDbReadOnly(work)!;
    try { expect(after.prepare('SELECT goal FROM ledger_work').pluck().get()).toBe('different after collection'); }
    finally { after.close(); }
  }
});

it('refuses an unknown future schema and names its path', () => {
  const { source, work, dir } = migrated();
  const db = openDb(work);
  db.exec('PRAGMA user_version=16');
  db.close();
  const stores = backupStores(source.globalRoot, dir, false);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, false)).toThrow(work);
});

it('does not restore a schema 15 backup over a later Ledger write', () => {
  const { source, work, dir } = migrated();
  const stores = backupStores(source.globalRoot, dir, false);
  const db = openDb(work);
  db.exec("UPDATE ledger_work SET goal='write after backup'");
  db.close();
  restoreStores(stores);
  const after = openDbReadOnly(work)!;
  try { expect(after.prepare('SELECT goal FROM ledger_work').pluck().get()).toBe('write after backup'); }
  finally { after.close(); }
});

it('does not restore a partially migrated store over a later Ledger write', () => {
  const { source, work, dir } = migrated();
  const db = openDb(work);
  db.exec('PRAGMA user_version=14');
  db.close();
  const stores = backupStores(source.globalRoot, dir, false);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, false)).toThrow(work);
  const later = openDb(work);
  later.exec("UPDATE ledger_work SET goal='later write in partial store'");
  later.close();
  restoreStores(stores);
  const after = openDbReadOnly(work)!;
  try { expect(after.prepare('SELECT goal FROM ledger_work').pluck().get()).toBe('later write in partial store'); }
  finally { after.close(); }
});

it('accepts multiple sites from the same real migration without changing them', () => {
  const sites = [HUB, BOX].map(machine => {
    const replica = createReplica('global', machine);
    replica.db.exec('UPDATE roam_meta SET capture_enabled=1');
    replica.db.close();
    renameSync(join(replica.root, 'store.db'), join(replica.root, 'spider.db'));
    const dir = join(replica.root, 'first');
    mkdirSync(dir);
    const stores = backupStores(replica.root, dir, false);
    return { machine, root: replica.root, stores, part: collectStores(replica.root, dir, machine, stores, false) };
  });
  const parts = sites.map(site => site.part);
  const homes = parts.flatMap(part => convertStores(parts, part.machine, 'fixture', null));
  for (const site of sites) convertStores(parts, site.machine, 'fixture', homes);
  const again = sites.map(site => {
    const dir = join(site.root, 'again');
    mkdirSync(dir);
    const stores = backupStores(site.root, dir, false);
    return { ...site, stores, before: rows(stores[0].path), part: collectStores(site.root, dir, site.machine, stores, false) };
  });
  const current = again.map(site => site.part);
  for (const site of again) {
    const nextHomes = convertStores(current, site.machine, 'later release', null, site.stores);
    convertStores(current, site.machine, 'later release', nextHomes, site.stores);
    expect(rows(site.stores[0].path)).toEqual(site.before);
  }
});

it('refuses individually valid sites whose migrated catalogs have different manifests', () => {
  const first = migrated();
  const firstStores = backupStores(first.source.globalRoot, first.dir, false);
  const firstPart = collectStores(first.source.globalRoot, first.dir, HUB, firstStores, false);
  const second = migrated();
  const secondStores = backupStores(second.source.globalRoot, second.dir, false);
  const secondPart = collectStores(second.source.globalRoot, second.dir, HUB, secondStores, false);
  const before = rows(second.work);
  expect(() => convertStores([firstPart, secondPart], HUB, 'fixture', null, firstStores))
    .toThrow(join(second.source.globalRoot, 'spider.db'));
  expect(rows(second.work)).toEqual(before);
});

it('refuses a migrated site paired with a legacy site before conversion', () => {
  const current = migrated();
  const currentStores = backupStores(current.source.globalRoot, current.dir, false);
  const currentPart = collectStores(current.source.globalRoot, current.dir, HUB, currentStores, false);
  const old = nativeInput(false);
  const global = openDb(join(old.sources[0].globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.close();
  const oldStores = backupStores(old.sources[0].globalRoot, old.control, true);
  const oldPart = collectStores(old.sources[0].globalRoot, old.control, HUB, oldStores, true);
  const before = rows(current.work);
  expect(() => convertStores([currentPart, oldPart], HUB, 'fixture', null)).toThrow(oldPart.files[0].path);
  expect(rows(current.work)).toEqual(before);
  const stillOld = openDbReadOnly(oldStores[0].target)!;
  try { expect(stillOld.pragma('user_version')).toBe(14); } finally { stillOld.close(); }
});

it('refuses a mixed legacy and migrated cohort before converting it', () => {
  const { source, work, dir, originals } = migrated();
  const legacy = originals.find(store => store.path === work)!;
  copyFileSync(legacy.backup, work);
  const stores = backupStores(source.globalRoot, dir, true);
  expect(() => collectStores(source.globalRoot, dir, HUB, stores, true)).toThrow(work);
});
