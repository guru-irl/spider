import { constants, copyFileSync, existsSync, mkdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureQueryIndexes, migrate, prepareLegacyDeploy, openDb, openDbReadOnly, resolveProjectReadOnlyIn, SCHEMA_VERSION, type Db } from '@spider/db-core';
import { evidenceDigest } from '@spider/db-core/roam/upgrade-evidence';
import { deployInventory } from '@spider/db-core/roam/upgrade-deploy';
import { assertPlannedStore, assertStartupUpgradeSafe, installCheckedProof, readBinding, readPlan, readRoot, readUpgrade, saveBinding } from '@spider/db-core/roam/upgrade-state';
import { isRoamUuid } from '@spider/db-core/roam/codec';
import { inspectStoreIdentity } from '@spider/db-core/roam/layout';
import { canonicalScopedJson, scopedFileIdentity } from '@spider/db-core/roam/scoped-prefix';
import type { CheckedFile, HomeProof, Pin } from '@spider/db-core/roam/upgrade-contracts';
import type { Scope, StoreKey } from '@spider/db-core/roam/types';
import { backupSha, finishCommittedFile } from './ledger-upgrade';
import { readDepartures } from './ledger-upgrade-moves';

import { inputFacts, moveJournal, sessionFacts, streamFacts, verifyDelivery, type FileFact, type MigratedStore, type Part, type Store } from './deploy-min-facts';
import { selectRepo, selectWork } from './deploy-min-select';
import { listStoreKeys } from './store-inventory';

