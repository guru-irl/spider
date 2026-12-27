import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import timers from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { deployFleet, type Step } from '../deploy-min';
import { runDeploySite, type Site } from '../deploy-min-site';
import * as control from '../relocate/control-socket';
import * as service from '../relocate/service';

const socket = vi.hoisted(() => ({ mode: 'connected', calls: 0 }));
vi.mock('node:net', async original => {
  const real = await original<typeof import('node:net')>();
  return { ...real, createConnection: () => {
    socket.calls++;
    const client = new EventEmitter() as EventEmitter & { setTimeout(ms: number, fn: () => void): void; destroy(): void };
    client.setTimeout = (_ms, fn) => { if (socket.mode === 'timeout') queueMicrotask(fn); };
    client.destroy = () => {};
    queueMicrotask(() => {
      if (socket.mode === 'connected') client.emit('connect');
      if (socket.mode === 'refused') client.emit('error', Object.assign(Error('refused'), { code: 'ECONNREFUSED' }));
    });
    return client;
  } };
});

async function scenario(mode: 'missing' | 'refused' | 'returns' | 'busy' | 'timeout' | 'permission' | 'refusal' | 'reply') {
  const root = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root, dir: root, machine: 'fixture.invalid', alias: 'hub', agentDir: root, pkg: root, trial: true, controller: '', run: 'fixture' };
  let time = 0, checks = 0;
  socket.calls = 0; socket.mode = mode === 'refused' || mode === 'busy' ? 'refused' : mode === 'timeout' ? 'timeout' : 'connected';
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  vi.spyOn(control, 'assertPrivateV0Socket').mockImplementation(() => {
    checks++;
    if (mode === 'missing' || mode === 'returns' && time < 4000) throw Object.assign(Error('missing'), { code: 'ENOENT' });
    if (mode === 'permission') throw Object.assign(Error('denied'), { code: 'EACCES' });
  });
  vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => {
    if (mode === 'busy') throw new service.V0ControlTimeoutError();
    if (mode !== 'refusal' && mode !== 'reply') throw Error('early connection failed');
    return { code: mode === 'refusal' ? 1 : 0, reason: mode === 'refusal' ? 'roaming-disabled' : 'ok',
      value: null, operationId: '', home: null, epoch: null, repairCommand: null };
  } } as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const signals = vi.spyOn(process, 'kill').mockImplementation(() => { throw Error('unexpected signal'); });
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const events: Step[] = [];
  const error = await deployFleet([site, { ...site, alias: 'box' }], true, async (current, step) => {
    events.push(step);
    if (step === 'warm-sync') await runDeploySite(current, step);
  }).then(() => undefined, error => error as Error);
  if (mode !== 'busy' && mode !== 'refusal' && mode !== 'reply') expect(checks).toBeGreaterThan(0);
  expect(signals).not.toHaveBeenCalled();
  return { error, events, time, checks, root };
}

it.each(['missing', 'refused'] as const)('leaves everyone running when the hub stays %s', async mode => {
  const result = await scenario(mode);
  expect(result.error?.message).toBe(`The hub isn't answering. Nobody was stopped. Check the hub (log: ${join(result.root, 'roam/logs/hub-v0.err.log')}) and submit the deploy again.`);
  expect(result.time).toBeGreaterThanOrEqual(10_000);
  expect(result.events).not.toContain('stop');
  expect(result.events).not.toContain('quiet');
  expect(result.events).not.toContain('services');
});

it('continues when the hub comes back during its restart window', async () => {
  const result = await scenario('returns');
  expect(result.error).toBeUndefined();
  expect(result.time).toBeGreaterThanOrEqual(4000);
  expect(result.time).toBeLessThan(10_000);
  expect(result.events).toContain('stop');
});

it('continues if the early sync step itself has an unexpected failure', async () => {
  const events: Step[] = [];
  await expect(deployFleet(['hub'], true, async (_site, step) => {
    events.push(step);
    if (step === 'warm-sync') throw Error('fixture sync failed');
  })).resolves.toBeUndefined();
  expect(events).toContain('stop');
});

it.each(['busy', 'timeout', 'permission', 'refusal', 'reply'] as const)('continues normally when the hub is %s', async mode => {
  const result = await scenario(mode);
  expect(result.error).toBeUndefined();
  expect(result.events).toContain('stop');
  expect(result.events.indexOf('warm-sync')).toBeLessThan(result.events.indexOf('stop'));
  if (mode === 'busy' || mode === 'refusal' || mode === 'reply') expect(result.checks).toBe(0);
});
