import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerAutoReload } from '../auto-reload';
import { createProductionHerdrCliPorts } from '../herdr/ports';
import * as resumeApi from '@spider/herdr/sessions/resume';
import * as hcApi from '@spider/herdr/client/hc';
import * as processIdentity from '../../../subagents/src/process-identity';
import * as hostAdmission from '../roam/admission';
import * as superpowers from '@spider/superpowers';
import * as intercomApi from '@spider/intercom';
import spiderExtension from '../extension';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { openDb, paths } from '@spider/db-core';
import { createHostSessionFixture, hostUnitPorts } from './fixtures/pi-events';
import { hostTurnAllowed, hostWorkAllowed, protectAdmissionApi, registerAdmission, type AdmissionPorts } from '../roam/admission';
import { registerHooks } from '../hooks';
import { SessionScheduler } from '../loop/index';
import { createTimeMath } from '../loop/time-math';
import { deployFakes } from '../../../roam/src/__tests__/deploy-fakes';
import * as maintenance from '@spider/roam/maintenance';
import { beginPause, endPause, readPauseGeneration } from '@spider/roam/maintenance';
import * as deployAdmissionApi from '@spider/roam/deploy-admission';
import { admitDeploy, bindLaunch, consumeLaunch, grantLaunch, grantService, readBoundLaunch, readServicePermit, revokePermits, setAdmission, withDeploySpawn } from '@spider/roam/deploy-admission';

