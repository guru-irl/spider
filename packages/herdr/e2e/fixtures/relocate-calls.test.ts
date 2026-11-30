// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { attributeRelocateCalls, formatRelocateCalls } from './relocate-calls.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root(): string {
  const parent = join(process.cwd(), '.spider/scratch');
  mkdirSync(parent, { recursive: true });
  const value = mkdtempSync(join(parent, 'call-test-')); roots.push(value); return value;
}
const windows = [{ step: 'check', startedAt: 100, endedAt: 110 },
  { step: 'mark-moving', startedAt: 110, endedAt: 120 }] as const;
function call(startedAt: number, endedAt: number, subcommand = 'exec', kind: string | null = 'home') {
  return { startedAt, endedAt, subcommand, target: 'box.invalid', command: '/usr/bin/env', kind };
}
function log(lines: unknown[]): string {
  const file = join(root(), 'calls.jsonl');
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + (lines.length ? '\n' : ''));
  return file;
}

describe('relocation call attribution', () => {
  it('clips calls at step boundaries and excludes calls that only touch a boundary', () => {
    const result = attributeRelocateCalls(log([call(95, 100), call(98, 103), call(108, 112), call(120, 122)]), windows);
    expect(result).toEqual([
      { step: 'check', counts: [{ subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 2, durationMs: 5 }], callMs: 5, uncoveredMs: 5, startupMs: 0, localMs: 5 },
      { step: 'mark-moving', counts: [{ subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 1, durationMs: 2 }], callMs: 2, uncoveredMs: 8, startupMs: 0, localMs: 8 },
    ]);
  });
  it('sums overlapping calls but subtracts their union from the uncovered time', () => {
    const result = attributeRelocateCalls(log([call(101, 107), call(104, 109, 'exec', 'data')]), windows);
    expect(result[0]).toEqual({ step: 'check', counts: [
      { subcommand: 'exec', command: '/usr/bin/env', kind: 'data', count: 1, durationMs: 5 },
      { subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 1, durationMs: 6 },
    ], callMs: 11, uncoveredMs: 2, startupMs: 0, localMs: 2 });
  });
  it('ignores a call outside every step and handles an empty log', () => {
    const expected = windows.map(({ step }) => ({ step, counts: [], callMs: 0, uncoveredMs: 10, startupMs: 0, localMs: 10 }));
    expect(attributeRelocateCalls(log([call(121, 130)]), windows)).toEqual(expected);
    expect(attributeRelocateCalls(log([]), windows)).toEqual(expected);
  });
  it('reports an untimed confirmation without inventing a window', () => {
    expect(attributeRelocateCalls(log([call(100, 102)]), [{ step: 'confirm', startedAt: null, endedAt: null }]))
      .toEqual([{ step: 'confirm', counts: [], callMs: 0, uncoveredMs: null, startupMs: 0, localMs: null }]);
  });
  it('sums clipped overlapping durations by kind across a boundary', () => {
    const result = attributeRelocateCalls(log([
      call(98, 103), call(101, 107), call(104, 109, 'exec', 'data'), call(108, 112),
    ]), windows);
    expect(result).toEqual([
      { step: 'check', counts: [
        { subcommand: 'exec', command: '/usr/bin/env', kind: 'data', count: 1, durationMs: 5 },
        { subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 3, durationMs: 11 },
      ], callMs: 16, uncoveredMs: 0, startupMs: 0, localMs: 0 },
      { step: 'mark-moving', counts: [
        { subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 1, durationMs: 2 },
      ], callMs: 2, uncoveredMs: 8, startupMs: 0, localMs: 8 },
    ]);
  });
  it('keeps subcommands and remote commands in separate duration groups', () => {
    const [row] = attributeRelocateCalls(log([
      call(101, 104), { ...call(102, 106, 'exec', null), command: '/bin/cat' },
      { ...call(104, 108, 'machine ls', null), command: null },
      { ...call(106, 110, 'server status', null), command: null },
    ]), windows);
    expect(row.counts).toEqual([
      { subcommand: 'exec', command: '/bin/cat', kind: null, count: 1, durationMs: 4 },
      { subcommand: 'exec', command: '/usr/bin/env', kind: 'home', count: 1, durationMs: 3 },
      { subcommand: 'machine ls', command: null, kind: null, count: 1, durationMs: 4 },
      { subcommand: 'server status', command: null, kind: null, count: 1, durationMs: 4 },
    ]);
    expect(row.callMs).toBe(15);
    expect(row.uncoveredMs).toBe(1);
  });
  it('clips startup across steps and subtracts overlapping calls and startup intervals', () => {
    const result = attributeRelocateCalls(log([
      { ...call(104, 106), startupMs: 4 },
      { ...call(108, 112), startupMs: 4 },
      { ...call(115, 117), startupMs: 8 },
    ]), windows);
    expect(result.map(({ uncoveredMs, startupMs, localMs }) => ({ uncoveredMs, startupMs, localMs }))).toEqual([
      { uncoveredMs: 6, startupMs: 6, localMs: 0 },
      { uncoveredMs: 6, startupMs: 3, localMs: 3 },
    ]);
  });
  it('counts startup in a step even when its call begins at the next boundary', () => {
    const result = attributeRelocateCalls(log([{ ...call(120, 122), startupMs: 3 }]), windows);
    expect(result[1].startupMs).toBe(3);
    expect(result[1].localMs).toBe(7);
  });
  it('counts uncovered startup and accepts old records without it', () => {
    const [row] = attributeRelocateCalls(log([
      { ...call(101, 103), startupMs: 2 }, call(105, 107), { ...call(108, 109), startupMs: 4 },
      { ...call(120, 122), startupMs: 9 },
    ]), windows);
    expect(row.startupMs).toBe(3);
    expect(row.uncoveredMs).toBe(5);
    expect(row.localMs).toBe(2);
  });
  it('prints the same grouped counts and durations as the evidence', () => {
    const [row] = attributeRelocateCalls(log([
      { ...call(101, 107), startupMs: 4 }, { ...call(104, 109, 'exec', 'data'), startupMs: 3 },
    ]), windows);
    expect(formatRelocateCalls('outward', row)).toBe('R18 calls outward check counts=[exec /usr/bin/env data=1/5ms, exec /usr/bin/env home=1/6ms] call=11ms uncovered=2ms startup=1ms local=1ms');
    const [untimed] = attributeRelocateCalls(log([]), [{ step: 'confirm', startedAt: null, endedAt: null }]);
    expect(formatRelocateCalls('return', untimed)).toBe('R18 calls return confirm counts=[] call=0ms uncovered=included in start startup=0ms local=included in start');
  });
  it('rejects invalid startup measurements', () => {
    for (const startupMs of [-1, null, '2', 1.5]) {
      expect(() => attributeRelocateCalls(log([{ ...call(101, 103), startupMs }]), windows)).toThrow('Invalid call log');
    }
  });
  it('rejects malformed or partial log records without printing their contents', () => {
    const file = join(root(), 'bad.jsonl'); writeFileSync(file, '{"startedAt":');
    expect(() => attributeRelocateCalls(file, windows)).toThrow('Invalid call log');
  });
});

