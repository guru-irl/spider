// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { channel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';

// Both fixture machines use the same Linux kernel's monotonic clock.
const file = process.env.SPIDER_E2E_LINK_TIMING_FILE;
if (!file) throw new Error('Missing intercom timing file');
channel('spider.intercom.delivery').subscribe(event => {
  if (Object.keys(event).sort().join(',') !== 'messageId,monotonicNs,phase')
    throw new Error('Intercom delivery timing must contain only an ID, phase, and clock reading');
  const { messageId, phase, monotonicNs } = event;
  appendFileSync(file, JSON.stringify({ messageId, phase, ns: String(monotonicNs) }) + '\n');
});
