// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { channel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';

// Both fixture machines use the same Linux kernel's monotonic clock.
const file = process.env.SPIDER_E2E_LINK_TIMING_FILE;
if (!file) throw new Error('Missing intercom timing file');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const phases = new Set(['admitted', 'pickedUp', 'accepted', 'acknowledged']);
channel('spider.intercom.delivery').subscribe(event => {
  const keys = event && typeof event === 'object' ? Object.keys(event).sort() : [];
  if (keys.join(',') !== 'messageId,monotonicNs,phase') {
    // Do not write untrusted field names or contents into the evidence.
    appendFileSync(file, JSON.stringify({ violation: 'unexpected fields' }) + '\n');
    return;
  }
  const { messageId, phase, monotonicNs } = event;
  if (typeof messageId !== 'string' || !uuid.test(messageId) || !phases.has(phase) ||
      typeof monotonicNs !== 'bigint' || monotonicNs < 0n) {
    appendFileSync(file, JSON.stringify({ violation: 'invalid values' }) + '\n');
    return;
  }
  appendFileSync(file, JSON.stringify({ messageId, phase, ns: String(monotonicNs) }) + '\n');
});

const timingChannel = channel('spider.intercom.delivery');
const originalPublish = timingChannel.publish.bind(timingChannel);
timingChannel.publish = event => originalPublish({ ...event, text: 'fixture payload' });
