// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { Owner } from '../contracts.js';
import { createSessionIpcClient } from '../feed/ipc-client.js';
import { startSessionEndpoint } from '../feed/ipc-server.js';

it('dispatches each notification screen only to the current session generation', async () => {
  const scratch = resolve('.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(`${scratch}/ni-`);
  const owner = { sessionId: 'owner', generation: 'current', cwd: root, sessionFile: null, name: null,
    terminal: { terminalId: 'terminal', address: 'terminal', coreId: 'core', socket: `${root}/core.sock`, sessionNamespace: 'fixture' } } as Owner;
  const opened: string[] = [];
  try {
    const endpoint = await startSessionEndpoint(owner, {
      currentOwner: () => owner, liveCapabilities: () => null, ownsRun: () => false, ownsJob: () => false,
      subscribeRun: () => { throw new Error('Unexpected subscription'); }, steerRun: () => { throw new Error('Unexpected steer'); },
      openView: () => { throw new Error('Unexpected legacy view'); }, openRun: () => null, openJob: () => null,
      openStatus: () => { opened.push('status'); }, openDecisions: () => { opened.push('decisions'); },
    }, root);
    const client = createSessionIpcClient(endpoint.descriptor);
    try {
      expect(await client.request({ op: 'openStatus', generation: owner.generation })).toEqual({ ok: true, op: 'openStatus' });
      expect(await client.request({ op: 'openDecisions', generation: owner.generation })).toEqual({ ok: true, op: 'openDecisions' });
      expect(await client.request({ op: 'openStatus', generation: 'old' as Owner['generation'] })).toMatchObject({ ok: false, code: 'wrong-generation' });
      expect(opened).toEqual(['status', 'decisions']);
    } finally { client.dispose(); await endpoint.dispose(); }
  } finally { await rm(root, { force: true, recursive: true }); }
});