const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const action = 'c'.repeat(64);
const jobSecret = Buffer.alloc(32, 7);
const jobHash = createHash('sha256').update(jobSecret).digest('hex');
beforeEach(() => {
  const birth = vi.spyOn(processIdentity, 'processStartTime').mockReturnValue('fixture-birth');
  onTestFinished(() => birth.mockRestore());
});
function fixture(options: { realFlush?: boolean } = {}): string {
  const scratch = join(realpathSync(process.cwd()), '.spider', 'scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'deploy-admission-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (!options.realFlush) {
    const original = fsPromises.open;
    const open = vi.spyOn(fsPromises, 'open').mockImplementation((async (path, flags, mode) => {
      const handle = await original(path, flags, mode);
      if (typeof path === 'string' && (path === root || path.startsWith(root + '/'))) handle.sync = async () => {};
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();
    onTestFinished(() => { open.mockRestore(); syncBuiltinESMExports(); });
  }
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  writeFileSync(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });
  return root;
}
it.each([false, true])('refuses to pause an unenrolled install without creating state (roam directory=%s)', async hasRoam => {
  const scratch = join(realpathSync(process.cwd()), '.spider', 'scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'deploy-unenrolled-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (hasRoam) mkdirSync(join(root, 'roam'), { mode: 0o700 });
  await expect(beginPause(root, run)).rejects.toThrow('Maintenance pause requires an enrolled roaming install');
  expect(readdirSync(root)).toEqual(hasRoam ? ['roam'] : []);
  if (hasRoam) expect(readdirSync(join(root, 'roam'))).toEqual([]);
});
it('closes work and invalidates a prior resume offer across generations', async () => {
  const root = fixture();
  expect(admitDeploy(root, 'work')).toBe(true);
  await setAdmission(root, run, 'closed');
  expect(admitDeploy(root, 'work')).toBe(false);
  await beginPause(root, run);
  await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash);
  expect(admitDeploy(root, 'resume', session)).toBe(false);
  await endPause(root, run);
  expect(admitDeploy(root, 'resume', session)).toBe(false);
  expect(admitDeploy(root, 'work')).toBe(false);
  await beginPause(root, run);
  await endPause(root, run);
  expect(admitDeploy(root, 'resume', session)).toBe(false);
  expect(admitDeploy(root, 'work')).toBe(false);
});
it('queued starts cannot cross generations', async () => {
  const root = fixture();
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  let resumeSpawns = 0;
  await setAdmission(root, run, 'closed');
  await setAdmission(root, run, 'normal');
  await expect(withDeploySpawn(root, session, generation, async () => { resumeSpawns++; })).rejects.toThrow();
  expect(resumeSpawns).toBe(0);
});
it('rejects a Herdr offer generated before a completed pause', async () => {
  const root = fixture();
  const terminal = { coreId: 'core', terminalId: 'term', address: 'term', socket: join(root, 'socket'), sessionNamespace: 'fixture' };
  const hc = vi.spyOn(hcApi, 'createHcClient').mockReturnValue({ caller: async () => terminal, dispose: async () => {} } as never);
  const offer = vi.spyOn(resumeApi, 'offerResume').mockResolvedValue({ terminal, sessionId: session, sessionFile: join(root, 'session.jsonl'), cwd: root, name: null, argv: [], environment: { agentDirectory: root, extensionArguments: [] } } as never);
  const isolated = { processInventory: () => ({} as ReturnType<typeof import('../herdr/process-inventory').createProcessInventory>) };
  const original = createProductionHerdrCliPorts(root, { ...process.env, SPIDER_GLOBAL_ROOT: root }, {}, {}, isolated);
  let stale: ReturnType<typeof createProductionHerdrCliPorts> | undefined;
  onTestFinished(async () => { await original.dispose(); await stale?.dispose(); hc.mockRestore(); offer.mockRestore(); });
  const request = { config: { globalRoot: root, agentDirectory: root, core: { binary: '/fixture/hc' }, resume: 'offer' }, configPath: join(root, 'config.json') } as never;
  const shell = await original.resumeOffer!(request);
  const captured = /SPIDER_HERDR_RESUME_GENERATION=([0-9]+)/.exec(shell)?.[1];
  expect(captured).toBe('0');
  await setAdmission(root, run, 'roster');
  expect(await original.resumeOffer!(request)).toBe(resumeApi.resumeWatchShell(join(root, 'herdr'), terminal as never));
  await setAdmission(root, run, 'normal');
  await beginPause(root, run); await endPause(root, run);
  stale = createProductionHerdrCliPorts(root, { ...process.env, SPIDER_GLOBAL_ROOT: root, SPIDER_HERDR_RESUME_GENERATION: captured }, {}, {}, isolated);
  await expect(stale.resume!(request, { sessionId: session, file: join(root, 'session.jsonl'), cwd: root } as never)).rejects.toThrow(/maintenance|resume/i);
});
it('refuses ordinary shell resume without consuming a deploy grant', async () => {
  const root = fixture(), file = join(root, 'session.jsonl');
  writeFileSync(file, 'fixture', { mode: 0o600 });
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const production = createProductionHerdrCliPorts(root, { SPIDER_GLOBAL_ROOT: root, SPIDER_HERDR_RESUME_GENERATION: '0' }, {}, {}, {
    processInventory: () => { throw new Error('unexpected fixture inventory access'); },
  });
  onTestFinished(() => production.dispose());
  const request = { config: { globalRoot: root, agentDirectory: root, core: { binary: '/fixture/hc' } }, configPath: join(root, 'config.json') } as never;
  await expect(production.resume!(request, { sessionId: session, file, cwd: root } as never)).rejects.toMatchObject({ code: 'maintenance-paused' });
  expect(await consumeLaunch(root, session, jobSecret)).toMatchObject({ permit: { run, generation: 0, session, action } });
});

function credentialFile(root: string, value: string): string {
  const dir = join(root, 'roam', 'deploy', 'runs', run, action, 'act');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `launch-${randomBytes(16).toString('hex')}.token`);
  writeFileSync(file, value, { mode: 0o600, flag: 'wx' });
  return file;
}
function interactiveHost(root: string, id = session) {
  const oldRoot = paths.globalRoot, notices: string[] = [];
  paths.globalRoot = root;
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const abort = vi.fn();
  const host = createHostSessionFixture({ cwd: root, sessionId: id, sessionFile: join(root, 'session.jsonl'), notify: text => notices.push(text), abort });
  const ports: AdmissionPorts = {
    expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }),
    lock: async () => async () => {},
  };
  const shutdown = vi.fn();
  Object.assign(host.ctx, { shutdown });
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports, undefined, null);
  onTestFinished(() => gate.close());
  const emit = async (name: string, value: object = {}) => {
    let result: unknown;
    for (const handler of host.hooks.get(name) ?? []) { const next = await handler(value, host.ctx); if (next !== undefined) result = next; }
    return result;
  };
  return { gate, emit, abort, notices, shutdown };
}
it.each(['closed', 'services', 'pause'] as const)('keeps a previously admitted process on reload during %s', async mode => {
  const root = fixture(), prior = interactiveHost(root);
  await prior.emit('session_start', { reason: 'startup' });
  expect(prior.gate.inspect().kind).toBe('ordinary');
  if (mode === 'pause') await beginPause(root, run);
  else await setAdmission(root, run, mode);
  await prior.emit('session_shutdown', { reason: 'reload' });
  const next = interactiveHost(root);
  await next.emit('session_start', { reason: 'reload' });
  expect(next.shutdown).not.toHaveBeenCalled();
  expect(next.gate.inspect().kind).toBe('ordinary');
  expect(await next.emit('input', { text: 'new work' })).toEqual({ action: 'handled' });
  expect(hostWorkAllowed(next.gate)).toBe(false);
});
it.each(['birth', 'session', 'startup'])('does not transfer reload admission to a different %s', async changed => {
  const root = fixture(), prior = interactiveHost(root);
  await prior.emit('session_start', { reason: 'startup' });
  await setAdmission(root, run, 'closed');
  await prior.emit('session_shutdown', { reason: 'reload' });
  if (changed === 'birth') vi.mocked(processIdentity.processStartTime).mockReturnValue('later-birth');
  const next = interactiveHost(root, changed === 'session' ? run : session);
  await next.emit('session_start', { reason: changed === 'startup' ? 'startup' : 'reload' });
  expect(next.shutdown).toHaveBeenCalledOnce();
  expect(next.gate.inspect().kind).toBe('blocked');
});
it('admits a roster reload by its bound process without a new launch token', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing launch');
  await bindLaunch(root, session, `${action}.${claim.token}`, { pid: process.pid, birth: 'fixture-birth' });
  const next = interactiveHost(root);
  await next.emit('session_start', { reason: 'reload' });
  expect(next.shutdown).not.toHaveBeenCalled();
  expect(next.gate.inspect().kind).toBe('ordinary');
  expect(hostWorkAllowed(next.gate)).toBe(false);
});
it.each(['closed', 'pause'])('fences direct Pi actions during %s', async mode => {
  const root = fixture(), { emit, abort } = interactiveHost(root);
  await emit('session_start', { reason: 'startup' });
  const bash = { command: 'pwd', excludeFromContext: false, cwd: root };
  expect(await emit('user_bash', bash)).toBeUndefined();
  await emit('before_agent_start');
  if (mode === 'closed') await setAdmission(root, run, 'closed');
  else await beginPause(root, run);
  expect(await emit('session_before_compact')).toBeUndefined(); // Overflow in the admitted turn.
  await expect(emit('user_bash', bash)).rejects.toMatchObject({ code: 'SPIDER_ADMISSION_CLOSED', message: expect.stringContaining(run) });
  await emit('agent_end');
  expect.soft(await emit('cache_warming_decision')).toEqual({ action: 'stop' });
  for (const event of ['session_before_tree', 'session_before_fork', 'session_before_compact']) {
    expect.soft(await emit(event), event).toEqual({ cancel: true });
  }
  await emit('turn_start');
  expect(abort).toHaveBeenCalledOnce();
});
it('handles interactive input during maintenance instead of queuing it', async () => {
  const root = fixture(), { emit, notices, abort } = interactiveHost(root);
  await emit('session_start', { reason: 'startup' });
  await setAdmission(root, run, 'closed');
  expect(await emit('input', { text: 'do work', source: 'interactive' })).toEqual({ action: 'handled' });
  expect(notices.some(text => text.includes(run) && /maintenance/i.test(text))).toBe(true);
  await setAdmission(root, run, 'normal');
  expect(await emit('input', { text: 'next', source: 'interactive' })).toBeUndefined();
  await beginPause(root, run);
  await endPause(root, run);
  await emit('before_agent_start', { messageType: 'user', prompt: 'next' });
  expect(abort).toHaveBeenCalledOnce();
});
it.each(['missing roam directory', 'missing global root'])('admits a standalone installation with %s', async missing => {
  const parent = fixture(), root = missing === 'missing global root' ? join(parent, 'fresh') : parent, oldRoot = paths.globalRoot;
  if (root === parent) rmSync(join(root, 'roam'), { recursive: true });
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  const ports: AdmissionPorts = {
    expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }),
    lock: async () => async () => {},
  };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  expect(gate.inspect().kind).toBe('ordinary');
  expect(admitDeploy(root, 'work')).toBe(true);
});
it('does not create roaming state for native startup and Ledger open', async () => {
  const parent = fixture(), root = join(parent, 'native'), oldRoot = paths.globalRoot;
  mkdirSync(root, { mode: 0o700 }); paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const ledgerOpen = vi.fn(() => { const db = openDb(join(root, 'ledger.db')); db.close(); return undefined; });
  const admissionPorts: AdmissionPorts = { expectedEpoch: null, setContext() {}, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const ports = vi.spyOn(hostAdmission, 'createAdmissionPorts').mockReturnValue(admissionPorts as never);
  onTestFinished(() => { ports.mockRestore(); paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  await spiderExtension(host.pi as never, { ...hostUnitPorts, ledger: { open: ledgerOpen } });
  expect(existsSync(join(root, 'roam'))).toBe(false);
  const starts = host.hooks.get('session_start')!;
  await starts[0]({ reason: 'startup' }, host.ctx);
  expect(existsSync(join(root, 'roam'))).toBe(false);
  await starts[2]({ reason: 'startup' }, host.ctx);
  expect(ledgerOpen).toHaveBeenCalledOnce();
  expect(existsSync(join(root, 'ledger.db'))).toBe(true);
  expect(existsSync(join(root, 'roam'))).toBe(false);
});
it('applies the next work check after native startup becomes enrolled', async () => {
  const parent = fixture(), root = join(parent, 'native'), oldRoot = paths.globalRoot;
  mkdirSync(root, { mode: 0o700 }); paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const notices: string[] = [], abort = vi.fn();
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl'), abort, notify: text => notices.push(text) });
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  const emit = async (name: string, value: object = {}) => {
    let result: unknown;
    for (const handler of host.hooks.get(name) ?? []) { const next = await handler(value, host.ctx); if (next !== undefined) result = next; }
    return result;
  };
  await emit('session_start', { reason: 'startup' });
  expect(await emit('input', { text: 'first' })).toBeUndefined();
  expect(existsSync(join(root, 'roam'))).toBe(false);
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  writeFileSync(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });
  await setAdmission(root, run, 'closed');
  await emit('before_agent_start');
  expect(abort).toHaveBeenCalledOnce();
  expect(await emit('input', { text: 'second' })).toEqual({ action: 'handled' });
  expect(notices.some(text => text.includes(run) && /maintenance/i.test(text))).toBe(true);
});
it('does not prepare global guidance before admission during maintenance', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0'); vi.stubEnv('VITEST', 'false');
  const guidance = vi.spyOn(superpowers, 'prepareManagedGuidance').mockImplementation(() => {});
  onTestFinished(() => { guidance.mockRestore(); paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await setAdmission(root, run, 'closed');
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  await spiderExtension(host.pi as never, hostUnitPorts);
  expect(guidance).not.toHaveBeenCalled();
});
it('does not reopen the parent ledger after the work fence closes', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const opens = vi.fn(() => undefined);
  const admissionPorts: AdmissionPorts = { expectedEpoch: null, setContext() {}, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const ports = vi.spyOn(hostAdmission, 'createAdmissionPorts').mockReturnValue(admissionPorts as never);
  onTestFinished(() => { ports.mockRestore(); paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  await spiderExtension(host.pi as never, { ...hostUnitPorts, ledger: { open: opens } });
  const starts = host.hooks.get('session_start')!;
  await starts[0]({ reason: 'startup' }, host.ctx); await starts[2]({ reason: 'startup' }, host.ctx);
  expect(opens).toHaveBeenCalledOnce();
  await setAdmission(root, run, 'closed');
  await starts[2]({ reason: 'reload' }, host.ctx);
  expect(opens).toHaveBeenCalledOnce();
  const turn = host.hooks.get('before_agent_start')!;
  await turn[0]({}, host.ctx); await turn[1]({}, host.ctx);
  expect(opens).toHaveBeenCalledOnce();
  await setAdmission(root, run, 'normal');
  await turn[0]({}, host.ctx); await turn[1]({}, host.ctx);
  expect(opens).toHaveBeenCalledTimes(2);
});
it('does not start an intercom broker from a refused session', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0'); vi.stubEnv('PI_CODING_AGENT_DIR', root);
  const broker = vi.fn(async () => {});
  const admissionPorts: AdmissionPorts = { expectedEpoch: null, setContext() {}, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const ports = vi.spyOn(hostAdmission, 'createAdmissionPorts').mockReturnValue(admissionPorts as never);
  onTestFinished(() => { vi.useRealTimers(); ports.mockRestore(); paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await setAdmission(root, run, 'closed');
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  Object.assign(host.ctx, { shutdown() {} });
  await spiderExtension(host.pi as never, { ...hostUnitPorts, intercomBroker: broker });
  onTestFinished(async () => { for (const handler of host.hooks.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, host.ctx); });
  vi.useFakeTimers();
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(broker).not.toHaveBeenCalled();
});
it('rechecks admission when a queued intercom broker start runs', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  let broker: intercomApi.IntercomBrokerPort | undefined;
  const intercom = vi.spyOn(intercomApi, 'registerIntercomOnce').mockImplementation((_pi, port) => {
    broker = port;
    return { observeDelivery() {}, hasPendingInboundAsks: () => false, setAccent() {} };
  });
  onTestFinished(() => { intercom.mockRestore(); paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  await spiderExtension(host.pi as never, { ...hostUnitPorts, intercomBroker: connect => connect() });
  expect(broker).toBeDefined();
  const launched = vi.fn(async () => {});
  await setAdmission(root, run, 'closed');
  await expect(broker!(launched)).rejects.toThrow('maintenance-paused');
  expect(launched).not.toHaveBeenCalled();
  await setAdmission(root, run, 'normal');
  await broker!(launched);
  expect(launched).toHaveBeenCalledOnce();
});
it('refuses host initialization before opening a writer during maintenance', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  let writerOpens = 0;
  const ports: AdmissionPorts = {
    expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => { writerOpens++; return { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }; },
    lock: async () => { writerOpens++; return async () => {}; },
  };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  const guarded = protectAdmissionApi(host.pi as unknown as ExtensionAPI, gate);
  guarded.on('session_start', () => { writerOpens++; });
  await beginPause(root, run);
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  expect(writerOpens).toBe(0);
  expect(gate.inspect().kind).toBe('blocked');
});
it('does not open a startup diagnostic writer after discovery crosses closure', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  let diagnostics = 0;
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => { await setAdmission(root, run, 'closed'); return { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }; },
    setupDiagnostic: () => { diagnostics++; }, lock: async () => async () => {} };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  expect(diagnostics).toBe(0);
  expect(gate.inspect().kind).toBe('blocked');
});
function reloadFixture() {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const pi = { on() {}, registerCommand(name: string, value: any) { commands.set(name, value); }, sendUserMessage() {} };
  const reload = vi.fn(async () => {}), notify = vi.fn();
  const ctx = { mode: 'tui', hasUI: true, cwd: root, isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify, getEditorText: () => '' }, sessionManager: { getSessionId: () => session, getEntries: () => [] }, reload };
  registerAutoReload(pi as never, { identity: { sha: 'aaaaaaa', dirty: false, builtAt: '2026-01-01T00:00:00.000Z', version: '0.1.0' }, url: pathToFileURL(join(root, 'extension.js')).href },
    () => true, () => true, () => false, undefined, undefined, () => ({ kind: 'ok' }));
  return { root, reload, notify, issue: () => commands.get('spider-reload')!.handler('', ctx) };
}
it('lets initialization reacquire admission after starting reload',async()=>{
  const {root,reload,issue}=reloadFixture();
  // The replacement extension takes the same lock before reload can resolve.
  reload.mockImplementationOnce(()=>maintenance.withMaintenanceLock(root,async()=>{}));
  await issue();expect(reload).toHaveBeenCalledOnce();
});
it('holds reload during restricted reopening after marker removal', async () => {
  const { root, reload, issue } = reloadFixture();
  await setAdmission(root, run, 'closed');
  await setAdmission(root, run, 'services');
  await issue();
  expect(reload).not.toHaveBeenCalled();
});
it('rechecks a queued reload after admission closes under the lock', async () => {
  const { root, reload, issue, notify } = reloadFixture();
  let queued: Promise<void> | undefined;
  const publish = maintenance.publishNextMaintenanceGeneration;
  const closing = vi.spyOn(maintenance, 'publishNextMaintenanceGeneration').mockImplementationOnce((dir, write) => {
    // setAdmission owns the lock but its new generation is not visible yet.
    queued = issue();
    return publish(dir, write);
  });
  onTestFinished(() => closing.mockRestore());
  await setAdmission(root, run, 'closed');
  expect(queued).toBeDefined();
  await queued;
  expect(notify).toHaveBeenCalledWith("Reload unavailable during maintenance.", "info");
  expect(reload).not.toHaveBeenCalled();
  await setAdmission(root, run, 'normal');
  await issue();
  expect(reload).toHaveBeenCalledOnce();
});
it('holds a due scheduled turn while admission is closed', async () => {
  const root = fixture();
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const sendUserMessage = vi.fn(), pi = { sendUserMessage, appendEntry() {} } as unknown as ExtensionAPI;
  const gate = { inspect: () => ({ kind: 'ordinary' as const, home: null, blockers: [] }) };
  const scheduler = new SessionScheduler(pi, createTimeMath(), () => hostWorkAllowed(gate as never, root));
  onTestFinished(() => { scheduler.shutdown(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  vi.useFakeTimers();
  const ctx = { mode: 'tui', isIdle: () => true, ui: { notify() {} }, sessionManager: { getSessionId: () => session } } as never;
  await scheduler.schedule({ delaySeconds: 60, prompt: 'later' }, ctx);
  await setAdmission(root, run, 'closed');
  vi.advanceTimersByTime(60_000);
  expect(sendUserMessage).not.toHaveBeenCalled();
  expect(scheduler.listTriggers()).toEqual([expect.objectContaining({ state: 'due' })]);
});
it('does not dispatch host commands during maintenance', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; onTestFinished(() => { paths.globalRoot = oldRoot; });
  const commands = new Map<string, { handler: (...args: any[]) => unknown }>();
  const pi = { registerCommand(name: string, value: any) { commands.set(name, value); } } as unknown as ExtensionAPI;
  const gate = { inspect: () => ({ kind: 'ordinary' as const, home: null, blockers: [] }) };
  const guarded = protectAdmissionApi(pi, gate as never);
  let starts = 0;
  guarded.registerCommand('write', { description: 'fixture', handler: async () => { starts++; } });
  await setAdmission(root, run, 'closed');
  await commands.get('write')!.handler('', { hasUI: true, ui: { notify() {} } });
  expect(starts).toBe(0);
});
it('preserves host event errors when admission is open', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; onTestFinished(() => { paths.globalRoot = oldRoot; });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  const gate = { inspect: () => ({ kind: 'ordinary' as const, home: null, blockers: [] }) };
  const guarded = protectAdmissionApi(host.pi as unknown as ExtensionAPI, gate as never);
  guarded.on('session_start', async () => { throw Error('fixture event failed'); });
  const handler = host.hooks.get('session_start')![0];
  await expect(handler({ reason: 'startup' }, host.ctx)).rejects.toThrow('fixture event failed');
});
it('allows an already admitted turn to finish its tool call during pause', async () => {
  const root = fixture();
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  const gate = { inspect: () => ({ kind: 'ordinary' as const, home: null, blockers: [] }), turnAdmitted: () => true };
  registerHooks(host.pi, undefined, () => hostTurnAllowed(gate as never, root));
  await setAdmission(root, run, 'closed');
  for (const handler of host.hooks.get('tool_call') ?? []) expect(await handler({ toolName: 'read', input: {} }, host.ctx)).toBeUndefined();
  expect(hostWorkAllowed(gate as never, root)).toBe(false);
});
it('drains an active turn without admitting its next turn', async () => {
  const root = fixture(), oldRoot = paths.globalRoot, abort = vi.fn();
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl'), abort });
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  registerHooks(host.pi, undefined, () => hostTurnAllowed(gate, root));
  const emit = async (name: string, value: object = {}) => {
    let result: unknown;
    for (const handler of host.hooks.get(name) ?? []) { const next = await handler(value, host.ctx); if (next !== undefined) result = next; }
    return result;
  };
  await emit('session_start', { reason: 'startup' });
  await emit('input', { text: 'start' }); await emit('before_agent_start'); await emit('turn_start');
  await setAdmission(root, run, 'closed');
  expect(await emit('tool_call', { toolName: 'read', input: {} })).toBeUndefined();
  expect(abort).not.toHaveBeenCalled();
  await emit('turn_end'); await emit('turn_start');
  expect(abort).not.toHaveBeenCalled();
  expect(await emit('tool_call', { toolName: 'read', input: {} })).toBeUndefined();
  await emit('agent_end');
  expect(await emit('input', { text: 'next' })).toEqual({ action: 'handled' });
  await emit('before_agent_start');
  expect(abort).toHaveBeenCalledOnce();
  expect(await emit('tool_call', { toolName: 'read', input: {} })).toMatchObject({ block: true });
});
it('lets an existing child drain but refuses a child starting during pause', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '1');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  const ports: AdmissionPorts = {
    expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {},
  };
  const abort = vi.fn();
  const prior = createHostSessionFixture({ cwd: root, sessionId: session, abort });
  const running = registerAdmission(prior.pi as unknown as ExtensionAPI, ports);
  for (const handler of prior.hooks.get('before_agent_start') ?? []) await handler({}, prior.ctx);
  await setAdmission(root, run, 'closed');
  expect(hostTurnAllowed(running, root)).toBe(true);
  for (const handler of prior.hooks.get('agent_end') ?? []) await handler({}, prior.ctx);
  expect(hostTurnAllowed(running, root)).toBe(false);
  for (const handler of prior.hooks.get('before_agent_start') ?? []) await handler({}, prior.ctx);
  expect(abort).toHaveBeenCalledOnce();
  const notices: string[] = [], shutdown = vi.fn();
  const later = createHostSessionFixture({ cwd: root, sessionId: session, notify: text => notices.push(text) });
  Object.assign(later.ctx, { shutdown });
  const refused = registerAdmission(later.pi as unknown as ExtensionAPI, ports);
  expect(hostTurnAllowed(refused, root)).toBe(false);
  for (const handler of later.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, later.ctx);
  expect(shutdown).toHaveBeenCalledOnce();
  expect(notices.some(text => text.includes(run) && /maintenance/i.test(text))).toBe(true);
});
it('fails closed if the admission record is replaced during a read', async () => {
  const root = fixture();
  await setAdmission(root, run, 'closed'); await setAdmission(root, run, 'normal');
  const file = join(root, 'roam', 'deploy-admission.json');
  const open = fs.openSync, read = fs.readSync; let selected = -1, replaced = false;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((path: any, ...args: any[]) => {
    const fd = (open as any)(path, ...args);
    if (path === file) selected = fd;
    return fd;
  }) as typeof fs.openSync);
  const readSpy = vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, ...args: any[]) => {
    const count = (read as any)(fd, ...args);
    if (fd === selected && !replaced && count > 0) {
      replaced = true; renameSync(file, file + '.old');
      writeFileSync(file, JSON.stringify({ version: 1, run, generation: 1, mode: 'normal' }), { mode: 0o600 });
    }
    return count;
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  onTestFinished(() => { openSpy.mockRestore(); readSpy.mockRestore(); syncBuiltinESMExports(); });
  expect(admitDeploy(root, 'work')).toBe(false);
  expect(replaced).toBe(true);
});
it('fails closed on duplicate fields in persisted admission state', async () => {
  const root = fixture();
  await setAdmission(root, run, 'closed');
  const file = join(root, 'roam', 'deploy-admission.json');
  writeFileSync(file + '.new', `{"version":1,"run":"${run}","generation":1,"mode":"closed","mode":"normal"}`, { mode: 0o600, flag: 'wx' });
  renameSync(file + '.new', file);
  expect(admitDeploy(root, 'work')).toBe(false);
  await expect(setAdmission(root, run, 'normal')).rejects.toThrow();
});
it('refuses a session grant while admission is closed', async () => {
  const root = fixture();
  expect(deployFakes().effects).toEqual([]);
  await beginPause(root, run);
  await setAdmission(root, run, 'closed');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await expect(grantLaunch(root, { run, generation, session, action }, jobHash)).rejects.toThrow();
});
it('refuses launch and service grants if the maintenance marker is malformed', async () => {
  const root = fixture();
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  const marker = join(root, 'roam', 'maintenance.json');
  writeFileSync(marker + '.new', '{', { mode: 0o600, flag: 'wx' }); renameSync(marker + '.new', marker);
  await expect(grantLaunch(root, { run, generation, session, action }, jobHash)).rejects.toThrow();
  await expect(grantService(root, { run, generation, mode: 'supervisor', label: 'spider.service', definitionSha256: 'd'.repeat(64) })).rejects.toThrow();
});
it('consumes a named session grant only once', async () => {
  const root = fixture();
  await beginPause(root, run);
  await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  const permit = { run, generation, session, action };
  await grantLaunch(root, permit, jobHash);
  await endPause(root, run);
  expect(admitDeploy(root, 'session', session)).toBe(false);
  const claim = await consumeLaunch(root, session, jobSecret) as unknown as { permit: typeof permit; token: string };
  expect(claim.permit).toEqual(permit);
  expect(claim.token).toMatch(/^[a-f0-9]{64}$/);
  const stored = readFileSync(join(root, 'roam', 'deploy-admission', 'consumed', action + '.json'), 'utf8');
  expect(stored).not.toContain(claim.token);
  expect(admitDeploy(root, 'session', session)).toBe(false);
  expect(await consumeLaunch(root, session, jobSecret)).toBeNull();
  await expect(grantLaunch(root, permit, jobHash)).rejects.toThrow();
});
it('binds one token to its intended process and refuses missing, wrong and replayed tokens', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  const claim = await consumeLaunch(root, session, jobSecret) as unknown as { permit: unknown; token: string };
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const start = async (id: string, value?: string) => {
    if (value === undefined) delete process.env.SPIDER_DEPLOY_LAUNCH_FILE; else process.env.SPIDER_DEPLOY_LAUNCH_FILE = credentialFile(root, value);
    const notices: string[] = [], shutdown = vi.fn();
    const host = createHostSessionFixture({ cwd: root, sessionId: id, sessionFile: join(root, 'session.jsonl'), notify: text => notices.push(text) });
    Object.assign(host.ctx, { shutdown });
    const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
    onTestFinished(() => gate.close());
    expect(process.env.SPIDER_DEPLOY_LAUNCH_FILE).toBeUndefined();
    for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
    return { gate, shutdown, notices };
  };
  const none = await start(session);
  expect(none.gate.inspect().kind).toBe('blocked'); expect(none.shutdown).toHaveBeenCalledOnce();
  const wrong = await start(session, `${action}.${'f'.repeat(64)}`);
  expect(wrong.gate.inspect().kind).toBe('blocked'); expect(wrong.shutdown).toHaveBeenCalledOnce();
  const other = await start('dddddddd-dddd-4ddd-8ddd-dddddddddddd', `${action}.${claim.token}`);
  expect(other.gate.inspect().kind).toBe('blocked'); expect(other.shutdown).toHaveBeenCalledOnce();
  const accepted = await start(session, `${action}.${claim.token}`);
  expect(accepted.gate.inspect().kind).toBe('ordinary');
  expect(accepted.shutdown).not.toHaveBeenCalled();
  expect(readBoundLaunch(root, action)).toMatchObject({ permit: { run, generation, session, action }, pid: process.pid, birth: 'fixture-birth', session });
  vi.mocked(processIdentity.processStartTime).mockReturnValueOnce('different-birth');
  expect(admitDeploy(root, 'session', session)).toBe(false);
  const bound = readFileSync(join(root, 'roam', 'deploy-admission', 'bound', action + '.json'), 'utf8');
  expect(bound).not.toContain(claim.token);
  const replay = await start(session, `${action}.${claim.token}`);
  expect(replay.gate.inspect().kind).toBe('blocked'); expect(replay.shutdown).toHaveBeenCalledOnce();
  expect(replay.notices.some(text => text.includes(run) && /maintenance/i.test(text))).toBe(true);
});
it('binds a consumed token to only one concurrent claimant', async () => {
  const root = fixture();
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw new Error('claim unavailable');
  const credential = `${action}.${claim.token}`;
  const results = await Promise.all([
    bindLaunch(root, session, credential, { pid: 101, birth: 'birth-one' }),
    bindLaunch(root, session, credential, { pid: 102, birth: 'birth-two' }),
  ]);
  const bound = results.filter(value => value !== null);
  expect(bound).toHaveLength(1);
  expect(readBoundLaunch(root, action)).toEqual(bound[0]);
});
it('fails closed if a bound-owner move is interrupted', async () => {
  const root = fixture({ realFlush: true });
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw new Error('claim unavailable');
  const target = join(root, 'roam', 'deploy-admission', 'bound', action + '.json');
  const original = fsPromises.rename;
  const move = vi.spyOn(fsPromises, 'rename').mockImplementation((async (from, to) => {
    if (to === target) throw Error('fixture move failed');
    return original(from, to);
  }) as typeof fsPromises.rename);
  syncBuiltinESMExports();
  onTestFinished(() => { move.mockRestore(); syncBuiltinESMExports(); });
  const credential = `${action}.${claim.token}`, identity = { pid: process.pid, birth: 'fixture-birth' };
  await expect(bindLaunch(root, session, credential, identity)).rejects.toThrow('fixture move failed');
  expect(await bindLaunch(root, session, credential, identity)).toBeNull();
  expect(JSON.parse(readFileSync(join(root,'roam/deploy-admission/consumed',action+'.json'),'utf8')).revoked).toBe(true);
  expect(readBoundLaunch(root, action)).toBeNull();
  expect(admitDeploy(root, 'session', session)).toBe(false);
  const stored = readFileSync(join(root, 'roam', 'deploy-admission', 'consumed', action + '.json'), 'utf8');
  expect(stored).not.toContain(claim.token);
});
it('refuses and exits when a launch token belongs to an earlier generation', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  const claim = await consumeLaunch(root, session, jobSecret) as unknown as { token: string };
  await beginPause(root, run); await setAdmission(root, run, 'roster'); await endPause(root, run);
  expect(readPauseGeneration(root)).not.toBe(generation);
  process.env.SPIDER_DEPLOY_LAUNCH_FILE = credentialFile(root, `${action}.${claim.token}`);
  const notices: string[] = [], shutdown = vi.fn();
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl'), notify: text => notices.push(text) });
  Object.assign(host.ctx, { shutdown });
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  expect(process.env.SPIDER_DEPLOY_LAUNCH_FILE).toBeUndefined();
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  expect(gate.inspect().kind).toBe('blocked'); expect(shutdown).toHaveBeenCalledOnce();
  expect(notices.some(text => text.includes(run) && /maintenance/i.test(text))).toBe(true);
  expect(readBoundLaunch(root, action)).toBeNull();
});
it('holds pause until the last spawn but not for the child lifetime', async () => {
  const root = fixture();
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  let entered!: () => void, release!: () => void, waiting!: () => void, finishChild!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const finishSpawn = new Promise<void>(resolve => { release = resolve; });
  const lockWaiting = new Promise<void>(resolve => { waiting = resolve; });
  const childLifetime = new Promise<void>(resolve => { finishChild = resolve; });
  const timer = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
    if (ms === 5000) waiting();
    return timer(fn, ms, ...args);
  }) as typeof globalThis.setTimeout);
  const spawn = withDeploySpawn(root, session, generation, async () => { entered(); await finishSpawn; return { childLifetime }; }, jobSecret);
  let pause: Promise<unknown> | undefined;
  onTestFinished(async () => { release(); finishChild(); await spawn.catch(() => {}); await pause?.catch(() => {}); spy.mockRestore(); });
  await started;
  pause = beginPause(root, run);
  expect(await Promise.race([lockWaiting.then(() => 'waiting'), pause.then(() => 'paused')])).toBe('waiting');
  release();
  expect((await spawn).childLifetime).toBe(childLifetime);
  await pause;
  finishChild();
});
it('does not publish an incomplete launch permit on write failure', async () => {
  const root = fixture({ realFlush: true });
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  const original = fsPromises.open; let failed = false;
  const spy = vi.spyOn(fsPromises, 'open').mockImplementation((async (path, flags, mode) => {
    const handle = await original(path, flags, mode);
    if (!failed && typeof path === 'string' && path.includes('/permits/') && flags === 'wx') {
      failed = true; handle.writeFile = async () => { throw Error('fixture write failed'); };
    }
    return handle;
  }) as typeof fsPromises.open);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const permit = { run, generation, session, action };
  await expect(grantLaunch(root, permit, jobHash)).rejects.toThrow('fixture write failed');
  spy.mockRestore(); syncBuiltinESMExports();
  await expect(grantLaunch(root, permit, jobHash)).resolves.toBeUndefined();
});
it('revokes a grant if moving its token hash is interrupted', async () => {
  const root = fixture({ realFlush: true });
  await beginPause(root, run); await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash); await endPause(root, run);
  const target = join(root, 'roam', 'deploy-admission', 'consumed', action + '.json');
  const original = fsPromises.rename;
  const move = vi.spyOn(fsPromises, 'rename').mockImplementation((async (from, to) => {
    if (to === target) throw Error('fixture move failed');
    return original(from, to);
  }) as typeof fsPromises.rename);
  syncBuiltinESMExports();
  onTestFinished(() => { move.mockRestore(); syncBuiltinESMExports(); });
  await expect(consumeLaunch(root, session, jobSecret)).rejects.toThrow('fixture move failed');
  expect(admitDeploy(root, 'resume', session)).toBe(false);
  expect(await revokePermits(root, run)).toBe(1);
  await expect(setAdmission(root, run, 'normal')).resolves.toBeUndefined();
});
it('rejects stale grants and revokes unused grants for the owning run', async () => {
  const root = fixture();
  await beginPause(root, run);
  await setAdmission(root, run, 'roster');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  await grantLaunch(root, { run, generation, session, action }, jobHash);
  await beginPause(root, run);
  await endPause(root, run);
  expect(await consumeLaunch(root, session, jobSecret)).toBeNull();
  expect(await revokePermits(root, run)).toBe(1);
  expect(await revokePermits(root, run)).toBe(0);
});
it('admits only saved services and revokes both service and launch grants', async () => {
  const root = fixture();
  await beginPause(root, run);
  await setAdmission(root, run, 'services');
  const generation = readPauseGeneration(root);
  if (generation === null) throw new Error('generation unavailable');
  const service = { run, generation, mode: 'supervisor' as const, label: 'spider-supervisor.service', definitionSha256: 'd'.repeat(64) };
  await grantService(root, service);
  await grantService(root, service);
  await expect(grantService(root, { ...service, definitionSha256: 'e'.repeat(64) })).rejects.toThrow();
  await endPause(root, run);
  expect(admitDeploy(root, 'service', service.label)).toBe(true);
  expect(admitDeploy(root, 'service', 'other.service')).toBe(false);
  expect(readServicePermit(root, service.label)).toEqual(service);
  expect(readServicePermit(root, service.label)).toEqual(service);
  await expect(setAdmission(root, run, 'normal')).rejects.toThrow();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation, session, action }, jobHash);
  expect(await revokePermits(root, run)).toBe(2);
  expect(readServicePermit(root, service.label)).toBeNull();
  expect(admitDeploy(root, 'service', service.label)).toBe(false);
});

