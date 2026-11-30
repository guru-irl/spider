// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '@spider/db-core';
import type { MachineId } from '@spider/db-core/roam/types';
import { openJournal } from '../../../roam/src/journal.js';
import { createRelocateJournal } from '../../../roam/src/relocate/journal.js';
import type { RelocateCheckpoint, RelocateId, SessionId } from '../../../roam/src/relocate/types.js';
import { formatRelocateTiming, readRelocateCallWindows, readRelocateTimings, summarizeRelocateTiming } from './relocate-timing.js';
import { attributeRelocateCalls } from './relocate-calls.js';

const hub = '11111111-1111-4111-8111-111111111111' as MachineId;
const box = '22222222-2222-4222-8222-222222222222' as MachineId;
const sessionId = '33333333-3333-4333-8333-333333333333' as SessionId;
const moveId = 'v0-timing-test' as RelocateId;
const names = ['check', 'mark-moving', 'stop-source', 'pull-source', 'push-destination',
  'install-destination', 'commit-home', 'start-destination', 'confirm'] as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function writeMove(options: { missing?: string; included?: boolean } = {}): Promise<string> {
  const parent = join(process.cwd(), '.spider/scratch');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'timing-test-'));
  roots.push(root);
  const file = join(root, 'journal.db');
  const journal = createRelocateJournal(openJournal(file), hub);
  const source = { sessionId, machineId: hub, epoch: 1, moveId: null, updatedAt: 1, state: 'running' as const, destination: null };
  const placement = { sessionId, machineId: hub, repoKey: 'repo', workspaceId: 'workspace', repository: '/source',
    cwd: '/source', file: '/sessions/source.jsonl', stores: ['global' as const], historyMachine: hub };
  const destination = { ...placement, machineId: box, repository: '/destination', cwd: '/destination', file: '/sessions/destination.jsonl' };
  const checkpoint: RelocateCheckpoint = { plan: { moveId, source, sourcePlacement: placement, destinationPlacement: destination,
    destinationPrerequisites: [], startedAt: 1 }, completed: [], captured: null, installed: null, terminal: null, result: null };
  for (const [index, step] of names.entries()) {
    checkpoint.completed = [...checkpoint.completed, step];
    if (step === 'confirm') {
      checkpoint.terminal = 'core:terminal';
      checkpoint.result = { moveId, home: { ...source, machineId: box, epoch: 3, moveId }, placement: destination,
        terminal: 'core:terminal', disposition: 'relocated' };
    }
    const timing = step === options.missing || step === 'confirm' && options.included ? undefined
      : { step, startedAt: 100 + index * 10, endedAt: 105 + index * 10, elapsedMs: index + 0.5 };
    await journal.save(checkpoint, timing);
  }
  return file;
}

function change(file: string, sql: string): void {
  const db = openDb(file, { fileMustExist: true });
  try { db.exec(sql); } finally { db.close(); }
}

