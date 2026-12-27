import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hash, jsonFiles, writePrivateJson } from '@spider/herdr/sessions/registry';
import * as processIdentity from '../../../subagents/src/process-identity';
import { withMaintenanceLock } from '../maintenance';

let root = '';
const oldPid = 21000000;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'maintenance-reuse-'));
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  vi.spyOn(process, 'kill').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
async function ticket(identity: string) {
  const directory = join(root, 'roam', 'locks', hash('roam-maintenance'));
  await writePrivateJson(join(directory, 'old.json'), { version: 1, pid: oldPid, startIdentity: identity, number: 1 });
  return directory;
}

it.each(['posix:', 'linux:'])('reclaims a reused PID when the %s identities are comparable', async format => {
  const directory = await ticket(`${format}old`);
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? `${format}new` : 'posix:self');
  let entered = false;
  await withMaintenanceLock(root, async () => { entered = true; });
  expect(entered).toBe(true);
  expect(await jsonFiles(directory)).toEqual([]);
});

it.each([null, 'linux:new', 'unrecognized:new'])('keeps a ticket when its owner cannot be compared: %s', async observed => {
  const directory = await ticket('posix:old');
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? observed : 'posix:self');
  let entered = false;
  await expect(withMaintenanceLock(root, async () => { entered = true; })).rejects.toMatchObject({ code: 'lock-owner-uncertain' });
  expect(entered).toBe(false);
  expect(await jsonFiles(directory)).toHaveLength(1);
});
