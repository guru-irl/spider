import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  bus,
  installLedgerSchema,
  openGlobal,
  openRepo,
  resolveProject,
  setGlobalDbPathForTests,
  installLedgerReviewSchema,
  installLedgerPublicationSchema,
} from '@spider/db-core';
import { createHerdrDataSource } from '../../../host/src/herdr/data-source.js';
import { openSessionRunDb } from '../../../host/src/session-run-db.js';
import type { Owner } from '../contracts.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
let root: string | undefined;
afterEach(async () => { setGlobalDbPathForTests(null); if (root) await rm(root, { recursive: true, force: true }); vi.clearAllMocks(); });
it('takes twenty git-backed feed snapshots without repeating discovery spawns', async () => {
  const base = resolve('.spider/scratch'); await mkdir(base, { recursive: true }); root = await mkdtemp(join(base, 'feed-resolution-'));
  execFileSync('git', ['init', '-q', root]); setGlobalDbPathForTests(join(root, 'global.db'));
  const owner: Owner = { cwd: root, sessionId: 'snapshot-session' as Owner['sessionId'], generation: 'snapshot-generation' as Owner['generation'], sessionFile: null, name: null,
    terminal: { coreId: 'fixture' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' } };
  const opened = openSessionRunDb(owner.cwd, owner.sessionId, undefined, "write");
  try {
    installLedgerSchema(opened.db); installLedgerReviewSchema(opened.db); installLedgerPublicationSchema(opened.db);
    opened.db.prepare('UPDATE roam_meta SET store_key=coalesce(store_key, ?)').run('worktree:fixture:main');
    opened.db.prepare('INSERT OR IGNORE INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta').run(owner.sessionId, 1);
    opened.db.prepare('UPDATE sessions SET origin_machine=(SELECT machine_id FROM roam_meta) WHERE id=? AND parent_session_id IS NULL').run(owner.sessionId);
  } finally { opened.db.close(); }
  let now = Date.now();
  const ledgerOwner = { project: 'worktree:fixture:main', sessionId: owner.sessionId, home: 'native' } as const;
  const source = createHerdrDataSource({ resolveRunDb: o => ({ ...openSessionRunDb(o.cwd, o.sessionId, undefined, "existing"), ledgerOwner }),
    openApprovalDbs: o => { const project = resolveProject(o.cwd); return { global: openGlobal(), repo: project.repoKey ? { db: openRepo(project.repoKey), repoKey: project.repoKey } : null }; },
    runEvents: bus, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }), clock: () => now,
  });
  try {
    const first = await source.snapshot(owner); const initial = vi.mocked(execFileSync).mock.calls.length;
    expect(first.ledger).toMatchObject({ ready: true, active: 0, total: 0 });
    for (let i = 0; i < 20; i++) {
      now += 2000;
      const feed = await source.snapshot(owner);
      expect(feed.runs).toEqual({ rows: [], total: 0, truncated: false });
      expect(feed.errors).toEqual([]);
      expect(feed.revision).toBe(first.revision + i + 1);
    }
    expect(vi.mocked(execFileSync).mock.calls.length).toBe(initial);
  } finally { source.dispose(); }
});
