// SPDX-License-Identifier: MIT
import { expect, onTestFinished, test, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as identity from '../../../subagents/src/process-identity.js';
import { createSessionLeases, type ProcessInventoryPorts } from '../sessions/lease.js';
import { createProcessPresence } from '../sessions/presence.js';
import { hash, writePrivateJson } from '../sessions/registry.js';

test('switching retains a registered lock holder whose start identity cannot be read', async () => {
  const scratch = resolve(process.env.SPIDER_TEST_FIXTURE_CHECKOUT!, '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'lease-identity-'));
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  const ownStart = 'self-start';
  const file = join(root, 'session.jsonl'), pid = process.ppid, recorded = 'holder-start';
  const presence = createProcessPresence(root), leases = createSessionLeases(root);
  await presence.record({ pid, startIdentity: recorded, sessionId: null, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null });
  const ticket = join(root, 'locks', hash(`lease:${file}`), 'holder.json');
  await writePrivateJson(ticket, { version: 1, pid, startIdentity: recorded, number: 1 });
  const readStart = identity.processStartTime;
  vi.spyOn(identity, 'processStartTime').mockImplementation(target => target === pid ? null : target === process.pid ? ownStart : readStart(target));
  const inventory: ProcessInventoryPorts = { presence, leases, processes: async () => [], probe: async () => ({ kind: 'unknown' }) };
  await expect(leases.claim(file, { pid: process.pid, startIdentity: ownStart }, inventory, { mode: 'switch' })).rejects.toMatchObject({ code: 'session-may-be-live' });
  expect(existsSync(ticket)).toBe(true);
});
