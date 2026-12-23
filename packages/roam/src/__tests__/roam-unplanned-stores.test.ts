import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate, openDb } from '@spider/db-core';
import { replicaPath } from '@spider/db-core/roam/catalog';
import { assignStoreKey } from '@spider/db-core/roam/ledger-seed';
import { writeLocal } from '@spider/db-core/roam/local-state';
import { canonicalScopedJson } from '@spider/db-core/roam/scoped-prefix';
import { ensurePrivateStoreLink } from '@spider/db-core/roam/repo-map';
import { ensureStoreLinkSchema } from '@spider/db-core/roam/schema';
import { linkVerifiedStore } from '@spider/db-core/roam/store-links';
import * as upgrade from '@spider/db-core/roam/upgrade-state';
import type { StoreKey } from '@spider/db-core/roam/types';
import { HUB, BOX, nativeInput } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { createReplica } from '../../../db-core/src/__tests__/roam-v14-replica';
import { backupStores, collectStores, convertStores } from '../deploy-min-data';
import { DEFAULT_LIMITS, disabledIntercom } from '../contracts';
import { createStorePort } from '../stores';
import { assertPeerAdmitted } from '../ledger-upgrade-sync';

const OTHER = '33333333-3333-4333-8333-333333333333';
const REPO = 'repo:fixture-repo' as const;
const WORK = 'worktree:fixture-repo:new-workspace' as const;

beforeAll(() => vi.stubEnv('GIT_CEILING_DIRECTORIES', process.env.SPIDER_GLOBAL_ROOT!));
afterAll(() => vi.unstubAllEnvs());

function convertedFleet() {
  const { sources: [hub], control, workFiles: [work] } = nativeInput(true);
  chmodSync(join(hub.globalRoot, 'roam'), 0o700);
  const global = openDb(join(hub.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.close();
  const repo = openDb(hub.repos[0].path);
  repo.prepare('UPDATE roam_meta SET store_key=?,capture_enabled=1').run(REPO);
  repo.close();
  const peers = [BOX, OTHER].map((machine, index) => {
    const replica = createReplica('global', machine);
    replica.db.exec('UPDATE roam_meta SET capture_enabled=1');
    replica.db.close();
    renameSync(join(replica.root, 'store.db'), join(replica.root, 'spider.db'));
    if (index === 0) {
      const project = join(replica.root, 'project');
      mkdirSync(join(project, '.spider'), { recursive: true });
      const boxRepo = createReplica('repo', machine);
      boxRepo.db.exec('UPDATE roam_meta SET capture_enabled=1');
      boxRepo.db.close();
      renameSync(join(boxRepo.root, 'store.db'), join(project, '.spider', 'repo.db'));
      const db = openDb(join(replica.root, 'spider.db'));
      db.prepare('INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)')
        .run(project, project, join(project, '.spider', 'project.db'));
      db.close();
    }
    const dir = join(replica.root, 'deploy'); mkdirSync(dir);
    const stores = backupStores(replica.root, dir, false);
    return { machine, root: replica.root, part: collectStores(replica.root, dir, machine, stores, false) };
  });
  const stores = backupStores(hub.globalRoot, control, false);
  const hubPart = collectStores(hub.globalRoot, control, HUB, stores, false);
  const parts = [hubPart, ...peers.map(peer => peer.part)];
  const homes = parts.flatMap(part => convertStores(parts, part.machine, 'fixture', null));
  for (const part of parts) convertStores(parts, part.machine, 'fixture', homes);
  return { hub: hub.globalRoot, repo: hub.repos[0].path, work, box: peers[0].root, other: peers[1].root };
}

it('chooses by the machine and key from the converted hub plan', () => {
  const f = convertedFleet(), db = openDb(join(f.hub, 'spider.db'));
  try {
    const plan = upgrade.readPlan(db);
    expect(upgrade.isPlanned(plan, HUB, REPO)).toBe(true);
    expect(upgrade.isPlanned(plan, BOX, REPO)).toBe(true);
    expect(upgrade.isPlanned(plan, OTHER, REPO)).toBe(false);
    expect(upgrade.isPlanned(plan, HUB, WORK)).toBe(false);
    const unknown = '44444444-4444-4444-8444-444444444444';
    expect(upgrade.isPlanned(plan, unknown, REPO)).toBe(false);
    expect(() => assertPeerAdmitted(db, OTHER)).not.toThrow();
    expect(() => assertPeerAdmitted(db, unknown)).toThrow();
  } finally { db.close(); }
});

it('opens an unplanned converted native store only after its local link is verified', () => {
  const f = convertedFleet(), global = openDb(join(f.hub, 'spider.db')), local = openDb(f.work);
  try {
    assignStoreKey(local, WORK);
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).toThrow();
    const meta = local.prepare('SELECT stream_id FROM roam_meta WHERE id=1').get() as { stream_id: string };
    const stat = statSync(f.work, { bigint: true });
    linkVerifiedStore(global, { key: WORK, file: f.work, storage: 'native', machineId: HUB,
      streamId: meta.stream_id, dev: String(stat.dev), ino: String(stat.ino) });
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).not.toThrow();
    expect(() => upgrade.assertStoreMayCreate(global, WORK)).toThrow();
    local.prepare('UPDATE roam_meta SET machine_id=?').run(BOX);
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).toThrow();
    local.prepare('UPDATE roam_meta SET machine_id=?,stream_id=?').run(HUB, OTHER);
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).toThrow();
    local.prepare('UPDATE roam_meta SET stream_id=?').run(meta.stream_id);
    const readback = local.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["native-readback"]');
    local.prepare('DELETE FROM roam_ledger_upgrade WHERE k=?').run('["native-readback"]');
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).toThrow();
    local.prepare('INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)').run('["native-readback"]', readback);
    expect(() => upgrade.assertPlannedStore(global, WORK, local)).not.toThrow();
    const adapter = createStorePort({ enabled: true, role: 'hub', machineId: HUB, hubMachineId: HUB, peers: [],
      discoveryRoots: [], coreUnit: 'fixture', syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() }, global);
    try {
      expect(adapter.openStore(WORK).db.raw.name).toBe(f.work);
      renameSync(f.work, `${f.work}.missing`);
      expect(() => adapter.openStore(WORK)).toThrow();
      expect(existsSync(f.work)).toBe(false);
    } finally { adapter.close(); }
  } finally { local.close(); global.close(); }
});

