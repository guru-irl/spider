// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { openDb, openDbReadOnly, paths, resolveProjectReadOnlyIn } from '@spider/db-core';
import { processStartIdentity } from '../../src/jobs/handoff.js';
import { inspectIdLock } from '../../src/sessions/id-lock.js';
import { createSessionLeases } from '../../src/sessions/lease.js';
import { readLocal } from '@spider/db-core/roam/local-state';
import type { PlacementV1 } from '@spider/roam/relocate/types';
import type { SessionOutcome, SessionStatus } from '../../../roam/src/relocate/session-stop-types.js';
import { HarnessError } from '../harness/environment.js';
import { observe, readObserved, type ObservedEvent } from '../harness/pi.js';
import { identityAlive, identityOf } from '../harness/resources.js';
import type { InvokeResult, Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import { reopenDeadline, sourceStopCheck, stopReport, stopSample, stopSources } from './roam-stop-evidence.js';
import { mark } from './child-scripts.js';
import { shellQuote } from './payloads/index.js';
import { assertNativeLaunch } from './relocate-assertions.js';
import { linkedFixtureStores, type FixtureStores } from './roam-destination.js';
import { approveFixtureParent, prepareRoamingFixture, type RoamingFixtureMachine as Machine } from './roam-setup.js';

export interface RelocateOwner { pid: number; terminal: string; sessionId: string; file: string; cwd: string }
interface HomeRow { session_id: string; machine_id: string; epoch: number; state: string; destination: string | null; move_id: string | null }
interface GitState { index: Buffer; branch: string; head: string; status: string; staged: string; working: string; untracked: string }
export interface RelocateFixture {
  hub: Machine; box: Machine; original: RelocateOwner;
  home(machine?: Machine): HomeRow | null;
  owner(machine: Machine, terminal: string, sessionId: string, placement?: { file: string; cwd: string }): Promise<RelocateOwner>;
  relocate(sessionId: string, target: string, selector?: string): Promise<{ terminal: string; file: string; cwd: string }>;
  reopen(machine: Machine): Promise<{ terminal: string; file: string; cwd: string }>;
  stores(machine: Machine): FixtureStores;
  agentScratch(machine: Machine): string;
  nativeStores: FixtureStores;
  arrival: string;
  turn(machine: Machine, owner: RelocateOwner, marker: string, answer: string): Promise<ObservedEvent[]>;
  gitState(cwd: string): Promise<GitState>;
  close(): Promise<void>;
}

/** Keep launches and transfers on the recorder. Identity probes still reach the pinned core. */
export async function stageRelocateHubCore(suite: Suite): Promise<string> {
  const hub = suite.ledger.read().cores.find(core => core.side === 'local');
  if (!hub || !suite.cores) throw new Error('Relocation requires the pinned Linux fixture core');
  const wrapper = suite.ownPath(join(suite.root, 'bin', 'relocate-hc'));
  await writeFile(wrapper, `#!/bin/sh
if [ "$#" -eq 3 ] && [ "$3" = --json ]; then
  case "$1/$2" in
    server/status|machine/ls) exec ${shellQuote(hub.hcBinary)} "$@" ;;
  esac
fi
exec ${shellQuote(suite.cores.wrapper)} "$@"
`, { mode: 0o700, flag: 'wx' });
  return wrapper;
}

const SOURCE = ['src', 'relocate-source'] as const;

/** Start real packaged v0 services and a native Pi, but never create its session state. */
export async function relocateFixture(suite: Suite, { hubCoreWrapper, dirtySource = true, freshSource = false, sourceName }: { hubCoreWrapper?: string; dirtySource?: boolean; freshSource?: boolean; sourceName?: string } = {}): Promise<RelocateFixture> {
  const cores = suite.cores;
  if (!cores || process.platform !== 'linux') throw new Error('v0 relocation needs the two owned Linux fixture cores');
  const source = await suite.projectInHome(cores.local.env.HOME, SOURCE);
  const gitEnv = { ...suite.env, GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = async (cwd: string, args: readonly string[]): Promise<string> => {
    const result = await suite.invoke('git', args, gitEnv, cwd);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return result.stdout.trimEnd();
  };
  await writeFile(join(source, '.gitignore'), '.spider/\n');
  await writeFile(join(source, 'tracked.txt'), 'base\n');
  await git(source, ['add', '.gitignore', 'tracked.txt']);
  await git(source, ['commit', '-qm', 'fixture content']);

  const { hub, box, close: closeSetup } = await prepareRoamingFixture(suite, { hubCoreWrapper });
  const receipts: { name: string; result: InvokeResult }[] = [];
  const close = async () => {
    try { await closeSetup(); }
    finally {
      for (const receipt of receipts) await suite.evidence(receipt.name, receipt.result);
    }
  };
  try {
    const arrival = join(await approveFixtureParent(suite, box), SOURCE[1]);
    // No --session, ID, transcript, membership or home is provided here.
    const launch = await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', source, '--',
      '/usr/bin/env', '-u', 'PI_CODING_AGENT_SESSION_DIR', `PI_CODING_AGENT_DIR=${hub.agent}`,
      `SPIDER_GLOBAL_ROOT=${hub.root}`, suite.pi.launcher, ...(sourceName ? ['--name', sourceName] : [])]);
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
      const observer = observe(suite.pi.observerDir, () => owner.pid);
      await observer.waitEvent('agent_settled', row => row.at >= at, deadline(30_000));
      const rows = (await observer.events()).filter(row => row.at >= at);
      expect(rows.some(row => row.type === 'message_end' && row.at >= at && row.role === 'assistant' && JSON.stringify(row.content).includes(answer))).toBe(true);
      expect((await readFile(owner.file, 'utf8')).includes(answer)).toBe(true);
      return rows;
    };
    await turn(hub, original, 'birth', 'ordinary source reply');
    const nativeStores = { project: join(source, '.spider', 'project.db'), repo: join(source, '.git', 'spider', 'repo.db') };
    const before = openDb(join(hub.root, 'spider.db'));
    const project = freshSource ? openDbReadOnly(nativeStores.project) : openDb(nativeStores.project, { fileMustExist: true });
    try {
      expect(before.prepare('SELECT * FROM session_homes WHERE session_id=?').get(sessionId)).toBeUndefined();
      expect(before.prepare('SELECT * FROM roam_locations WHERE session_id=?').get(sessionId)).toBeUndefined();
      if (freshSource) {
        expect(project).toBeUndefined();
        expect(openDbReadOnly(nativeStores.repo)).toBeUndefined();
      } else {
        if (!project) throw new Error('seeded project store is missing');
        expect(project.prepare('SELECT * FROM roam_sessions WHERE session_id=?').get(sessionId)).toBeUndefined();
        expect(project.prepare('SELECT origin_machine FROM sessions WHERE id=?').get(sessionId)).toEqual({ origin_machine: hub.id });
      }
    } finally { project?.close(); before.close(); }
    if (dirtySource) {
      await writeFile(join(source, 'tracked.txt'), 'staged\n'); await git(source, ['add', 'tracked.txt']);
      await writeFile(join(source, 'tracked.txt'), 'working\n'); await writeFile(join(source, 'untracked.txt'), 'untracked fixture\n');
    }

    const home = (machine: Machine = hub): HomeRow | null => {
      const db = openDb(join(machine.root, 'spider.db'), { fileMustExist: true });
      try { return (db.prepare('SELECT session_id,machine_id,epoch,state,destination,move_id FROM session_homes WHERE session_id=?').get(sessionId) as HomeRow | undefined) ?? null; }
      finally { db.close(); }
    };
    let oldPi: { pid: number; startIdentity: string } | undefined;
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
      oldPi = lock.identity;
      return found;
    };
    let calls = 0;
    const control = async (command: 'relocate' | 'start' | 'status' | 'stop', ...args: string[]) => {
      const result = await suite.invoke(hub.node, [hub.cli, 'roam', command, ...args, '--json'], hub.env);
      // Keep evidence writes off the first-return path.
      receipts.push({ name: `v0-${command}-${++calls}.json`, result });
      // The CI archive retains Vitest output, not the source catalog or observer log.
      const returning = suite.story === 'R18-return' && calls === 2;
      if (command === 'relocate' && (calls === 1 || returning) && result.exitCode !== 0) {
        try {
          const { step, moveId } = JSON.parse(result.stdout);
          if (step === 'stop-source') {
            const source = returning ? box : hub;
            const check = sourceStopCheck(source.root, moveId);
            const lock = await inspectIdLock(join(source.root, 'herdr'), sessionId).catch(() => 'unavailable' as const);
            const lockPid = lock === 'unavailable' ? lock : lock?.identity.pid ?? null;
            const targetPid = check === 'unavailable' ? null : check?.pid ?? null;
            const observerPid = returning ? (typeof lockPid === 'number' ? lockPid : targetPid) : original.pid;
            const events = observerPid ? await readObserved(suite.pi.observerDir, observerPid).catch(() => []) : [];
            const start = events.findLast(row => row.type === 'session_start');
            const startedAt = start?.sessionId === sessionId ? start.at : null;
            const shutdownAt = start && startedAt === null ? null
              : events.findLast(row => row.type === 'session_shutdown' && (startedAt === null || row.at >= startedAt))?.at ?? null;
            console.info(`${suite.story} source stop: ${JSON.stringify({ side: source.side, check, lockPid, observerPid,
              startedAt, shutdownAt, ...(!returning && { sourceAlive: identityAlive(sourceIdentity) }) })}`);
          }
        } catch { console.info(`${suite.story} source stop: diagnostics unavailable`); }
      }
      if (command === 'start' || command === 'stop') expect([0, 3], result.stderr + result.stdout).toContain(result.exitCode);
      else expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      return result;
    };
    const launchReply = (stdout: string, id: string) => {
      const reply = JSON.parse(stdout) as { ok?: boolean; value?: { terminal?: string; placement?: { file?: string; cwd?: string; sessionId?: string } } };
      expect(reply.ok, stdout).toBe(true);
      const value = reply.value, placement = value?.placement;
      if (!value?.terminal || !placement?.file || !placement.cwd || placement.sessionId !== id) throw new Error('relocate reply has no exact session placement');
      if (suite.ownPath(placement.file) !== placement.file || suite.ownPath(placement.cwd) !== placement.cwd) {
        throw new Error('relocate reply placement is not canonical');
      }
      return { terminal: value.terminal, file: placement.file, cwd: placement.cwd };
    };
    // Start before the command: publication and even shutdown can finish before
    // the first pending reply. Both moves stop their source under a moving home.
    async function traceStop<T>(epoch: number | null, run: () => Promise<T>): Promise<T> {
      const pi = oldPi;
      if (!pi || suite.story !== 'R18') return run();
      const samples: ReturnType<typeof stopSample>[] = [];
      const sample = () => samples.push(stopSample(hub.root, box, sessionId,
        () => processStartIdentity(pi.pid) === pi.startIdentity));
      sample();
      const timer = setInterval(sample, 250);
      let failed = true;
      try {
        const result = await run();
        failed = false;
        return result;
      } finally {
        clearInterval(timer);
        sample();
        const events = await readObserved(suite.pi.observerDir, pi.pid).catch(() => []);
        const shutdown = events.find(row => row.type === 'session_shutdown' && row.at >= samples[0].at);
        console.info(stopReport(samples, epoch, shutdown?.at ?? null, failed));
      }
    }
    const relocate: RelocateFixture['relocate'] = (id, target, selector) => traceStop(null, async () =>
      launchReply((await control('relocate', selector ?? id, target)).stdout, id));
    const readPlacement = <T>(machine: Machine, use: (catalog: ReturnType<typeof openDb>, placement: PlacementV1) => T): T => {
      const db = openDb(join(machine.root, 'spider.db'), { fileMustExist: true });
      try {
        const placement = readLocal<PlacementV1>(db, 'relocate-managed', sessionId);
        if (placement?.version !== 1) throw new Error('versioned move placement is missing');
        return use(db, placement);
      } finally { db.close(); }
    };
    const reopen: RelocateFixture['reopen'] = async machine => {
      const before = home();
      if (!before) throw new Error('Reopen requires a running home');
      expect(before).toMatchObject({ machine_id: machine.id, state: 'running' });
      const confirm = async (action: 'stop' | 'start', epoch: number) => {
        const result = await control(action, sessionId);
        const reply = JSON.parse(result.stdout) as SessionOutcome;
        const wanted = action === 'stop' ? 'stopped' : 'running';
        const expected = { sessionId, machineId: machine.id, homeEpoch: epoch, homeState: wanted };
        const pending = result.exitCode === 3;
        expect(reply, result.stdout).toMatchObject({ ...expected, code: result.exitCode,
          outcome: pending ? 'pending' : 'complete',
          status: pending ? (action === 'stop' ? 'stop-pending' : 'starting') : wanted });
        const ready = deadline(30_000);
        if (pending) {
          // A committed transition can precede the box proof. Observe the same epoch;
          // never submit the mutation again or accept status from an older transition.
          const confirmed = await waitFor(`the same ${action} confirms ${wanted}`, async () => {
            const { stdout } = await control('status');
            const { sessions } = JSON.parse(stdout) as { sessions: SessionStatus[] };
            return sessions.find(row => row.sessionId === sessionId);
          }, row => row?.status === wanted && row.homeEpoch === epoch, ready, { reconcileMs: 750 }).catch(error => {
            if (error instanceof HarnessError && error.code === 'wait-deadline') {
              throw reopenDeadline(error, action === 'stop' ? stopSources(hub.root, machine, reply) : undefined);
            }
            throw error;
          });
          expect(confirmed).toMatchObject({ ...expected, status: wanted, observedAt: expect.any(Number) });
        }
        expect(home()).toMatchObject({ machine_id: machine.id, epoch, state: wanted });
        return ready;
      };
      await traceStop(before.epoch + 1, () => confirm('stop', before.epoch + 1));
      const admission = await confirm('start', before.epoch + 2);
      const lock = await inspectIdLock(join(machine.root, 'herdr'), sessionId);
      if (!lock) throw new Error('Start did not confirm an ID-lock owner');
      const observed = await observe(suite.pi.observerDir, () => lock.identity.pid)
        .waitEvent('session_start', row => row.sessionId === sessionId, admission);
      const { hcTerminal: terminal } = observed;
      if (typeof terminal !== 'string') throw new Error('Start did not launch a native terminal');
      return readPlacement(machine, (_db, { file, cwd }) => ({ terminal, file, cwd }));
    };
    const stores = (machine: Machine): FixtureStores => readPlacement(machine, (db, placement) => linkedFixtureStores(db, placement.stores));
    const agentScratch = (machine: Machine): string => readPlacement(machine, (db, placement) =>
      paths.scratch('project', resolveProjectReadOnlyIn(db, placement.cwd, placement.sessionId)));
    const gitState: RelocateFixture['gitState'] = async cwd => ({ index: await readFile(join(cwd, '.git', 'index')),
      branch: await git(cwd, ['symbolic-ref', 'HEAD']), head: await git(cwd, ['rev-parse', 'HEAD']),
      status: await git(cwd, ['status', '--porcelain=v1', '-uall']), staged: await git(cwd, ['show', ':tracked.txt']),
      working: await readFile(join(cwd, 'tracked.txt'), 'utf8'), untracked: await readFile(join(cwd, 'untracked.txt'), 'utf8') });
    return { hub, box, original, home, owner, relocate, reopen, turn, gitState, close, arrival, nativeStores, stores, agentScratch };
  } catch (error) { await close(); throw error; }
}
