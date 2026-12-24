import { expect, it, onTestFinished, vi } from 'vitest';
import type { MachineId } from '@spider/db-core/roam/types';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claimIdLock, inspectIdLock, type IdLockHandle } from '@spider/herdr/sessions/id-lock';
import type { RelocateAdapterOptions, RunningHome, SessionId, SessionOwner, SessionPlacement, SupervisorEntry } from '../relocate/types';
import { createHomeSupervisor, type StopSupervisorPorts } from '../relocate/supervisor';
import { createLocalRuntime, type LocalIO } from '../relocate/local';

const machine = 'site-a' as MachineId;
const first = 'session-a' as SessionId;
const second = 'session-b' as SessionId;
const row = (sessionId: SessionId): SupervisorEntry => {
  const home: RunningHome = { sessionId, machineId: machine, epoch: 1, moveId: null, updatedAt: 1, state: 'running', destination: null };
  const placement: SessionPlacement = { sessionId, machineId: machine, repoKey: 'repo', workspaceId: 'ws', repository: '/repo', cwd: '/repo', file: `/sessions/${sessionId}`, stores: [], historyMachine: machine };
  return { sessionId, home, placement };
};

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const starts: SessionId[] = [], stops: SessionId[] = [], cleanup: Array<() => void> = [], afterStop: Array<() => void | Promise<void>> = [];
  const owners = new Map<SessionId, SessionOwner>();
  let entries = [row(first), row(second)];
  const ports: StopSupervisorPorts = {
    machineId: machine,
    clock: { now: Date.now, later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    async entries() { return entries; },
    async owner(session) { return owners.get(session) ?? { kind: 'free' }; },
    async activate() { return { ok: true, value: undefined }; },
    async start(home) { starts.push(home.sessionId); return { ok: true, value: { terminal: `terminal-${home.sessionId}` } }; },
    async stop() { return { ok: true, value: undefined }; },
    async stopStopped(home) { stops.push(home.sessionId); return { sessionId: home.sessionId, machineId: machine, home, bootId: 'boot', observedAt: 1, evidence: { kind: 'confirmed', owner: null } }; },
    report() {},
  };
  const loop = createHomeSupervisor(ports, () => {});
  onTestFinished(async () => {
    for (const release of cleanup) release();
    await loop.stop();
    for (const dispose of afterStop) await dispose();
    vi.useRealTimers();
  });
  return { loop, ports, starts, stops, owners, cleanup, afterStop, setEntries(value: SupervisorEntry[]) { entries = value; } };
}

it('starts the next home only after the first launch holds its ID lock', async () => {
  const f = fixture();
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  f.owners.set(first, { kind: 'live', pid: 7, terminal: 'different-terminal' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.starts).toEqual([first]);
  f.owners.set(first, { kind: 'live', pid: 7, terminal: `terminal-${first}` });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.starts).toEqual([first, second]);
});

it('requires a real matching ID-lock record, not just a live terminal', async () => {
  const f = fixture();
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'supervisor-lock-'));
  let lock: IdLockHandle | undefined;
  f.afterStop.push(async () => { await lock?.release(); rmSync(root, { recursive: true, force: true }); });
  const options = { root, config: { machineId: machine }, globalDb: {}, clock: f.ports.clock, limits: {} } as unknown as RelocateAdapterOptions;
  const io = {
    inspect: (session: string) => inspectIdLock(join(root, 'herdr'), session),
    async probe() { return { kind: 'live', pi: true, startIdentity: 'birth' }; },
    async bootId() { return 'boot'; },
    async removeStaleLock() {},
    async terminals(session: string) { return f.starts.includes(session as SessionId) ? [{ terminal: `terminal-${session}`, state: 'live', pid: 71 }] : []; },
    async writerBlockers() { return []; },
    async tree() { return { descendants: [], groups: [] }; },
  } as unknown as LocalIO;
  f.ports.owner = createLocalRuntime(options, io).owner;
  let secondStarted!: () => void;
  const started = new Promise<void>(resolve => { secondStarted = resolve; });
  const start = f.ports.start;
  f.ports.start = async (home, placement) => {
    const result = await start(home, placement);
    if (home.sessionId === second) secondStarted();
    return result;
  };
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.starts).toEqual([first]);
  lock = await claimIdLock(join(root, 'herdr'), first, { pid: 71, startIdentity: 'stale-birth' },
    async () => ({ kind: 'absent' }), { bootId: async () => 'boot' });
  expect(await f.ports.owner(first)).toEqual({ kind: 'unknown' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.starts).toEqual([first]);
  await lock.release();
  lock = undefined;
  lock = await claimIdLock(join(root, 'herdr'), first, { pid: 71, startIdentity: 'birth' },
    async () => ({ kind: 'absent' }), { bootId: async () => 'boot' });
  expect(await f.ports.owner(first)).toEqual({ kind: 'live', pid: 71, terminal: `terminal-${first}` });
  await vi.advanceTimersByTimeAsync(1_000);
  await started;
  expect(f.starts).toEqual([first, second]);
});

