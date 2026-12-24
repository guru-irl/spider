// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDbAt, openDbReadOnly } from '@spider/db-core';
import { seedFeedLedger } from '../__tests__/herdr-wiring-fixture.js';
import { createHerdrDataSource } from '../herdr/data-source.js';
import type { Owner } from '../../../herdr/src/contracts.js';

it('uses indexed lookups for current and future notifications while preserving boundaries', async ({ onTestFinished }) => {
  const parent = join(process.cwd(), '.spider', 'scratch', 'notification-scan');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  const runFile = join(root, 'runs.db'), globalFile = join(root, 'global.db');
  const db = openDbAt(runFile, 'worktree'), global = openDbAt(globalFile, 'global');
  onTestFinished(() => { db.close(); global.close(); rmSync(root, { recursive: true, force: true }); });
  const ledgerOwner = seedFeedLedger(db, 'owner');
  const now = Date.now(); let clock = now, eventReads = 0;
  const queries: string[] = [];
  const insert = db.prepare("INSERT INTO events (session_id, ts, phase, tool, payload) VALUES ('owner', ?, 'after', 'notify', ?)");
  const payload = (id: string, extra: object = {}) => JSON.stringify({ version: 1, kind: 'agent-notification', id, message: 'Hello', urgency: 'low', runId: null, ...extra });
  insert.run(now, payload('ordinary'));
  insert.run(now, payload('decision-old', { source: 'decision', title: 'Old' }));
  insert.run(now, payload('decision-new', { source: 'decision', title: 'New' }));
  insert.run(now - 7 * 86400000 - 1, payload('expired'));
  insert.run(now + 1, '{'); // A malformed future event still sets the next refresh boundary.
  insert.run(now + 2, JSON.stringify({ kind: 'tool-result' }));
  insert.run(now + 4, payload('future'));
  const source = createHerdrDataSource({
    resolveRunDb: () => {
      const handle = openDbReadOnly(runFile)!; const prepare = handle.prepare.bind(handle);
      handle.prepare = sql => { if (/\bFROM\s+events\b/i.test(sql)) { eventReads++; queries.push(sql); } return prepare(sql); };
      return { db: handle, dbPath: runFile, ledgerOwner };
    },
    openApprovalDbs: () => ({ global: openDbReadOnly(globalFile)!, repo: null, repoPath: null }),
    runEvents: { on: () => () => {} }, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }),
    clock: () => clock, fileClock: () => Date.now() + 10000,
  });
  onTestFinished(() => source.dispose());
  const owner = { sessionId: 'owner', generation: 'generation', cwd: root, sessionFile: null, name: 'Owner',
    terminal: { coreId: 'core', terminalId: 'terminal', address: 'terminal', socket: join(root, 'socket'), sessionNamespace: 'fixture' } } as Owner;
  const first = await source.snapshot(owner);
  expect(first.notifications.map(note => note.id)).toEqual(['decision-new', 'ordinary']);
  expect(eventReads).toBe(2);
  expect(queries).toHaveLength(2);
  for (const sql of queries) {
    const args = /MIN\(ts\)/i.test(sql) ? ['owner', now] : ['owner', now - 7 * 86400000, now];
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[];
    expect(plan.map(row => row.detail).join(' ')).toMatch(/USING (?:COVERING )?INDEX idx_events_notifications/);
  }
  await source.snapshot(owner); // A cold open must acquire a stable file stamp.
  const settled = eventReads;
  await source.snapshot(owner);
  expect(eventReads).toBe(settled);
  clock = now + 1;
  expect((await source.snapshot(owner)).notifications.map(note => note.id)).toEqual(['decision-new', 'ordinary']);
  expect(eventReads).toBe(settled + 2);
  clock = now + 4;
  expect((await source.snapshot(owner)).notifications.map(note => note.id)).toEqual(['future', 'decision-new', 'ordinary']);
  expect(eventReads).toBe(settled + 4);
});