const suffixes = ['', '-wal', '-shm'];
// A process closing its last connection checkpoints the WAL into the main
// file. A copy taken during that write is torn, so copy until it is stable.
const stamp = (file: string) => suffixes.slice(0, 2).map(suffix => {
  try { const s = statSync(file + suffix, { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}`; } catch { return '-'; }
}).join('|');
export function copy(from: string, to: string, restore = false, copied: () => void = () => {}): void {
  for (let attempt = 0; ; attempt++) {
    const before = stamp(from);
    for (const suffix of suffixes) {
      if (!suffix || existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix, process.platform === 'darwin' ? constants.COPYFILE_FICLONE : 0);
      else if (existsSync(to + suffix)) unlinkSync(to + suffix);
    }
    copied();
    if (restore || stamp(from) === before) return;
    if (attempt >= 20) throw Error(`Store kept changing while it was copied: ${from}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}
export function restoreStores(stores: Store[]): void {
  for (const store of stores) {
    const backup = openDbReadOnly(store.backup);
    if (!backup) throw Error(`Missing store backup: ${store.path}`);
    let version: number, partial: boolean;
    try {
      version = Number(backup.pragma('user_version'));
      partial = !!backup.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('roam_ledger_upgrade','ledger_work')").get();
    } finally { backup.close(); }
    // Current schemas may have new indexes, but no converted data to restore.
    // Never overwrite current or unknown schemas with the backup.
    if (version > 0 && version < 15 && !partial) copy(store.backup, store.path, true);
  }
}
function rows(db: Db, table: string) {
  if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?').get(table)) return [];
  return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, string>[];
}
export function backupStores(root: string, dir: string, trial: boolean): Store[] {
  const stores = new Map<string, Store>();
  mkdirSync(join(dir, 'backup'));
  function add(file: string, scope: Scope, project: string | null = null) {
    const path = realpathSync(file);
    if (stores.has(path)) return;
    const name = `${stores.size}.db`, backup = join(dir, 'backup', name);
    copy(path, backup);
    const target = trial ? join(dir, name) : path;
    if (trial) copy(backup, target);
    stores.set(path, { path, backup, target, scope, project });
  }
  add(join(root, 'spider.db'), 'global');
  // Read the catalog from a disposable copy. SQLite may create shared memory even on a read-only open.
  const catalog = join(dir, 'catalog.db');
  copy(join(dir, 'backup/0.db'), catalog);
  const db = openDbReadOnly(catalog)!;
  try {
    const links = rows(db, 'roam_store_links'), folders = rows(db, 'roam_folder_associations');
    for (const link of links) {
      const scope = link.store_key.split(':')[0] as Scope;
      add(link.file, scope, folders.find(f => f.worktree_key === link.store_key)?.path);
    }
    const projects = rows(db, 'projects');
    const known = new Set(links.map(link => link.store_key));
    for (const location of rows(db, 'roam_workspace_maps')) {
      const path = join(location.path, '.spider/project.db');
      if (!known.has(`worktree:${location.repo_key}:${location.workspace_id}`) && existsSync(path)) add(path, 'worktree', location.path);
    }
    for (const p of projects) {
      if (existsSync(p.db_path)) add(p.db_path, 'worktree', p.project_key);
      const repo = p.git_common_dir ? join(p.git_common_dir, 'spider/repo.db') : join(p.project_key, '.spider/repo.db');
      if (existsSync(repo)) add(repo, 'repo', p.project_key);
    }
    for (const route of rows(db, 'run_routes')) {
      if (existsSync(route.db_path) && route.db_path.endsWith('/.spider/project.db'))
        add(route.db_path, 'worktree', dirname(dirname(route.db_path)));
    }
  } finally { db.close(); }
  const journal = join(root, 'roam/journal.db');
  if (existsSync(journal)) copy(journal, join(dir, 'journal.db'));
  return [...stores.values()];
}

function missingCwd(cwd: string): boolean {
  try { return !statSync(cwd).isDirectory(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return true;
    throw error;
  }
}

/** Worktree stores need one host identity. A shared repo store keeps its first
 * registered project as its display owner; each worktree has its own identity. */
function nativeProject(dir: string, store: Store): string {
  const catalog = openDbReadOnly(join(dir, 'catalog.db'));
  if (!catalog) throw Error('Missing catalog for native project selection');
  try {
    const candidates = rows(catalog, 'projects').filter(p => {
      const file = store.scope === 'worktree' ? p.db_path : p.git_common_dir
        ? join(p.git_common_dir, 'spider/repo.db') : join(p.project_key, '.spider/repo.db');
      return file && existsSync(file) && realpathSync(file) === store.path;
    });
    const projects = new Set<string>(), repos = new Set<string>();
    for (const candidate of candidates) {
      const cwd = candidate.real_path;
      if (!cwd) throw Error('Missing native project registration');
      if (missingCwd(cwd)) {
        console.warn(`Skipping stale native project registration: working directory missing: ${cwd}`);
        continue;
      }
      let resolved: ReturnType<typeof resolveProjectReadOnlyIn>;
      try { resolved = resolveProjectReadOnlyIn(catalog, cwd); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !missingCwd(cwd)) throw error;
        console.warn(`Skipping stale native project registration: working directory missing: ${cwd}`);
        continue;
      }
      const file = store.scope === 'worktree' ? resolved.dbPath : resolved.repoDbPath;
      if (resolved.storage !== 'native' || !existsSync(file) || realpathSync(file) !== store.path) {
        throw Error('Ambiguous native project store');
      }
      projects.add(resolved.projectKey);
      if (store.scope === 'repo') repos.add(resolved.gitCommonDir ? realpathSync(resolved.gitCommonDir) : resolved.projectKey);
    }
    if (repos.size > 1) throw Error('Ambiguous native repository identity');
    if (!projects.size) {
      const root = store.scope === 'worktree' ? dirname(dirname(store.path)) : store.project;
      if (!root || !existsSync(root)) throw Error('Missing live native project identity');
      const resolved = resolveProjectReadOnlyIn(catalog, root);
      const file = store.scope === 'worktree' ? resolved.dbPath : resolved.repoDbPath;
      if (resolved.storage !== 'native' || !existsSync(file) || realpathSync(file) !== store.path) {
        throw Error('Missing live native project identity');
      }
      projects.add(resolved.projectKey);
    }
    if (store.scope === 'worktree' && projects.size !== 1) throw Error('Ambiguous native project identity');
    return store.scope === 'repo' && store.project && projects.has(store.project) ? store.project : [...projects][0];
  } finally { catalog.close(); }
}

// A read-only SQLite connection may create an empty WAL. It contains no data
// and is equivalent to an absent WAL for this check.
function dataStamp(file: string): string {
  const main = statSync(file, { bigint: true });
  const wal = statSync(file + '-wal', { bigint: true, throwIfNoEntry: false });
  return `${main.ino}:${main.size}:${main.mtimeNs}|${wal?.size ? `${wal.ino}:${wal.size}:${wal.mtimeNs}` : '-'}`;
}
function sameImage(source: string, snapshot: string): void {
  const before = dataStamp(source);
  const digest = (file: string, optional: boolean) => {
    const stat = statSync(file, { throwIfNoEntry: false });
    return optional && (!stat || !stat.size) ? null : backupSha(file);
  };
  for (const suffix of ['', '-wal']) {
    if (digest(source + suffix, !!suffix) !== digest(snapshot + suffix, !!suffix)) {
      throw Error('Trial copy differs from the stopped store');
    }
  }
  if (dataStamp(source) !== before) throw Error('Store changed while checking the trial copy');
}

function checkHeldRows(db: Db): void {
  const proof = readUpgrade(db);
  const held = 'dispositions' in proof ? proof.dispositions.filter(row => row.instance === proof.instance && row.kind === 'unresolved') : [];
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_held_todos'").get();
  const actual = exists ? db.prepare('SELECT * FROM ledger_held_todos NOT INDEXED').all() as Record<string, unknown>[] : [];
  const expected = new Map(held.map(row => [row.id, row.digest]));
  if (expected.size !== held.length || actual.length !== held.length) throw Error('Held originals do not match the migration proof');
  for (const row of actual) {
    const id = String(row.id), digest = expected.get(id);
    if (!digest || digest !== evidenceDigest(row)) throw Error('Held original differs from the migration proof');
    expected.delete(id);
  }
  if (expected.size) throw Error('Missing held original');
}

function migratedStore(store: Store, target: Db, machine: string, trial: boolean,
  unclaimed: (key: StoreKey | null) => boolean): MigratedStore | null {
  const source = trial ? openDbReadOnly(store.path) : target;
  if (!source) throw Error('Missing source store');
  try {
    return source.raw.transaction(() => {
      const before = dataStamp(store.path);
      if (Number(source.pragma('user_version')) !== 15) throw Error('Source schema changed');
      const meta = source.prepare('SELECT machine_id, store_key FROM roam_meta WHERE id=1').get() as
        { machine_id: string; store_key: StoreKey | null } | undefined;
      const skip = meta && isRoamUuid(meta.machine_id) && meta.machine_id !== machine && unclaimed(meta.store_key);
      const owner = skip ? meta.machine_id : machine;
      assertStartupUpgradeSafe(source, 15, owner, store.scope);
      inspectStoreIdentity(source, store.scope, owner);
      checkHeldRows(source);
      if (trial) sameImage(store.path, store.target);
      if (skip) {
        if (source.pragma('integrity_check(1)') !== 'ok') throw Error('Store integrity check failed');
        if (dataStamp(store.path) !== before) throw Error('Store changed while being checked');
        return null;
      }
      const count = () => {
        const has = (table: string) => !!target.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
        const openWork = has('ledger_work') ? Number(target.prepare("SELECT count(*) FROM ledger_work WHERE state NOT IN ('delivered','abandoned')").pluck().get()) : 0;
        const heldRows = has('ledger_held_todos') ? Number(target.prepare('SELECT count(*) FROM ledger_held_todos').pluck().get()) : 0;
        const events = has('ledger_events') ? Number(target.prepare('SELECT count(*) FROM ledger_events').pluck().get()) : 0;
        const newestEvent = events ? target.prepare('SELECT max(time) FROM ledger_events').pluck().get() as string : null;
        return { path: store.path, scope: store.scope, status: 'already migrated' as const, openWork, heldRows, events, newestEvent };
      };
      const result = trial ? target.raw.transaction(count).deferred() : count();
      if (dataStamp(store.path) !== before) throw Error('Store changed while being checked');
      return result;
    }).deferred();
  } finally { if (trial) source.close(); }
}

/** An in-tree store whose key the catalog links to a private copy on the same
 * stream is retired: the runtime opens only the private copy. It stays
 * untouched as evidence, and is never a second holder of that stream. */
export function retiredCopy(links: { store_key: string; file: string; storage: string; stream_id: string }[],
  path: string, meta: { storeKey: string; stream: string }, listed: Set<string>): boolean {
  return links.some(link => link.store_key === meta.storeKey && link.storage === 'private' && link.file !== path &&
    link.stream_id === meta.stream && listed.has(link.file));
}

export function warnForeignStore(path: string): void {
  console.warn(`Skipping unlinked store belonging to another machine: ${JSON.stringify(path)}`);
}

export function collectStores(root: string, dir: string, machine: string, stores: Store[], trial: boolean): Part {
  if (Number(SCHEMA_VERSION) !== 15) throw Error('Minimal deploy needs an explicit migration path for this schema');
  const part: Part = { machine, platform: process.platform, globalRoot: trial ? dir : root, children: Object.create(null), homes: Object.create(null), files: [], alreadyMigrated: [], catalogGeneration: null, migratedPins: [], skippedForeign: [], journal: null };
  const catalog = openDbReadOnly(join(dir, 'catalog.db'));
  const links = (catalog ? (() => { try { return rows(catalog, 'roam_store_links'); } finally { catalog.close(); } })() : []) as
    { store_key: string; file: string; storage: string; stream_id: string }[];
  const listed = new Set(stores.map(s => s.path)), retired: unknown[] = [], legacy: Store[] = [];
  let roamingKeys: Set<StoreKey> | undefined;
  function roamingKey(key: StoreKey): boolean {
    if (!roamingKeys) {
      const global = openDbReadOnly(join(root, 'spider.db'));
      if (!global) throw Error('Missing global store');
      try {
        const plan = global.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_ledger_upgrade'").get() &&
          global.prepare('SELECT 1 FROM roam_ledger_upgrade WHERE k=?').get('["plan"]') ? readPlan(global) : null;
        const sync = Number(global.pragma('user_version')) >= 14 ? listStoreKeys(global) : [];
        roamingKeys = new Set([...sync, ...(plan?.holders.map(holder => holder.key) ?? [])]);
      } finally { global.close(); }
    }
    return roamingKeys.has(key);
  }
  // Inspect the entire local cohort before opening a legacy store for writes.
  for (const store of stores) {
    const db = openDbReadOnly(store.target);
    if (!db) throw Error(`Missing store: ${store.path}`);
    try {
      const version = Number(db.pragma('user_version'));
      if (!Number.isInteger(version) || version < 1 || version > 15) throw Error(`Unsupported schema ${version}`);
      const meta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_meta'").get()
        ? db.prepare('SELECT * FROM roam_meta WHERE id=1').get() as { machine_id?: string; store_key?: string | null; stream_id?: string | null } | undefined : undefined;
      const foreign = meta?.machine_id !== undefined && meta.machine_id !== machine;
      if (foreign && version < 15) throw Error('Store identity changed');
      if (!foreign && store.scope !== 'global' && meta?.store_key && meta.stream_id &&
          retiredCopy(links, store.path, { storeKey: meta.store_key, stream: meta.stream_id }, listed)) {
        retired.push({ path: store.path, scope: store.scope, key: meta.store_key, stream: meta.stream_id });
        continue;
      }
      if (version === 15) {
        const pin = { path: store.path, source: dataStamp(store.path), target: dataStamp(store.target) };
        const result = migratedStore(store, db, machine, trial, key => store.scope !== 'global' &&
          !links.some(link => realpathSync(link.file) === store.path || key !== null && link.store_key === key) &&
          (key === null || !roamingKey(key)));
        if (dataStamp(store.path) !== pin.source || dataStamp(store.target) !== pin.target) throw Error('Store changed while being checked');
        if (result) {
          part.alreadyMigrated.push(result);
          part.migratedPins.push(pin);
        } else part.skippedForeign.push(pin);
      } else {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('roam_ledger_upgrade','ledger_work')").get()) {
          throw Error('Legacy schema contains partial Ledger migration state');
        }
        legacy.push(store);
      }
    } catch (error) {
      throw Error(`Cannot collect store ${store.path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally { db.close(); }
  }
  if (legacy.length && part.alreadyMigrated.length) throw Error(`Mixed migrated and legacy stores: ${legacy[0].path}, ${part.alreadyMigrated[0].path}`);
  if (part.alreadyMigrated.length) {
    const global = openDbReadOnly(join(root, 'spider.db'));
    if (!global) throw Error(`Missing global store: ${join(root, 'spider.db')}`);
    try {
      const catalog = readUpgrade(global), globalPath = join(root, 'spider.db');
      if (!('manifest' in catalog)) part.catalogGeneration = { path: globalPath, kind: 'initial' };
      else {
        const binding = readBinding(global);
        if (!binding) throw Error(`Missing catalog binding: ${globalPath}`);
        part.catalogGeneration = { path: globalPath, kind: 'migrated', hub: binding.hub, generation: binding.generation,
          manifest: catalog.manifest, release: catalog.release };
      }
      for (const item of part.alreadyMigrated) {
        if (item.scope === 'global') continue;
        const local = openDbReadOnly(item.path);
        if (!local) throw Error(`Missing store: ${item.path}`);
        try {
          const meta = local.prepare('SELECT store_key FROM roam_meta WHERE id=1').get() as { store_key: StoreKey | null };
          const proof = readUpgrade(local);
          if (meta.store_key) assertPlannedStore(global, meta.store_key, local);
          else if (catalog.kind === 'upgrade' && proof.kind !== 'fresh' && proof.kind !== 'noLegacy') {
            const central = readBinding(global), binding = readBinding(local);
            if (proof.kind !== 'native' || !central || !binding || central.hub !== binding.hub ||
                central.generation !== binding.generation || catalog.manifest !== proof.manifest || catalog.release !== proof.release) {
              throw Error('Store binding does not match the catalog');
            }
          }
        } catch (error) {
          throw Error(`Cannot collect store ${item.path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        } finally { local.close(); }
      }
    } finally { global.close(); }
  }
  recheckStores(stores, [...part.migratedPins, ...part.skippedForeign]);
  for (const store of legacy) {
    const { path, scope, target } = store;
    let { project } = store;
    const db = openDb(target, { fileMustExist: true });
    try {
      const version = Number(db.pragma('user_version'));
      if (version < 1 || version >= 15) throw Error(`Store schema changed: ${path}`);
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_meta'").get();
      const columns = hasMeta ? db.prepare('PRAGMA table_info(roam_meta)').all() as { name: string }[] : [];
      const key = columns.some(column => column.name === 'store_key')
        ? (db.prepare('SELECT store_key FROM roam_meta WHERE id=1').get() as { store_key: string | null } | undefined)?.store_key
        : null;
      if (scope !== 'global' && key == null) project = nativeProject(dir, store);
      if (version < 14) prepareLegacyDeploy(db, scope, machine);
      db.pragma('wal_checkpoint(TRUNCATE)');
      const file = { ...scopedFileIdentity(target), sha256: backupSha(target) };
      const { dev, ino } = trial ? scopedFileIdentity(path) : file;
      const meta = db.prepare('SELECT machine_id AS machine, store_key AS storeKey, stream_id AS stream FROM roam_meta WHERE id=1').get() as
        Omit<FileFact['inventory'], 'file'>;
      if (scope !== 'global' && meta.storeKey && meta.stream && retiredCopy(links, path, { storeKey: meta.storeKey, stream: meta.stream }, listed)) {
        retired.push({ path, scope, key: meta.storeKey, stream: meta.stream });
        continue;
      }
      const fact: FileFact = { path, scope, project, file, inventory: { ...meta, file: { dev, ino } },
        members: [], sessions: [], stream: null, inputs: Object.create(null), repoRows: null, repoSessions: [] };
      sessionFacts(db, part, fact);
      fact.stream = streamFacts(db, part, fact);
      if (scope === 'repo' || fact.members.length) {
        inputFacts(db, part, fact, deployInventory(db, scope, project, file, fact.stream?.cut ?? null, backupSha));
      }
      part.files.push(fact);
    } catch (error) {
      throw Error(`Cannot collect store ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally { db.close(); }
  }
  part.journal = moveJournal(dir, part.homes);
  writeFileSync(join(dir, 'retired.json'), JSON.stringify(retired));
  for (const { path } of part.skippedForeign) warnForeignStore(path);
  return part;
}

function recheckStores(stores: Store[], pins: Part['migratedPins']): void {
  for (const pin of pins) {
    const store = stores.find(item => item.path === pin.path);
    if (!store || dataStamp(store.path) !== pin.source || dataStamp(store.target) !== pin.target) {
      throw Error(`Store changed: ${pin.path}`);
    }
  }
}

/** All sites derive the same plan from pins. Only the local site opens the rows. */
export function convertStores(parts: Part[], machine: string, release: string, homes: HomeProof[] | null, stores?: Store[]): HomeProof[] {
  const legacy = parts.flatMap(part => part.files), current = parts.flatMap(part => part.alreadyMigrated);
  if (legacy.length && current.length) throw Error(`Mixed migrated and legacy stores: ${legacy[0].path}, ${current[0].path}`);
  if (current.length) {
    const baseline = parts[0].catalogGeneration;
    if (!baseline) throw Error(`Missing migrated catalog: ${parts[0].globalRoot}`);
    const { path: _, ...expected } = baseline;
    for (const part of parts) {
      const catalog = part.catalogGeneration;
      if (!catalog) throw Error(`Missing migrated catalog: ${part.globalRoot}`);
      const { path, ...observed } = catalog;
      if (canonicalScopedJson(observed) !== canonicalScopedJson(expected)) throw Error(`Catalog generation differs: ${path}`);
    }
  }
  const hub = parts[0].machine, local = parts.find(p => p.machine === machine)!;
  const pins = [...local.migratedPins, ...local.skippedForeign];
  if (local.migratedPins.length !== local.alreadyMigrated.length || pins.length && !stores) {
    throw Error('Missing migrated store pins');
  }
  recheckStores(stores ?? [], pins);
  const globalRoot = local.globalRoot, results: HomeProof[] = [];
  const generation = evidenceDigest({ writers: parts.map(p => p.machine), hub, release });
  const manifest = evidenceDigest({ generation, backup: parts.flatMap(p => p.files.map(f => f.file)) });
  const holders: Pin[] = [];
  for (const part of parts) for (const fact of part.files) if (fact.stream) {
    const { key, stream, instance } = fact.stream.cut;
    if (holders.some(h => h.machine === part.machine && h.key === key || h.instance === instance)) throw Error('Duplicate holder');
    holders.push({ machine: part.machine, key, stream, instance });
  }
  holders.sort((a, b) => {
    const left = canonicalScopedJson([a.key, a.machine]), right = canonicalScopedJson([b.key, b.machine]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const departure = readDepartures(parts, new Set());
  // Recheck the backed-up catalog and filesystem. Live catalog writers must be stopped.
  if (stores) for (const fact of local.files) {
    const store = stores.find(s => s.target === fact.file.path && s.path === fact.path && s.scope === fact.scope);
    if (!store || (fact.scope !== 'global' && fact.inventory.storeKey === null
      ? nativeProject(dirname(dirname(store.backup)), store) !== fact.project : store.project !== fact.project)) {
      throw Error('Local store changed');
    }
  }
  for (const fact of local.files) {
    if ((fact.scope === 'repo') !== (homes !== null)) continue;
    const hubCut = fact.stream && verifyDelivery(parts, fact);
    const db = openDb(fact.file.path, { fileMustExist: true });
    try {
      const inventory = deployInventory(db, fact.scope, fact.project, fact.file, fact.stream?.cut ?? null, backupSha);
      const file: CheckedFile = { machine, globalRoot, inventory, generation, release: evidenceDigest(release), manifest,
        roots: [], dispositions: [], homes: [], plan: machine === hub && fact.scope === 'global' && fact.stream
          ? { hub, holders, digest: evidenceDigest(holders) } : null };
      if (fact.scope === 'worktree') Object.assign(file, selectWork(parts, local, fact, inventory, departure));
      if (homes) Object.assign(file, selectRepo(fact, inventory, manifest, homes));
      migrate(db, fact.scope, { machineId: machine, globalRoot, projectKey: fact.project ?? undefined }, {
        upgrade: file, installUpgrade(target, path) {
          const backup = backupSha(path);
          installCheckedProof(target, file, backup);
          if (file.homes.length) target.prepare('INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)')
            .run('["home-readback"]', canonicalScopedJson({ version: 1, backup, homes: file.homes }));
          saveBinding(target, hubCut && machine !== hub ? { generation, hub, hubCut } : { generation, hub });
        },
      });
      finishCommittedFile(db, file);
      for (const cut of file.roots) {
        if (cut.kind === 'waiting' || !cut.rows.length) continue;
        const root = readRoot(db, cut.project, cut.root);
        if (root.kind === 'native') results.push({ kind: 'native', manifest, root, instance: fact.file.instance, readback: root.rows });
        if (root.kind === 'home' && cut.kind === 'home') {
          const { digest, through, ...pin } = cut.home;
          results.push({ kind: 'roaming', manifest, root, pin, readback: evidenceDigest({ manifest, pin, root }) });
        }
      }
    } finally { db.close(); }
  }
  recheckStores(stores ?? [], pins);
  // Repos is the last consumer of these pins. Indexes change the pinned bytes
  // but can stay on the same schema if the release is rolled back.
  if (homes !== null && stores) for (const { path } of local.migratedPins) {
    const { target, scope } = stores.find(store => store.path === path)!;
    try {
      // Small stores can still build their indexes when the first writer opens.
      if (statSync(target).size < 8 * 1024 * 1024) continue;
      const db = openDb(target, { fileMustExist: true, busyTimeoutMs: 100 });
      try { ensureQueryIndexes(db, scope); } finally { db.close(); }
    } catch (error) {
      console.warn(`Could not prepare query indexes for ${path}: ${String(error)}`);
    }
  }
  return results;
}
