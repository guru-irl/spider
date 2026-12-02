// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import { requestLinkBroker } from '@spider/intercom/broker/roam-link-client';
import { submitBoxLinkOperation } from '@spider/roam/relocate/intercom-relay-route';
import { deliveryEvents, linkFixture, linkSend, pin, receiptsById, runLinkTool, socketPeer, waitForReceipt,
  type DeliveryEvent, type LinkEndpoint } from '../fixtures/roam-intercom-link.js';
import { storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

async function send(suite: Suite, source: LinkEndpoint, target: LinkEndpoint, marker: string) {
  const body = `${marker} fixture message`;
  const result = await runLinkTool(suite, source.pi, marker, { action: 'send', to: `${target.alias}/${target.name}`, message: body });
  await suite.evidence(`${marker}.json`, result);
  expect(result.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', messageId: expect.any(String) });
  const id = String(result.details.messageId);
  const receipts = await waitForReceipt(target, id);
  expect(receipts).toHaveLength(1);
  expect(receipts[0].details?.message).toMatchObject({ id, content: { text: body } });
  expect(receipts[0].content).toContain(source.alias);
  return id;
}

async function exchange(suite: Suite): Promise<void> {
  console.log(`Intercom story load: ${(await readFile('/proc/loadavg', 'utf8')).trim()}`);
  const fixture = await linkFixture(suite);
  const hub = await fixture.resident('hub', 'hub-session'), box = await fixture.resident('box', 'box-session');
  await fixture.startHub();
  const configuredBoxRoutesToHub = await fixture.configuredBoxRoutesToHub();
  expect(configuredBoxRoutesToHub).toEqual([]);
  const readiness = await requestLinkBroker(box.agent, { kind: 'ready' });
  await suite.evidence('box-readiness.json', readiness);
  expect(readiness.kind).toBe('ready');
  await fixture.negotiate(await pin(box), await pin(hub));
  const boxId = await send(suite, box, hub, 'box-to-hub');
  const hubId = await send(suite, hub, box, 'hub-to-box');
  expect(await receiptsById(hub, boxId)).toHaveLength(1);
  expect(await receiptsById(box, hubId)).toHaveLength(1);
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
  expect(stats(events.map(event => event.acceptedMs - event.admittedMs)).p99).toBeLessThanOrEqual(3000);
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R24'), title: 'hub-and-box exchange messages over a hub-owned link', tiers: ['headless'], run: exchange },
  { id: storyId('R24-latency'), title: 'healthy link delivery p99 stays within 3 s', tiers: ['headless'], run: healthyDelivery },
];