// An unrelated launcher must not be able to consume the deploy job's grant.
it('requires the job secret before consuming a deploy launch grant', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  const secret = Buffer.alloc(32, 7), wrong = Buffer.alloc(32, 8);
  const hash = createHash('sha256').update(secret).digest('hex');
  const issue = grantLaunch as unknown as (root: string, permit: {run:string;generation:number;session:string;action:string}, sha: string) => Promise<void>;
  const consume = consumeLaunch as unknown as (root: string, session: string, secret: Buffer) => ReturnType<typeof consumeLaunch>;
  await issue(root, { run, generation: 0, session, action }, hash);
  expect(await consume(root, session, wrong)).toBeNull();
  const claim = await consume(root, session, secret);
  expect(claim?.permit).toEqual({ run, generation: 0, session, action });
  expect(await consume(root, session, secret)).toBeNull();
});

it('serializes competing authorized and unauthorized consumers', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const wrong = Buffer.alloc(32, 8);
  const claims = await Promise.all([
    consumeLaunch(root, session, wrong),
    consumeLaunch(root, session, jobSecret),
    consumeLaunch(root, session, jobSecret),
  ]);
  expect(claims[0]).toBeNull();
  expect(claims.filter(value => value !== null)).toHaveLength(1);
  expect(await consumeLaunch(root, session, jobSecret)).toBeNull();
});

