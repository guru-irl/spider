import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { openDbAt } from '../registry';

it('indexes visible and future notifications when a current worktree is reopened', ({ onTestFinished }) => {
  const parent = join(process.cwd(), '.spider', 'scratch');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'notification-index-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'project.db');
  const initial = openDbAt(file, 'worktree');
  try {
    expect(initial.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_events_notifications'").get()).toBeDefined();
    initial.exec("INSERT INTO events(session_id, ts, phase, tool, payload) VALUES ('owner', 12, 'after', 'notify', '{}')");
    initial.exec('DROP INDEX IF EXISTS idx_events_notifications');
  } finally { initial.close(); }
  const db = openDbAt(file, 'worktree');
  try {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_events_notifications'").get() as { sql: string } | undefined;
    expect(index).toBeDefined();
    expect(index!.sql).toMatch(/events\s*\(session_id,\s*ts\)\s*WHERE phase\s*=\s*'after' AND tool\s*=\s*'notify'/i);
    expect(db.pragma('user_version')).toBe(15);
    const queries = [
      "SELECT ts, payload FROM events WHERE session_id=? AND phase='after' AND tool='notify' AND ts>=? AND ts<=? ORDER BY ts DESC",
      "SELECT MIN(ts) FROM events WHERE session_id=? AND phase='after' AND tool='notify' AND ts>?",
    ];
    for (const [i, sql] of queries.entries()) {
      const args = i === 0 ? ['owner', 0, 20] : ['owner', 0];
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[];
      expect(plan.map(row => row.detail).join(' ')).toMatch(/USING (?:COVERING )?INDEX idx_events_notifications/);
    }
    expect(db.prepare('SELECT ts FROM events WHERE session_id=?').all('owner')).toEqual([{ ts: 12 }]);
  } finally { db.close(); }
});

it.each(['global', 'repo'] as const)('does not create the worktree notification index in %s', scope => {
  const parent = join(process.cwd(), '.spider', 'scratch');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'notification-scope-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const db = openDbAt(join(root, `${scope}.db`), scope);
  try { expect(db.prepare("SELECT name FROM sqlite_master WHERE name='idx_events_notifications'").get()).toBeUndefined(); }
  finally { db.close(); }
});