it('starts the next home after the bounded settle if no lock appears', async () => {
  const f = fixture();
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(44_999);
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.starts).toEqual([first, second]);
});

it('starts healthy homes before retrying a home that exited before taking its lock', async () => {
  const f = fixture();
  const third = 'session-c' as SessionId;
  f.setEntries([row(first), row(second), row(third)]);
  f.loop.start();
  await f.loop.tick();
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.starts).toEqual([first, second]);
  f.owners.set(second, { kind: 'live', pid: 7, terminal: `terminal-${second}` });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.starts).toEqual([first, second, third]);
  f.owners.set(third, { kind: 'live', pid: 8, terminal: `terminal-${third}` });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.starts).toEqual([first, second, third, first]);
});

it('rotates timed-out homes to the back even when none take their lock', async () => {
  const f = fixture();
  const third = 'session-c' as SessionId;
  f.setEntries([row(first), row(second), row(third)]);
  f.loop.start();
  await f.loop.tick();
  await vi.advanceTimersByTimeAsync(4 * 45_000);
  expect(f.starts).toEqual([first, second, third, first, second]);
});

it('waits after a launch reply is lost before starting the next home', async () => {
  const f = fixture(), start = f.ports.start;
  f.ports.start = async (home, placement) => {
    if (home.sessionId === first) {
      f.starts.push(first);
      return { ok: false, refusal: { code: 'start-pending', message: 'The launch reply is pending; retry without starting another copy.', nextStep: 'Retry.' } };
    }
    return start(home, placement);
  };
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(44_999);
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.starts).toEqual([first, second]);
});

it('waits after a start call throws because its launch outcome is unknown', async () => {
  const f = fixture(), start = f.ports.start;
  f.ports.start = async (home, placement) => {
    if (home.sessionId === first) { f.starts.push(first); throw Error('reply lost'); }
    return start(home, placement);
  };
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.starts).toEqual([first, second]);
});

it('continues enforcing stopped homes while a launch settles', async () => {
  const f = fixture();
  f.setEntries([row(first)]);
  f.loop.start();
  await f.loop.tick();
  const stopped = { ...row(second), home: { ...row(second).home!, state: 'stopped' as const } } as SupervisorEntry;
  f.setEntries([row(first), stopped]);
  await f.loop.tick();
  expect(f.stops).toEqual([second]);
  expect(f.starts).toEqual([first]);
});

it('does not block stop enforcement or the deadline on a stalled ownership query', async () => {
  const f = fixture();
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.cleanup.push(() => release());
  const owner = f.ports.owner;
  f.ports.owner = async session => {
    if (session === first && f.starts.includes(first)) { entered(); await held; }
    return owner(session);
  };
  f.loop.start();
  await f.loop.tick();
  await vi.advanceTimersByTimeAsync(1_000);
  await checking;
  const stopped = { ...row(second), home: { ...row(second).home!, state: 'stopped' as const } } as SupervisorEntry;
  f.setEntries([row(first), stopped]);
  const sweep = f.loop.tick();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stops).toEqual([second]);
    f.setEntries([row(first), row(second)]);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(f.starts).toEqual([first, second]);
  } finally { release(); await sweep; }
});

it('cancels the settle wakeup when the supervisor stops', async () => {
  const f = fixture();
  f.loop.start();
  await f.loop.tick();
  expect(f.starts).toEqual([first]);
  await f.loop.stop();
  f.owners.set(first, { kind: 'live', pid: 7, terminal: `terminal-${first}` });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.starts).toEqual([first]);
});