it('does not consume an unused grant after the maintenance generation changes', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  await beginPause(root, run);
  await setAdmission(root, run, 'roster');
  await endPause(root, run);
  expect(await consumeLaunch(root, session, jobSecret)).toBeNull();
});

it('consumes a private launch file before binding and denies a replayed path', async () => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing claim');
  const dir = join(root, 'roam', 'deploy', 'runs', run, action, 'act');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `launch-${'1'.repeat(32)}.token`);
  writeFileSync(file, `${action}.${claim.token}`, { mode: 0o600, flag: 'wx' });
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const start = async () => {
    process.env.SPIDER_DEPLOY_LAUNCH_FILE = file;
    const shutdown = vi.fn();
    const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
    Object.assign(host.ctx, { shutdown });
    const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
    onTestFinished(() => gate.close());
    expect(process.env.SPIDER_DEPLOY_LAUNCH_FILE).toBeUndefined();
    for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
    return { gate, shutdown };
  };
  const first = await start();
  expect(first.gate.inspect().kind).toBe('ordinary');
  expect(existsSync(file)).toBe(false);
  expect(readBoundLaunch(root, action)).toMatchObject({ pid: process.pid, birth: 'fixture-birth' });
  const replay = await start();
  expect(replay.gate.inspect().kind).toBe('blocked');
  expect(replay.shutdown).toHaveBeenCalledOnce();
});