describe('relocation checkpoint timing reader', () => {
  it('returns the move timings in checkpoint order', async () => {
    const file = await writeMove();
    expect(readRelocateTimings(file, moveId)).toEqual([
      { step: 'check', elapsedMs: 0.5 }, { step: 'mark-moving', elapsedMs: 1.5 },
      { step: 'stop-source', elapsedMs: 2.5 }, { step: 'pull-source', elapsedMs: 3.5 },
      { step: 'push-destination', elapsedMs: 4.5 }, { step: 'install-destination', elapsedMs: 5.5 },
      { step: 'commit-home', elapsedMs: 6.5 }, { step: 'start-destination', elapsedMs: 7.5 },
      { step: 'confirm', elapsedMs: 8.5 },
    ]);
  });

  it('reads the actual wall-clock windows for the selected completed move', async () => {
    const file = await writeMove({ included: true });
    const windows = readRelocateCallWindows(file, moveId, readRelocateTimings(file, moveId));
    expect(windows).toEqual(names.map((step, index) => step === 'confirm'
      ? { step, startedAt: null, endedAt: null }
      : { step, startedAt: 100 + index * 10, endedAt: 105 + index * 10 }));
  });

  it('attributes recorded calls to the selected move journal windows', async () => {
    const file = await writeMove();
    const calls = join(roots[roots.length - 1], 'calls.jsonl');
    writeFileSync(calls, JSON.stringify({ startedAt: 103, endedAt: 112, subcommand: 'exec', target: 'box.invalid', command: '/usr/bin/env', kind: 'data' }) + '\n');
    const windows = readRelocateCallWindows(file, moveId, readRelocateTimings(file, moveId));
    const result = attributeRelocateCalls(calls, windows);
    expect(result.slice(0, 2)).toEqual([
      { step: 'check', counts: [{ subcommand: 'exec', command: '/usr/bin/env', kind: 'data', count: 1, durationMs: 2 }], callMs: 2, uncoveredMs: 3, startupMs: 0, localMs: 3 },
      { step: 'mark-moving', counts: [{ subcommand: 'exec', command: '/usr/bin/env', kind: 'data', count: 1, durationMs: 2 }], callMs: 2, uncoveredMs: 3, startupMs: 0, localMs: 3 },
    ]);
  });

  it.each(['null', 'true', '"bad"', '-1', '9999'])('rejects invalid checkpoint start %s', async value => {
    const file = await writeMove();
    change(file, `UPDATE roam_operation_actions SET result_json=json_set(result_json,'$.timing.startedAt',json('${value}')) WHERE operation_id='${moveId}' AND json_extract(result_json,'$.timing.step')='check'`);
    expect(() => readRelocateCallWindows(file, moveId, readRelocateTimings(file, moveId))).toThrow();
  });

  it('rejects a move ID with no checkpoint rows', async () => {
    const file = await writeMove();
    expect(() => readRelocateTimings(file, 'v0-wrong')).toThrow();
  });

  it('reads a read-only journal without changing its bytes or mixing in another move', async () => {
    const file = await writeMove();
    const journal = openJournal(file);
    journal.begin({ id: 'v0-other', machineId: hub, expectedEpoch: 1, kind: 'relocate-v0', args: {} });
    journal.record('v0-other', 'relocate-checkpoint', { timing: { step: 'check', startedAt: 1, endedAt: 2, elapsedMs: 99 } });
    const before = readFileSync(file);
    chmodSync(file, 0o400);
    const result = readRelocateTimings(file, moveId);
    expect(result).toHaveLength(9);
    expect(result[0]).toEqual({ step: 'check', elapsedMs: 0.5 });
    expect(readFileSync(file)).toEqual(before);
  });

  it('rejects a missing timing in a non-final checkpoint', async () => {
    const file = await writeMove({ missing: 'pull-source' });
    expect(() => readRelocateTimings(file, moveId)).toThrow();
  });

  it('rejects missing start timing even when confirmation is included in start', async () => {
    const file = await writeMove({ missing: 'start-destination', included: true });
    expect(() => readRelocateTimings(file, moveId)).toThrow();
  });

  it('reports confirmation included in start when the final checkpoint has no timing', async () => {
    const file = await writeMove({ included: true });
    expect(readRelocateTimings(file, moveId)).toEqual([
      { step: 'check', elapsedMs: 0.5 }, { step: 'mark-moving', elapsedMs: 1.5 },
      { step: 'stop-source', elapsedMs: 2.5 }, { step: 'pull-source', elapsedMs: 3.5 },
      { step: 'push-destination', elapsedMs: 4.5 }, { step: 'install-destination', elapsedMs: 5.5 },
      { step: 'commit-home', elapsedMs: 6.5 }, { step: 'start-destination', elapsedMs: 7.5 },
      { step: 'confirm', elapsedMs: 'included in start' },
    ]);
  });

  it.each(['-1', '1e999', '"bad"', 'null', 'true', 'false'])('rejects invalid elapsed time %s', async value => {
    const file = await writeMove();
    change(file, `UPDATE roam_operation_actions SET result_json=json_set(result_json,'$.timing.elapsedMs',json('${value}')) WHERE operation_id='${moveId}' AND json_extract(result_json,'$.timing.step')='check'`);
    expect(() => readRelocateTimings(file, moveId)).toThrow();
  });

  it('rejects missing done and missing final checkpoint', async () => {
    const withoutDone = await writeMove();
    change(withoutDone, `DELETE FROM roam_operation_actions WHERE operation_id='${moveId}' AND action='done'`);
    expect(() => readRelocateTimings(withoutDone, moveId)).toThrow();
    const withoutFinal = await writeMove();
    change(withoutFinal, `DELETE FROM roam_operation_actions WHERE operation_id='${moveId}' AND json_extract(result_json,'$.timing.step')='confirm'`);
    expect(() => readRelocateTimings(withoutFinal, moveId)).toThrow();
  });

  it('rejects timing steps out of order', async () => {
    const file = await writeMove();
    change(file, `UPDATE roam_operation_actions SET result_json=json_set(result_json,'$.timing.step','stop-source') WHERE operation_id='${moveId}' AND json_extract(result_json,'$.timing.step')='mark-moving'`);
    expect(() => readRelocateTimings(file, moveId)).toThrow();
  });

  it('reports the same step values and unattributed time in evidence and the log', async () => {
    const file = await writeMove({ included: true });
    const steps = readRelocateTimings(file, moveId);
    const measurement = summarizeRelocateTiming('outward', moveId, 50.25, steps);
    expect(measurement).toEqual({ direction: 'outward', moveId, totalMs: 50.25, steps, unattributedMs: 18.25 });
    expect(formatRelocateTiming(measurement)).toBe('R18 move outward total=50.25ms check: 0.50ms mark-moving: 1.50ms stop-source: 2.50ms pull-source: 3.50ms push-destination: 4.50ms install-destination: 5.50ms commit-home: 6.50ms start-destination: 7.50ms confirm: included in start unattributed=18.25ms');
  });

  it('does not clamp a negative unattributed difference', async () => {
    const steps = readRelocateTimings(await writeMove(), moveId);
    const measurement = summarizeRelocateTiming('return', moveId, 40, steps);
    expect(measurement.unattributedMs).toBe(-0.5);
    expect(formatRelocateTiming(measurement)).toContain('confirm: 8.50ms unattributed=-0.50ms');
  });
});
