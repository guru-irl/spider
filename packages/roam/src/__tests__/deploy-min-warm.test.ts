import { expect, it, onTestFinished, vi } from 'vitest';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { BOX } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { deployFleet, type Step } from '../deploy-min';
import { runDeploySite, type Site } from '../deploy-min-site';
import * as service from '../relocate/service';

function hubSite(): Site {
  const root = process.env.SPIDER_GLOBAL_ROOT!;
  return { root, dir: root, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: root,
    pkg: root, trial: true, controller: '', run: 'fixture' };
}

function captureLog() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  return () => log.mock.calls.map(args => args.join(' ')).join('\n');
}

async function deployWithEarlySync(site: Site): Promise<Step[]> {
  const events: Step[] = [];
  await deployFleet([site], site.trial, async (_site, step) => {
    events.push(step);
    if (step === 'warm-sync') await runDeploySite(site, step);
  });
  return events;
}

const reply = { operationId: '', home: null, epoch: null, repairCommand: null };
function stubSync(sync: (timeout: number) => Promise<service.V0SyncOutcome>) {
  const createClient = service.requestV0Services;
  const request = vi.spyOn(service, 'requestV0Services').mockImplementation((root, timeout) => ({
    ...createClient(root, timeout),
    sync: () => sync(timeout!),
  }));
  onTestFinished(() => request.mockRestore());
}

it.each([true, false])('runs one pre-stop sync during a trial or apply (trial=%s)', async trial => {
  const events: string[] = [];
  await deployFleet(['hub.fixture.invalid', 'box.fixture.invalid'], trial, async (site, step) => { events.push(`${site}:${step}`); });
  expect(events.filter(event => event.endsWith(':warm-sync'))).toEqual(['hub.fixture.invalid:warm-sync']);
  expect(events.indexOf('hub.fixture.invalid:warm-sync')).toBeLessThan(events.indexOf('hub.fixture.invalid:stop'));
  expect(events.indexOf('hub.fixture.invalid:warm-sync')).toBeLessThan(events.indexOf('box.fixture.invalid:quiet'));
});

it('closes the timed-out control request without cancelling a running round', async () => {
  const root = process.env.SPIDER_GLOBAL_ROOT!, path = join(root, 'roam', 'relocate.sock');
  mkdirSync(join(root, 'roam'), { recursive: true, mode: 0o700 });
  let received!: () => void, disconnected!: () => void, finish!: () => void;
  const sent = new Promise<void>(resolve => { received = resolve; });
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const round = new Promise<void>(resolve => { finish = resolve; });
  let roundDone = false;
  const server = createServer(socket => {
    socket.on('data', () => { received(); void round.then(() => { roundDone = true; }); });
    socket.on('close', disconnected);
    socket.resume();
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  chmodSync(path, 0o600);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const log = captureLog();
  onTestFinished(async () => { finish(); vi.useRealTimers(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const done = deployWithEarlySync(hubSite());
  await sent;
  await vi.advanceTimersByTimeAsync(300_000);
  const events = await done;
  await closed;
  expect(events).toContain('stop');
  expect(roundDone).toBe(false);
  finish();
  await round;
  await Promise.resolve();
  expect(roundDone).toBe(true);
  expect(log()).toMatch(/sync round=early end=.* elapsedMs=300000 status=over-five-minutes peerTiming=unavailable/);
});

it('logs a failed early round with peer timing and safe details, then deploys', async () => {
  const log = captureLog();
  stubSync(async () => ({ ...reply, code: 1, reason: 'Synchronization needs attention', value: { outcomes: [
    { ...reply, code: 1, reason: 'Peer store is quarantined (global)', operationId: 'fixture-op', value: null },
    { ...reply, code: 1, reason: 'connect /private/fixture.sock FIXTURE_SECRET=hidden', operationId: '/private/fixture.sock', value: null },
  ] }, timing: { peers: [{ machineId: BOX, start: 1000, end: 1020,
    queue: null, transport: { start: 1000, end: 1020, ms: 20 }, apply: null,
    remoteApplyMs: 0, pulledChanges: 4, pushedChanges: 0 }], omitted: 0,
    skipped: [{ machineId: BOX, stores: [{ key: 'global', reason: 'unreadable' }] }] } }));
  const events = await deployWithEarlySync(hubSite());
  expect(events.indexOf('warm-sync')).toBeLessThan(events.indexOf('stop'));
  expect(events).toContain('controller');
  expect(log()).toContain(`sync round=early peer=${BOX} start=1970-01-01T00:00:01.000Z`);
  expect(log()).toContain('transport=1970-01-01T00:00:01.000Z/1970-01-01T00:00:01.020Z/20ms apply=- pulledChanges=4');
  expect(log()).toContain(`sync round=early peer=${BOX} skipped=global (unreadable)`);
  expect(log()).toMatch(/sync round=early end=.* status=failed peers=1 omitted=0 .*transportMs=20/);
  expect(log()).toContain('sync round=early Synchronization needs attention code=1. Operations: Peer store is quarantined (fixture-op), code=1');
  expect(log()).not.toMatch(/\/private\/fixture\.sock|FIXTURE_SECRET|retry/);
});

it('logs an early hub refusal without nested outcomes', async () => {
  const log = captureLog();
  stubSync(async () => ({ ...reply, code: 1, reason: 'roaming-disabled', value: null }));
  expect(await deployWithEarlySync(hubSite())).toContain('stop');
  expect(log()).toContain('sync round=early Synchronization needs attention code=1. roaming-disabled');
});

it('reports an unavailable hub without printing the socket path or retrying', async () => {
  const log = captureLog();
  const site = hubSite(); // No control socket in this test's isolated root.
  expect(await deployWithEarlySync(site)).toContain('stop');
  expect(log()).toMatch(/sync round=early end=.* status=unavailable peerTiming=unavailable/);
  expect(log()).not.toContain(site.root);
  expect(log()).not.toContain('retry');
});

it.each([
  [299_000, [300_000, 1_000]],
  [300_000, [300_000]],
])('retries a dropped link at %i ms only if the original deadline allows it', async (firstElapsed, expected) => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const log = captureLog(), budgets: number[] = [];
  stubSync(async timeout => {
    budgets.push(timeout);
    if (budgets.length === 1) await vi.advanceTimersByTimeAsync(firstElapsed);
    return { ...reply, code: 1, reason: 'Synchronization needs attention', value: { outcomes: [
      { ...reply, code: 1, reason: 'Peer command failed (connection-closed)', value: null },
    ] } };
  });
  expect(await deployWithEarlySync(hubSite())).toContain('stop');
  expect(budgets).toEqual(expected);
  expect(log().split('\n').filter(line => /^sync round=early .*status=failed/.test(line))).toHaveLength(expected.length);
});
