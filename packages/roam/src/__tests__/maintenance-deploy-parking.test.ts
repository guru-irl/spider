import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scratchDbPath } from '@spider/db-core/testutil';
import { afterEach, expect, it, vi } from 'vitest';
import * as processIdentity from '../../../subagents/src/process-identity';
import { setAdmission } from '../deploy-admission';
import { startServiceOrPark } from '../maintenance-hub';

let root = '';
afterEach(() => { vi.restoreAllMocks(); if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

it('keeps a deploy-denied service parked until stopped, even after release', async () => {
  root = mkdtempSync(join(dirname(scratchDbPath('deploy-park')), 'deploy-park-'));
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  writeFileSync(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });
  vi.spyOn(processIdentity, 'processStartTime').mockReturnValue('posix:fixture');
  const run = 'a1111111-1111-4111-8111-111111111111';
  await setAdmission(root, run, 'closed');
  let starts = 0, stops = 0, log = '';
  const start = async () => { starts++; return { async stop() { stops++; } }; };
  const parked = await startServiceOrPark(root, start, text => { log += text; });
  try {
    expect(starts).toBe(0);
    expect(log).toMatch(/parked.*deploy/i);
    await setAdmission(root, run, 'normal');
    expect(starts).toBe(0);
  } finally { await parked.stop(); }
  const fresh = await startServiceOrPark(root, start);
  await fresh.stop();
  expect([starts, stops]).toEqual([1, 1]);
});
