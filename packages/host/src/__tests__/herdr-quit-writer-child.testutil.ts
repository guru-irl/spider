// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installLedgerSchema, openDbAt, installLedgerReviewSchema } from '@spider/db-core';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import { observeFeedWriter } from '../../../herdr/src/feed/writer.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { mountHerdr } from '../herdr/mount.js';

const [root, sessionId] = process.argv.slice(2);
const feedRoot = join(root, 'herdr');
const config = parseHerdrConfig({ mode: 'core-only', enabled: true, globalRoot: root, agentDirectory: join(root, 'agent'),
  core: { binary: '/owned/hc', config: join(root, 'core.toml') }, shellRc: join(root, 'shellrc'), spaces: [], machines: [] });
type Startup = (event: { reason: 'startup' }, ctx: ExtensionContext) => Promise<void>;
const starts = new Set<Startup>();
const pi = { on(name: string, handler: Startup) {
  if (name === 'session_start') starts.add(handler);
  return () => starts.delete(handler);
}, registerTool() {}, getSessionName: () => 'Builder' } as unknown as ExtensionAPI;
const ctx = { cwd: root, mode: 'rpc', hasUI: false, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } } as unknown as ExtensionContext;
const errors: unknown[] = [];
const dbPath = join(root, 'runs.db'), approvalsPath = join(root, 'approvals.db');
const db = openDbAt(dbPath, 'worktree');
try {
  installLedgerSchema(db); installLedgerReviewSchema(db);
  db.prepare('UPDATE roam_meta SET store_key=?').run('worktree:fixture:main');
  db.prepare('INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta').run(sessionId, Date.now());
} finally { db.close(); }
const mount = mountHerdr(pi, { packageRoot: root, actionContext: () => ({}), readConfig: async () => config, reportError: error => errors.push(error),
  views: { agents: { open() {} }, ledger: { handler() {} }, usage: { handler() {} }, memory() {}, loop: { handler() {} } },
  dataSource: {
    resolveRunDb: () => ({ db: openDbAt(dbPath, 'worktree'), dbPath }),
    openApprovalDbs: () => ({ global: openDbAt(approvalsPath, 'global'), repo: null }),
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    scheduler: { listTriggers: () => [], subscribe: () => () => {} },
  },
}, { activeCoreWatchIntervalMs: 60_000 });
for (const start of starts) await start({ reason: 'startup' }, ctx);
if (errors.length) throw new AggregateError(errors, 'Herdr writer fixture failed to start');
const feed = parseFeed(await readFile(join(feedRoot, 'sessions', sessionId, 'session.json'), 'utf8'));
const writer = await observeFeedWriter(feedRoot, sessionId);
if (feed?.lifecycle !== 'live' || !feed.ipc || writer.kind !== 'alive' || writer.pid !== process.pid || writer.generation !== feed.generation || !mount.prepareSessionQuit) {
  throw new Error('Fixture did not start a live feed and IPC writer');
}
await mount.prepareSessionQuit();
if (errors.length) throw new AggregateError(errors, 'Herdr writer fixture failed');
// End the writer process without running the later shutdown hook that publishes closed.
process.stdout.write(JSON.stringify(writer) + '\n', () => process.exit(0));
