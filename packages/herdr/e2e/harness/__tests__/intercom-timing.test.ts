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
      const valid = { messageId: '550e8400-e29b-41d4-a716-446655440000', phase: 'admitted', monotonicNs: 1n };
      channel('spider.intercom.delivery').publish(valid);
      channel('spider.intercom.delivery').publish({ ...valid, ['private fixture key']: 'private fixture text' });
      channel('spider.intercom.delivery').publish({ ...valid, messageId: 'private fixture id' });
      channel('spider.intercom.delivery').publish({ ...valid, phase: 'private fixture phase' });
      channel('spider.intercom.delivery').publish({ ...valid, monotonicNs: 'private fixture clock' });
      process.stdout.write('publisher survived\\n');`;
    const publisher = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', script],
      { env: { ...process.env, SPIDER_E2E_LINK_TIMING_FILE: file }, encoding: 'utf8' });
    expect(publisher.status, publisher.stderr).toBe(0);
    expect(publisher.stdout).toBe('publisher survived\n');
    const evidence = readFileSync(file, 'utf8');
    expect(evidence).toContain('"messageId":"550e8400-e29b-41d4-a716-446655440000"');
    expect(evidence).not.toContain('private fixture');
    expect(evidence.trim().split('\n').map(line => JSON.parse(line).violation)).toEqual([
      undefined, 'unexpected fields', 'invalid values', 'invalid values', 'invalid values',
    ]);
    await expect(deliveryEvents(file, [])).rejects.toThrow(/intercom delivery timing.*unexpected fields/i);
  });
});
