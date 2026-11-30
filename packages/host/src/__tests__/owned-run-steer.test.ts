import { afterEach, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { openDbAt } from '@spider/db-core';
import { registerChild, RunStore, teardownAll } from '@spider/subagents';
import { startSessionEndpoint } from '@spider/herdr/feed/ipc-server';
import type { IpcDescriptor, Owner, RunId } from '@spider/herdr/contracts';
import type { SteerAck } from '../../../subagents/src/rpc-child.js';
import { createAgentActions } from '../agents/actions.js';
import { bindHerdrRunSteer } from '../herdr/mount.js';

const roots: string[] = [];
afterEach(() => { teardownAll(); for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });

function rawSteer(descriptor: IpcDescriptor, runId: RunId, text: string): Promise<string> {
  const capability = readFileSync(descriptor.capabilityFile, 'utf8');
  return new Promise((resolve, reject) => {
    const socket = connect(descriptor.address);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { reply += chunk; });
    socket.once('error', reject);
    socket.once('end', () => resolve(reply));
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, capability, request: {
      op: 'steerRun', generation: descriptor.generation, runId, text,
    } }) + '\n'));
  });
}

test.each([
  { name: 'delivered', ack: { accepted: true, delivered: true, delivery: 'delivered' }, delivery: 'delivered' },
  { name: 'queued', ack: { accepted: true, childAccepted: true, delivered: false, queued: true, delivery: 'accepted but not confirmed' }, delivery: 'accepted but not confirmed' },
  { name: 'consumed', ack: { accepted: true, delivered: false, delivery: 'consumed by an extension, not delivered' }, delivery: 'consumed by an extension, not delivered' },
  { name: 'uncertain', ack: { accepted: false, delivered: false, delivery: 'no reply yet, delivery unknown' }, delivery: 'no reply yet, delivery unknown' },
  { name: 'finished', status: 'done', delivery: 'refused', error: 'is done. Messaging cannot resume it.' },
  { name: 'unowned', unowned: true, delivery: 'refused', error: 'not owned by this session', wire: { ok: false, code: 'refused', reason: 'wrong-owner', message: 'Run is not owned by this session.' } },
  { name: 'slash', text: '  /retry', delivery: 'refused', error: "Steer text starting with '/'", wire: { ok: false, code: 'refused', reason: 'slash-prefixed', message: 'Slash commands cannot steer a run.' } },
  { name: 'blank', text: '  ', delivery: 'refused', error: 'must not be blank', wire: { ok: false, code: 'refused', message: 'Steer text must not be blank.' } },
  { name: 'over 16 KiB', text: '漢'.repeat(5462), delivery: 'refused', error: '16 KiB', wire: { ok: false, code: 'too-large', message: 'too-large' } },
  { name: 'no pipe', noPipe: true, delivery: 'refused', error: 'has no live RPC pipe' },
  { name: 'stale activation', stale: true, delivery: 'refused', error: 'owning session is no longer active', wire: { ok: false, code: 'wrong-generation', message: 'wrong-generation' } },
] satisfies Array<{ name: string; ack?: SteerAck; delivery: string; status?: 'done'; unowned?: boolean; text?: string; error?: string; wire?: object; noPipe?: boolean; stale?: boolean }>)('ships the same owned steer outcome in both callers: $name', async flags => {
  const scenario = flags as { name: string; ack?: SteerAck; delivery: string; status?: 'done'; unowned?: boolean; text?: string; error?: string; wire?: object; noPipe?: boolean; stale?: boolean };
  const scratch = resolve('.spider/scratch'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'rs-')); roots.push(root);
  const owner = { sessionId: 'steer-owner', generation: 'gen-a', cwd: root, sessionFile: null, name: null,
    terminal: { coreId: 'core-a', terminalId: 't1', address: 't1', socket: join(root, 'core.sock'), sessionNamespace: 'fixture' } } as Owner;
  const db = openDbAt(join(root, 'runs.db'), 'worktree');
  const store = new RunStore(db);
  const sessionId = scenario.unowned ? 'other-session' : owner.sessionId;
  const run = store.create({ sessionId, agent: 'worker', name: 'fix catalog' }).id as RunId;
  store.start(run);
  store.setLaunch(run, { childMode: 'rpc', intercomSession: 'not-a-steer-route' });
  if (scenario.status) store.finish(run, { status: scenario.status });
  const sent: string[] = [];
  if (!scenario.noPipe) registerChild(sessionId, run, {
    kill() {}, detach() {}, wait: async () => ({ exitCode: 0 }),
    steer: async text => { sent.push(text); return scenario.ack ?? { accepted: false }; },
  });
  const isCurrent = () => !scenario.stale;
  const context = { db, sessionId: owner.sessionId, isCurrent };
  const actions = createAgentActions({}, { ui: { notify() {} }, steer: context });
  const text = scenario.text ?? 'Check keyboard navigation';
  try {
    const acknowledgement = await actions.message(run, text);
    expect(acknowledgement).toMatchObject({ delivery: scenario.delivery, accepted: !!scenario.ack?.accepted,
      delivered: scenario.ack?.delivered ?? false, queued: scenario.ack?.queued ?? false });
    const expectedWrites = scenario.ack ? [text] : [];
    expect(sent.splice(0)).toEqual(expectedWrites);
    if (scenario.error) expect(acknowledgement.error).toContain(scenario.error);
    const steerRun = bindHerdrRunSteer(owner.sessionId, isCurrent, () => context);
    const endpoint = await startSessionEndpoint(owner, {
      currentOwner: () => isCurrent() ? owner : null, liveCapabilities: () => null,
      ownsRun: id => store.get(id)?.session_id === owner.sessionId,
      subscribeRun: () => ({ dispose() {} }), steerRun, openView() {}, openRun: () => null,
      ownsJob: () => false, openJob: () => null,
    }, root);
    try {
      const wire = await rawSteer(endpoint.descriptor, run, text);
      if (scenario.wire) {
        expect(wire).toBe(JSON.stringify(scenario.wire) + '\n');
        // Preflight refusals have a legacy IPC envelope. The mount's action
        // still gives the same acknowledgement if the state changes mid-send.
        expect(await steerRun(run, text)).toEqual(acknowledgement);
      } else {
        const details = scenario.ack ? { ...scenario.ack, runId: run, runName: 'fix catalog', accepted: scenario.ack.accepted,
          delivered: scenario.ack.delivered === true, queued: scenario.ack.queued === true, delivery: scenario.delivery, recipientAcknowledged: false }
          : { error: scenario.status === 'done' ? `Subagent ${run} is done. Messaging cannot resume it. Start a fresh run with the corrected brief.`
            : `Subagent ${run} has no live RPC pipe in its owning session. It may have completed or been stopped; start a fresh run.`,
            accepted: false, delivered: false, queued: false, delivery: 'refused', recipientAcknowledged: false, runId: run, runName: 'fix catalog' };
        expect(wire).toBe(JSON.stringify({ ok: true, op: 'steerRun', acknowledgement: details }) + '\n');
        expect(JSON.parse(wire).acknowledgement).toEqual(acknowledgement);
      }
      expect(sent).toEqual(expectedWrites);
    } finally { await endpoint.dispose(); }
  } finally { db.close(); }
});
