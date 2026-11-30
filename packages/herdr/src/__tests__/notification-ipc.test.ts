// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { HerdrError } from '../client/parse.js';
import type { Owner } from '../contracts.js';
import { createSessionIpcClient } from '../feed/ipc-client.js';
import { startSessionEndpoint } from '../feed/ipc-server.js';

type ScreenPorts = { openStatus?(): void; openDecisions?(): void };

async function withEndpoint(screens: ScreenPorts, run: (client: ReturnType<typeof createSessionIpcClient>, owner: Owner) => Promise<void>): Promise<void> {
  const scratch = resolve('.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(`${scratch}/ni-`);
  const owner = { sessionId: 'owner', generation: 'current', cwd: root, sessionFile: null, name: null,
    terminal: { terminalId: 'terminal', address: 'terminal', coreId: 'core', socket: `${root}/core.sock`, sessionNamespace: 'fixture' } } as Owner;
  try {
    // The screen methods stay on the ports object itself, so a method that uses `this` keeps it.
    const ports = Object.assign(screens, {
      currentOwner: () => owner, liveCapabilities: () => null, ownsRun: () => false, ownsJob: () => false,
      subscribeRun: () => { throw new Error('Unexpected subscription'); }, steerRun: () => { throw new Error('Unexpected steer'); },
      openView: () => { throw new Error('Unexpected legacy view'); }, openRun: () => null, openJob: () => null,
    });
    const endpoint = await startSessionEndpoint(owner, ports, root);
    const client = createSessionIpcClient(endpoint.descriptor);
    try { await run(client, owner); } finally { client.dispose(); await endpoint.dispose(); }
  } finally { await rm(root, { force: true, recursive: true }); }
}

it('dispatches each notification screen only to the current session generation', async () => {
  const opened: string[] = [];
  await withEndpoint({ openStatus: () => { opened.push('status'); }, openDecisions: () => { opened.push('decisions'); } }, async (client, owner) => {
    expect(await client.request({ op: 'openStatus', generation: owner.generation })).toEqual({ ok: true, op: 'openStatus' });
    expect(await client.request({ op: 'openDecisions', generation: owner.generation })).toEqual({ ok: true, op: 'openDecisions' });
    expect(await client.request({ op: 'openStatus', generation: 'old' as Owner['generation'] })).toMatchObject({ ok: false, code: 'wrong-generation' });
  });
  expect(opened).toEqual(['status', 'decisions']);
});

it('calls the notification screen ports as methods of their object', async () => {
  const screens = {
    opened: [] as string[],
    openStatus() { this.opened.push('status'); },
    openDecisions() { this.opened.push('decisions'); },
  };
  await withEndpoint(screens, async (client, owner) => {
    expect(await client.request({ op: 'openStatus', generation: owner.generation })).toEqual({ ok: true, op: 'openStatus' });
    expect(await client.request({ op: 'openDecisions', generation: owner.generation })).toEqual({ ok: true, op: 'openDecisions' });
  });
  expect(screens.opened).toEqual(['status', 'decisions']);
});

it('replies unavailable, without an uncaught error, when the screens are not ready', async () => {
  // extension.ts throws this before the UI starts and in subagent children.
  const notReady = (name: string) => () => { throw new HerdrError('unavailable', `${name} screen unavailable`); };
  await withEndpoint({ openStatus: notReady('Status'), openDecisions: notReady('Decisions') }, async (client, owner) => {
    expect(await client.request({ op: 'openStatus', generation: owner.generation })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await client.request({ op: 'openDecisions', generation: owner.generation })).toMatchObject({ ok: false, code: 'unavailable' });
    // The endpoint still serves later requests.
    expect(await client.request({ op: 'ping', generation: owner.generation })).toMatchObject({ ok: false, code: 'status-instance-unavailable' });
  });
});

it('replies unavailable when the session has no notification screens', async () => {
  await withEndpoint({}, async (client, owner) => {
    expect(await client.request({ op: 'openStatus', generation: owner.generation })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await client.request({ op: 'openDecisions', generation: owner.generation })).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
