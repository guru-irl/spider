// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { openDb } from '@spider/db-core';
import { processStartIdentity } from '../../src/jobs/handoff.js';
import { inspectIdLock } from '../../src/sessions/id-lock.js';
import { createSessionLeases } from '../../src/sessions/lease.js';
import { readObserved } from '../harness/pi.js';
import { identityOf } from '../harness/resources.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import { mark } from './child-scripts.js';
import { assertNativeLaunch } from './relocate-assertions.js';
import { formatRelocateTiming, readRelocateCallWindows, readRelocateTimings, summarizeRelocateTiming, type RelocateMeasurement } from './relocate-timing.js';
import { attributeRelocateCalls, formatRelocateCalls } from './relocate-calls.js';
import { shellQuote } from './payloads/index.js';
import { prepareRoamingFixture, type RoamingFixtureMachine as Machine } from './roam-setup.js';

export interface RelocateOwner { pid: number; terminal: string; sessionId: string; file: string; cwd: string }
interface HomeRow { session_id: string; machine_id: string; epoch: number; state: string; destination: string | null; move_id: string | null }
interface GitState { head: string; status: string; staged: string; working: string; untracked: string }
export interface RelocateFixture {
  hub: Machine; box: Machine; original: RelocateOwner;
  home(machine?: Machine): HomeRow | null;
  owner(machine: Machine, terminal: string, sessionId: string, placement?: { file: string; cwd: string }): Promise<RelocateOwner>;
  relocate(sessionId: string, target: string, timingDirection?: RelocateMeasurement['direction']): Promise<{ terminal: string; file: string; cwd: string }>;
  turn(machine: Machine, owner: RelocateOwner, marker: string, answer: string): Promise<void>;
  gitState(cwd: string): Promise<GitState>;
  close(): Promise<void>;
}

