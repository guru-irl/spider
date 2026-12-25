import { expect, it, onTestFinished, vi } from 'vitest';
import { BOX, HUB } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { runDeploySite, type Site } from '../deploy-min-site';
import * as service from '../relocate/service';
import { parseSyncTiming } from '../sync-timing';

const peer = (machineId: string, start: number) => ({ machineId, start, end: start + 10,
  queue: null, transport: null, apply: null, remoteApplyMs: 0, pulledChanges: 0, pushedChanges: 0 });
const receipt = { code: 0 as const, reason: 'pushed', operationId: 'batch', home: null, epoch: null, repairCommand: null,
  value: { batchId: 'batch', stream: HUB, through: 1, sha256: 'a'.repeat(64), applyMs: null } };

it.each([
  ['complete proof', { peers: [peer(HUB, 1001), peer(BOX, 1002)], omitted: 0 }, [], 1],
  ['missing peer time', { peers: [peer(HUB, 1001), { ...peer(BOX, 1002), start: undefined }], omitted: 0 }, [], 2],
  ['earlier peer', { peers: [peer(HUB, 999), peer(BOX, 1002)], omitted: 0 }, [], 2],
  ['same millisecond', { peers: [peer(HUB, 1000), peer(BOX, 1002)], omitted: 0 }, [], 2],
  ['omitted peer', { peers: [peer(HUB, 1001)], omitted: 1 }, [], 2],
  ['skipped store', { peers: [peer(HUB, 1001), peer(BOX, 1002)], omitted: 0,
    skipped: [{ machineId: BOX, stores: [{ key: 'unknown:repo', reason: 'unreadable' }] }] }, [], 2],
  ['unreported peer', { peers: [peer(HUB, 1001)], omitted: 0 }, [], 2],
  ['duplicate peer', { peers: [peer(HUB, 1001), peer(HUB, 1002)], omitted: 0 }, [], 2],
  ['changes moved', { peers: [peer(HUB, 1001), peer(BOX, 1002)], omitted: 0 }, [receipt], 2],
  ['old hub', undefined, [], 2],
] as const)('uses the first quiet round only with %s', async (_label, timing, outcomes, expected) => {
  let calls = 0;
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => ({
    code: 0, reason: 'Synchronization complete', operationId: '', home: null, epoch: null, repairCommand: null,
    value: { outcomes: calls++ === 0 ? outcomes : [] }, timing: parseSyncTiming(timing),
  }) } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture', syncAfter: 1000, syncPeers: [HUB, BOX] };
  await runDeploySite(site, 'sync');
  expect(calls).toBe(expected);
});

it('finishes after three completed rounds even when every round skips a store and moves changes', async () => {
  let calls = 0;
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => {
    calls++;
    return { code: 0, reason: 'Synchronization complete', operationId: '', home: null, epoch: null, repairCommand: null,
      value: { outcomes: [receipt] }, timing: { peers: [peer(HUB, 1001), peer(BOX, 1002)], omitted: 0,
        skipped: [{ machineId: BOX, stores: [{ key: 'unknown:repo', reason: 'unreadable' }] }] } };
  } } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  await runDeploySite({ root: dir, dir, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture', syncAfter: 1000, syncPeers: [HUB, BOX] }, 'sync');
  expect(calls).toBe(3);
});

it('keeps the later round log format for a failed sync', async () => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date', 'performance'] });
  const client = service.requestV0Services(process.env.SPIDER_GLOBAL_ROOT!);
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ ...client, sync: async () => ({
    code: 1, reason: 'Synchronization needs attention', operationId: '', home: null, epoch: null, repairCommand: null,
    value: { outcomes: [{ code: 1, reason: 'Peer command failed (exit 42)', operationId: 'fixture-op',
      home: null, epoch: null, repairCommand: null, value: null }] },
    timing: { peers: [{ ...peer(BOX, 1000), transport: { start: 1001, end: 1004, ms: 3 }, pushedChanges: 2 }], omitted: 1,
      skipped: [{ machineId: BOX, stores: [{ key: 'global', reason: 'unreadable' }] }] },
  }) });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); vi.useRealTimers(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  await expect(runDeploySite({ root: dir, dir, machine: HUB, alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture' }, 'sync')).rejects.toThrow('Synchronization needs attention');
  expect(log.mock.calls.flat()).toEqual([
    'sync round=1 start=1970-01-01T00:00:01.000Z',
    `sync round=1 peer=${BOX} start=1970-01-01T00:00:01.000Z end=1970-01-01T00:00:01.010Z queue=- transport=1970-01-01T00:00:01.001Z/1970-01-01T00:00:01.004Z/3ms apply=- pulledChanges=0 pushedChanges=2 remoteApplyMs=0`,
    `sync round=1 peer=${BOX} skipped=global (unreadable)`,
    'sync round=1 end=1970-01-01T00:00:01.000Z elapsedMs=0 status=failed peers=1 omitted=1 queueMs=0 transportMs=3 applyMs=0 remoteApplyMs=0 pulledChanges=0 pushedChanges=2',
    'sync round=1 Synchronization needs attention code=1. Peer command failed (exit 42). Operations: Peer command failed (exit 42) (fixture-op)',
  ]);
});