it('revokes an unread launch file and prevents late binding', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing claim');
  const credential = `${action}.${claim.token}`;
  const file = credentialFile(root, credential);
  await revokePermits(root, run);
  expect(existsSync(file)).toBe(false);
  expect(await bindLaunch(root, session, credential, { pid: 101, birth: 'fixture' })).toBeNull();
});

it.each(['symlink', 'wrong mode'] as const)('rejects a launch credential with %s', async invalid => {
  const root = fixture(), oldRoot = paths.globalRoot;
  paths.globalRoot = root; vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  onTestFinished(() => { paths.globalRoot = oldRoot; vi.unstubAllEnvs(); });
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing claim');
  const file = credentialFile(root, `${action}.${claim.token}`);
  if (invalid === 'symlink') {
    const target = file + '.target'; renameSync(file, target); fs.symlinkSync(target, file);
  } else chmodSync(file, 0o644);
  process.env.SPIDER_DEPLOY_LAUNCH_FILE = file;
  const shutdown = vi.fn();
  const host = createHostSessionFixture({ cwd: root, sessionId: session, sessionFile: join(root, 'session.jsonl') });
  Object.assign(host.ctx, { shutdown });
  const ports: AdmissionPorts = { expectedEpoch: null, localMachine: async () => 'origin.invalid', knownParticipant: () => false, warnOnce: () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }), lock: async () => async () => {} };
  const gate = registerAdmission(host.pi as unknown as ExtensionAPI, ports);
  onTestFinished(() => gate.close());
  for (const handler of host.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, host.ctx);
  expect(gate.inspect().kind).toBe('blocked');
  expect(shutdown).toHaveBeenCalledOnce();
  expect(readBoundLaunch(root, action)).toBeNull();
});

