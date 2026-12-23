// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDbAt } from '@spider/db-core';
import { UsageAccounting } from '../usage-accounting.js';

it('finds a recent report marker without reading the whole run history', ({ onTestFinished }) => {
  const parent = join(process.cwd(), '.spider', 'scratch', 'usage-marker-scan');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  const db = openDbAt(join(root, 'runs.db'), 'worktree');
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.raw.pragma('synchronous = OFF');
  const insertRun = db.prepare("INSERT INTO runs (id, session_id, agent, status) VALUES (?, 'owner', 'worker', 'done')");
  insertRun.run('reported'); insertRun.run('pending');
  const insertEvent = db.prepare('INSERT INTO run_events (run_id, session_id, ts, type, payload) VALUES (?, ?, 1, ?, ?)');
  const usage = { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 14,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  db.raw.transaction(() => {
    for (let i = 0; i < 300; i++) insertEvent.run('reported', 'owner', 'progress', null);
    insertEvent.run('reported', 'owner', 'spider_usage_reported', null);
    // Run identity, not event session_id, determines which owner receives usage.
    insertEvent.run('pending', 'other', 'spider_usage', JSON.stringify({ provider: 'fixture', model: 'fixture', usage }));
  })();
  let visited = 0;
  db.raw.function('count_marker', (type: string) => { visited++; return type; });
  const prepare = db.prepare.bind(db);
  db.prepare = sql => prepare(sql.includes('SELECT id, session_id, status, name, agent')
    ? sql.replace("type='spider_usage_reported'", "count_marker(type)='spider_usage_reported'") : sql);
  const accounting = new UsageAccounting();
  accounting.activate({ sessionManager: { getSessionId: () => 'owner' } });
  expect(accounting.takeFallback(db, 'owner')).toEqual(usage);
  expect(visited).toBe(2);
  expect(accounting.takeFallback(db, 'owner')).toBeUndefined();
});
