import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { testTmpDir } from '@spider/intercom/test-support';
import { createSnapshots } from '../../../../herdr/src/feed/reader.js';
import { createFeedReader, type MoveProgress } from '../../../../herdr/assets/shared/feed.js';
import { createFeedMovePoller } from '../feed-moves.js';

const move = {
  sessionId: 'session-1', requestId: 'request-1', moveId: 'v0-move-1', state: 'active', revision: 5,
  updatedAt: 1740000002200, sourceLabel: 'Laptop', destinationLabel: 'Build box', startedAt: 1740000000000,
  phase: 'copying', phaseStartedAt: 1740000002100, step: 'push-destination', stepStartedAt: 1740000002200,
  completedPhases: ['preparing', 'stopping'], elapsedMs: 2200, outcome: null, availability: { state: 'unknown' },
} satisfies MoveProgress;
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });

function fixture(enabled: boolean) {
  const root = mkdtempSync(join(testTmpDir(), 'feed-moves-'));
  roots.push(root);
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  const machineId = '11111111-1111-4111-8111-111111111111';
  const configure = (enabled: boolean) => writeFileSync(join(root, 'roam', 'config.json'),
    JSON.stringify({ enabled, machineId, hubMachineId: machineId, role: 'hub', coreUnit: 'fixture' }), { mode: 0o600 });
  writeFileSync(join(root, 'roam', 'machine.json'), JSON.stringify({ machineId }), { mode: 0o600 });
  const feedRoot = join(root, 'herdr');
  mkdirSync(join(feedRoot, 'sessions'), { recursive: true });
  configure(enabled);
  return { root, feedRoot, configure };
}

it('serves the last move records without waiting for the hub, and stops on detach', async () => {
  vi.useFakeTimers();
  const { root, feedRoot } = fixture(true);
  let reply!: (records: readonly MoveProgress[]) => void;
  const read = vi.fn(async () => new Promise<readonly MoveProgress[]>(resolve => { reply = resolve; }));
  const poller = createFeedMovePoller(feedRoot, read);
  const snapshot = createSnapshots(feedRoot, poller.snapshot);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(read).not.toHaveBeenCalled();
  poller.attach(); poller.attach();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledExactlyOnceWith(root, expect.any(AbortSignal));
    expect(await snapshot({})).toMatchObject({ entries: [], moves: {} });
    reply([move]); await vi.advanceTimersByTimeAsync(0);
    expect(await snapshot({})).toMatchObject({ entries: [], moves: { 'session-1': move } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await snapshot({})).toMatchObject({ moves: { 'session-1': move } });
  } finally { poller.close(); }
  reply([{ ...move, revision: 6 }]); await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(await snapshot({})).toMatchObject({ moves: {} });
});

it('returns no moves if the hub is down, backs off, then serves a cached value on loss', async () => {
  vi.useFakeTimers();
  const { feedRoot } = fixture(true);
  const read = vi.fn<() => Promise<readonly MoveProgress[]>>()
    .mockRejectedValueOnce(new Error('Hub is down')).mockResolvedValueOnce([move]).mockRejectedValue(new Error('Hub went away'));
  const poller = createFeedMovePoller(feedRoot, read);
  const snapshot = createSnapshots(feedRoot, poller.snapshot);
  poller.attach();
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await snapshot({})).toMatchObject({ moves: {}, errors: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await snapshot({})).toMatchObject({ moves: { 'session-1': move } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(await snapshot({})).toMatchObject({ moves: { 'session-1': move } });
  } finally { poller.close(); }
});

it('does not contact the hub while disabled and stops publishing when roaming is turned off', async () => {
  vi.useFakeTimers();
  const { feedRoot, configure } = fixture(false);
  const read = vi.fn(async () => [move]);
  const poller = createFeedMovePoller(feedRoot, read);
  poller.attach();
  try {
    await vi.advanceTimersByTimeAsync(3_000);
    expect(read).not.toHaveBeenCalled();
    configure(true); await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(poller.snapshot()).toEqual({ 'session-1': move });
    configure(false); await vi.advanceTimersByTimeAsync(3_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(poller.snapshot()).toEqual({});
  } finally { poller.close(); }
});

it('shows only the failure receipt for the settled move and home epoch', async () => {
  const { root, feedRoot } = fixture(true);
  const moved: MoveProgress = { ...move, moveId: 'v0-11111111-2222-4333-8444-555555555555', state: 'settled',
    outcome: 'relocated', finishedAt: 1740000002200, phase: 'done', availability: { state: 'running', homeEpoch: 5, machineLabel: 'build-box' } };
  const superseded = { ...moved, sessionId: 'session-2', moveId: 'v0-22222222-3333-4444-8555-666666666666' };
  const receipts = join(root, 'herdr', 'panes', 'move-presentations');
  mkdirSync(receipts, { recursive: true, mode: 0o700 });
  for (const [row, epoch] of [[moved, 5], [superseded, 4]] as const) {
    const path = join(receipts, createHash('sha256').update(row.moveId!).digest('hex') + '.json');
    writeFileSync(path, JSON.stringify({ version: 1, sessionId: row.sessionId, moveId: row.moveId, homeEpoch: epoch, state: 'failed' }), { mode: 0o600 });
  }
  const poller = createFeedMovePoller(feedRoot, async () => [moved, superseded]);
  poller.attach();
  const snapshot = createSnapshots(feedRoot, poller.snapshot);
  try {
    await vi.waitFor(() => expect(poller.snapshot()['session-1']).toBeDefined());
    const reply = await snapshot({});
    const presentation = { state: 'failed', reasonCode: 'presentation-failed', message: 'Moved to build-box. Reopen the session to connect.' };
    expect(reply.moves).toEqual({ 'session-1': { ...moved, presentation }, 'session-2': superseded });
    const reader = createFeedReader({ nodePath: '/bin/node', cliPath: '/bin/cli', feedRoot }, {
      exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, pid: 1, port: 12345, token: Buffer.alloc(32, 1).toString('hex') }), stderr: '' }),
      fetch: async () => ({ ok: true, json: async () => reply }),
      timer: { every: () => ({ cancel() {} }) },
    });
    try { expect((await reader.read()).moves).toEqual(reply.moves); } finally { await reader.close(); }
    expect(moved).not.toHaveProperty('presentation');
  } finally { poller.close(); }
});

it('exposes valid move records to the mod without renewing owner liveness', async () => {
  let moves: unknown = { 'session-1': move };
  const reader = createFeedReader({ nodePath: '/bin/node', cliPath: '/bin/cli', feedRoot: '/test' }, {
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, pid: 1, port: 12345, token: 'f'.repeat(64) }), stderr: '' }),
    fetch: async () => ({ ok: true, json: async () => ({ version: 1, changes: [], entries: [], errors: [], moves }) }),
    timer: { every: () => ({ cancel() {} }) },
  });
  try {
    expect(await reader.read({ ownerTerminals: [] })).toEqual({ feeds: [], errors: [], liveOwners: new Set(), moves });
    for (const invalid of [{ 'session-1': { ...move, terminalId: 'private' } }, { 'session-2': move },
      { 'session-1': { ...move, sourceLabel: 'x'.repeat(161) } }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`session-${i}`, { ...move, sessionId: `session-${i}` }]))]) {
      moves = invalid;
      expect(await reader.read()).toEqual({ feeds: [], errors: [] });
    }
  } finally { await reader.close(); }
});
