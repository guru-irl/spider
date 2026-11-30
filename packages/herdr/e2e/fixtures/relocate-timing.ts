// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { openDbReadOnly } from '@spider/db-core';
import type { CallWindow } from './relocate-calls.js';

const steps = ['check', 'mark-moving', 'stop-source', 'pull-source', 'push-destination',
  'install-destination', 'commit-home', 'start-destination', 'confirm'] as const;
type Step = typeof steps[number];
export type RelocateTiming = { step: Step; elapsedMs: number | 'included in start' };
export type RelocateMeasurement = { direction: 'outward' | 'return'; moveId: string; totalMs: number;
  steps: RelocateTiming[]; unattributedMs: number };

export function summarizeRelocateTiming(direction: RelocateMeasurement['direction'], moveId: string, totalMs: number, steps: RelocateTiming[]): RelocateMeasurement {
  const measured = steps.reduce((sum, step) => sum + (typeof step.elapsedMs === 'number' ? step.elapsedMs : 0), 0);
  return { direction, moveId, totalMs, steps, unattributedMs: totalMs - measured };
}
export function formatRelocateTiming(measurement: RelocateMeasurement): string {
  const values = measurement.steps.map(({ step, elapsedMs }) => `${step}: ${typeof elapsedMs === 'number' ? `${elapsedMs.toFixed(2)}ms` : elapsedMs}`);
  return `R18 move ${measurement.direction} total=${measurement.totalMs.toFixed(2)}ms ${values.join(' ')} unattributed=${measurement.unattributedMs.toFixed(2)}ms`;
}

/** Read the wall-clock bounds for the already validated, completed move. */
export function readRelocateCallWindows(file: string, moveId: string, timings: readonly RelocateTiming[]): CallWindow[] {
  const db = openDbReadOnly(file);
  if (!db) throw new Error(`Move timing journal is missing: ${file}`);
  try {
    const rows = db.prepare(`SELECT json_extract(result_json, '$.timing.step') AS step,
      json_extract(result_json, '$.timing.startedAt') AS started_at,
      json_extract(result_json, '$.timing.endedAt') AS ended_at,
      json_type(result_json, '$.timing.startedAt') AS start_type,
      json_type(result_json, '$.timing.endedAt') AS end_type
      FROM roam_operation_actions WHERE operation_id = ? AND action = 'relocate-checkpoint'
        AND json_type(result_json, '$.timing') = 'object' ORDER BY seq`).all(moveId) as
      { step: unknown; started_at: unknown; ended_at: unknown; start_type: unknown; end_type: unknown }[];
    const expected = timings.filter(timing => typeof timing.elapsedMs === 'number');
    if (rows.length !== expected.length) throw new Error(`Missing call windows for ${moveId}`);
    let index = 0;
    return timings.map(timing => {
      if (timing.elapsedMs === 'included in start') return { step: timing.step, startedAt: null, endedAt: null };
      const row = rows[index++];
      if (row.step !== timing.step || row.start_type !== 'integer' || row.end_type !== 'integer'
        || typeof row.started_at !== 'number' || typeof row.ended_at !== 'number'
        || !Number.isSafeInteger(row.started_at) || !Number.isSafeInteger(row.ended_at)
        || row.started_at < 0 || row.ended_at < row.started_at) throw new Error(`Invalid call window for ${timing.step}`);
      return { step: timing.step, startedAt: row.started_at, endedAt: row.ended_at };
    });
  } finally { db.close(); }
}

/** Read only a completed fresh move's journal; never infer missing step durations. */
export function readRelocateTimings(file: string, moveId: string): RelocateTiming[] {
  const db = openDbReadOnly(file);
  if (!db) throw new Error(`Move timing journal is missing: ${file}`);
  try {
    const rows = db.prepare(`SELECT seq,
      json_extract(result_json, '$.timing.step') AS step,
      json_extract(result_json, '$.timing.startedAt') AS started_at_ms,
      json_extract(result_json, '$.timing.endedAt') AS ended_at_ms,
      json_extract(result_json, '$.timing.elapsedMs') AS elapsed_ms,
      json_type(result_json, '$.timing.elapsedMs') AS elapsed_type
      FROM roam_operation_actions
      WHERE operation_id = ? AND action = 'relocate-checkpoint'
        AND json_type(result_json, '$.timing') = 'object'
      ORDER BY seq`).all(moveId) as { seq: number; step: unknown; elapsed_ms: unknown; elapsed_type: string | null }[];
    const final = db.prepare(`SELECT seq, json_type(result_json, '$.timing') AS timing_type,
      json_extract(result_json, '$.checkpoint.plan.moveId') AS plan_move_id,
      json_extract(result_json, '$.checkpoint.completed') AS completed,
      json_extract(result_json, '$.checkpoint.result.moveId') AS result_move_id,
      json_extract(result_json, '$.checkpoint.result.disposition') AS disposition
      FROM roam_operation_actions WHERE operation_id = ? AND action = 'relocate-checkpoint'
      ORDER BY seq DESC LIMIT 1`).get(moveId) as { seq: number; timing_type: string | null; plan_move_id: string;
        completed: string; result_move_id: string; disposition: string } | undefined;
    if (!final) throw new Error(`No relocation checkpoint for ${moveId}`);
    if (final.plan_move_id !== moveId || final.result_move_id !== moveId || final.disposition !== 'relocated'
      || final.completed !== JSON.stringify(steps)) throw new Error(`Incomplete final checkpoint for ${moveId}`);
    const done = db.prepare(`SELECT seq FROM roam_operation_actions
      WHERE operation_id = ? AND action = 'done' AND json_extract(result_json, '$.result.moveId') = ?
        AND json_extract(result_json, '$.result.disposition') = 'relocated' AND seq > ?
      ORDER BY seq LIMIT 1`).get(moveId, moveId, final.seq);
    if (!done) throw new Error(`Missing done record for ${moveId}`);
    const included = final.timing_type === null;
    if (rows.length !== (included ? steps.length - 1 : steps.length)) throw new Error(`Missing or extra move timing for ${moveId}`);
    const timings: RelocateTiming[] = rows.map((row, index) => {
      const step = steps[index];
      if (row.step !== step || !['integer', 'real'].includes(row.elapsed_type ?? '')
        || typeof row.elapsed_ms !== 'number' || !Number.isFinite(row.elapsed_ms) || row.elapsed_ms < 0)
        throw new Error(`Invalid timing for ${step} in ${moveId}`);
      return { step, elapsedMs: row.elapsed_ms };
    });
    const last = rows[rows.length - 1];
    if (included ? last.seq >= final.seq : last.seq !== final.seq)
      throw new Error(`Invalid final checkpoint timing for ${moveId}`);
    if (included) timings.push({ step: 'confirm', elapsedMs: 'included in start' });
    return timings;
  } finally { db.close(); }
}