it('can create and publish a new unplanned private store on the converted hub', () => {
  const f = convertedFleet(), hub = openDb(join(f.hub, 'spider.db'));
  try {
    const key = 'repo:new-store' as const;
    expect(() => upgrade.assertStoreMayCreate(hub, key)).not.toThrow();
    const link = ensurePrivateStoreLink(hub, key, HUB);
    const db = openDb(link.file);
    try { expect(() => upgrade.assertPlannedStore(hub, key, db)).not.toThrow(); }
    finally { db.close(); }
  } finally { hub.close(); }
});

it('refuses to open an unplanned hub replica without a verified link', () => {
  const f = convertedFleet(), hub = openDb(join(f.hub, 'spider.db'));
  const adapter = createStorePort({ enabled: true, role: 'hub', machineId: HUB, hubMachineId: HUB, peers: [],
    discoveryRoots: [], coreUnit: 'fixture', syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() }, hub);
  try {
    const key = 'repo:another-new-store' as const;
    expect(() => adapter.openStore(key)).toThrow();
    expect(hub.prepare('SELECT file FROM roam_store_links WHERE store_key=?').get(key)).toBeUndefined();
  } finally { adapter.close(); hub.close(); }
});

it('does not link an empty replica in place of a registered unlinked repository', () => {
  const f = convertedFleet(), hub = openDb(join(f.hub, 'spider.db'));
  const project = join(f.hub, 'unlinked-project'), state = join(project, '.spider');
  mkdirSync(state, { recursive: true });
  const work = openDb(join(state, 'project.db')), repo = openDb(join(state, 'repo.db'));
  const key = 'repo:unlinked-repository' as const;
  try {
    migrate(work, 'worktree', { machineId: HUB, globalRoot: f.hub });
    migrate(repo, 'repo', { machineId: HUB, globalRoot: f.hub });
    assignStoreKey(repo, key);
    repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('keep','convention','existing memory',1)").run();
    hub.prepare('INSERT INTO projects(project_key,real_path,git_common_dir,db_path,created_at,last_seen_at) VALUES (?,?,NULL,?,1,1)')
      .run(project, project, work.raw.name);
    const adapter = createStorePort({ enabled: true, role: 'hub', machineId: HUB, hubMachineId: HUB, peers: [],
      discoveryRoots: [], coreUnit: 'fixture', syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() }, hub);
    try {
      expect(() => adapter.openStore(key)).toThrow();
      expect(hub.prepare('SELECT file FROM roam_store_links WHERE store_key=?').get(key)).toBeUndefined();
      expect(repo.prepare("SELECT content FROM memory WHERE uuid='keep'").get()).toEqual({ content: 'existing memory' });
    } finally { adapter.close(); }
  } finally { repo.close(); work.close(); hub.close(); }
});

