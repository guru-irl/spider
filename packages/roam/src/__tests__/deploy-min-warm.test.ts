import { expect, it, onTestFinished, vi } from 'vitest';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { deployFleet, type Step } from '../deploy-min';
import { runDeploySite, type Site } from '../deploy-min-site';
import * as service from '../relocate/service';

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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(async () => { finish(); vi.useRealTimers(); log.mockRestore(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const site: Site = { root, dir: root, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: root,
    pkg: root, trial: true, controller: '', run: 'fixture' };
  let stopped = false;
  const done = deployFleet([site], true, async (_site, step) => {
    if (step === 'warm-sync') await runDeploySite(site, step);
    if (step === 'stop') stopped = true;
  });
  await sent;
  await vi.advanceTimersByTimeAsync(300_000);
  await done;
  await closed;
  expect(stopped).toBe(true);
  expect(roundDone).toBe(false);
  finish();
  await round;
  await Promise.resolve();
  expect(roundDone).toBe(true);
});

it.each(['failure', 'hang'] as const)('continues stopping after a pre-stop sync %s', async mode => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let finish!: () => void, completed = false, calls = 0;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const request = vi.spyOn(service, 'requestV0Services').mockImplementation((_root, timeout) => ({
    sync: async () => {
      calls++;
      expect(timeout).toBe(300_000);
      if (mode === 'failure') throw Error('private details');
      await pending;
      completed = true;
      return { code: 0 };
    },
  } as unknown as ReturnType<typeof service.requestV0Services>));
  onTestFinished(() => { finish(); vi.useRealTimers(); request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture' };
  const events: Step[] = [];
  const done = deployFleet([site], true, async (_site, step) => {
    events.push(step);
    if (step === 'warm-sync') await runDeploySite(site, step);
  });
  await vi.advanceTimersByTimeAsync(mode === 'hang' ? 300_000 : 0);
  await done;
  expect(calls).toBe(1);
  expect(events.indexOf('warm-sync')).toBeLessThan(events.indexOf('stop'));
  expect(events).toContain('controller');
  expect(log.mock.calls.map(args => args.join(' ')).filter(line => /pre-stop sync/i.test(line))).toHaveLength(1);
  expect(log.mock.calls.flat().join(' ')).not.toContain('private details');
  if (mode === 'hang') {
    expect(completed).toBe(false);
    finish();
    await Promise.resolve();
    expect(completed).toBe(true);
  }
});
