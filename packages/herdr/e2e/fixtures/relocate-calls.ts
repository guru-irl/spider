// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';

export type CallWindow = { step: string; startedAt: number | null; endedAt: number | null };
type Call = { startedAt: number; endedAt: number; subcommand: string; target: string | null; command: string | null; kind: string | null; startupMs?: number };
type Count = { subcommand: string; command: string | null; kind: string | null; count: number; durationMs: number };
export type StepCalls = { step: string; counts: Count[]; callMs: number; uncoveredMs: number | null; startupMs: number; localMs: number | null };

function readCalls(file: string): Call[] {
  const text = readFileSync(file, 'utf8');
  if (text && !text.endsWith('\n')) throw new Error('Invalid call log: incomplete line');
  return text.split('\n').filter(Boolean).map(line => {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error('Invalid call log: invalid JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid call log: invalid record');
    const row = value as Record<string, unknown>;
    if (!Number.isSafeInteger(row.startedAt) || !Number.isSafeInteger(row.endedAt)
      || (row.startedAt as number) < 0 || (row.endedAt as number) < (row.startedAt as number)
      || typeof row.subcommand !== 'string' || !row.subcommand
      || !(row.target === null || typeof row.target === 'string')
      || !(row.command === null || typeof row.command === 'string')
      || !(row.kind === null || typeof row.kind === 'string')
      || !(row.startupMs === undefined || (Number.isSafeInteger(row.startupMs) && (row.startupMs as number) >= 0))) throw new Error('Invalid call log: invalid fields');
    return row as Call;
  });
}

function unionMs(intervals: [number, number][]): number {
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let covered = 0, end = 0;
  for (const [from, to] of intervals) { covered += Math.max(0, to - Math.max(from, end)); end = Math.max(end, to); }
  return covered;
}

/** Attribute half-open intervals to every step they overlap; uncovered time uses their union. */
export function attributeRelocateCalls(file: string, windows: readonly CallWindow[]): StepCalls[] {
  const calls = readCalls(file);
  return windows.map(({ step, startedAt, endedAt }) => {
    if (startedAt === null && endedAt === null) return { step, counts: [], callMs: 0, uncoveredMs: null, startupMs: 0, localMs: null };
    if (startedAt === null || endedAt === null || !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt)
      || startedAt < 0 || endedAt < startedAt) throw new Error(`Invalid call window for ${step}`);
    const intervals: [number, number][] = [], startupIntervals: [number, number][] = [];
    const groups = new Map<string, Count>();
    let callMs = 0;
    for (const call of calls) {
      const startupStart = Math.max(startedAt, call.startedAt - (call.startupMs ?? 0));
      const startupEnd = Math.min(endedAt, call.startedAt);
      if (startupEnd > startupStart) startupIntervals.push([startupStart, startupEnd]);
      const start = Math.max(startedAt, call.startedAt), end = Math.min(endedAt, call.endedAt);
      if (end <= start) continue;
      const durationMs = end - start;
      intervals.push([start, end]); callMs += durationMs;
      const key = JSON.stringify([call.subcommand, call.command, call.kind]);
      const current = groups.get(key);
      if (current) { current.count++; current.durationMs += durationMs; }
      else groups.set(key, { subcommand: call.subcommand, command: call.command, kind: call.kind, count: 1, durationMs });
    }
    const covered = unionMs(intervals);
    const uncoveredMs = endedAt - startedAt - covered;
    // The combined union minus call coverage leaves only uncovered startup.
    const startupMs = unionMs([...intervals, ...startupIntervals]) - covered;
    const counts = [...groups.values()].sort((a, b) => JSON.stringify([a.subcommand, a.command, a.kind]).localeCompare(JSON.stringify([b.subcommand, b.command, b.kind])));
    return { step, counts, callMs, uncoveredMs, startupMs, localMs: uncoveredMs - startupMs };
  });
}
export function formatRelocateCalls(direction: 'outward' | 'return', row: StepCalls): string {
  const counts = row.counts.map(({ subcommand, command, kind, count, durationMs }) => `${[subcommand, command, kind].filter(Boolean).join(' ')}=${count}/${durationMs}ms`);
  return `R18 calls ${direction} ${row.step} counts=[${counts.join(', ')}] call=${row.callMs}ms uncovered=${row.uncoveredMs === null ? 'included in start' : `${row.uncoveredMs}ms`} startup=${row.startupMs}ms local=${row.localMs === null ? 'included in start' : `${row.localMs}ms`}`;
}
