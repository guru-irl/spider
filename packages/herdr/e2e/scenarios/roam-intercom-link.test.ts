// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import { requestLinkBroker } from '@spider/intercom/broker/roam-link-client';
import { linkFixture, pin, receiptsById, runLinkTool, waitForReceipt, type LinkEndpoint } from '../fixtures/roam-intercom-link.js';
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
  const fixture = await linkFixture(suite, { hub: 'previous', box: 'previous' });
  const hub = await fixture.resident('hub', 'hub-session'), box = await fixture.resident('box', 'box-session');
  await fixture.startHub();
  const configuredBoxRoutesToHub = await fixture.configuredBoxRoutesToHub();
  expect(configuredBoxRoutesToHub).toEqual([]);
  const readiness = await requestLinkBroker(box.agent, { kind: 'ready' });
  await suite.evidence('box-readiness.json', readiness);
  if (readiness.kind === 'ready') await fixture.negotiate(await pin(box), await pin(hub));
  else console.log('Intercom latency: {"count":0,"p50":null,"p99":null,"max":null,"pickup":null,"acknowledgement":null}');
  const boxId = await send(suite, box, hub, 'box-to-hub');
  const hubId = await send(suite, hub, box, 'hub-to-box');
  expect(await receiptsById(hub, boxId)).toHaveLength(1);
  expect(await receiptsById(box, hubId)).toHaveLength(1);
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R24'), title: 'hub-and-box exchange messages over a hub-owned link', tiers: ['headless'], run: exchange },
];
