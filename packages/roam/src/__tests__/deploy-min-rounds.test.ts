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