describe('hc call wrapper', () => {
  it('passes arguments, stdin, stdout, stderr and the exit code through without logging the body', () => {
    const dir = root(), real = join(dir, 'real.mjs'), file = join(dir, 'calls.jsonl');
    writeFileSync(real, `#!/usr/bin/env node\nlet data = ''; for await (const chunk of process.stdin) data += chunk;\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), data })); process.stderr.write('fixture stderr'); process.exitCode = 37;\n`, { mode: 0o700 });
    writeFileSync(file, '', { mode: 0o600 });
    const program = fileURLToPath(new URL('./roam-hc-calls.mjs', import.meta.url));
    const args = ['exec', '--on', 'box.invalid', '--timeout', '4', '--stdin', '--', '/usr/bin/env', 'roam', 'agent', '--v0'];
    const input = '{"version":1,"kind":"home","secret":"fixture-private-value"}';
    const result = spawnSync(process.execPath, [program, real, file, ...args], { input, encoding: 'utf8' });
    expect(result.status).toBe(37);
    expect(result.stdout).toBe(JSON.stringify({ args, data: input }));
    expect(result.stderr).toBe('fixture stderr');
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('fixture-private-value');
    const row = JSON.parse(raw);
    expect(row).toEqual({ startedAt: expect.any(Number), endedAt: expect.any(Number), subcommand: 'exec', target: 'box.invalid', command: '/usr/bin/env', kind: 'home', startupMs: expect.any(Number) });
    expect(row.endedAt).toBeGreaterThanOrEqual(row.startedAt);
    expect(Number.isSafeInteger(row.startupMs)).toBe(true);
    expect(row.startupMs).toBeGreaterThan(0);
  });
  it('passes through non-agent calls without scanning their input for a kind', () => {
    const dir = root(), real = join(dir, 'real.mjs'), file = join(dir, 'calls.jsonl');
    writeFileSync(real, `#!/usr/bin/env node\nprocess.stdin.pipe(process.stdout); process.stderr.write('ok');\n`, { mode: 0o700 });
    writeFileSync(file, '', { mode: 0o600 });
    const program = fileURLToPath(new URL('./roam-hc-calls.mjs', import.meta.url));
    const args = ['file', 'write', '--on=box.invalid', '--', '/fixture'];
    const input = JSON.stringify({ version: 1, kind: 'home', secret: 'private-sentinel' });
    const result = spawnSync(process.execPath, [program, real, file, ...args], { input, encoding: 'utf8' });
    expect(result.status).toBe(0); expect(result.stdout).toBe(input); expect(result.stderr).toBe('ok');
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('private-sentinel');
    expect(JSON.parse(raw)).toMatchObject({ subcommand: 'file write', target: 'box.invalid', command: null, kind: null, startupMs: expect.any(Number) });
  });
  it('does not extract an unknown kind or one hidden after another field', () => {
    const dir = root(), real = join(dir, 'real.mjs'), file = join(dir, 'calls.jsonl');
    writeFileSync(real, '#!/usr/bin/env node\nprocess.stdin.resume();\n', { mode: 0o700 });
    writeFileSync(file, '', { mode: 0o600 });
    const program = fileURLToPath(new URL('./roam-hc-calls.mjs', import.meta.url));
    const args = ['exec', '--on', 'box.invalid', '--stdin', '--', '/usr/bin/env', 'roam', 'agent', '--v0'];
    for (const input of [JSON.stringify({ version: 1, kind: 'private-sentinel' }), JSON.stringify({ secret: 'private-sentinel', kind: 'home' })]) {
      expect(spawnSync(process.execPath, [program, real, file, ...args], { input }).status).toBe(0);
    }
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('private-sentinel');
    expect(raw.trimEnd().split('\n').map(line => JSON.parse(line).kind)).toEqual([null, null]);
  });
});