/** Start real packaged v0 services and a native Pi, but never create its session state. */
export async function relocateFixture(suite: Suite, { hubCoreWrapper, measureCalls = false }: { hubCoreWrapper?: string; measureCalls?: boolean } = {}): Promise<RelocateFixture> {
  const cores = suite.cores;
  if (!cores || process.platform !== 'linux') throw new Error('v0 relocation needs the two owned Linux fixture cores');
  const source = await suite.project('relocate-source');
  const destination = suite.ownPath(join(suite.root, 'p', 'relocate-repository'));
  const gitEnv = { ...suite.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = async (cwd: string, args: readonly string[]): Promise<string> => {
    const result = await suite.invoke('git', args, gitEnv, cwd);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return result.stdout.trimEnd();
  };
  await writeFile(join(source, '.gitignore'), '.spider/\n');
  await writeFile(join(source, 'tracked.txt'), 'base\n');
  await git(source, ['add', '.gitignore', 'tracked.txt']);
  await git(source, ['commit', '-qm', 'fixture content']);
  await git(suite.root, ['clone', '-q', source, destination]);

  let callLog: string | undefined;
  if (measureCalls) {
    if (hubCoreWrapper) throw new Error('call timing cannot replace another fixture wrapper');
    callLog = suite.ownPath(join(suite.root, 'relocate-calls.jsonl'));
    const wrapper = suite.ownPath(join(suite.root, 'bin', 'relocate-hc'));
    const program = fileURLToPath(new URL('./roam-hc-calls.mjs', import.meta.url));
    await writeFile(callLog, '', { mode: 0o600, flag: 'wx' });
    await writeFile(wrapper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(program)} ${shellQuote(cores.wrapper)} ${shellQuote(callLog)} "$@"\n`, { mode: 0o700, flag: 'wx' });
    hubCoreWrapper = wrapper;
  }
  const { hub, box, close } = await prepareRoamingFixture(suite, { source, destination, hubCoreWrapper });
  try {
    // No --session, ID, transcript, membership or home is provided here.
    const launch = await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', source, '--',
      '/usr/bin/env', '-u', 'PI_CODING_AGENT_SESSION_DIR', `PI_CODING_AGENT_DIR=${hub.agent}`,
      `SPIDER_GLOBAL_ROOT=${hub.root}`, suite.pi.launcher]);
    const terminal = (launch.json as { address?: string } | null)?.address;
    expect(launch.exitCode, launch.stderr + launch.stdout).toBe(0);
    if (!terminal) throw new Error('ordinary Pi terminal address is missing');
    suite.ledger.update(ledger => { ledger.terminals.push({ side: 'local', address: terminal }); });
    const observed = await waitFor('ordinary Pi starts in its native terminal', () => readObserved(suite.pi.observerDir),
      rows => rows.some(row => row.type === 'session_start' && row.hcTerminal === terminal && row.cwd === source), deadline(30_000));
    const start = observed.find(row => row.type === 'session_start' && row.hcTerminal === terminal && row.cwd === source)!;
    if (typeof start.sessionId !== 'string' || typeof start.sessionFile !== 'string') throw new Error('Pi did not allocate its own session');
    const sessionId = start.sessionId, file = suite.ownPath(start.sessionFile);
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i);
    const sourceIdentity = identityOf(start.pid);
    suite.ledger.update(ledger => { ledger.processes.push({ ...sourceIdentity, label: 'ordinary-pi', group: false }); });
    await waitFor('ordinary Pi holds its session ID lock', () => inspectIdLock(join(hub.root, 'herdr'), sessionId),
      lock => lock?.identity.pid === start.pid && lock.pendingOperationId === null, deadline(30_000));
    const original: RelocateOwner = { pid: start.pid, terminal, sessionId, file, cwd: source };
    const turn: RelocateFixture['turn'] = async (machine, owner, marker, answer) => {
      const at = Date.now();
      const sent = await suite.hc(['send', '--force', '--json', owner.terminal, mark(marker)], machine.side);
      expect(sent.exitCode, sent.stderr + sent.stdout).toBe(0);
      const rows = await waitFor(`session turn ${marker} settles`, () => readObserved(suite.pi.observerDir, owner.pid),
        list => list.some(row => row.type === 'agent_settled' && row.at >= at), deadline(30_000));
      expect(rows.some(row => row.type === 'message_end' && row.at >= at && row.role === 'assistant' && JSON.stringify(row.content).includes(answer))).toBe(true);
      expect((await readFile(owner.file, 'utf8')).includes(answer)).toBe(true);
    };
    await turn(hub, original, 'birth', 'ordinary source reply');
    const before = openDb(join(hub.root, 'spider.db'));
    const project = openDb(join(source, '.spider', 'project.db'), { fileMustExist: true });
    try {
      expect(before.prepare('SELECT * FROM session_homes WHERE session_id=?').get(sessionId)).toBeUndefined();
      expect(before.prepare('SELECT * FROM roam_locations WHERE session_id=?').get(sessionId)).toBeUndefined();
      expect(project.prepare('SELECT * FROM roam_sessions WHERE session_id=?').get(sessionId)).toBeUndefined();
      expect(project.prepare('SELECT origin_machine FROM sessions WHERE id=?').get(sessionId)).toEqual({ origin_machine: hub.id });
    } finally { project.close(); before.close(); }
    await writeFile(join(source, 'tracked.txt'), 'staged\n'); await git(source, ['add', 'tracked.txt']);
    await writeFile(join(source, 'tracked.txt'), 'working\n'); await writeFile(join(source, 'untracked.txt'), 'untracked fixture\n');

    const home = (machine: Machine = hub): HomeRow | null => {
      const db = openDb(join(machine.root, 'spider.db'), { fileMustExist: true });
      try { return (db.prepare('SELECT session_id,machine_id,epoch,state,destination,move_id FROM session_homes WHERE session_id=?').get(sessionId) as HomeRow | undefined) ?? null; }
      finally { db.close(); }
    };
    let ownerCalls = 0;
    const owner: RelocateFixture['owner'] = async (machine, expectedTerminal, id, placement) => {
      const stop = ++ownerCalls;
      const locks = await Promise.all([hub, box].map(host => inspectIdLock(join(host.root, 'herdr'), id)));
      await suite.evidence(`v0-locks-${stop}.json`, locks);
      expect(locks.filter(Boolean)).toHaveLength(1);
      const index = machine === hub ? 0 : 1, lock = locks[index];
      expect(lock).toMatchObject({ pendingOperationId: null });
      if (!lock) throw new Error('expected session ID lock is missing');
      const identity = identityOf(lock.identity.pid);
      suite.ledger.update(ledger => {
        if (!ledger.terminals.some(row => row.side === machine.side && row.address === expectedTerminal)) ledger.terminals.push({ side: machine.side, address: expectedTerminal });
        if (!ledger.processes.some(row => row.pid === identity.pid && row.start === identity.start)) ledger.processes.push({ ...identity, label: 'relocated-pi', group: false });
      });
      const eventRows = await waitFor('the ID-lock holder reports its Pi session', () => readObserved(suite.pi.observerDir, lock.identity.pid),
        rows => rows.some(row => row.type === 'session_start' && row.sessionId === id && row.hcTerminal === expectedTerminal), deadline(30_000));
      const event = eventRows.find(row => row.type === 'session_start' && row.sessionId === id && row.hcTerminal === expectedTerminal)!;
      if (typeof event.sessionFile !== 'string' || typeof event.cwd !== 'string') throw new Error('Pi session observation is incomplete');
      const observedFile = suite.ownPath(event.sessionFile), observedCwd = suite.ownPath(event.cwd);
      expect(processStartIdentity(lock.identity.pid)).toBe(lock.identity.startIdentity);
      expect((await readFile(`/proc/${lock.identity.pid}/comm`, 'utf8')).trim()).toBe('pi');
      expect(await readlink(`/proc/${lock.identity.pid}/cwd`)).toBe(observedCwd);
      const native = await suite.hc(['get', expectedTerminal, '--json'], machine.side);
      expect(native.exitCode, native.stderr + native.stdout).toBe(0);
      expect(native.json).toMatchObject({ address: expectedTerminal, state: 'live', pid: lock.identity.pid });
      if (placement) {
        const current = home();
        if (!current) throw new Error('relocated home is missing');
        assertNativeLaunch(native.json, await cores.records(), placement,
          machine === hub ? cores.local.namespace : cores.dest.namespace, id, machine.id, current.epoch);
      }
      const lease = await createSessionLeases(join(machine.root, 'herdr')).get(observedFile);
      expect(lease).toMatchObject({ pid: lock.identity.pid, startIdentity: lock.identity.startIdentity });
      const all = await readObserved(suite.pi.observerDir);
      const candidates = [...new Set(all.filter(row => row.type === 'session_start' && row.sessionId === id).map(row => row.pid))];
      const alive = candidates.filter(pid => processStartIdentity(pid) !== null);
      expect(alive).toEqual([lock.identity.pid]);
      const found = { pid: lock.identity.pid, terminal: expectedTerminal, sessionId: id, file: observedFile, cwd: observedCwd };
      await suite.evidence(`v0-owner-${stop}.json`, { owner: found, locks, native: native.json, home: home(), liveSessionPids: alive });
      return found;
    };
    let calls = 0;
    const relocate: RelocateFixture['relocate'] = async (id, target, timingDirection) => {
      const call = ++calls;
      const started = timingDirection ? performance.now() : undefined;
      const result = await suite.invoke(hub.node, [hub.cli, 'roam', 'relocate', id, target, '--json'], hub.env);
      const totalMs = started === undefined ? undefined : performance.now() - started;
      await suite.evidence(`v0-relocate-${call}.json`, result);
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      const reply = JSON.parse(result.stdout) as { ok?: boolean; value?: { moveId?: string | null; terminal?: string; placement?: { file?: string; cwd?: string; sessionId?: string } } };
      expect(reply.ok, result.stdout).toBe(true);
      const value = reply.value, placement = value?.placement;
      if (!value?.terminal || !placement?.file || !placement.cwd || placement.sessionId !== id) throw new Error('relocate reply has no exact session placement');
      if (suite.ownPath(placement.file) !== placement.file || suite.ownPath(placement.cwd) !== placement.cwd) {
        throw new Error('relocate reply placement is not canonical');
      }
      if (timingDirection && totalMs !== undefined) {
        if (!value.moveId) throw new Error('relocate reply has no move ID for timing');
        const steps = readRelocateTimings(join(hub.root, 'roam', 'journal.db'), value.moveId);
        const measurement = summarizeRelocateTiming(timingDirection, value.moveId, totalMs, steps);
        console.log(formatRelocateTiming(measurement));
        await suite.evidence(`R18-move-${timingDirection}.json`, measurement);
        if (callLog) {
          const windows = readRelocateCallWindows(join(hub.root, 'roam', 'journal.db'), value.moveId, steps);
          const callSteps = attributeRelocateCalls(callLog, windows);
          if (!callSteps.some(step => step.counts.length)) throw new Error(`No instrumented calls for ${timingDirection} move`);
          for (const step of callSteps) console.log(formatRelocateCalls(timingDirection, step));
          await suite.evidence(`R18-move-calls-${timingDirection}.json`, { direction: timingDirection, moveId: value.moveId, steps: callSteps });
        }
      }
      return { terminal: value.terminal, file: placement.file, cwd: placement.cwd };
    };
    const gitState: RelocateFixture['gitState'] = async cwd => ({ head: await git(cwd, ['rev-parse', 'HEAD']),
      status: await git(cwd, ['status', '--porcelain=v1', '-uall']), staged: await git(cwd, ['show', ':tracked.txt']),
      working: await readFile(join(cwd, 'tracked.txt'), 'utf8'), untracked: await readFile(join(cwd, 'untracked.txt'), 'utf8') });
    return { hub, box, original, home, owner, relocate, turn, gitState, close };
  } catch (error) { await close(); throw error; }
}
