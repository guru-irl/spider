import { expect, it, onTestFinished } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDbAt } from '@spider/db-core';
import { createHerdrDataSource, type HostDataSourceOptions } from '../herdr/data-source.js';
import { computePace } from '../usage/billing-pace.js';
import type { PanelUsage } from '../usage/protocol.js';
import type { Owner } from '../../../herdr/src/contracts.js';

const at = Date.UTC(2026, 10, 15, 12);
const binding = Symbol.for('spider.usage.panel.binding');

function fixture(readUsage: HostDataSourceOptions['readUsage'], readOwnerFacts?: HostDataSourceOptions['readOwnerFacts']) {
  const scratch = resolve('.spider/scratch/h/usage-binding'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'fixture-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const runFile = join(root, 'runs.db'), approvalFile = join(root, 'approvals.db');
  openDbAt(runFile, 'worktree').close(); openDbAt(approvalFile, 'global').close();
  const owner: Owner = { sessionId: 'fixture-owner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'core' as never, terminalId: 'terminal' as never, address: 'terminal' as never, socket: join(root, 's'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: 'Fixture' };
  const source = createHerdrDataSource({
    resolveRunDb: () => ({ db: openDbAt(runFile, 'worktree'), dbPath: runFile }),
    openApprovalDbs: () => ({ global: openDbAt(approvalFile, 'global'), repo: null }),
    runEvents: { on: () => () => {} }, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage, readOwnerFacts, readConfig: () => ({ globalRoot: root, limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }), clock: () => at,
  });
  onTestFinished(() => source.dispose());
  return { owner, source };
}

function panel(epoch: number, current: () => number, used: number, budget?: number): PanelUsage {
  const result: PanelUsage = { monthCost: { credits: used, label: String(used) }, updatedAt: null,
    pace: computePace({ now: at, snapshots: [{ ts: at, creditsUsed: used, accountLogin: 'fixture.invalid', resetDate: '2026-12-01', raw: {} }], budget, correctedMonth: null, correctedWindow: null }) };
  Object.defineProperty(result, binding, { value: { epoch, current } });
  return result;
}

it('replaces displayed amounts immediately on a switch and return to the initial account', async () => {
  let epoch = 1, requests = 0;
  const current = () => epoch;
  const f = fixture(async () => { requests++; return panel(epoch, current, epoch === 1 ? 20 : epoch === 2 ? 60 : 25, epoch === 1 ? 5000 : undefined); });
  const initial = await f.source.snapshot(f.owner);
  expect(initial.monthCost?.credits).toBe(20);
  expect(initial.pace).toMatchObject({ used: 20, budget: 5000 });
  epoch = 2;
  const next = await f.source.snapshot(f.owner);
  expect(next.monthCost?.credits).toBe(60);
  expect(next.pace).toMatchObject({ used: 60, budget: null });
  epoch = 3;
  const returned = await f.source.snapshot(f.owner);
  expect(returned.monthCost?.credits).toBe(25);
  expect(returned.pace).toMatchObject({ used: 25, budget: null });
  expect(requests).toBe(3);
});

it('withholds a cached amount when the binding changes while placement is pending', async () => {
  let epoch = 1, pause = false;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  const f = fixture(async () => panel(epoch, () => epoch, epoch === 1 ? 20 : 60), async () => {
    if (pause) { entered(); await gate; }
    return { placement: null, status: { native: null, effective: null, message: null }, ipc: null };
  });
  expect((await f.source.snapshot(f.owner)).monthCost?.credits).toBe(20);
  pause = true;
  const waiting = f.source.snapshot(f.owner);
  await started;
  epoch = 2; pause = false; release();
  const stale = await waiting;
  expect(stale.monthCost?.credits).toBeNull();
  expect(stale.pace.used).toBeNull();
  expect((await f.source.snapshot(f.owner)).monthCost?.credits).toBe(60);
});

it('does not republish a stale cached account amount on close', async () => {
  let epoch = 1;
  const f = fixture(async () => panel(epoch, () => epoch, 20, 5000));
  expect((await f.source.snapshot(f.owner)).pace.used).toBe(20);
  epoch = 2;
  const closed = await f.source.snapshot(f.owner, 'closed');
  expect(closed.pace).toMatchObject({ used: null, budget: null });
  expect(closed.monthCost?.credits).toBeNull();
});

it('withholds old values while replacement is pending and rejects it after another switch', async () => {
  let epoch = 1, requests = 0;
  const current = () => epoch;
  let finish!: (value: PanelUsage) => void;
  const pending = new Promise<PanelUsage>(resolve => { finish = resolve; });
  const f = fixture(() => { requests++; return epoch === 2 ? pending : Promise.resolve(panel(epoch, current, epoch === 1 ? 20 : 25)); });
  expect((await f.source.snapshot(f.owner)).monthCost?.credits).toBe(20);
  epoch = 2;
  const waiting = await f.source.snapshot(f.owner);
  expect(waiting.monthCost?.credits).toBeNull();
  expect(waiting.pace.used).toBeNull();
  epoch = 3;
  const returned = await f.source.snapshot(f.owner);
  expect(returned.monthCost?.credits).toBe(25);
  finish(panel(2, current, 60));
  await pending;
  expect((await f.source.snapshot(f.owner)).monthCost?.credits).toBe(25);
  expect(requests).toBe(3);
});
