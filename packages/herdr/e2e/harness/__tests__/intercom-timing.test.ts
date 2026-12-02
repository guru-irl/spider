// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { deliveryEvents } from '../../fixtures/roam-intercom-link.js';
import { scratchRoot } from '../environment.js';

const preload = fileURLToPath(new URL('../../fixtures/roam-intercom-timing.mjs', import.meta.url));

describe('intercom timing evidence', () => {
  it('records an invalid event without leaking its contents or crashing the publisher', async () => {
    const directory = mkdtempSync(join(scratchRoot(), 'timing-event-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'events.jsonl');
    writeFileSync(file, '');
    const script = `import { channel } from 'node:diagnostics_channel';
      channel('spider.intercom.delivery').publish({ messageId: 'valid', phase: 'admitted', monotonicNs: 1n });
      channel('spider.intercom.delivery').publish({ messageId: 'message-1', phase: 'admitted', monotonicNs: 1n, text: 'private fixture text' });
      process.stdout.write('publisher survived\\n');`;
    const publisher = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', script],
      { env: { ...process.env, SPIDER_E2E_LINK_TIMING_FILE: file }, encoding: 'utf8' });
    expect(publisher.status, publisher.stderr).toBe(0);
    expect(publisher.stdout).toBe('publisher survived\n');
    const evidence = readFileSync(file, 'utf8');
    expect(evidence).toContain('"messageId":"valid"');
    expect(evidence).not.toContain('private fixture text');
    await expect(deliveryEvents(file, ['message-1'])).rejects.toThrow(/intercom delivery timing.*unexpected.*text/i);
  });
});
