import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scratchDbPath } from '@spider/db-core/testutil';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { paths } from '@spider/db-core';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import * as deploy from '@spider/roam/deploy-admission';
import { withMaintenanceLock } from '@spider/roam/maintenance';
import * as processIdentity from '../../../subagents/src/process-identity';
import { createHostSessionFixture } from './fixtures/pi-events';
import { registerAdmission, type AdmissionPorts, type AdmissionGate } from '../roam/admission';

let root = '';
const originalRoot = paths.globalRoot;
const gates: AdmissionGate[] = [];
beforeEach(() => {
  root = mkdtempSync(join(dirname(scratchDbPath('admission-retry')), 'admission-retry-'));
  paths.globalRoot = root;
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.spyOn(processIdentity, 'processStartTime').mockReturnValue('posix:fixture');
});
afterEach(async () => {
  vi.useRealTimers();
  for (const gate of gates.splice(0)) await gate.close();
  paths.globalRoot = originalRoot; vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function fixture(lockSessionId: NonNullable<AdmissionPorts['lockSessionId']>) {
  const host = createHostSessionFixture({ cwd: root, sessionId: 'session-1', sessionFile: join(root, 'session.jsonl') });
  const ports: AdmissionPorts = { expectedEpoch: null, lockSessionId, knownParticipant: () => false, warnOnce() {},
    async localMachine() { return 'local.invalid'; }, async lock() { return async () => {}; },
    async load() { return { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }; } };
  const gate = registerAdmission(host.pi as never, ports); gates.push(gate);
  const emit = async (name: string, event: object = {}) => { for (const handler of host.hooks.get(name) ?? []) await handler(event, host.ctx); };
  return { gate, emit, ports };
}
const busy = (code = 'lock-occupied') => Object.assign(new Error('lock unavailable'), { code });

it.each(['lock-occupied', 'lock-owner-uncertain'])('waits for a temporary %s before claiming the session', async code => {
  vi.useFakeTimers();
  let attempts = 0, claims = 0;
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async (_root, work) => {
    if (++attempts < 3) throw busy(code);
    return work();
  });
  const f = fixture(async () => { claims++; return async () => {}; });
  const starting = f.emit('session_start', { reason: 'startup' });
  await vi.advanceTimersByTimeAsync(30_000);
  await starting;
  expect(f.gate.inspect().kind).toBe('ordinary');
  expect(claims).toBe(1);
  expect(attempts).toBe(3);
});

it.each(['acquire', 'ready'] as const)('waits for contention during managed-home %s', async stage => {
  vi.useFakeTimers();
  let attempts = 0, claims = 0, locks = 0, ready = 0;
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async (_root, work) => {
    attempts++;
    if (attempts === (stage === 'acquire' ? 2 : 3)) throw busy();
    return work();
  });
  const f = fixture(async () => { claims++; return async () => {}; });
  const home = { sessionId: 'session-1', machineId: 'local.invalid', epoch: 1, moveId: null,
    updatedAt: 1, state: 'running', destination: null } as const;
  f.ports.v0Lookup = async () => ({ kind: 'managed', home: home as never });
  f.ports.lock = async () => { locks++; return async () => {}; };
  f.ports.v0Ready = async () => { ready++; return { close: async () => {} }; };
  const starting = f.emit('session_start', { reason: 'startup' });
  await vi.advanceTimersByTimeAsync(30_000);
  await starting;
  expect(f.gate.inspect().kind).toBe('ordinary');
  expect([claims, locks, ready]).toEqual([1, 1, 1]);
  expect(attempts).toBe(4);
});

it('refuses after the admission lock remains busy for the bounded wait', async () => {
  vi.useFakeTimers();
  let attempts = 0, claims = 0;
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async () => { attempts++; throw busy(); });
  const f = fixture(async () => { claims++; return async () => {}; });
  const starting = f.emit('session_start', { reason: 'startup' });
  await vi.advanceTimersByTimeAsync(30_001);
  await starting;
  expect(f.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'admission-lock' } });
  expect(attempts).toBeGreaterThan(1);
  expect(claims).toBe(0);
});

