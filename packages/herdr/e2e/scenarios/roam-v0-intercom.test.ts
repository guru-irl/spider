// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import { openDb } from '@spider/db-core';
import { listV0RelayLinks } from '@spider/intercom/broker/roam-relay-client';
import type { V0AgentRequest, V0RelayAgentRequest } from '@spider/intercom/roam-v0';
import { mark, parentTurns } from '../fixtures/child-scripts.js';
import {
  configureMachine, extraCore, launchFixturePi, observeV0Endpoints, observeV0Homes,
  previousIntercomBuild, stageMachine, stageV0Homes, startFixtureBroker, viaRoute, type RelayEndpoint, type V0FixtureMachine,
} from '../fixtures/roam-relays.js';
import { HarnessError } from '../harness/environment.js';
import type { HcResult } from '../harness/hc.js';
import type { IntercomBuild } from '../harness/pack.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import type { OwnedProcess } from '../harness/processes.js';
import { storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

const scope = 'private-fixture-scope';
const secret = 'fixture-body-not-for-diagnostics-r22';
const boxName = 'matching-helper';
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

interface Message { id: string; content: { text: string } }
type PersistedMessage = Message & { origin?: { machineId: string; machineAlias: string; remote?: true } };
interface Entry { type: string; customType?: string; details?: { message?: Message; from?: PersistedMessage['origin'] } }
interface Call { kind: string; requestId: string; messageId?: string; targetId?: string; reply: string; correlatedDelivery: boolean; fault: 'drop' | 'wrong-id' | null }
interface ToolResult { content: { text: string }[]; details: Record<string, unknown> }

async function messages(file: string): Promise<PersistedMessage[]> {
  return (await readFile(file, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as Entry)
    .flatMap(row => row.type === 'custom_message' && row.customType === 'intercom_message' && row.details?.message
      ? [{ ...row.details.message, origin: row.details.from }] : []);
}

function checkHc(result: HcResult): HcResult {
  expect(result.exitCode, result.stderr).toBe(0);
  return result;
}

function messageId(result: ToolResult): string {
  const id = result.details.messageId;
  if (typeof id !== 'string' || !id) throw new Error('intercom result has no message ID');
  return id;
}

async function tool(suite: Suite, pi: RpcDriver, marker: string, args: Record<string, string>): Promise<ToolResult> {
  await writeScript(suite.pi.scriptPath, { story: suite.story,
    scripts: { [marker]: parentTurns({ steps: [{ tool: { id: marker, name: 'intercom', arguments: args } }] }) } });
  expect((await pi.prompt(mark(marker))).type).toBe('agent_settled');
  const result = (await pi.toolResult(marker, deadline(30_000))).result as ToolResult;
  if (!result?.details || typeof result.content?.[0]?.text !== 'string') throw new Error(`missing ${marker} tool result`);
  await suite.evidence(`R22-${marker}.json`, result);
  return result;
}

/** Stop fixture Pi before its broker, but let the suite ledger retry any failed stop. */
async function stopFixture(sessions: RpcDriver[], brokers: OwnedProcess[]): Promise<void> {
  const errors: unknown[] = [];
  for (const session of sessions.reverse()) try { await session.close(); } catch (error) { errors.push(error); }
  for (const broker of brokers.reverse()) try { await broker.stop(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, 'could not close packed intercom fixtures');
}

async function direct(suite: Suite, logs: Set<string>, packed: IntercomBuild): Promise<void> {
  const cores = suite.cores!;
  const remoteCore = await extraCore(suite, 'b', 'direct-target');
  const [hub, first, second] = await Promise.all([
    stageMachine(suite, cores.local, randomUUID(), 'mac.invalid', 'm0', packed),
    stageMachine(suite, remoteCore, randomUUID(), 'first.invalid', 'm1', packed),
    stageMachine(suite, cores.dest, randomUUID(), cores.machine, 'm2', packed),
  ]);
  const machines = [hub, first, second];
  expect(new Set(machines.map(machine => machine.core.coreId)).size).toBe(3);
  expect(new Set(machines.map(machine => machine.core.socket)).size).toBe(3);
  for (const machine of machines) await configureMachine(suite, machine, machine === hub ? 'hub' : 'box', hub.machineId);

  const sessionMachines = [hub, first, second, first];
  const { ids, homes, files, cwds, placements, stores } = await stageV0Homes(suite, 'direct', hub, machines, sessionMachines);
  const [senderId, firstId, secondId, scopedId] = ids;
  const route = await viaRoute(suite, remoteCore, 2);
  const addRoute = async () => checkHc(await suite.hc(['machine', 'add', '--via', route, '--name', first.alias, '--session', remoteCore.namespace, '--json']));
  const removeRoute = async () => {
    const status = checkHc(await suite.hc(['server', 'status', '--json']));
    expect(status.json).toMatchObject({ pid: cores.local.pid, core: { id: cores.local.coreId } });
    return checkHc(await suite.hc(['machine', 'rm', first.alias, '--json']));
  };
  suite.ledger.update(ledger => { ledger.machines.push({ side: 'local', name: first.alias }); });
  await addRoute();
  const listing = async () => {
    const result = checkHc(await suite.hc(['machine', 'ls', '--json']));
    if (!Array.isArray((result.json as { machines?: unknown })?.machines)) throw new Error('fixture route list is malformed');
    return (result.json as { machines: { name: string; id: string; state: string }[] }).machines;
  };
  const routes = await listing();
  for (const machine of [first, second]) {
    expect(routes).toContainEqual(expect.objectContaining({ name: machine.alias, id: machine.core.coreId }));
    const identity = checkHc(await suite.hc(['exec', '--on', machine.alias, '--timeout', '15', '--', 'cat', '--', join(machine.root, 'roam', 'machine.json')]));
    expect(identity.json).toEqual({ machineId: machine.machineId });
  }

  const fault = suite.ownPath(join(suite.root, 'ack'));
  await mkdir(fault, { mode: 0o700 });
  const faultLog = join(fault, 'agent-calls.jsonl'), control = join(fault, 'peer.json');
  const node = suite.ownPath(join(suite.root, 'bin', 'ack-node'));
  const program = fileURLToPath(new URL('../fixtures/roam-v0-ack.mjs', import.meta.url));
  await writeFile(control, JSON.stringify({ cli: first.cli, root: first.root, machineId: first.machineId, targetId: firstId, agent: first.agent, directory: fault }), { mode: 0o600 });
  await writeFile(node, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(program)} ${quote(control)} "$@"\n`, { mode: 0o700 });
  logs.add(faultLog);
  const peer = (machine: typeof first) => ({ machineId: machine.machineId, alias: machine.alias, cli: machine.cli,
    globalRoot: machine.root, agentDir: machine.agent, core: cores.wrapper, pi: suite.pi.launcher, node: machine === first ? node : process.execPath });
  const configs = machines.map(machine => ({ version: 2, relays: [], linkTo: [],
    sendTo: machine === hub ? [peer(first), peer(second)] : [],
    acceptFrom: machine === hub ? [] : [{ machineId: hub.machineId, alias: hub.alias }],
  }));
  for (const [index, machine] of machines.entries()) {
    await writeFile(join(machine.root, 'roam', 'intercom-v0.json'), JSON.stringify(configs[index]), { mode: 0o600 });
  }
  await suite.evidence('R22-routes.json', { routes, configs });
  await suite.evidence('R22-homes.json', { homes, placements, observations: await observeV0Homes(hub, machines, ids, homes) });

  const sessions: RpcDriver[] = [], brokers: OwnedProcess[] = [];
  const send = (pi: RpcDriver, marker: string, to: string, message: string) => tool(suite, pi, marker, { action: 'send', to, message });
  const refusedBodies: string[] = [];
  const deliveries: { id: string; recipient: number; body: string }[] = [];
  try {
    const names = ['coordinator', boxName, boxName, 'scoped-helper'];
    const endpoints: RelayEndpoint[] = [];
    for (const [index, machine] of sessionMachines.entries()) {
      // An empty broker exits on its idle timer. Start it just before the
      // first Pi on that machine rather than before the other Pi startups.
      if (sessionMachines.indexOf(machine) === index) {
        const broker = `R22-direct-broker-${index}`;
        logs.add(join(suite.root, `${broker}.log`));
        await startFixtureBroker(suite, machine.env, machine.agent, broker, brokers, packed.intercomBroker);
      }
      const label = `R22-direct-pi-${index}`;
      logs.add(join(suite.root, 'logs', `${label}.err`));
      const env = index === 3 ? { ...machine.env, PI_INTERCOM_SCOPE_ID: scope } : machine.env;
      const pi = await launchFixturePi(suite, env, cwds[index], files[index], names[index], ids[index], label, sessions, stores[index]);
      endpoints.push({ id: ids[index], machineId: machine.machineId, alias: machine.alias, pi, root: machine.root, agent: machine.agent, file: files[index] });
    }
    const live = await observeV0Endpoints(endpoints, homes, [null, null, null, scope]);
    await suite.evidence('R22-live-endpoints.json', live);
    expect(await listV0RelayLinks(hub.agent)).toEqual([]);
    const sender = endpoints[0].pi;
    const refuse = async (pi: RpcDriver, marker: string, to: string, code: string) => {
      const body = `${marker} must not arrive`;
      refusedBodies.push(body);
      expect((await send(pi, marker, to, body)).details).toMatchObject({ error: true, code });
    };
    const accept = async (marker: string, to: string, recipient: number) => {
      const body = `${marker} direct delivery`;
      const result = await send(sender, marker, to, body);
      expect(result.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', path: 'direct', targetMachine: endpoints[recipient].alias });
      deliveries.push({ id: messageId(result), recipient, body });
    };

    // Negative control: same Pi endpoints and config, but the verified sender
    // route is absent. A relay or local fallback must not pass as direct.
    await removeRoute();
    try {
      const without = await listing();
      expect(without.some(row => row.id === remoteCore.coreId || row.name === first.alias)).toBe(false);
      await suite.evidence('R22-missing-route.json', without);
      await refuse(sender, 'no-direct-route', firstId, 'no-relay');
      expect(existsSync(faultLog)).toBe(false);
    } finally { await addRoute(); }

    await refuse(sender, 'ambiguous', boxName, 'ambiguous');
    await refuse(sender, 'cross-scope', scopedId, 'offline');
    await refuse(endpoints[1].pi, 'box-to-mac', senderId, 'reply-only');
    await accept('qualified-name', `${first.alias}/${boxName}`, 1);
    await accept('exact-id', secondId, 2);

    // Only the recipient's replica is stale. The sender still routes to the
    // registered endpoint and must not put this refusal into any local mailbox.
    const db = openDb(join(first.root, 'spider.db'), { fileMustExist: true });
    const epoch = homes[1].epoch;
    const setEpoch = db.prepare('UPDATE session_homes SET epoch=? WHERE session_id=? AND epoch=?');
    try {
      expect(setEpoch.run(epoch + 1, firstId, epoch).changes).toBe(1);
      try { await refuse(sender, 'stale-home', firstId, 'changed'); }
      finally { expect(setEpoch.run(epoch, firstId, epoch + 1).changes).toBe(1); }
    } finally { db.close(); }

    const target = live[1].found, source = live[0].found, scoped = live[3].found;
    if (target.kind !== 'matches' || source.kind !== 'matches' || scoped.kind !== 'matches') throw new Error('Missing legacy pins');
    const from = { ...source.targets[0], machineId: hub.machineId };
    const lookup: V0AgentRequest = { version: 1, kind: 'lookup', requestId: randomUUID(), toMachineId: first.machineId,
      from, selector: { by: 'name', value: boxName } };
    function execHelper(machine: V0FixtureMachine, wire: unknown) {
      const args = ['exec', ...(machine === hub ? [] : ['--on', machine.alias]), '--timeout', '15', '--stdin', '--',
        '/usr/bin/env', `PI_CODING_AGENT_DIR=${machine.agent}`, process.execPath, machine.cli, '--global-root', machine.root,
        'roam', 'agent', '--v0', 'intercom'];
      return cores.hc(args, 'local', { input: JSON.stringify(wire) });
    }
    async function helper(machine: V0FixtureMachine, wire: V0AgentRequest | V0RelayAgentRequest, expected: object) {
      const result = await execHelper(machine, wire);
      const request = wire.version === 2 ? wire.request : wire;
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.json).toMatchObject({ version: 1, requestId: request.requestId, machineId: machine.machineId, ...expected });
    }
    await helper(first, lookup, { kind: 'matches', targets: target.targets });
    const body = 'legacy helper receipt';
    const delivery = { version: 1, kind: 'deliver', requestId: randomUUID(), toMachineId: first.machineId, from,
      target: target.targets[0], message: { id: randomUUID(), timestamp: Date.now(), text: body } } as const;
    await helper(first, delivery, { kind: 'socket_delivered', id: delivery.message.id });
    deliveries.push({ id: delivery.message.id, recipient: 1, body });
    const invalidBody = 'malformed helper request must not arrive';
    const invalid = await execHelper(first, { ...delivery, version: 0, requestId: randomUUID(),
      message: { id: randomUUID(), timestamp: Date.now(), text: invalidBody } });
    expect(invalid.exitCode, invalid.stderr).toBe(2);
    expect(invalid.stdout).toBe('');
    expect(invalid.stderr).toContain('Invalid or unavailable private intercom request.');
    refusedBodies.push(invalidBody);

    for (const [label, patch, code] of [
      ['wrong-destination', { toMachineId: second.machineId }, 'unauthorized'],
      ['wrong-origin', { from: { ...from, machineId: second.machineId } }, 'unauthorized'],
      ['wrong-scope', { target: scoped.targets[0] }, 'unauthorized'],
      ['stale-source-home', { from: { ...from, homeEpoch: from.homeEpoch + 1 } }, 'changed'],
      ['stale-target-pin', { target: { ...delivery.target, endpointEpoch: randomUUID() } }, 'changed'],
    ] as const) {
      const text = `${label} must not arrive`;
      refusedBodies.push(text);
      await helper(first, { ...delivery, ...patch, requestId: randomUUID(), message: { id: randomUUID(), timestamp: Date.now(), text } },
        { kind: 'refused', code });
    }
    const boxLookup: V0AgentRequest = { ...lookup, requestId: randomUUID(), toMachineId: hub.machineId,
      from: { ...delivery.target, machineId: first.machineId }, selector: { by: 'id', value: senderId } };
    await helper(hub, boxLookup, { kind: 'refused', code: 'unauthorized' });
    async function withRelayFormat(machine: V0FixtureMachine, index: number, run: () => Promise<void>) {
      const routeFile = join(machine.root, 'roam', 'intercom-v0.json');
      async function replace(relays: readonly string[]) {
        await writeFile(`${routeFile}.next`, JSON.stringify({ ...configs[index], relays }), { mode: 0o600 });
        await rename(`${routeFile}.next`, routeFile);
      }
      await replace([hub.machineId]);
      try { await run(); }
      finally { await replace(configs[index].relays); }
    }
    await withRelayFormat(hub, 0, () => helper(hub, { version: 2, relayId: hub.machineId, request: boxLookup },
      { kind: 'refused', code: 'reply-only' }));
    await withRelayFormat(first, 1, () => helper(first, { version: 2, relayId: hub.machineId,
      request: { ...delivery, requestId: randomUUID(), message: { ...delivery.message, id: randomUUID(), text: 'unmatched reply' } },
      thread: { kind: 'reply', replyTo: randomUUID() } }, { kind: 'refused', code: 'asker-no-longer-waiting' }));

    const faults: { fault: Call['fault']; id: string }[] = [];
    for (const faultType of ['drop', 'wrong-id'] as const) {
      await writeFile(join(fault, 'armed'), faultType, { flag: 'wx', mode: 0o600 });
      const unknown = await send(sender, `ack-${faultType}`, firstId, secret);
      expect(unknown.details).toMatchObject({ error: true, delivered: false, delivery: 'unknown', outcomeKnown: false, retryable: false, path: 'direct' });
      const id = messageId(unknown);
      deliveries.push({ id, recipient: 1, body: secret });
      faults.push({ fault: faultType, id });
    }
    await accept('recovery', firstId, 1);

    const oldTarget = live[2].found;
    if (oldTarget.kind !== 'matches') throw new Error('Second target is missing its legacy pin');
    await endpoints[2].pi.close();
    const reopened = await launchFixturePi(suite, second.env, cwds[2], files[2], names[2], secondId, 'R22-re-registered', sessions);
    const [{ found: newTarget }] = await observeV0Endpoints([{ ...endpoints[2], pi: reopened }], [homes[2]]);
    if (newTarget.kind !== 'matches') throw new Error('Second target did not re-register');
    expect(newTarget.targets[0].endpointEpoch).not.toBe(oldTarget.targets[0].endpointEpoch);
    const stale = 'previous registration must not receive delivery';
    await helper(second, { ...delivery, requestId: randomUUID(), toMachineId: second.machineId, target: oldTarget.targets[0],
      message: { id: randomUUID(), timestamp: Date.now(), text: stale } }, { kind: 'refused', code: 'changed' });
    refusedBodies.push(stale);
    await accept('new-registration', secondId, 2);

    const attempts: Call[] = (await readFile(faultLog, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line) as Call);
    for (const { fault, id } of faults) {
      expect(attempts.filter(call => call.messageId === id)).toEqual([expect.objectContaining({
        kind: 'deliver', targetId: firstId, messageId: id, reply: 'socket_delivered', correlatedDelivery: true, fault,
      })]);
    }
    expect(await listV0RelayLinks(hub.agent)).toEqual([]);
    await waitFor('all delivered IDs appear on disk', () => Promise.all(files.map(messages)),
      rows => deliveries.every(({ id, recipient }) => rows[recipient].some(message => message.id === id)), deadline(30_000));
  } finally {
    await stopFixture(sessions, brokers);
    await removeRoute();
  }
  for (const machine of machines) expect(existsSync(join(machine.agent, 'intercom', 'broker.sock'))).toBe(false);
  const persisted = await Promise.all(files.map(messages));
  expect(new Set(deliveries.map(delivery => delivery.id)).size).toBe(deliveries.length);
  for (const [index, rows] of persisted.entries()) {
    expect(rows.map(row => ({ id: row.id, body: row.content.text })).sort((a, b) => a.id.localeCompare(b.id)))
      .toEqual(deliveries.filter(item => item.recipient === index).map(({ id, body }) => ({ id, body })).sort((a, b) => a.id.localeCompare(b.id)));
    expect(rows.filter(row => refusedBodies.includes(row.content.text))).toEqual([]);
    for (const row of rows) expect(row.origin).toMatchObject({ remote: true, machineId: hub.machineId, machineAlias: hub.alias });
  }
  for (const machine of machines) expect(existsSync(join(machine.root, 'roam', 'intercom', 'queue.db'))).toBe(false);
  await suite.evidence('R22-direct-receipts.json', { deliveries, persisted, refusedBodies });
}

async function ordinaryLocal(suite: Suite, logs: Set<string>, packed: IntercomBuild): Promise<void> {
  const base = suite.ownPath(mkdtempSync(join(suite.root, 'o')));
  onTestFinished(async () => {
    const proof = await readFile(suite.cleanupProofPath, 'utf8').catch(() => undefined);
    if (proof && JSON.parse(proof).clean === true) await rm(base, { recursive: true, force: true });
  });
  const core = suite.cores!.local;
  const { root, agent, env } = await stageMachine(suite, { ...core, env: { ...core.env, HOME: join(base, 'h') } },
    randomUUID(), 'local.invalid', relative(suite.root, base), packed);
  const sessions: RpcDriver[] = [], brokers: OwnedProcess[] = [];
  const body = 'ordinary offline replay';
  expect(existsSync(join(root, 'roam', 'intercom-v0.json'))).toBe(false);
  async function launch(label: string, cwd: string, args: string[]) {
    logs.add(join(suite.root, 'logs', `${label}.err`));
    const pi = await suite.launchPi({ mode: 'rpc', cwd, args, extraEnv: env, label });
    if (pi.mode !== 'rpc') throw new Error('RPC driver required');
    sessions.push(pi);
    const start = await pi.waitEvent('session_start', () => true, deadline(30_000));
    if (typeof start.sessionId !== 'string' || typeof start.sessionFile !== 'string') throw new Error('local Pi has no session identity');
    return { pi, id: start.sessionId, file: suite.ownPath(start.sessionFile) };
  }
  try {
    logs.add(join(suite.root, 'R22-local-broker.log'));
    await startFixtureBroker(suite, env, agent, 'R22-local-broker', brokers, packed.intercomBroker);
    const cwd = await suite.project('ordinary-local');
    const sender = await launch('R22-local-sender', cwd, ['--name', 'local-sender']);
    const target = await launch('R22-local-target', cwd, ['--name', 'local-recipient']);
    const status = (pi: RpcDriver, marker: string) => tool(suite, pi, marker, { action: 'status' });
    expect((await status(target.pi, 'local-target-status')).details).toMatchObject({ connected: true, sessionId: target.id });
    expect((await status(sender.pi, 'local-sender-status')).details).toMatchObject({ connected: true, sessionId: sender.id });
    const roster = await tool(suite, sender.pi, 'local-list', { action: 'list' });
    expect(roster.content[0].text).toContain('local-sender');
    expect(roster.content[0].text).toContain('local-recipient');
    await target.pi.close();
    let listAttempt = 0;
    await waitFor('ordinary recipient is offline', () => tool(suite, sender.pi, `local-offline-${++listAttempt}`, { action: 'list' }),
      result => !result.details.error && result.content[0].text.includes('No other sessions connected.'), deadline(30_000));
    const queued = await tool(suite, sender.pi, 'local-queued', { action: 'send', to: target.id, message: body });
    expect(queued.details).toMatchObject({ delivered: true, delivery: 'queued' });
    const id = messageId(queued);
    expect(await messages(target.file)).toEqual([]);
    const reopen = async (label: string) => {
      const receiver = await launch(label, cwd, ['--session', target.file, '--name', 'local-recipient']);
      expect(receiver.id).toBe(target.id);
      expect(receiver.file).toBe(target.file);
      expect((await status(receiver.pi, `${label}-status`)).details).toMatchObject({ connected: true, sessionId: target.id });
      return receiver.pi;
    };
    const reopened = await reopen('local-reopen');
    await waitFor('ordinary queued message is written on reopen', () => messages(target.file), rows => rows.some(row => row.id === id), deadline(30_000));
    await reopened.close();
    const again = await reopen('local-reopen-again');
    await again.close();
    const persisted = await messages(target.file);
    expect(persisted.map(row => ({ id: row.id, body: row.content.text }))).toEqual([{ id, body }]);
    await suite.evidence('R22-local-receipt.json', { id, persisted });
  } finally { await stopFixture(sessions, brokers); }
  expect(existsSync(join(agent, 'intercom', 'broker.sock'))).toBe(false);
}

async function packedIntercom(suite: Suite): Promise<void> {
  if (process.platform !== 'linux' || !suite.cores) throw new HarnessError('missing-prerequisite', 'R22 needs owned Linux cores');
  const unrelated = suite.ownPath(join(suite.root, 'unrelated'));
  await mkdir(unrelated, { mode: 0o700 });
  const sentinel = join(unrelated, 'keep.txt');
  await writeFile(sentinel, 'unrelated fixture bytes\n', { mode: 0o600 });
  const snapshot = async () => ({ files: await readdir(unrelated), bytes: await readFile(sentinel, 'utf8'), mode: (await lstat(sentinel)).mode });
  const before = await snapshot();
  const terminal = checkHc(await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', unrelated, '--', '/bin/sleep', '600']));
  const address = (terminal.json as { address?: string } | null)?.address;
  if (!address) throw new Error('unrelated fixture terminal did not start');
  suite.ledger.update(ledger => { ledger.terminals.push({ side: 'local', address }); });
  const terminalState = async () => checkHc(await suite.hc(['get', address, '--json'])).json;
  expect(await terminalState()).toMatchObject({ address, state: 'live' });
  const logs = new Set<string>([suite.cores.recordLog, suite.cores.viaLog]);
  const packed = await previousIntercomBuild(suite);
  console.log(`Legacy intercom story load: ${(await readFile('/proc/loadavg', 'utf8')).trim()}`);
  try {
    await direct(suite, logs, packed);
    await ordinaryLocal(suite, logs, packed);
  } finally {
    for (const [index, log] of [...logs].entries()) {
      if (!existsSync(log)) continue;
      const name = `R22-log-${index}-${log.split('/').at(-1)}`;
      await suite.keepEvidence(log, name);
      const containsBody = (await readFile(log, 'utf8')).includes(secret);
      expect(containsBody, `${name} must not log the message body`).toBe(false);
    }
    const after = await snapshot(), state = await terminalState();
    await suite.evidence('R22-isolation.json', { before, after, terminal: state });
    expect(after).toEqual(before);
    expect(state).toMatchObject({ address, state: 'live' });
  }
  console.log('R22: direct delivery and lost acknowledgement recorded once; ordinary offline replay recorded once; fixture isolation verified');
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R22'), title: 'packed direct intercom and ordinary local replay', tiers: ['headless'], run: packedIntercom },
];
