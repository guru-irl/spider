import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scratchDbPath } from '@spider/db-core/testutil';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hash, jsonFiles, writePrivateJson } from '@spider/herdr/sessions/registry';
import * as processIdentity from '../../../subagents/src/process-identity';
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform';
import { withMaintenanceLock } from '../maintenance';

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

let root = '';
const oldPid = 21000000;
beforeEach(() => {
  root = mkdtempSync(join(dirname(scratchDbPath('maintenance-reuse')), 'maintenance-reuse-'));
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  vi.spyOn(process, 'kill').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); vi.mocked(fs.readFileSync).mockReset(); rmSync(root, { recursive: true, force: true }); });
async function ticket(identity: string) {
  const directory = join(root, 'roam', 'locks', hash('roam-maintenance'));
  await writePrivateJson(join(directory, 'old.json'), { version: 1, pid: oldPid, startIdentity: identity, number: 1 });
  return directory;
}

it.each([
  ['posix:Sat Dec 26 01:02:03 2026', 'posix:Sat Dec 26 01:03:03 2026'],
  ['linux:123', 'linux:456'],
])('reclaims a reused PID when the identities are comparable: %s', async (oldIdentity, newIdentity) => {
  const directory = await ticket(oldIdentity);
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? newIdentity : 'posix:self');
  let entered = false;
  await withMaintenanceLock(root, async () => { entered = true; });
  expect(entered).toBe(true);
  expect(await jsonFiles(directory)).toEqual([]);
});

it('takes over from a holder that ends while others wait', async () => {
  usePlatform('linux');
  const identity = 'linux:123', directory = await ticket(identity);
  // Seen running first. Then only its main thread has ended, then the last one.
  let looks = 0;
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid !== oldPid ? 'linux:1' : looks++ ? null : identity);
  const readFile = vi.mocked(fs.readFileSync).getMockImplementation()!;
  vi.mocked(fs.readFileSync).mockImplementation((...args) => args[0] === `/proc/${oldPid}/stat`
    ? `${oldPid} (pi) Z ${'0 '.repeat(16)}${looks < 4 ? 2 : 1} 0 123` as never : Reflect.apply(readFile, fs, args));
  let looksAtEntry = 0;
  await withMaintenanceLock(root, async () => { looksAtEntry = looks; });
  expect(looksAtEntry).toBe(4);
  expect(await jsonFiles(directory)).toEqual([]);
});

it('starts ps for a live holder once per lock call even while polling', async () => {
  usePlatform('darwin');
  const identity = 'linux:123';
  await ticket(identity);
  const read = vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? identity : 'posix:self');
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => { now += 250; return now; });
  for (let call = 1; call <= 2; call++) {
    await expect(withMaintenanceLock(root, async () => {})).rejects.toMatchObject({ code: 'lock-occupied' });
    expect(read.mock.calls.filter(([pid]) => pid === oldPid)).toHaveLength(call);
  }
});

it('keeps a ticket when the same owner is still live', async () => {
  const identity = 'linux:123';
  const directory = await ticket(identity);
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? identity : 'posix:self');
  vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(6000);
  await expect(withMaintenanceLock(root, async () => {})).rejects.toMatchObject({ code: 'lock-occupied' });
  expect(await jsonFiles(directory)).toHaveLength(1);
});

it.each([null, 'linux:456', 'unrecognized:new', 'posix:not-a-time'])('keeps a ticket when its owner cannot be compared: %s', async observed => {
  const directory = await ticket('posix:Sat Dec 26 01:02:03 2026');
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === oldPid ? observed : 'posix:self');
  let entered = false;
  await expect(withMaintenanceLock(root, async () => { entered = true; })).rejects.toMatchObject({ code: 'lock-owner-uncertain' });
  expect(entered).toBe(false);
  expect(await jsonFiles(directory)).toHaveLength(1);
});