it('publishes the one-use launch file only inside the admitted spawn', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  mkdirSync(join(root, 'roam', 'deploy', 'runs', run, action, 'act'), { recursive: true, mode: 0o700 });
  chmodSync(root, 0o755);
  const publisher = (deployAdmissionApi as unknown as { publishLaunchFile?: (root: string, claim: NonNullable<Awaited<ReturnType<typeof consumeLaunch>>>) => string }).publishLaunchFile;
  let claimValue: NonNullable<Awaited<ReturnType<typeof consumeLaunch>>> | undefined;
  const path = await withDeploySpawn(root, session, 0, async claim => {
    if (!claim) throw Error('missing claim');
    claimValue = claim;
    return publisher?.(root, claim) ?? '';
  }, jobSecret);
  expect(path).toMatch(/\/act\/launch-[a-f0-9]{32}\.token$/);
  expect(fs.lstatSync(path).mode & 0o7777).toBe(0o600);
  expect(readFileSync(path, 'utf8')).toBe(`${action}.${claimValue!.token}`);
  expect(() => publisher!(root, claimValue!)).toThrow();
});

it('removes a crashed launch file after its generation ends', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing claim');
  const credential = `${action}.${claim.token}`;
  const file = credentialFile(root, credential);
  await beginPause(root, run); await setAdmission(root, run, 'roster'); await endPause(root, run);
  expect(await bindLaunch(root, session, credential, { pid: 101, birth: 'fixture' })).toBeNull();
  await revokePermits(root, run);
  expect(existsSync(file)).toBe(false);
});

it('finds a bound owner by session only in the same run and generation', async () => {
  const root = fixture();
  await setAdmission(root, run, 'roster');
  await grantLaunch(root, { run, generation: 0, session, action }, jobHash);
  const claim = await consumeLaunch(root, session, jobSecret);
  if (!claim) throw Error('missing claim');
  const bound = await bindLaunch(root, session, `${action}.${claim.token}`, {pid:101,birth:'birth'});
  const find = (deployAdmissionApi as unknown as {findBoundLaunch?: (root:string,run:string,generation:number,session:string)=>unknown}).findBoundLaunch;
  expect(find?.(root,run,0,session)).toEqual(bound);
  expect(find?.(root,run,1,session)).toBeNull();
  expect(find?.(root,run,0,'dddddddd-dddd-4ddd-8ddd-dddddddddddd')).toBeNull();
});
