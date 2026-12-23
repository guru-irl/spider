import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openDb } from '@spider/db-core';
import { readUpgrade } from '@spider/db-core/roam/upgrade-state';
import { assertOwner } from '@spider/ledger';
import { HUB, nativeInput } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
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

function gitInit(project: string) {
  execFileSync('git', ['init', '-q', project], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

it('converts a shared legacy registration under the host project root', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project, common = join(project, '.git');
  gitInit(project);
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const original = openDb(join(source.globalRoot, 'spider.db'));
  try {
    original.exec('UPDATE roam_meta SET capture_enabled=1');
    original.prepare('UPDATE projects SET project_key=?,git_common_dir=? WHERE db_path=?').run(common, common, work);
    original.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
      VALUES (?,?,?,?,?,1,2)`).run(project, project, common, common, work);
  } finally { original.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  const homes = convertStores([part], HUB, 'fixture', null);
  convertStores([part], HUB, 'fixture', homes);
  const catalog = openDb(stores.find(store => store.scope === 'global')!.target, { fileMustExist: true });
  const db = openDb(stores.find(store => store.path === work)!.target, { fileMustExist: true });
  try {
    expect(readUpgrade(db).key).toBe(project);
    expect(() => assertOwner(db, { project, sessionId: 'parent' })).not.toThrow();
    expect(db.prepare('SELECT goal FROM ledger_work WHERE project=?').pluck().all(project)).toEqual(['local work']);
  } finally { db.close(); catalog.close(); }
});

it('refuses conversion if the selected project changes after collection', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(false);
  const project = source.projects[0].project, other = join(control, 'other-project');
  gitInit(project);
  mkdirSync(join(other, '.spider'), { recursive: true });
  gitInit(other);
  symlinkSync(work, join(other, '.spider', 'project.db'));
  const original = openDb(join(source.globalRoot, 'spider.db'));
  try {
    original.exec('UPDATE roam_meta SET capture_enabled=1');
    original.prepare('UPDATE projects SET git_common_dir=?,repo_key=? WHERE db_path=?')
      .run(join(project, '.git'), join(project, '.git'), work);
  } finally { original.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  const catalog = openDb(join(control, 'catalog.db'));
  try { catalog.prepare('UPDATE projects SET real_path=? WHERE db_path=?').run(other, work); } finally { catalog.close(); }
  expect(() => convertStores([part], HUB, 'fixture', null, stores)).toThrow(/local store changed/i);
});

it('collects a shared repo store using its owning registration', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project, common = join(project, '.git'), linked = join(control, 'linked');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  execFileSync('git', ['init', '-q', project], { env });
  execFileSync('git', ['-C', project, 'commit', '-q', '--allow-empty', '-m', 'test'], { env });
  execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '-b', 'linked', linked], { env });
  mkdirSync(join(common, 'spider'));
  const repo = join(common, 'spider', 'repo.db');
  renameSync(join(project, '.spider', 'repo.db'), repo);
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  try {
    catalog.exec('UPDATE roam_meta SET capture_enabled=1');
    catalog.prepare('UPDATE projects SET git_common_dir=?,repo_key=? WHERE db_path=?').run(common, common, work);
    catalog.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
      VALUES (?,?,?,?,?,1,2)`).run(linked, linked, common, common, join(linked, '.spider', 'project.db'));
  } finally { catalog.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  expect(part.files.find(file => file.path === repo)?.project).toBe(project);
  const homes = convertStores([part], HUB, 'fixture', null, stores);
  convertStores([part], HUB, 'fixture', homes, stores);
});

it('holds a repo database shared by two different live Git repositories', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project, other = join(control, 'other-repo');
  gitInit(project);
  mkdirSync(other);
  gitInit(other);
  const common = join(project, '.git'), otherCommon = join(other, '.git');
  mkdirSync(join(common, 'spider'));
  mkdirSync(join(otherCommon, 'spider'));
  const repo = join(common, 'spider', 'repo.db');
  renameSync(join(project, '.spider', 'repo.db'), repo);
  symlinkSync(repo, join(otherCommon, 'spider', 'repo.db'));
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  try {
    catalog.exec('UPDATE roam_meta SET capture_enabled=1');
    catalog.prepare('UPDATE projects SET git_common_dir=?,repo_key=? WHERE db_path=?').run(common, common, work);
    catalog.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
      VALUES (?,?,?,?,?,1,2)`).run(other, other, otherCommon, otherCommon, join(other, '.spider', 'project.db'));
  } finally { catalog.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  expect(() => collectStores(source.globalRoot, control, HUB, stores, true)).toThrow(/ambiguous/i);
});

it('skips and logs a deleted registered cwd, then resolves the store root', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(true);
  const project = source.projects[0].project, gone = join(project, 'deleted-subdir');
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  try {
    catalog.exec('UPDATE roam_meta SET capture_enabled=1');
    catalog.prepare('UPDATE projects SET real_path=? WHERE db_path=?').run(gone, work);
  } finally { catalog.close(); }
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const stores = backupStores(source.globalRoot, control, true);
    const part = collectStores(source.globalRoot, control, HUB, stores, true);
    expect(part.files.find(file => file.path === work)?.project).toBe(project);
    expect(warning.mock.calls.some(args => String(args[0]).includes(gone) && /stale|missing/i.test(String(args[0])))).toBe(true);
    const homes = convertStores([part], HUB, 'fixture', null, stores);
    convertStores([part], HUB, 'fixture', homes, stores);
  } finally { warning.mockRestore(); }
});

it('holds a native database that resolves to two different project roots', () => {
  const { sources: [source], control, workFiles: [work] } = nativeInput(false);
  const project = source.projects[0].project, other = join(control, 'other-project');
  mkdirSync(join(other, '.spider'), { recursive: true });
  gitInit(project);
  gitInit(other);
  symlinkSync(work, join(other, '.spider', 'project.db'));
  const original = openDb(join(source.globalRoot, 'spider.db'));
  try {
    original.exec('UPDATE roam_meta SET capture_enabled=1');
    original.prepare(`INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at)
      VALUES (?,?,NULL,NULL,?,1,1)`).run(other, other, work);
  } finally { original.close(); }
  const stores = backupStores(source.globalRoot, control, true);
  expect(() => collectStores(source.globalRoot, control, HUB, stores, true)).toThrow(/ambiguous/i);
});
