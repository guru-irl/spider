// SPDX-License-Identifier: MIT
import { expect, onTestFinished, test, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { RunStore } from '../run-store';
import { killRun } from '../kill';
import { reapOrphanRuns } from '../reaper';
import { freshDb } from './helpers/testutil';

function running() {
  const db = freshDb(), store = new RunStore(db);
  onTestFinished(() => { const path = db.raw.name; db.close(); for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true }); });
  const { id } = store.create({ sessionId: 'owner', agent: 'worker' });
  store.start(id); store.setPid(id, 999, 12345, 'recorded-start');
  return { db, store, id };
}

test('pid-only stop leaves an active run unconfirmed when its start time cannot be read', async () => {
  const { db, store, id } = running(), kill = vi.fn(async () => 'terminated' as const);
  const result = await killRun({ db, store, getChild: () => undefined, alive: () => true, kill, probeStartTime: () => null }, 'owner', store.get(id)!);
  expect(result.outcome).toBe('unconfirmed');
  expect(store.get(id)?.status).toBe('running');
  expect(kill).not.toHaveBeenCalled();
});

test('orphan reconciliation does not cancel a live child whose start time cannot be read', async () => {
  const { db, store, id } = running(), kill = vi.fn(async () => {});
  const result = await reapOrphanRuns({ db, selfPid: 1, alive: pid => pid === 999, kill, probeStartTime: () => null });
  expect(result.reaped).not.toContain(id);
  expect(store.get(id)?.status).toBe('running');
  expect(kill).not.toHaveBeenCalled();
});

test('an unrecognized legacy command cannot prove that a live pid was reused', async () => {
  const { db, store, id } = running();
  store.setPid(id, 999, 12345, null);
  const kill = vi.fn(async () => 'terminated' as const);
  const result = await killRun({ db, store, getChild: () => undefined, alive: () => true, kill, probeCommand: () => 'pi' }, 'owner', store.get(id)!);
  expect(result.outcome).toBe('unconfirmed');
  expect(store.get(id)?.status).toBe('running');
  expect(kill).not.toHaveBeenCalled();
});

test.each(['/usr/bin/postgres -D /data', '/usr/bin/postgres --mode json -p'])('a pid-only stop reconciles a legacy run whose pid belongs to another program: %s', async command => {
  const { db, store, id } = running();
  store.setPid(id, 999, 12345, null);
  const kill = vi.fn(async () => 'terminated' as const);
  await killRun({ db, store, getChild: () => undefined, alive: () => true, kill, probeCommand: () => command }, 'owner', store.get(id)!);
  expect(store.get(id)?.status).toBe('cancelled');
  expect(kill).not.toHaveBeenCalled();
});

test.each(['/Applications/Acme Bundle/pi --session file', '/Applications/Acme Builds/bin/node other.js', '/Applications/Pi Bundle/postgres --mode json -p'])('an ambiguous legacy executable path stays unconfirmed: %s', async command => {
  const { db, store, id } = running();
  store.setPid(id, 999, 12345, null);
  const kill = vi.fn(async () => 'terminated' as const);
  await killRun({ db, store, getChild: () => undefined, alive: () => true, kill, probeCommand: () => command }, 'owner', store.get(id)!);
  expect(store.get(id)?.status).toBe('running');
  expect(kill).not.toHaveBeenCalled();
});

test('a failed pid-only stop leaves a live child active', async () => {
  const { db, store, id } = running();
  const result = await killRun({ db, store, getChild: () => undefined, alive: () => true,
    probeStartTime: () => 'recorded-start', kill: async () => { throw new Error('identity unconfirmed'); } }, 'owner', store.get(id)!);
  expect(result.outcome).toBe('failed');
  expect(store.get(id)?.status).toBe('running');
});

test('orphan reconciliation leaves a live child active when termination cannot be confirmed', async () => {
  const { db, store, id } = running();
  const result = await reapOrphanRuns({ db, selfPid: 1, alive: pid => pid === 999,
    probeStartTime: () => 'recorded-start', kill: async () => { throw new Error('identity unconfirmed'); } });
  expect(result.reaped).not.toContain(id);
  expect(store.get(id)?.status).toBe('running');
});
