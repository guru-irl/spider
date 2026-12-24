import { expect, it, onTestFinished, vi } from 'vitest';
import { restartSaved, type RestartItem, type RestartPorts } from '../deploy-min-agents';

const item = (session: string): RestartItem => ({ session, launcher: 'deploy', agent: {
  address: 'old', file: `/fixture/${session}`, registeredBefore: true,
  record: { argv: ['pi'], cwd: '/fixture', keep: true, labels: {}, restart_env: {} },
} });

it('admits three sessions at once and waits for a slot before admitting a fourth', async () => {
  const launches: string[] = [], checks: string[] = [];
  const releases = new Map<string, () => void>();
  const waits = new Map<string, Promise<void>>();
  for (const name of ['one', 'two', 'three']) waits.set(name, new Promise(resolve => { releases.set(name, resolve); }));
  let firstChecking!: () => void;
  const checking = new Promise<void>(resolve => { firstChecking = resolve; });
  let now = 0;
  const ports: RestartPorts = {
    async observe(row) { return launches.includes(row.session)
      ? { kind: 'live', pid: launches.indexOf(row.session) + 1, birth: row.session, address: row.session }
      : { kind: 'free' }; },
    async replay(row) { launches.push(row.session); return row.session; },
    async terminal(address) { return { state: 'live', pid: launches.indexOf(address) + 1 }; },
    async restore() {}, async locked() { return true; }, async servicesActive() { return true; },
    async registered(row) { checks.push(row.session); firstChecking(); await waits.get(row.session); return true; },
    now: () => now, async pause(ms) { now += ms; }, log() {},
  };
  const done = restartSaved(['one', 'two', 'three', 'four'].map(item), ports);
  try {
    await checking;
    for (let n = 0; n < 50; n++) await Promise.resolve();
    expect(launches).toEqual(['one', 'two', 'three']);
    releases.get('one')!();
    for (let n = 0; n < 50; n++) await Promise.resolve();
    expect(launches).toEqual(['one', 'two', 'three', 'four']);
  } finally { for (const release of releases.values()) release(); }
  expect(await done).toEqual([]);
  expect(new Set(launches).size).toBe(4);
  expect(new Set(checks)).toEqual(new Set(launches));
});

it('reports a session that never starts while checking the other sessions', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const launches: string[] = [], checks: string[] = [];
  const ports: RestartPorts = {
    async observe(row) { return row.session !== 'stuck' && launches.includes(row.session)
      ? { kind: 'live', pid: launches.indexOf(row.session) + 1, birth: row.session, address: row.session }
      : { kind: 'free' }; },
    async replay(row) { launches.push(row.session); return row.session; },
    async terminal(address) { return { state: 'live', pid: launches.indexOf(address) + 1 }; },
    async restore() {}, async locked() { return true; }, async servicesActive() { return true; },
    async registered(row) { checks.push(row.session); return true; },
    now: Date.now, pause: ms => new Promise(resolve => setTimeout(resolve, ms)), log() {},
  };
  const done = restartSaved(['stuck', 'healthy-one', 'healthy-two', 'healthy-three'].map(item), ports);
  await vi.advanceTimersByTimeAsync(0);
  expect(launches).toEqual(['stuck', 'healthy-one', 'healthy-two']);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await done).toEqual([{ session: 'stuck', reason: 'Pi did not resume its saved session' }]);
  expect(launches).toEqual(['stuck', 'healthy-one', 'healthy-two', 'healthy-three']);
  expect(new Set(checks)).toEqual(new Set(['healthy-one', 'healthy-two', 'healthy-three']));
});