it('releases the claimed session if the maintenance lock fails on exit', async () => {
  let attempts = 0, claims = 0, releases = 0;
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async (_root, work) => { attempts++; await work(); throw busy(); });
  const f = fixture(async () => { claims++; return async () => { releases++; }; });
  await f.emit('session_start', { reason: 'startup' });
  expect(f.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'session-id-claim' } });
  expect([attempts, claims, releases]).toEqual([1, 1, 1]);
});

it.each(['invalid-lock-ticket', 'EACCES'])('does not retry an unrelated lock error: %s', async code => {
  let attempts = 0;
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async () => { attempts++; throw busy(code); });
  const f = fixture(async () => async () => {});
  await f.emit('session_start', { reason: 'startup' });
  expect(f.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'admission-lock' } });
  expect(attempts).toBe(1);
});

it('does not retry a refused session claim', async () => {
  let claims = 0;
  const f = fixture(async () => { claims++; throw busy(); });
  await f.emit('session_start', { reason: 'startup' });
  expect(f.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'session-id-claim' } });
  expect(claims).toBe(1);
});

it('does not retry a maintenance denial inside the lock', async () => {
  let checks = 0, claims = 0;
  const actual = deploy.admitDeploy;
  vi.spyOn(deploy, 'admitDeploy').mockImplementation((root, kind, id) => kind === 'session' && ++checks > 1 ? false : actual(root, kind, id));
  const f = fixture(async () => { claims++; return async () => {}; });
  await f.emit('session_start', { reason: 'startup' });
  expect(f.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'admission-state' } });
  expect(claims).toBe(0);
  expect(checks).toBe(2);
});

it('stops waiting when the session shuts down', async () => {
  vi.useFakeTimers();
  let attempts = 0, claims = 0, entered!: () => void;
  const first = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async () => { attempts++; entered(); throw busy(); });
  const f = fixture(async () => { claims++; return async () => {}; });
  const starting = f.emit('session_start', { reason: 'startup' });
  await first;
  await f.emit('session_shutdown', { reason: 'quit' });
  await vi.advanceTimersByTimeAsync(30_000);
  await starting;
  expect(attempts).toBe(1);
  expect(claims).toBe(0);
});

it('claims a session after a real maintenance lock holder releases it', async () => {
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  writeFileSync(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });
  let release!: () => void, entered!: () => void, claims = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const locked = new Promise<void>(resolve => { entered = resolve; });
  const holder = withMaintenanceLock(root, async () => { entered(); await held; });
  await locked;
  const f = fixture(async () => { claims++; return async () => {}; });
  const starting = f.emit('session_start', { reason: 'startup' });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.gate.inspect().kind).toBe('pending');
  } finally { release(); await holder; }
  await starting;
  expect(f.gate.inspect().kind).toBe('ordinary');
  expect(claims).toBe(1);
});

it('does not claim after shutdown while an admission lock is in flight', async () => {
  let release!: () => void, entered!: () => void, claims = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(deploy, 'withDeployAdmission').mockImplementation(async (_root, work) => { entered(); await blocked; return work(); });
  const f = fixture(async () => { claims++; return async () => {}; });
  const starting = f.emit('session_start', { reason: 'startup' });
  await waiting;
  await f.emit('session_shutdown', { reason: 'quit' });
  release(); await starting;
  expect(claims).toBe(0);
});

it('still refuses a second process claiming the same session', async () => {
  const idRoot = join(root, 'identity');
  const probe = async (pid: number) => ({ kind: 'live' as const, startIdentity: pid === 101 ? 'first' : 'second' });
  const makeClaim = (pid: number, startIdentity: string) => async (id: string) => {
    const lock = await claimIdLock(idRoot, id, { pid, startIdentity }, probe, { bootId: async () => 'fixture-boot' });
    return () => lock.release();
  };
  const first = fixture(makeClaim(101, 'first')), second = fixture(makeClaim(102, 'second'));
  await first.emit('session_start', { reason: 'startup' });
  await second.emit('session_start', { reason: 'startup' });
  expect(first.gate.inspect().kind).toBe('ordinary');
  expect(second.gate.inspect()).toMatchObject({ kind: 'blocked', setupFailure: { causeCode: 'session-id-claim' } });
});