it('keeps the existing proof checks for a planned pair on the hub and box', () => {
  const f = convertedFleet(), hub = openDb(join(f.hub, 'spider.db')), local = openDb(f.repo);
  const box = openDb(join(f.box, 'spider.db')), boxRepo = openDb(join(f.box, 'project', '.spider', 'repo.db'));
  try {
    expect(() => upgrade.assertPlannedStore(hub, REPO, local)).not.toThrow();
    expect(() => upgrade.assertPlannedStore(box, REPO, boxRepo)).not.toThrow();
    expect(() => upgrade.assertStoreMayCreate(hub, REPO)).toThrow();
    expect(() => upgrade.assertStoreMayCreate(hub, REPO, { hubSaysUnplanned: true })).toThrow();
    expect(() => upgrade.assertStoreMayCreate(box, REPO, { hubSaysUnplanned: true })).toThrow();
    local.prepare('UPDATE roam_meta SET stream_id=?').run(OTHER);
    expect(() => upgrade.assertPlannedStore(hub, REPO, local)).toThrow();
  } finally { boxRepo.close(); box.close(); local.close(); hub.close(); }
});

it('only opens a new linked box store when the hub has authorized that pair', () => {
  const f = convertedFleet(), box = openDb(join(f.other, 'spider.db'));
  try {
    expect(() => upgrade.assertStoreMayCreate(box, REPO, { hubSaysUnplanned: true })).not.toThrow();
    const file = replicaPath(box, REPO); mkdirSync(join(f.other, 'roam', 'stores'), { recursive: true, mode: 0o700 });
    const local = openDb(file);
    try {
      migrate(local, 'repo', { machineId: OTHER, globalRoot: f.other });
      assignStoreKey(local, REPO);
      const meta = local.prepare('SELECT stream_id FROM roam_meta WHERE id=1').get() as { stream_id: string };
      const stat = statSync(file, { bigint: true });
      const permission = { hub: HUB, instance: upgrade.readUpgrade(local).instance, stream: meta.stream_id, file };
      const save = (values = permission, key: StoreKey = REPO) => box.raw.transaction(() => upgrade.recordHubUnplanned(box, key, values)).immediate();
      expect(() => upgrade.recordHubUnplanned(box, REPO, permission)).toThrow(/transaction/);
      expect(() => save({ ...permission, hub: BOX })).toThrow();
      expect(() => save(permission, 'global')).toThrow();
      writeLocal(box, 'mapping-intent', 'pending', { store_key: REPO });
      expect(() => save()).toThrow();
      writeLocal(box, 'mapping-intent', 'pending', undefined);
      const frozen = canonicalScopedJson(['root', REPO, 'pinned']);
      box.prepare('INSERT INTO roam_ledger_upgrade VALUES (?,?)').run(frozen, '{}');
      expect(() => save()).toThrow();
      box.prepare('DELETE FROM roam_ledger_upgrade WHERE k=?').run(frozen);
      const link = { key: REPO, file, storage: 'private' as const, machineId: OTHER,
        streamId: meta.stream_id, dev: String(stat.dev), ino: String(stat.ino) };
      expect(() => box.raw.transaction(() => {
        linkVerifiedStore(box, link);
        upgrade.recordHubUnplanned(box, REPO, permission);
        throw new Error('cancel publication');
      }).immediate()).toThrow('cancel publication');
      expect(box.prepare('SELECT 1 FROM roam_store_links WHERE store_key=?').get(REPO)).toBeUndefined();
      expect(box.prepare('SELECT 1 FROM roam_ledger_upgrade WHERE k=?').get(canonicalScopedJson(['hub-unplanned', REPO]))).toBeUndefined();
      linkVerifiedStore(box, link);
      expect(() => upgrade.assertPlannedStore(box, REPO, local)).toThrow('Missing planned store binding');
      save(); save();
      expect(() => save({ ...permission, file: `${file}.different` })).toThrow();
      expect(() => upgrade.assertPlannedStore(box, REPO, local)).not.toThrow();
      const encodedKey = canonicalScopedJson(['hub-unplanned', REPO]);
      for (const mismatch of [{ hub: BOX }, { machine: BOX }, { instance: '0'.repeat(64) }, { stream: BOX }, { file: `${file}.wrong` }]) {
        box.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson({ ...permission, machine: OTHER, ...mismatch }), encodedKey);
        expect(() => upgrade.assertPlannedStore(box, REPO, local)).toThrow();
      }
      box.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson({ ...permission, machine: OTHER }), encodedKey);
      box.prepare('DELETE FROM roam_store_links WHERE store_key=?').run(REPO);
      expect(() => upgrade.assertPlannedStore(box, REPO, local)).toThrow();
      linkVerifiedStore(box, link);
      local.prepare('UPDATE roam_meta SET stream_id=?').run(BOX);
      expect(() => upgrade.assertPlannedStore(box, REPO, local)).toThrow();
    } finally { local.close(); }
  } finally { box.close(); }
});

