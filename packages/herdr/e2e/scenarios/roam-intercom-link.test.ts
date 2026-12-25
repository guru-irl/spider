// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import { openDb } from '@spider/db-core';
import { readManagedLinkObservation } from '@spider/intercom/broker/relay-observations';
import { requestLinkBroker } from '@spider/intercom/broker/roam-link-client';
import { RELAY_POLL_CALL_MS } from '@spider/intercom/relay-protocol';
import { currentBoxLinkGeneration, currentHubLinkGeneration, submitBoxLinkOperation } from '@spider/roam/relocate/intercom-relay-route';
import { relocate } from '@spider/roam/relocate/relocate';
import { createV0Runtime } from '@spider/roam/relocate/runtime';
import { requestV0Services } from '@spider/roam/relocate/service';
import type { RelocatePorts, SessionId } from '@spider/roam/relocate/types';
import { deliveryEvents, linkFixture, linkSend, pin, receiptsById, runLinkTool, socketPeer, transcript, waitForMessage, waitForReceipt,
  type DeliveryEvent, type LinkEndpoint, type LinkFixture } from '../fixtures/roam-intercom-link.js';
import { storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

const qualified = ({ alias, name }: LinkEndpoint) => `${alias}/${name}`;
async function viewerLabel(source: LinkEndpoint, viewer: LinkEndpoint): Promise<string> {
  const routes = JSON.parse(await readFile(join(viewer.root, 'roam', 'intercom-v0.json'), 'utf8')) as {
    sendTo: { machineId: string; alias: string }[]; acceptFrom: { machineId: string; alias: string }[];
  };
  const peer = [...routes.sendTo, ...routes.acceptFrom].find(row => row.machineId === source.machineId);
  if (!peer) throw new Error(`Missing viewer route for ${source.machineId}`);
  expect(peer.alias.toLowerCase()).not.toBe('hub');
  return peer.alias;
}
const remoteEntries = async (target: LinkEndpoint, text: string) => (await transcript(target.file))
  .filter(entry => entry.customType === 'intercom_message' && entry.details?.message?.content.text === text);

async function send(suite: Suite, source: LinkEndpoint, target: LinkEndpoint, marker: string,
  to = source.machineId === target.machineId ? target.name : qualified(target)) {
  const body = `${marker} fixture message`, remote = source.machineId !== target.machineId;
  const result = await runLinkTool(suite, source.pi, marker, { action: 'send', to, message: body });
  await suite.evidence(`${marker}.json`, result);
  expect(result.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', messageId: expect.any(String) });
  const id = String(result.details.messageId);
  const receipts = await waitForReceipt(target, id);
  expect(receipts).toHaveLength(1);
  expect(receipts[0].details?.message).toMatchObject({ id, content: { text: body } });
  if (remote) {
    expect(result.details.path).toBe('negotiated link');
    const label = await viewerLabel(source, target);
    expect(receipts[0].details?.from).toMatchObject({ remote: true, machineAlias: label, machineId: source.machineId });
    expect(receipts[0].details?.from).not.toMatchObject({ machineAlias: 'hub' });
    expect(receipts[0].content).toContain(`machine=${JSON.stringify(label)}`);
    expect(receipts[0].content).toContain('not from the user');
  }
  return id;
}

async function askAndReply(suite: Suite, asker: LinkEndpoint, recipient: LinkEndpoint, marker: string, to = qualified(recipient)) {
  const question = `${marker} question`, answer = `${marker} answer`;
  const ask = runLinkTool(suite, asker.pi, `${marker}-ask`, { action: 'ask', to, message: question });
  const waiting = new AbortController();
  let received: Awaited<ReturnType<typeof waitForMessage>>;
  try {
    received = await Promise.race([waitForMessage(recipient, message => message.content.text === question, waiting.signal),
      ask.then(result => { throw new Error(`Ask returned before the recipient received it: ${JSON.stringify(result.details)}`); })]);
  } finally { waiting.abort(); }
  expect(received).toHaveLength(1);
  const askerLabel = await viewerLabel(asker, recipient);
  expect(received[0].details?.from).toMatchObject({ remote: true, machineAlias: askerLabel, machineId: asker.machineId });
  expect(received[0].details?.from).not.toMatchObject({ machineAlias: 'hub' });
  const askId = received[0].details!.message!.id;
  expect(received[0].details!.message!.linkAsk).toBe(true);
  const reply = await runLinkTool(suite, recipient.pi, `${marker}-reply`, { action: 'reply', replyTo: askId, message: answer });
  expect(reply.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', replyTo: askId, messageId: expect.any(String) });
  const result = await ask;
  expect(result.details).toMatchObject({ delivery: 'replied', messageId: askId, replyId: reply.details.messageId });
  expect(result.content[0].text).toContain(`${await viewerLabel(recipient, asker)}/${recipient.id}`);
  expect(result.content[0].text).toContain(`\n| ${answer}`);
  expect(await receiptsById(asker, String(reply.details.messageId))).toEqual([]);
  expect(await receiptsById(recipient, askId)).toHaveLength(1);
  await suite.evidence(`${marker}-thread.json`, { receipt: received[0], reply, result });
}

async function exchange(suite: Suite, homed = false): Promise<void> {
  const fixture = await linkFixture(suite, homed ? {} : { defaultHubNames: true });
  const { hub, box } = homed ? await fixture.homed() : {
    hub: await fixture.resident('hub', 'hub-session'), box: await fixture.resident('box', 'box-session'),
  };
  await fixture.startHub();
  const configuredBoxRoutesToHub = await fixture.configuredBoxRoutesToHub();
  expect(configuredBoxRoutesToHub).toEqual([]);
  const hubPin = await pin(hub), boxPin = await pin(box);
  expect(hubPin.pin).toMatchObject({ kind: homed ? 'homed' : 'resident' });
  expect(boxPin.pin).toMatchObject({ kind: homed ? 'homed' : 'resident' });
  const generation = await fixture.negotiate(boxPin, hubPin);
  const doctor = await suite.invoke(process.execPath, [fixture.hub.cli, 'roam', 'doctor'], fixture.hub.env);
  expect(doctor.stdout.split('\n'), doctor.stderr).toContain(`intercom-link: ${box.alias} up`);
  await suite.evidence('hub-link-doctor.json', doctor);
  const boxId = await send(suite, box, hub, 'box-to-hub');
  const hubId = await send(suite, hub, box, 'hub-to-box');
  await askAndReply(suite, hub, box, 'hub-to-box');
  await askAndReply(suite, box, hub, 'box-to-hub');
  const readiness = await requestLinkBroker(hub.agent, { kind: 'ready' });
  if (readiness.kind !== 'ready') throw new Error('Hub broker did not advertise readiness');
  const raw = linkSend(generation, boxPin, hubPin, 'raw hub ingress');
  const rejected = await fixture.boxHelper('hub', ['intercom-link', 'receive', hub.machineId, readiness.brokerInstanceId],
    { ...raw, originLabel: box.alias });
  expect(rejected.exitCode, rejected.stderr).toBe(0);
  expect(rejected.json).toMatchObject({ for: 'deliver', outcome: { kind: 'refused', code: 'unauthorized', id: raw.message.id } });
  expect(await receiptsById(hub, raw.message.id)).toEqual([]);
  const receipts = { hub: await receiptsById(hub, boxId), box: await receiptsById(box, hubId) };
  expect(receipts.hub).toHaveLength(1);
  expect(receipts.box).toHaveLength(1);
  await suite.evidence('link-deliveries.json', { configuredBoxRoutesToHub, hubPin, boxPin, generation, receipts, rawRefusal: rejected.json });
  if (!homed) await checkDefaultNames(suite, fixture, hub);
}

async function checkDefaultNames(suite: Suite, fixture: LinkFixture, hub: LinkEndpoint): Promise<void> {
  const box = await fixture.homedBox();
  const hubPin = await pin(hub), boxPin = await pin(box);
  expect(hubPin.pin).toEqual({ kind: 'resident' });
  expect(boxPin.pin).toMatchObject({ kind: 'homed' });

  const inboundId = await send(suite, hub, box, 'default-hub-label');
  const refused = await runLinkTool(suite, box.pi, 'reply-to-send', { action: 'reply', replyTo: inboundId, message: 'not an ask reply' });
  expect(refused.details).toMatchObject({ error: true, code: 'unsupported' });
  expect(refused.content[0].text).toMatch(/sent without an ask.*send without replyTo/i);

  const byName = await send(suite, box, hub, 'send-by-default-name', `hub/${hub.name}`);
  const [receipt] = await receiptsById(box, inboundId);
  const address = receipt.content?.split('\n').find(line => line.startsWith('Sender address: '))?.slice('Sender address: '.length);
  expect(address).toBe(`${hub.machineId}/${hub.id}`);
  if (!address) throw new Error('The inbound prompt did not provide a sender address');
  const byAddress = await send(suite, box, hub, 'send-by-copied-address', address);

  await askAndReply(suite, hub, box, 'ask-homed-box-by-id', `${box.machineId}/${box.id}`);
  expect(await remoteEntries(hub, 'not an ask reply')).toEqual([]);
  const nameReceipts = await receiptsById(hub, byName);
  const addressReceipts = await receiptsById(hub, byAddress);
  expect(byAddress).not.toBe(byName);
  expect(nameReceipts).toHaveLength(1);
  expect(addressReceipts).toHaveLength(1);
  const [nameFrom, addressFrom] = [nameReceipts[0].details?.from, addressReceipts[0].details?.from];
  expect(nameFrom?.remote ? nameFrom.machineId : null).toBe(box.machineId);
  expect(addressFrom?.remote ? addressFrom.machineId : null).toBe(box.machineId);
  expect(await receiptsById(box, inboundId)).toHaveLength(1);
  const noReturnRoute = await fixture.configuredBoxRoutesToHub();
  expect(noReturnRoute).toEqual([]);
  await suite.evidence('default-hub-names.json', { hubPin, boxPin, noReturnRoute, inboundId, refused, byName, byAddress });
}

async function replyOnly(suite: Suite): Promise<void> {
  const fixture = await linkFixture(suite, { remoteInbound: 'replies' });
  const hub = await fixture.resident('hub', 'reply-only-hub'), box = await fixture.resident('box', 'reply-only-box');
  const local = await fixture.resident('hub', 'local-connection');
  await fixture.startHub();
  await fixture.negotiate(await pin(box), await pin(hub));
  const refused = [];
  for (const action of ['send', 'ask']) {
    const message = `unsolicited ${action} under reply-only`;
    const result = await runLinkTool(suite, box.pi, `refused-${action}`, { action, to: qualified(hub), message });
    expect(result.details).toMatchObject({ error: true, code: 'reply-only' });
    expect(await remoteEntries(hub, message)).toEqual([]);
    refused.push(message);
  }
  await askAndReply(suite, hub, box, 'allowed-reply');
  await send(suite, hub, local, 'local-delivery');
  const line = await readFile(join(hub.agent, 'intercom', 'remote-inbound-refused.jsonl'), 'utf8');
  const fields = line.trimEnd().split('\n').map(row => JSON.parse(row));
  expect(fields).toEqual(refused.map(message => ({ time: expect.any(Number), senderId: box.id, recipientId: hub.id,
    originMachineId: box.machineId, bytes: Buffer.byteLength(message), outcome: 'reply-only' })));
  await suite.evidence('reply-only-attempts.json', fields);
}

async function mixed(suite: Suite, old: 'hub' | 'box'): Promise<void> {
  const fixture = await linkFixture(suite, { [old]: 'previous', traceLegacy: old === 'hub' });
  expect(fixture.builds.hub.digests['dist/roam/cli-main.mjs']).not.toBe(fixture.builds.box.digests['dist/roam/cli-main.mjs']);
  const { hub, box } = await fixture.homed();
  const hubLocal = await fixture.resident('hub', 'hub-local'), boxLocal = await fixture.resident('box', 'box-local');
  await fixture.startHub();
  expect(await fixture.configuredBoxRoutesToHub()).toEqual([]);
  const current = old === 'box' ? hub : box, previous = old === 'box' ? box : hub;
  const oldReady = await requestLinkBroker(previous.agent, { kind: 'ready' });
  expect(oldReady).toEqual({ kind: 'refused', code: 'unsupported' });
  expect((await requestLinkBroker(current.agent, { kind: 'ready' })).kind).toBe('ready');
  if (old === 'box') await waitFor('the running hub reports the old box',
    () => readManagedLinkObservation(hub.root, fixture.peer, Date.now()), row => row?.failure === 'upgrade-required', deadline(30_000));
  expect(await currentBoxLinkGeneration(box.agent, hub.machineId)).toBeNull();
  const refused = async (source: LinkEndpoint, target: LinkEndpoint, marker: string, code?: string) => {
    const result = await runLinkTool(suite, source.pi, marker, { action: 'send', to: qualified(target), message: marker });
    expect(result.details).toMatchObject({ error: true, ...(code && { code }) });
    expect(await remoteEntries(target, marker)).toEqual([]);
    return result.details;
  };
  const calls = await suite.cores!.records();
  const newRefusal = await refused(current, previous, 'no-current-to-old-delivery', old === 'box' ? 'upgrade-required' : 'unreachable');
  const legacyArgv = (await suite.cores!.records()).slice(calls.length).filter(({ argv }) => argv.some((arg, i) =>
    arg === '--v0' && ['intercom', 'link'].includes(argv[i + 1])));
  if (old === 'box') expect(legacyArgv).toEqual([]);
  const priorDirectCalls = old === 'hub' ? (await fixture.legacyBoxCalls()).length : 0;
  const oldRefusal = await refused(previous, current, 'no-old-to-current-delivery');
  const oldDirectCalls = old === 'hub' ? (await fixture.legacyBoxCalls()).slice(priorDirectCalls) : [];
  if (old === 'hub') expect(oldDirectCalls.some(argv => argv.slice(-4).join(' ') === 'roam agent --v0 intercom')).toBe(true);
  await send(suite, hub, hubLocal, 'mixed-hub-local');
  await send(suite, box, boxLocal, 'mixed-box-local');
  await suite.evidence('mixed-release-refusals.json', { old, newRefusal, oldRefusal,
    ...(old === 'box' ? { legacyArgv } : { oldDirectCalls }) });
  if (old === 'box') {
    const runtime = hubRuntime(fixture), ports = firstHomePorts(runtime.adapters.ports, boxLocal);
    const move = await relocate({ sessionId: boxLocal.id as SessionId, destinationMachine: boxLocal.machineId }, ports);
    expect(move).toMatchObject({ ok: false, refusal: { code: 'source-unreachable' } });
    expect(exactHome(hub.root, boxLocal.id)).toBeUndefined();
    expect((await suite.cores!.records()).filter(({ argv }) => argv.includes('resident-fence') && argv.includes(box.alias)).length).toBeGreaterThan(0);
    await suite.evidence('old-source-first-home-refusal.json', move);
  }
}

async function deployedExchange(suite: Suite, old: 'hub' | 'box'): Promise<void> {
  const fixture = await linkFixture(suite, { [old]: 'deployed' });
  const pins: { side: string; agent: string; sessionId: string; status: string }[] = [];
  let endpoints: { hub: LinkEndpoint; box: LinkEndpoint } | undefined;
  let completed = false;
  try {
    expect(fixture.builds.hub.digests['dist/roam/cli-main.mjs']).not.toBe(fixture.builds.box.digests['dist/roam/cli-main.mjs']);
    endpoints = await fixture.homed();
    const { hub, box } = endpoints;
    await fixture.startHub();
    expect(await fixture.configuredBoxRoutesToHub()).toEqual([]);
    pins.push({ side: 'box', agent: box.agent, sessionId: box.id, status: 'checking' });
    const boxPin = await pin(box);
    pins[pins.length - 1].status = 'ready';
    pins.push({ side: 'hub', agent: hub.agent, sessionId: hub.id, status: 'checking' });
    const hubPin = await pin(hub);
    pins[pins.length - 1].status = 'ready';
    await fixture.negotiate(boxPin, hubPin);
    for (const [source, target] of [[hub, box], [box, hub]] as const) {
      const roster = await runLinkTool(suite, source.pi, `upgrade-list-${source.name}`, { action: 'list', to: target.alias });
      expect(roster.details.error).not.toBe(true);
      expect(roster.content[0].text).toContain(target.name);
      await send(suite, source, target, `before-sync-${source.name}`);
      await askAndReply(suite, source, target, `before-sync-${source.name}`);
    }
    const sync = await requestV0Services(fixture.hub.root, 120_000).sync({ machineId: fixture.box.machineId });
    await suite.evidence('mixed-build-sync.json', sync);
    expect(sync).toMatchObject({ code: 0, reason: 'Synchronization complete' });
    expect(sync.value?.outcomes.length).toBeGreaterThan(0);
    for (const [source, target] of [[hub, box], [box, hub]] as const) {
      await send(suite, source, target, `after-sync-${source.name}`);
      await askAndReply(suite, source, target, `after-sync-${source.name}`);
    }
    completed = true;
  } finally {
    await suite.evidence('mixed-build-brokers.json', { pins, brokers: Object.fromEntries(
      Object.entries(fixture.broker).map(([side, broker]) => [side, { pid: broker.identity.pid,
        exitCode: broker.child.exitCode, signalCode: broker.child.signalCode }])) });
    for (const [side, broker] of Object.entries(fixture.broker))
      await suite.keepEvidence(join(suite.root, `${broker.label}.log`), `mixed-build-${side}-broker.log`);
    if (!completed) {
      const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
      await Promise.all((['hub', 'box'] as const).map(async side => {
        const machine = fixture[side], endpoint = endpoints?.[side], peer = fixture.brokerPeers[side];
        const capture = async <T>(work: Promise<T>): Promise<T | { error: string }> =>
          work.catch(error => ({ error: errorText(error) }));
        const [roster, ready, lookup, state, events] = await Promise.all([
          peer ? capture(peer.roster()) : null,
          requestLinkBroker(machine.agent, { kind: 'ready' }, AbortSignal.timeout(1500)),
          endpoint ? requestLinkBroker(machine.agent, { kind: 'lookup', scopeId: null,
            selector: { by: 'id', value: endpoint.id } }, AbortSignal.timeout(1500)) : null,
          endpoint ? capture(endpoint.pi.rpc({ type: 'get_state' }, deadline(1500))) : null,
          endpoint ? capture(endpoint.pi.events()) : null,
        ]);
        let home: unknown;
        if (endpoint) {
          try {
            const db = openDb(join(machine.root, 'spider.db'), { fileMustExist: true, checkpointOnClose: false });
            try { home = db.prepare('SELECT * FROM session_homes WHERE session_id=?').get(endpoint.id) ?? null; }
            finally { db.close(); }
          } catch (error) { home = { error: errorText(error) }; }
        }
        const logDir = join(suite.root, 'logs');
        const logs = (await readdir(logDir).catch(() => []))
          .filter(name => name.startsWith(`${side}-home-`) && name.endsWith('.err'));
        const files = [
          { path: join(machine.agent, 'settings.json'), name: `${side}-settings.json` },
          { path: join(machine.root, 'logs', 'sqlite-guard.log'), name: `${side}-sqlite-guard.log` },
          ...logs.map(name => ({ path: join(logDir, name), name })),
          ...(endpoint ? [{ path: endpoint.file, name: `${side}-session.jsonl` }] : []),
        ];
        const retained: string[] = [], missing: string[] = [];
        for (const file of files) {
          try { await suite.keepEvidence(file.path, file.name); retained.push(file.name); }
          catch (error) { missing.push(`${file.name}: ${errorText(error)}`); }
        }
        await suite.evidence(`mixed-build-${side}-pi.json`, {
          agent: machine.agent, globalRoot: machine.root, brokerSocket: join(machine.agent, 'intercom', 'broker.sock'),
          peerId: peer?.id ?? null, sessionId: endpoint?.id ?? null, sessionFile: endpoint?.file ?? null,
          cwd: endpoint?.cwd ?? null, pid: endpoint?.pi.pid ?? null, home, state, events,
          records: endpoint?.pi.records() ?? null, ready, lookup, roster, retained, missing,
        });
      }));
    }
  }
}

function hubRuntime(fixture: LinkFixture) {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const key of ['HC_SESSION', 'HC_SOCKET', 'PI_CODING_AGENT_DIR', 'SPIDER_ROAM_PI', 'SPIDER_GLOBAL_ROOT'])
    vi.stubEnv(key, fixture.hub.env[key]);
  const runtime = createV0Runtime(fixture.hub.root);
  onTestFinished(() => runtime.close());
  return runtime;
}

function firstHomePorts(ports: RelocatePorts, target: LinkEndpoint): RelocatePorts {
  // Supply the already-verified ordinary source and placement. This resident
  // is a simulated source without box-origin provenance, so bypass discovery.
  // Keep the real fence, lock, and home writer; withhold home publication.
  return { ...ports,
    prepareFirstMove: async () => ({ ok: true, value: undefined }),
    initialSource: async () => ({ ok: true, value: target.machineId }),
    locate: async () => ({ ok: true, value: { sessionId: target.id as SessionId, machineId: target.machineId,
      historyMachine: target.machineId, repoKey: randomUUID(), workspaceId: randomUUID(), repository: target.cwd,
      cwd: target.cwd, file: target.file, stores: ['global'] } }),
    publishHome: async () => ({ ok: false, refusal: { code: 'sync-failed', message: 'Fixture withheld home publication', nextStep: 'Check the source catalog' } }),
  };
}

function exactHome(root: string, id: string): unknown {
  const db = openDb(join(root, 'spider.db'), { fileMustExist: true, checkpointOnClose: false });
  try { return db.prepare('SELECT machine_id, epoch, state FROM session_homes WHERE session_id=?').get(id); }
  finally { db.close(); }
}

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function residentFence(suite: Suite): Promise<void> {
  const fixture = await linkFixture(suite);
  const hub = await fixture.resident('hub', 'fence-origin');
  let target = await fixture.resident('box', 'fenced-session');
  const hubPin = await pin(hub);
  let targetPin = await pin(target);
  const generation = randomUUID();
  const deliver = (address: typeof targetPin, text: string) => {
    const delivery = { ...linkSend(generation, hubPin, address, text), originLabel: hub.alias };
    return { id: delivery.message.id, result: requestLinkBroker(target.agent, { kind: 'deliver', delivery }) };
  };
  const allowed = deliver(targetPin, 'accepted before first home');
  expect(await allowed.result).toEqual({ kind: 'delivery', outcome: { kind: 'socket_delivered', id: allowed.id } });
  expect(await waitForReceipt(target, allowed.id)).toHaveLength(1);

  const runtime = hubRuntime(fixture), ports = firstHomePorts(runtime.adapters.ports, target);
  const enteringWrite = barrier(), finishRace = barrier();
  const checkpoint: string[] = [];
  const move = relocate({ sessionId: target.id as SessionId, destinationMachine: target.machineId }, {
    ...ports,
    async fenceResident(source, id, token) {
      const acknowledgement = await ports.fenceResident(source, id, token);
      if (acknowledgement.ok) checkpoint.push('box helper acknowledged fence');
      return acknowledgement;
    },
    homes: { ...ports.homes, async initialize(id, source) {
      enteringWrite.release();
      await finishRace.ready;
      const home = await ports.homes.initialize(id, source);
      checkpoint.push('hub committed first home');
      return home;
    } },
  });
  async function refused(message: string) {
    expect(exactHome(target.root, target.id)).toBeUndefined();
    const attempted = deliver(targetPin, message);
    expect(await attempted.result).toEqual({ kind: 'delivery', outcome: { kind: 'refused', code: 'changed', id: attempted.id } });
    expect(await receiptsById(target, attempted.id)).toEqual([]);
    checkpoint.push(message);
  }
  async function restart() {
    const before = await requestLinkBroker(target.agent, { kind: 'ready' });
    expect(before.kind).toBe('ready');
    await target.pi.close();
    await fixture.broker.box.stop();
    fixture.broker.box = await fixture.startBroker('box');
    const after = await requestLinkBroker(target.agent, { kind: 'ready' });
    expect(after.kind).toBe('ready');
    expect(after).not.toEqual(before);
    target = await fixture.launch(fixture.box, target, target.name);
    const observer = await socketPeer(fixture.box);
    try {
      const fresh = await observer.registeredPin(target.id);
      expect(fresh.endpointEpoch).not.toBe(targetPin.endpointEpoch);
      targetPin = fresh;
    } finally { observer.close(); }
  }
  try {
    await Promise.race([enteringWrite.ready, move.then(result => { throw new Error(`First home writer was not reached: ${JSON.stringify(result)}`); })]);
    expect(checkpoint).toEqual(['box helper acknowledged fence']);
    expect(exactHome(hub.root, target.id)).toBeUndefined();
    await refused('fenced before first home');
    await restart();
    expect(exactHome(hub.root, target.id)).toBeUndefined();
    await refused('fenced after restart before first home');
  } finally { finishRace.release(); await move; }
  expect(await move).toMatchObject({ ok: false, refusal: { code: 'sync-failed' } });
  expect(exactHome(hub.root, target.id)).toEqual({ machine_id: target.machineId, epoch: 1, state: 'running' });
  await restart();
  await refused('fenced after restart with a stale source catalog');
  expect(checkpoint).toEqual(['box helper acknowledged fence', 'fenced before first home', 'fenced after restart before first home',
    'hub committed first home', 'fenced after restart with a stale source catalog']);
  expect((await suite.cores!.records()).filter(({ argv }) => argv.includes('resident-fence') && argv.includes(target.alias))).toHaveLength(1);
  await suite.evidence('resident-fence-order.json', { checkpoint, authoritativeHome: exactHome(hub.root, target.id) });
}

async function mismatchedOrigin(suite: Suite): Promise<void> {
  const fixture = await linkFixture(suite, { pollFault: true });
  const hub = await fixture.resident('hub', 'origin-target'), box = await fixture.resident('box', 'origin-source');
  const hubPin = await pin(hub), boxPin = await pin(box);
  await fixture.startHub();
  const generation = await fixture.negotiate(boxPin, hubPin);
  const wrong = linkSend(generation, boxPin, hubPin, 'wrong polled origin');
  await fixture.armPollFault({ kind: 'wrong-origin', messageId: wrong.message.id, machineId: randomUUID() });
  const result = await submitBoxLinkOperation(box.agent, hub.machineId, wrong);
  expect(result).toMatchObject({ for: 'deliver', outcome: { kind: 'refused', code: 'unauthorized', id: wrong.message.id } });
  expect(await receiptsById(hub, wrong.message.id)).toEqual([]);
  await send(suite, box, hub, 'valid-polled-origin');
  const delivered = await readFile(join(hub.agent, 'intercom', 'remote-inbound.jsonl'), 'utf8');
  expect(delivered.trimEnd().split('\n').map(line => JSON.parse(line))).toEqual([
    { time: expect.any(Number), senderId: box.id, recipientId: hub.id, originMachineId: box.machineId,
      bytes: Buffer.byteLength('valid-polled-origin fixture message'), outcome: 'accepted' },
  ]);
  await expect(readFile(join(hub.agent, 'intercom', 'remote-inbound-refused.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  await suite.evidence('polled-origin-refusal.json', result);
}

async function routeLoss(suite: Suite): Promise<void> {
  const fixture = await linkFixture(suite, { pollFault: true });
  const hub = await fixture.resident('hub', 'route-hub'), box = await fixture.resident('box', 'route-box');
  const hubPin = await pin(hub), boxPin = await pin(box);
  await fixture.startHub();
  const retired = await fixture.negotiate(boxPin, hubPin);
  const pending = linkSend(retired, boxPin, hubPin, 'picked up before route loss');
  const gates = await suite.gates();
  await fixture.armPollFault({ kind: 'hold-picked-up', messageId: pending.message.id, socket: suite.pi.gateSocket, story: suite.story });
  const active = submitBoxLinkOperation(box.agent, hub.machineId, pending);
  const pickup = await gates.ready('poll-picked-up', deadline(20_000));
  try {
    await fixture.clearPollFault();
    expect(pickup.marker).toBe(pending.message.id);
    await fixture.changeRoute(false);
  } finally { gates.release('poll-picked-up'); }
  // The held poll can use its full transport deadline before route loss is reported.
  // Allow extra time for process cleanup and scheduling before the hub retires it.
  await waitFor('the lost generation is no longer available at the hub', () => currentHubLinkGeneration(hub.root, box.machineId),
    value => value === null, deadline(RELAY_POLL_CALL_MS + 30_000));
  const unavailable = await runLinkTool(suite, hub.pi, 'route-absent', { action: 'send', to: qualified(box), message: 'route unavailable' });
  expect(unavailable.details).toMatchObject({ error: true, code: 'unreachable' });
  await fixture.changeRoute(true);
  const generation = await fixture.negotiate(boxPin, hubPin, retired);
  expect(generation).not.toBe(retired);
  expect(await active).toMatchObject({ for: 'deliver', outcome: { kind: 'unknown', id: pending.message.id } });
  const readiness = await requestLinkBroker(box.agent, { kind: 'ready' });
  if (readiness.kind !== 'ready') throw new Error('Box broker did not advertise readiness');
  const stale = linkSend(retired, hubPin, boxPin, 'retired generation');
  const rejection = await fixture.boxHelper('box', ['intercom-link', 'receive', hub.machineId, readiness.brokerInstanceId],
    { ...stale, originLabel: hub.alias });
  expect(rejection.exitCode, rejection.stderr).toBe(0);
  expect(rejection.json).toMatchObject({ generation: retired, for: 'deliver', outcome: { kind: 'refused', code: 'changed', id: stale.message.id } });
  await send(suite, box, hub, 'route-reopened');
  expect(await receiptsById(hub, pending.message.id)).toEqual([]);
  expect(await receiptsById(box, stale.message.id)).toEqual([]);
  expect(await remoteEntries(box, 'route unavailable')).toEqual([]);
  await suite.evidence('route-loss.json', { retired, generation, loss: await active, stale: rejection.json });
}

function stats(values: number[]) {
  const ordered = values.sort((a, b) => a - b);
  const rank = (percentile: number) => ordered[Math.ceil(ordered.length * percentile) - 1] ?? null;
  return { p50: rank(0.5), p99: rank(0.99), max: ordered.at(-1) ?? null };
}

async function healthyDelivery(suite: Suite): Promise<void> {
  const load = (await readFile('/proc/loadavg', 'utf8')).trim();
  const events: DeliveryEvent[] = [];
  try {
    const fixture = await linkFixture(suite, { timing: true });
    const source = await pin(await fixture.resident('box', 'latency-source'));
    const warmTarget = await pin(await socketPeer(fixture.hub));
    await fixture.startHub();
    const generation = await fixture.negotiate(source, warmTarget);
    async function batch(target: typeof warmTarget, count: number) {
      const operations = Array.from({ length: count }, () => linkSend(generation, source, target, 'warm link sample'));
      const results = await Promise.all(operations.map(operation => submitBoxLinkOperation(fixture.box.agent, fixture.hub.machineId, operation)));
      results.forEach((result, index) => expect(result).toMatchObject({ for: 'deliver', outcome: { kind: 'socket_delivered', id: operations[index].message.id } }));
      return deliveryEvents(fixture.timingFile, operations.map(operation => operation.message.id));
    }
    await batch(warmTarget, 1);
    // Four consecutive sends per recipient, at most four deliveries in flight.
    const peers = await Promise.all(Array.from({ length: 25 }, () => socketPeer(fixture.hub)));
    for (const peer of peers) events.push(...await batch(await pin(peer), 4));
    expect(events).toHaveLength(100);
  } finally {
    const delivery = stats(events.map(event => event.acceptedMs - event.admittedMs));
    const record = { count: events.length, ...delivery, load,
      pickup: stats(events.map(event => event.pickedUpMs - event.admittedMs)),
      acknowledgement: stats(events.map(event => event.acknowledgedMs - event.acceptedMs)) };
    console.log(`Intercom latency: ${JSON.stringify(record)}`);
    await suite.evidence('link-delivery-timing.json', { ...record, events });
  }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R24'), title: 'hub-and-box exchange messages over a hub-owned link', tiers: ['headless'], run: exchange },
  { id: storyId('R24-homed'), title: 'homed sessions send and reply in both directions', tiers: ['headless'], run: suite => exchange(suite, true) },
  { id: storyId('R24-policy'), title: 'reply-only refuses unsolicited traffic and preserves matching replies', tiers: ['headless'], run: replyOnly },
  { id: storyId('R24-old-box'), title: 'a current hub and previous box cannot fall back to direct delivery', tiers: ['headless'], run: suite => mixed(suite, 'box') },
  { id: storyId('R24-old-hub'), title: 'a current box and previous hub cannot fall back to direct delivery', tiers: ['headless'], run: suite => mixed(suite, 'hub') },
  { id: storyId('R24-fence'), title: 'the resident fence survives broker restarts around the first home write', tiers: ['headless'], run: residentFence },
  { id: storyId('R24-origin'), title: 'the hub refuses a sender that is not the polled box', tiers: ['headless'], run: mismatchedOrigin },
  { id: storyId('R24-route'), title: 'route loss retires picked-up work without replay', tiers: ['headless'], run: routeLoss },
  { id: storyId('R24-latency'), title: 'records healthy box-to-hub link delivery times', tiers: ['headless'], run: healthyDelivery },
  { id: storyId('R24-upgrade-hub'), title: 'deployed hub and current box exchange messages across sync', tiers: ['headless'], run: suite => deployedExchange(suite, 'hub') },
  { id: storyId('R24-upgrade-box'), title: 'current hub and deployed box exchange messages across sync', tiers: ['headless'], run: suite => deployedExchange(suite, 'box') },
];
