// SPDX-License-Identifier: MIT
import { expect, onTestFinished, test, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createReplica } from '@spider/db-core/testutil';
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig } from '@spider/roam/contracts';
import { openFreezeJournal } from '@spider/roam/journal';
import * as sessionControl from '@spider/roam/session-control';
import * as launcher from '@spider/roam/launcher';
import * as hostConfig from '@spider/roam/host-config';
import * as hc from '@spider/herdr/client/hc';
import * as identity from '../../../../subagents/src/process-identity';
import { createHostMoveBindings } from '../move-runtime';

const machineId = '00000000-0000-4000-8000-000000000001';
test.each([false, true])('move wake requires a readable launcher identity (readable=%s)', async readable => {
  const global = createReplica('global', machineId);
  onTestFinished(() => { vi.restoreAllMocks(); global.close(); });
  mkdirSync(join(global.root, 'roam'), { recursive: true, mode: 0o700 });
  const config: RoamConfig = { enabled: true, role: 'hub', machineId, hubMachineId: machineId, peers: [], discoveryRoots: [], coreUnit: 'fixture', syncMs: 1000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
  const sessionId = 'session-a', operationId = 'operation-a', file = join(global.root, 'session.jsonl');
  writeFileSync(file, '{}\n');
  global.db.prepare('INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at) VALUES (?,?,1,NULL,1)').run(sessionId, machineId);
  const actual = sessionControl.createRunningIntentAuthority(global.db);
  vi.spyOn(sessionControl, 'createRunningIntentAuthority').mockReturnValue({ ...actual,
    get: async () => ({ sessionId, epoch: 1, desired: 'running', suspended: null, file, cwd: global.root, moveId: null }), operationId: () => operationId });
  vi.spyOn(launcher, 'resolveParticipantPi').mockReturnValue('/fixture/pi');
  vi.spyOn(identity, 'processStartTime').mockReturnValue(readable ? 'fixture-start' : null);
  vi.spyOn(hostConfig, 'loadHerdrConfig').mockReturnValue({ core: { binary: '/fixture/hc' }, agentDirectory: global.root } as never);
  vi.spyOn(hc, 'createHcClient').mockReturnValue({ identity: async () => ({ coreId: 'core', sessionNamespace: 'fixture', socket: '/fixture/socket' }), dispose: async () => {} } as never);
  vi.spyOn(launcher, 'createProductionLocalExactHc').mockReturnValue({ dispose: async () => {} } as never);
  const launch = vi.fn(async () => ({} as never));
  vi.spyOn(launcher, 'createExactLaunchAdapter').mockReturnValue({ launch });
  const runtime = await createHostMoveBindings({ root: global.root, globalDb: global.db, config, journal: openFreezeJournal(join(global.root, 'roam', 'journal.db')), sessionId, transport: {} as never });
  try {
    expect(await runtime.bindings.participant!.wake({ sessionId, operationId })).toMatchObject({ ok: readable });
    expect(launch).toHaveBeenCalledTimes(readable ? 1 : 0);
  } finally { await runtime.close(); }
});