it('refuses a damaged converted proof when opening a planned store', () => {
  const f = convertedFleet(), hub = openDb(join(f.hub, 'spider.db')), repo = openDb(f.repo);
  hub.prepare('INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)').run('fixture-repo', join(f.work, '../..'));
  const config = { enabled: true, role: 'hub' as const, machineId: HUB, hubMachineId: HUB, peers: [],
    discoveryRoots: [], coreUnit: 'fixture', syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  try {
    const good = createStorePort(config, hub);
    try { expect(good.openStore(REPO).db.raw.name).toBe(f.repo); } finally { good.close(); }
    const proof = JSON.parse(repo.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["store"]') as string);
    repo.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?')
      .run(canonicalScopedJson({ ...proof, roots: 'a'.repeat(64) }), '["store"]');
    const damaged = createStorePort(config, hub);
    try { expect(() => damaged.openStore(REPO)).toThrow(); } finally { damaged.close(); }
  } finally { repo.close(); hub.close(); }
});

it('requires explicit hub authorization on the box and rejects links, pending records and files', () => {
  const f = convertedFleet(), box = openDb(join(f.other, 'spider.db'));
  const authorize = (key: StoreKey) => upgrade.assertStoreMayCreate(box, key, { hubSaysUnplanned: true });
  try {
    expect(() => upgrade.assertStoreMayCreate(box, REPO)).toThrow();
    expect(() => upgrade.assertStoreMayCreate(box, REPO, { hubSaysUnplanned: false })).toThrow();
    expect(() => authorize(REPO)).not.toThrow();
    const saved = box.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["store"]') as string;
    box.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?')
      .run(canonicalScopedJson({ ...JSON.parse(saved), roots: 'a'.repeat(64) }), '["store"]');
    expect(() => authorize(REPO)).toThrow();
    box.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(saved, '["store"]');
    box.prepare('INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)').run('fixture-repo', join(f.other, 'missing'));
    expect(() => authorize(REPO)).toThrow();
    box.prepare('DELETE FROM roam_repo_maps WHERE repo_key=?').run('fixture-repo');
    writeLocal(box, 'mapping-intent', JSON.stringify(['repo', 'fixture-repo']), { kind: 'repo', store_key: REPO });
    expect(() => authorize(REPO)).toThrow();
    writeLocal(box, 'mapping-intent', JSON.stringify(['repo', 'fixture-repo']), undefined);
    mkdirSync(join(f.other, 'roam', 'stores'), { recursive: true, mode: 0o700 });
    const file = replicaPath(box, REPO);
    writeFileSync(file, 'partial store');
    expect(() => authorize(REPO)).toThrow();
    renameSync(file, `${file}.saved`);
    ensureStoreLinkSchema(box);
    box.prepare("INSERT INTO roam_store_links VALUES (?,?,'private',?,?,?,?)").run(REPO, file, OTHER, OTHER, '1', '2');
    expect(() => authorize(REPO)).toThrow();
    expect(existsSync(file)).toBe(false);
  } finally { box.close(); }
});
