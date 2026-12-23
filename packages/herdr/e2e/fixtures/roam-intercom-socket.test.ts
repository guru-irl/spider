import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMessageReader, writeMessage } from '@spider/intercom/broker/framing';
import { socketPeer } from './roam-intercom-link.js';
import type { V0FixtureMachine } from './roam-relays.js';
import { scratchRoot } from '../harness/environment.js';

it('reports the live broker roster independently of link admission', async () => {
  await mkdir(scratchRoot(), { recursive: true });
  const root = await mkdtemp(join(scratchRoot(), 'roster-'));
  const agent = join(root, 'a'), socket = join(agent, 'intercom/broker.sock');
  await mkdir(join(agent, 'intercom'), { recursive: true });
  const expected = { id: 'pi-session', pid: 123, cwd: root, model: 'fixture', startedAt: 1, lastActivity: 1,
    address: { sessionId: 'pi-session', scopeId: null }, v0HomeEpoch: 3 };
  const server = createServer(client => client.on('data', createMessageReader(frame => {
    const request = frame as Record<string, unknown>;
    if (request.type === 'register') writeMessage(client, { type: 'registered', sessionId: request.sessionId });
    if (request.type === 'list') writeMessage(client, { type: 'sessions', requestId: request.requestId, sessions: [expected] });
  }, error => { throw error; })));
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    const peer = await socketPeer({ agent, root, machineId: 'fixture-machine' } as V0FixtureMachine);
    try { expect(await peer.roster()).toEqual([expected]); }
    finally { peer.close(); }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
