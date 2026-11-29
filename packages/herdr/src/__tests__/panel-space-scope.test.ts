// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { Owner, SessionFeed } from '../contracts.js';
import { createSnapshots } from '../feed/reader.js';
import { claimFeedWriter } from '../feed/writer.js';
import { createProcessPresence } from '../sessions/presence.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { projectSpacePanel } from '../../assets/mods/spider/data.js';

const now = Date.now();
function feed(id: string): SessionFeed {
  const sessionId = id as SessionFeed['sessionId'], generation = 'g' as SessionFeed['generation'];
  const owner: Owner = { sessionId, generation, terminal: { coreId: 'core' as never, terminalId: id as never, address: id as never, socket: '/fixture/socket', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: id };
  return { version: 1, sessionId, generation, revision: 1, updatedAt: now, owner, placement: null, lifecycle: 'live',
    status: { native: 'idle', effective: 'idle', message: null }, runs: { rows: [], total: 0, truncated: false }, todos: { rows: [], total: 0, truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [],
    notifications: [{ id: 'notice', createdAt: now, title: id, body: 'Choose', scope: 'session', kind: 'intentional', sessionId, ownerAddress: owner.terminal.address, urgency: 'attention', runId: null, action: { kind: 'focus-owner', sessionId, address: owner.terminal.address } }], ipc: null, errors: [] };
}

it('projects only live owners in the selected space, including their child notices', () => {
  const a = feed('a'), b = feed('b'), shell = feed('shell'), removed = feed('removed');
  a.runs = { rows: [{ id: 'child' as never, ownerSessionId: a.sessionId, name: 'child', status: 'running', childMode: 'rpc', canSteer: true, startedAt: now, finishedAt: null, viewer: null, result: null }], total: 1, truncated: false };
  a.notifications.push({ ...a.notifications[0], id: 'child-notice', runId: 'child' as never, action: { kind: 'open-run', sessionId: a.sessionId, runId: 'child' as never } } as SessionFeed['notifications'][number]);
  const spaces = [{ id: 'one', name: 'One', active: true, tabs: [{ id: 'tab-one' }] }, { id: 'two', name: 'Two', active: false, tabs: [{ id: 'tab-two' }] }];
  const panes = [{ terminal: 'a', tab: 'tab-one' }, { terminal: 'b', tab: 'tab-two' }, { terminal: 'shell', tab: 'tab-one' }, { terminal: 'removed', tab: 'tab-one' }];
  const terminals = [{ address: 'a', state: 'live', labels: {} }, { address: 'b', state: 'live', labels: {} }, { address: 'shell', state: 'live', labels: {} }, { address: 'removed', state: 'finished', labels: {} }];
  const scope = { spaces, panes, terminals, liveOwners: new Set(['a', 'b', 'removed']) };
  const first = projectSpacePanel([a, b, shell, removed], { id: 'one', name: 'One' }, now, { scope } as never);
  expect(first.sessions.map(row => row.id)).toEqual(['a']);
  expect(first.sessions[0].live).toBe(1);
  expect(first.notifications.map(row => row.key)).toEqual(['intentional:a:child-notice', 'intentional:a:notice']);
  const second = projectSpacePanel([a, b, shell, removed], { id: 'two', name: 'Two' }, now, { scope } as never);
  expect(second.sessions.map(row => row.id)).toEqual(['b']);
  expect(second.notifications.map(row => row.key)).toEqual(['intentional:b:notice']);
  expect(projectSpacePanel([a, b], null, now, { scope } as never).sessions).toEqual([]);
});

it('reports writer and presence proof afresh without changing the saved feed', async () => {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'panel-scope-'));
  const source = feed('owner'), directory = join(root, 'sessions', 'owner'), file = join(directory, 'session.json');
  try {
    await mkdir(directory, { recursive: true }); const bytes = JSON.stringify(source); await writeFile(file, bytes, { mode: 0o600 });
    const snapshot = createSnapshots(root), writer = await claimFeedWriter(root, source.owner);
    try {
      await createProcessPresence(root).record({ pid: process.pid, startIdentity: processStartTime(process.pid)!, sessionId: source.sessionId, sessionFile: null, sessionName: source.owner.name, kind: 'top-level', hcAddress: source.owner.terminal.address });
      const first = await snapshot({}, ['owner']);
      expect(first.entries[0]).toMatchObject({ source: 'owner', ownerLive: true });
      await createProcessPresence(root).remove({ pid: process.pid, startIdentity: processStartTime(process.pid)! });
      const second = await snapshot({ owner: first.entries[0].stamp }, ['owner']);
      expect(second.entries[0]).toMatchObject({ source: 'owner', ownerLive: false });
      expect(second.changes).toEqual([]);
      await expect((await import('node:fs/promises')).readFile(file, 'utf8')).resolves.toBe(bytes);
    } finally { await writer.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
