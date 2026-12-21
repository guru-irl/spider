import { piSessionId } from "./deploy-session-fixture";
import fs from 'node:fs/promises';
import { hash } from '@spider/herdr/sessions/registry';
import { inspectIntentViews } from '../intent';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { deployFakes } from './deploy-fakes';
import { formerWritersIndependent, readLedgerEvidence } from '../deploy-ledger-writers';
import type { PreStopScope } from '../deploy-trial-authority';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'user-data-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent'), site = { ...deployFakes().site, root, agentDir };
  const sessions = join(agentDir, 'sessions'), sub = join(root, '.spider', 'subagent-sessions');
  const stores = join(root, 'roam', 'stores'), state = join(root, 'herdr', 'jobs');
  const file = join(sessions, 'session.jsonl'), catalog = join(root, 'spider.db'), project = join(root, '.spider/project.db');
  // The control roots contain launch credentials. Their discovered children are data.
  for (const name of ['herdr', 'roam']) mkdirSync(join(root, name), { mode: 0o700 });
  for (const dir of [sessions, sub, stores, state]) {
    mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o755);
  }
  const files = [file, join(sub, 'worker.jsonl'), join(state, 'state'), join(stores, 'private.db'),
    join(root, 'roam/journal.db'), catalog, project, `${project}-wal`, `${catalog}-shm`];
  for (const name of files) { writeFileSync(name, 'user data'); chmodSync(name, 0o644); }
  const discover = () => formerWritersIndependent(site, [root]);
  async function sample(afterDiscovery?: () => void) {
    const scope = { former: await discover(), sessions: [], transcriptRoots: [sessions, sub], roots: [root], authority: {} } as unknown as PreStopScope;
    afterDiscovery?.();
    return readLedgerEvidence(site, scope, async () => ({ pins: [], residents: [] }), async () => []);
  }
  return { root, sessions, file, project, catalog, files, discover, sample };
}

it('accepts 0755 session directories and 0644 transcripts, databases and sidecars without changing modes', async () => {
  const f = fixture();
  const rows = await f.sample();
  expect(rows.files.map(row => row.path).sort()).toEqual([...f.files].sort());
  expect(statSync(f.sessions).mode & 0o7777).toBe(0o755);
  for (const file of f.files) expect(statSync(file).mode & 0o7777).toBe(0o644);
});

it.each([0o664, 0o646, 0o666, 0o4644, 0o2644, 0o1644])('refuses an unsafe transcript mode %i', async mode => {
  const f = fixture(); chmodSync(f.file, mode);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});
it.each([0o775, 0o757, 0o777, 0o4755, 0o2755, 0o1755])('refuses an unsafe session directory mode %i', async mode => {
  const f = fixture(); chmodSync(f.sessions, mode);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});
it.each(['symlink','hard link'])('refuses a transcript %s', async kind => {
  const f = fixture(), alias = join(f.sessions, 'alias.jsonl');
  if (kind === 'symlink') symlinkSync(f.file, alias); else linkSync(f.file, alias);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});
it.each(['transcript', 'directory'])('refuses a foreign %s owner even with safe permissions', async kind => {
  const f = fixture(), real = fs.lstat.bind(fs);
  const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (file: string, ...args: unknown[]) => {
    const info = await Reflect.apply(real, fs, [file, ...args]);
    return file === (kind === 'transcript' ? f.file : f.sessions) ? Object.assign(Object.create(info), { uid: process.getuid!() + 1 }) : info;
  }) as typeof fs.lstat);
  syncBuiltinESMExports();
  try { await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete'); }
  finally { spy.mockRestore(); syncBuiltinESMExports(); }
});
it.each(['catalog', 'project', 'wal', 'shm'])('refuses writable %s evidence', async kind => {
  const f = fixture();
  chmodSync(kind === 'catalog' ? f.catalog : kind === 'project' ? f.project : kind === 'wal' ? `${f.project}-wal` : `${f.catalog}-shm`, 0o664);
  await expect(f.sample()).rejects.toThrow(/ledger-(?:writer-incomplete|former-writers-incomplete)/);
});

it('reads discovered intent files without making the private runtime reader more permissive', async () => {
  const f = fixture(), intents = join(f.root, 'roam/intents'), sessionId = piSessionId();
  const path = join(intents, `${hash(sessionId)}.json`);
  mkdirSync(intents); chmodSync(intents, 0o755);
  const intent = { sessionId, epoch: 2, desired: 'running', suspended: null, file: f.file, cwd: f.root, moveId: 'move-1' };
  writeFileSync(path, JSON.stringify({ version: 1, value: { intent, failures: [], supervision: { kind: 'idle', nextAttemptAt: null } } }));
  chmodSync(path, 0o644);
  expect((await f.discover()).state).toContain(path);
  await expect(inspectIntentViews(f.root)).rejects.toThrow('Unsafe hosting state');
  expect(statSync(path).mode & 0o7777).toBe(0o644);
  chmodSync(path, 0o664);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});

it.each(['.spider', 'agent'])('checks the containing %s directory before enrolling its children', async name => {
  const f = fixture(); chmodSync(join(f.root, name), 0o775);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});

it.each(['catalog', 'journal', 'catalog-shm', 'project-wal'] as const)('rejects writable %s during initial discovery without opening SQLite', async name => {
  const f = fixture();
  const path = { catalog: f.catalog, journal: join(f.root, 'roam/journal.db'), 'catalog-shm': `${f.catalog}-shm`, 'project-wal': `${f.project}-wal` };
  chmodSync(path[name], 0o664);
  await expect(f.discover()).rejects.toThrow('ledger-former-writers-incomplete');
});

it('catches a writable parent introduced between enrollment and census', async () => {
  const f = fixture();
  await expect(f.sample(() => chmodSync(join(f.root, '.spider'), 0o777))).rejects.toThrow('ledger-writer-incomplete');
});

it('refuses a sticky session directory without changing it', async () => {
  const f = fixture(); chmodSync(f.sessions, 0o1755);
  await expect(f.sample()).rejects.toThrow('ledger-former-writers-incomplete');
  expect(statSync(f.sessions).mode & 0o7777).toBe(0o1755);
});
