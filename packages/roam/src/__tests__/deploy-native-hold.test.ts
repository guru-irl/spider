import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate, openDb, type Db } from '@spider/db-core';
import { canonicalScopedJson } from '@spider/db-core/roam/scoped-prefix';
import { writeLocal } from '@spider/db-core/roam/local-state';
import { readRoot, readUpgrade } from '@spider/db-core/roam/upgrade-state';
import { assertOwner, readWork } from '@spider/ledger';
import { BOX, HUB, nativeInput } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { backupStores, collectStores, convertStores } from '../deploy-min-data';

let gitCeiling: string | undefined;
beforeAll(() => {
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  gitCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = process.env.SPIDER_GLOBAL_ROOT!;
});
afterAll(() => {
  if (gitCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = gitCeiling;
  vi.unstubAllEnvs();
});

function converted() {
  const { sources: [source], control, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project;
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const original = openDb(join(source.globalRoot, 'spider.db'));
  try {
    original.exec('UPDATE roam_meta SET capture_enabled=1');
  } finally { original.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  const homes = convertStores([part], HUB, 'fixture', null);
  convertStores([part], HUB, 'fixture', homes);
  const catalog = openDb(stores.find(store => store.scope === 'global')!.target, { fileMustExist: true });
  const db = openDb(stores.find(store => store.path === work)!.target, { fileMustExist: true });
  return { catalog, db, project, control };
}

it('opens a verified native Ledger under an upgraded catalog', () => {
  const { catalog, db, project } = converted();
  try {
    expect(readUpgrade(catalog).kind).toBe('upgrade');
    expect(readUpgrade(db).kind).toBe('native');
    expect(readRoot(db, project, 'parent')).toMatchObject({ kind: 'native', enrollment: null, mapping: [expect.anything()] });
    expect(db.prepare('SELECT goal FROM ledger_work WHERE project=?').pluck().all(project)).toEqual(['local work']);
    expect(() => assertOwner(db, { project, sessionId: 'parent' })).not.toThrow();
  } finally { db.close(); catalog.close(); }
});

it.each(['fresh', 'noLegacy'] as const)('opens a %s native store under an upgraded catalog', kind => {
  const { catalog, db: convertedDb, control } = converted();
  const project = join(control, `new-${kind}`);
  mkdirSync(join(project, '.spider'), { recursive: true });
  const db = openDb(join(project, '.spider', 'project.db'));
  try {
    if (kind === 'noLegacy') db.exec('CREATE TABLE unrelated(value TEXT)');
    migrate(db, 'worktree', { machineId: HUB, globalRoot: control });
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new-parent',1,?)").run(HUB);
    expect(readUpgrade(db).kind).toBe(kind);
    expect(() => assertOwner(db, { project, sessionId: 'new-parent' })).not.toThrow();
    catalog.exec("INSERT INTO roam_locations(session_id,stores_json) VALUES ('new-parent','[]')");
    expect(() => assertOwner(db, { project, sessionId: 'new-parent' })).not.toThrow();
  } finally { db.close(); convertedDb.close(); catalog.close(); }
});

type Mutation = (catalog: Db, db: Db, project: string) => void;

it.each<[string, Mutation]>([
  ['a missing catalog binding', catalog => changeGlobalProof(catalog, p => { delete p.binding; })],
  ['an importing catalog', catalog => catalog.exec('UPDATE roam_meta SET importing=1')],
  ['a problem catalog', catalog => catalog.exec("UPDATE roam_meta SET problem='unsafe'")],
  ['another machine', catalog => {
    catalog.prepare('UPDATE roam_meta SET machine_id=?').run(BOX);
    changeGlobalProof(catalog, p => { p.machine = BOX; });
  }],
  ['an importing store', (_catalog, db) => db.exec('UPDATE roam_meta SET importing=1')],
  ['a problem store', (_catalog, db) => db.exec("UPDATE roam_meta SET problem='unsafe'")],
  ['a foreign origin', (_catalog, db) => {
    db.exec('DROP TRIGGER roam_sessions_frozen_bu');
    db.prepare("UPDATE sessions SET origin_machine=? WHERE id='new-parent'").run(BOX);
  }],
  ['a roaming member', (_catalog, db) => db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('new-parent',1,'active')")],
  ['a home', catalog => catalog.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('new-parent',?,1,1)").run(HUB)],
  ['a placement', (catalog, _db, project) => writeLocal(catalog, 'relocate-managed', 'new-parent', {
    version: 1, sessionId: 'new-parent', machineId: HUB, cwd: project, stores: ['worktree:fixture:workspace', 'repo:fixture'],
  })],
  ['previous home history', catalog => {
    catalog.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('new-parent',?,1,1)").run(HUB);
    catalog.exec("DELETE FROM session_homes WHERE session_id='new-parent'");
  }],
])('allows a fresh native owner despite %s', (_name, mutate) => {
  const { catalog, db: convertedDb, control } = converted();
  const project = join(control, 'fresh-refusal');
  mkdirSync(join(project, '.spider'), { recursive: true });
  const db = openDb(join(project, '.spider', 'project.db'));
  try {
    migrate(db, 'worktree', { machineId: HUB, globalRoot: control });
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new-parent',1,?)").run(HUB);
    const owner = { project, sessionId: 'new-parent' };
    expect(() => assertOwner(db, owner)).not.toThrow();
    mutate(catalog, db, project);
    expect(() => assertOwner(db, owner)).not.toThrow();
  } finally { db.close(); convertedDb.close(); catalog.close(); }
});

function changeGlobalProof(catalog: Db, change: (proof: Record<string, any>) => void) {
  const proof = JSON.parse(catalog.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["store"]') as string);
  change(proof);
  catalog.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson(proof), '["store"]');
}

it.each<[string, Mutation]>([
  ['another generation', catalog => changeGlobalProof(catalog, p => { p.binding.generation = 'a'.repeat(64); })],
  ['a missing catalog binding', catalog => changeGlobalProof(catalog, p => { delete p.binding; })],
  ['a different catalog file', catalog => changeGlobalProof(catalog, p => { p.instance = 'a'.repeat(64); })],
  ['another hub', catalog => changeGlobalProof(catalog, p => { p.binding.hub = BOX; })],
  ['another manifest', catalog => changeGlobalProof(catalog, p => { p.manifest = 'a'.repeat(64); })],
  ['another release', catalog => changeGlobalProof(catalog, p => { p.release = 'a'.repeat(64); })],
  ['another machine', catalog => {
    catalog.prepare('UPDATE roam_meta SET machine_id=?').run(BOX);
    changeGlobalProof(catalog, p => { p.machine = BOX; });
  }],
  ['a managed placement', (catalog, _db, project) => writeLocal(catalog, 'relocate-managed', 'parent', {
    version: 1, sessionId: 'parent', machineId: HUB, cwd: project,
    stores: ['worktree:fixture:workspace', 'repo:fixture'],
  })],
  ['a home row', catalog => catalog.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('parent',?,1,1)").run(HUB)],
  ['a previous home', catalog => {
    catalog.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('parent',?,1,1)").run(HUB);
    catalog.exec("DELETE FROM session_homes WHERE session_id='parent'");
    expect(catalog.prepare("SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key='parent'").get()).toBeDefined();
  }],
  ['a roaming location', catalog => catalog.exec("INSERT INTO roam_locations(session_id,stores_json) VALUES ('parent','[]')")],
  ['a roaming membership', (_catalog, db) => db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active')")],
  ['an importing worktree', (_catalog, db) => db.exec('UPDATE roam_meta SET importing=1')],
  ['a problem worktree', (_catalog, db) => db.exec("UPDATE roam_meta SET problem='unsafe'")],
  ['an importing catalog', catalog => catalog.exec('UPDATE roam_meta SET importing=1')],
  ['a non-roamable catalog', catalog => catalog.exec('UPDATE roam_meta SET roamable=0')],
  ['a problem catalog', catalog => catalog.exec("UPDATE roam_meta SET problem='unsafe'")],
  ['a missing root', (_catalog, db) => db.exec("DELETE FROM roam_ledger_upgrade WHERE k LIKE '[\"root\",%'")],
  ['a missing native readback', (_catalog, db) => db.prepare('DELETE FROM roam_ledger_upgrade WHERE k=?').run('["native-readback"]')],
  ['a non-parent session', (_catalog, db) => db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'")],
  ['a foreign origin', (_catalog, db) => {
    db.exec('DROP TRIGGER roam_sessions_frozen_bu');
    db.prepare("UPDATE sessions SET origin_machine=? WHERE id='parent'").run(BOX);
  }],
])('scopes native Ledger access despite %s', (name, mutate) => {
  const { catalog, db, project } = converted();
  try {
    const id = db.prepare('SELECT id FROM ledger_work WHERE session_id=?').pluck().get('parent') as string;
    const owner = { project, sessionId: 'parent' };
    mutate(catalog, db, project);
    if (name === 'a missing native readback' || name === 'a non-parent session') {
      expect(() => readWork(db, owner, id)).toThrow();
    } else {
      expect(readWork(db, owner, id).goal).toBe('local work');
    }
  } finally { db.close(); catalog.close(); }
});
