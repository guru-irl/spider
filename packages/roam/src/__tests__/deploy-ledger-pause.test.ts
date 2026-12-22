import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import {inertNotice} from '../deploy-legacy-shim';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionId, TerminalAddress } from '@spider/herdr/contracts';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as admission from '../deploy-admission';
import { journalStep } from '../deploy-action';
import { withMigrationRecord } from '../deploy-ledger-grant';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { trialJournal } from './deploy-ledger-journal-fixture';
import { applyRestoreSettled, migrationActions, migrationJournal, replayMigration, type MigrationPorts, type MigrationSpec, type MigrationState } from '../fleet-migration';
import { recoveryRows } from '../deploy-recovery-roster';
import { recordIO, workerPins } from '../fleet-record';
import { spawnSync } from 'node:child_process';
import { failedPause, recordPauseSwitches, settleInterruptedPause } from '../deploy-pause-hold';
import { localCheckpoint } from '../deploy-site-fence';
import { revokeSitePermits } from '../deploy-ledger-site-evidence';
import { runDeployJob } from '../deploy-job';
import { driverJournal } from '../fleet-driver-journal';
import * as applyStop from '../deploy-ledger-pause';
import { drainRoster } from '../deploy-drain';
import { actionId, artifactPath, jobArgv, jobExit, parseReceipt, canonicalJson, encodeReceipt, encodeRequest, type Artifact, type Provider, type Request, type Session, type Site } from '../deploy-wire';
import { stoppedCensus } from '../deploy-recovery-census';
import { journalFenceProviders, refreshStopPermit, migrationPause, checkStopSet, identifyPiChild, configuredMcpChild, type FencePorts, type StopDriver, type KnownPiChild } from '../deploy-ledger-pause';

vi.mock('@spider/herdr/sessions/id-lock',async original=>({...await original<typeof import('@spider/herdr/sessions/id-lock')>(),localBootId:async()=> 'boot-1'}));
vi.mock('@spider/herdr/jobs/handoff',async original=>({...await original<typeof import('@spider/herdr/jobs/handoff')>(),processStartIdentity:()=> 'fixture'}));

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const run = id(100);
const artifact = (name: string, bytes = name): Artifact => ({ name, sha256: digest(bytes), bytes: Buffer.byteLength(bytes) });
const ref = (name: string, action = digest(name)) => ({ artifact: artifact(name), from: { run, action, slot: 'act' } });

const roots: string[] = [];
// The large fixture checks file contents and exclusive publication, not power loss.
const fastRoots = new Set<string>();
vi.mock('../fleet-observe', async importOriginal => {
  const real = await importOriginal<typeof import('../fleet-observe')>();
  return { ...real, publishEvidence(file: string, bytes: Buffer) {
    if ([...fastRoots].some(root => file.startsWith(root + '/'))) {
      writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    } else real.publishEvidence(file, bytes);
  } };
});
afterEach(() => { fastRoots.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fleet(size = 1, { empty = false, scriptedPeers = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ledger-pause-'));
  roots.push(root);
  if (size === 8) fastRoots.add(root);
  const machines = Array.from({ length: size }, (_, i) => id(i + 1));
  const signals: number[] = [], signalKinds: string[] = [], intents: string[] = [];
  let revoked = false;
  const revoke = async () => { revoked = true; };
  const nodes = machines.map((machine, i) => {
    const { site, clock } = deployFakes();
    site.machine = machine;
    site.runDir = join(root, machine);
    clock.advance(i * 500000);
    const owner = { pid: 32 + i, birth: 'pi' };
    const row: Session = {
      home: { sessionId: piSessionId(30 + i), machine, owner, epoch: 1, role: i === 7 ? 'controller' : 'ordinary', build: 'old' },
      boot: clock.boot, uid: process.getuid!(), terminal: 'pane', core: 'core', createdAt: 1, launcher: 'herdr-shell-child',
      cwd: '/work', file: '/session', kind: 'managed', provider: 'p', model: 'm', thinking: 'low',
    };
    const session = row.home.sessionId;
    const pauseAction = actionId(run,machine,'pause',artifact('spec.json').sha256,0);
    const inputs = { roster: ref('roster.json'), external: ref('external.json'), writers: ref('writers.json'),
      stage: ref('stage.json'), proof: ref('legacy-capability.json'), pauseAction };
    const q: Request = { action: pauseAction, target: machine, run, parent: run, version: 1, role: 'act', nonce: id(101),
      ordinal: 0, revision: 1, specSha256: digest('spec'), workerSha256: digest('worker'), input: artifact('spec.json'), inputsSha256: digest('inputs'),
      step: 'pause', verb: 'pause', intentAt: clock.now() };
    const stop: Request = { ...q, ...(empty ? {} : {session}), action: digest('stop'+machine), step: 'stop', verb: 'stop' };
    const children: KnownPiChild[] = [];
    const childArgv = new Map<number,string[]>();
    site.agentDir = join(site.runDir, 'agent');
    mkdirSync(site.agentDir, { recursive:true, mode:0o700 });
    const order:string[]=[];
    const state = { checkpointDrift:false, shimDrift:false, readbackMissing:false,transaction: false, login: false, startedAt: 0, timer: false, busy: false, unknown: false, frozen: false, detached: false,
      alive: true, childLive: false, childOutlives: false, childWaits: 0, childExitAfterWait: 0, childArgvChanged: false, childMissingCensus: false, childHolds: false,
      replace: false, lateChild: false, newShell: false, shell: false, guarded: true, markerCrash: false, coldUnknown: false,
      seq: 1, generation: 1, closes: 0, refreshes: 0, coldReads: 0, journal: false, legacy: false, compatible: false };
    if (empty) state.alive = false;
    let pin: Artifact | undefined;
    let ordinal = 200;
    function slot(request: Request, slot: string) {
      const dir = join(site.runDir, run, request.action, slot);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    const permitFile = join(slot(q, 'act'), 'ledger-permit.json');
    const coldFile = join(slot(stop, 'act'), 'ledger-cold.json');
    const checks = new Set<string>();
    const fence = () => ({ startedAt: state.startedAt, generation: state.generation, boot: clock.boot });
    const manager = () => {
      const strictness = state.compatible ? 'compatible' as const : 'migration' as const;
      return state.timer ? { ok: false as const, reason: 'timer', strictness } : { ok: true as const, strictness };
    };
    const ports: FencePorts = {
      readInputs: (_site, request, parse) => parse(request.action === digest('shim'+machine) ? { capability: inputs.proof } : inputs),
      legacy: { preflight: async () => inputs.proof.artifact, fence: async (_, request, recheck) => {
        expect(request.action).not.toBe(pauseAction);
        expect(state.startedAt).toBeGreaterThan(0);
        if(state.checkpointDrift)state.guarded=false;
        await recheck!();order.push('shim');state.legacy = true;
        return artifact('shim.json');
      } },
      inhibit: async () => {order.push('inhibit');return { check: manager(), journal: ref('journal.json', pauseAction) };},
      check: async (_site, _prior, _journal, _route, at) => {
        if (checks.has(at.slot)) throw Error('duplicate-inhibited.json');
        checks.add(at.slot);
        if (state.login && checks.size === 2) state.generation++;
        order.push('readback');return {...manager(),readbackSha256:state.readbackMissing?undefined:digest('restarters')};
      },
      snapshot: async () => ({ boot: clock.boot, uid: row.uid, rows: state.alive ? [{
        home: { ...row.home, role: 'ordinary' }, presence: { version: 1, sessionId: session as SessionId, pid: owner.pid, startIdentity: owner.birth,
          mode: 'tui', kind: 'top-level', extensionArguments: [], sessionFile: row.file, sessionName: null, hcAddress: 'a' as TerminalAddress,
          turn: state.unknown ? undefined : { active: state.busy, since: 1, seq: state.seq,
            renewedAt: state.frozen ? Math.min(state.startedAt + 1, clock.now()) : clock.now() } },
        process: { kind: 'live', pid: owner.pid, birth: owner.birth, uid: row.uid, pi: true, executable: '/pi' },
        lock: { identity: { pid: owner.pid, startIdentity: owner.birth }, bootId: clock.boot,
          pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null },
        terminal: { id: row.terminal, address: 'a', core: row.core, createdAt: 1, pid: state.shell ? owner.pid : 12,
          birth: state.newShell ? 'replaced' : 'sh', cwd: row.cwd, members: [owner] },
      }] : [], jobs: [], unknown: state.detached ? 1 : 0,
        busy: state.transaction ? [{ session, kind: 'write', ageMs: 0 }] : state.childLive ? children.map(() => ({session,kind:'child' as const,ageMs:0})) : [],
        details: state.childLive ? children.map(c => ({session,kind:'child' as const,pid:c.pid,birth:c.birth,ageMs:0})) : [],
        auxiliaries: state.childLive ? children.filter(c => c.kind === 'broker').map(c => ({pid:c.pid,birth:c.birth,uid:row.uid,kind:'broker' as const})) : [],
        holders: state.childLive && state.childHolds ? children.map(c => ({pid:c.pid,birth:c.birth,path:'/work/project.db'})) : [],
        absent: state.alive || empty ? [] : [owner],
        children: state.childLive && !state.childMissingCensus ? children.map(c => ({ session:c.session, pid:c.pid, birth:c.birth,
          argv:state.childArgvChanged ? [c.argv0,'/unexpected'] : childArgv.get(c.pid) ?? (c.kind === 'mcp' ? [] : [c.argv0,...c.argvPrefix]) })) : [],
        brokers: state.childLive ? children.filter(c => c.kind === 'broker').map(c => ({ pid:c.pid, birth:c.birth, clients:[session] })) : [],
        coverage: digest('coverage') }),
      cold: async () => {
        state.coldReads++;
        return { restarters: manager(), census: { homes: empty ? [] : [{ ...row.home, owner: null }], writers: artifact('cold.json'),
          unknown: state.coldUnknown ? 1 : 0, turns: empty ? [] : [{ session, owner, boot: row.boot, state: 'stopped', ageMs: null,
            seq: null, since: null, renewedAt: null, observedAt: clock.now() }], busy: [], strictness: 'migration', valid: true } };
      },
      local: {
        parsePauseInputs: () => inputs, revoke,
        authorize: async () => ({
          stopped: [], children, proof: inputs.proof, roster: { sessions: empty ? [] : [row], jobs: [], busy: [], external: inputs.external.artifact, writers: inputs.writers.artifact },
          owners: new Map(empty ? [] : [[session, { terminalPid: 12, terminalBirth: 'sh', executable: '/pi' }]]),
          route: { socket: '/socket', coreId: 'core' },
          authority: { rosterSha256:digest('roster'), formerWritersSha256:digest('writers'),
            snapshot:{from:{run:q.run,action:'snapshot',slot:`observe-${'1'.repeat(32)}`},artifact:artifact('snapshot.json')} },
          legacyRequest: { ...q, action: digest('shim'+machine) },
          close: async () => {
            order.push('close');
            if (!state.startedAt) { state.startedAt = clock.now(); state.closes++; }
            if (state.markerCrash) throw Error('marker');
            return fence();
          },
          checkpoint:async()=>state.guarded?fence():null,
          guard: async () => !state.shimDrift && state.guarded && state.legacy && state.startedAt ? fence() : null,
          journal: async () => { state.journal = true; },
          readback: async at => ({ ...at, slot: 'observe-' + digest(String(ordinal++)).slice(0,32) }),
          permit: async () => pin && { artifact: pin, from: { run, action: pauseAction, slot: 'act' } },
          captureLaunch:async row=>digest(row.home.sessionId),
          pinStopped:async row=>({session:row.home.sessionId,leaf:'leaf',bytes:12,sha256:digest(row.file)}),
          cohort: async () => checkStopSet(driver, pins()),
          drain: async (_s, roster, p) => {
            if (!p) throw Error();
            for (const r of roster.sessions) {
              await p.permit(r, new Set());
              await p.intent(r, async () => p.signal(owner.pid, 'SIGTERM'));
              await p.permit(r, new Set([session]));
            }
          },
          process: { now: clock.now, wait: async ms => {
              clock.advance(ms);
              if (!state.alive && state.childLive && ++state.childWaits === state.childExitAfterWait) state.childLive = false;
            }, tree: async () => ({ descendants: state.lateChild && intents.length ?
              [{ pid: 107, startIdentity: 'new', command: 'job' }] : state.childLive ? children.map(c => ({pid:c.pid,startIdentity:c.birth,command:c.argv0})) : [], groups: [] }),
            released: async () => !state.alive, permit: async () => {},
            intent: async (_, work) => { intents.push(machine); await work(); },
            probe: async pid => pid === owner.pid ? (state.alive ? { kind: 'live', pi: true, startIdentity: state.replace && intents.includes(machine) ? 'other' : owner.birth } : {kind:'absent'}) :
              state.childLive && children.some(c=>c.pid===pid) ? {kind:'live',pi:false,startIdentity:children.find(c=>c.pid===pid)!.birth} : {kind:'absent'},
            signal: async (pid, signal) => { signals.push(pid); signalKinds.push(signal); state.alive = false; if (!state.childOutlives) state.childLive = false; },
          },
        }),
      },
    };
    const api = migrationPause(ports);
    const observeAction = (request: Request) => {
      const nonce = id(ordinal++);
      slot(request, `observe-${nonce.replaceAll('-', '')}`);
      return api[request === q ? 'pause' : 'stop'].observe(site, { ...request, role: 'observe', nonce }, nonce);
    };
    const observe = () => observeAction(q);
    const pause = async () => { pin = await api.pause.act(site, q); return pin; };
    const halt = (target=stop.session) => api.stop.act(site, target ? {...stop,session:target} : stop);
    const verify = () => observeAction(stop);
    return { order,machine, q, site, ports, stop, slot, clock, state, children, childArgv, pause, halt, observe, verify, permitFile, coldFile, inputs, pin: () => pin };
  });
  function pins() {
    return nodes.flatMap(n => {
      const artifact = n.pin();
      return artifact ? [{ machine: n.machine, ref: { artifact, from: { run, action: n.q.action, slot: 'act' } } }] : [];
    });
  }
  const driver: StopDriver = {
    run: { spec: { machines, run } }, sites: machines,
    check: async () => { if (revoked) throw Error('revoked'); },
    stopSet: { revoke, refresh: async pin => {
      const n = nodes.find(v => v.machine === pin.machine)!;
      if (pin.ref.artifact.sha256 !== n.pin()?.sha256 || pin.ref.from.action !== n.q.action) throw Error('wrong-permit');
      if (scriptedPeers) {
        // Model an independent remote read without fsyncing a second fleet on every signal.
        const s = n.state;
        if (!s.guarded || !s.journal || !s.legacy || s.busy || s.timer || s.detached || s.unknown ||
          s.coldUnknown || s.generation !== 1 || s.seq !== 1 || n.clock.now() - s.startedAt >= 120000) throw Error('peer');
        s.refreshes++;
      } else if (n.state.alive || empty) await n.observe();
      else await n.verify();
      return pin;
    } },
  };
  return { nodes, signals, signalKinds, intents, revoked: () => revoked, gate: (set = pins()) => checkStopSet(driver, set), pins };
}

it('eighth site busy after seven permits', async () => {
  const f = fleet(8);
  for (const n of f.nodes.slice(0, 7)) await n.pause();
  expect(f.pins()).toHaveLength(7);
  f.nodes[7].state.busy = true;
  await expect(f.nodes[7].pause()).rejects.toThrow('busy');
  expect(f.revoked()).toBe(true);
  await expect(f.nodes[0].halt()).rejects.toThrow();
  expect(f.intents).toEqual([]);
  expect(f.signals).toEqual([]);
});

function legacyOwner(n:ReturnType<typeof fleet>['nodes'][number], pinned=true) {
  const local=n.ports.local!,authorize=local.authorize,snapshot=n.ports.snapshot;
  const build=fixtureBuild[0].slice('SPIDER_BUILD_ID='.length);
  const tree={treeSha256:digest('prior tree'),build};
  n.state.unknown=true;
  local.authorize=async(...args)=>{
    const bound=await authorize(...args);
    bound.roster.sessions[0].home.build=build;
    return {...bound,legacyTree:pinned?tree:undefined};
  };
  n.ports.snapshot=async(...args)=>{
    const sample=await snapshot(...args);
    for(const {presence} of sample.rows){
      presence.build={sha:'dd8901f',builtAt:'2026-01-01T00:00:00.000Z',version:'1.2.3',dirty:false};
      delete presence.turn;
    }
    return sample;
  };
  return tree;
}

it('records an unproven turn on both samples and stops the pinned v14 owner once',async()=>{
  const f=fleet(),n=f.nodes[0];legacyOwner(n);
  await n.pause();await n.observe();
  const permit=JSON.parse(readFileSync(n.permitFile,'utf8'));
  for(const reading of [permit.first,permit.second])expect(reading.owners).toEqual([
    {session:n.stop.session,turn:{state:'unproven',reason:'v14-no-turn-renewal'}}]);
  await n.halt();await n.verify();
  expect(f.intents).toEqual([n.machine]);expect(f.signalKinds).toEqual(['SIGTERM']);
  expect(JSON.parse(readFileSync(n.coldFile,'utf8')).census.turns[0].state).toBe('stopped');
});

it.each(['self-reported legacy','malformed turn','changed tree','missing lock','mismatched build'] as const)('refuses missing turn authority: %s',async fault=>{
  const f=fleet(),n=f.nodes[0],tree=legacyOwner(n,fault!=='self-reported legacy');
  const read=n.ports.snapshot;
  n.ports.snapshot=async(...args)=>{
    const sample=await read(...args),row=sample.rows[0];
    if(fault==='malformed turn')row.presence.turn={active:false,since:1,seq:1,renewedAt:-1};
    if(fault==='missing lock')row.lock=null;
    if(fault==='mismatched build')row.presence.build={...row.presence.build!,sha:'aa00000'};
    return sample;
  };
  if(fault==='changed tree'){
    await n.pause();tree.treeSha256=digest('other tree');await expect(n.halt()).rejects.toThrow();
  }else await expect(n.pause()).rejects.toThrow();
  expect(f.intents).toEqual([]);expect(f.signals).toEqual([]);
});

it('stale idle after login', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.frozen = true;
  await expect(n.pause()).rejects.toThrow('busy');
  expect(n.clock.now() - n.state.startedAt).toBe(120000);
  expect(f.pins()).toEqual([]);
  expect(f.signals).toEqual([]);
});

it('owner birth changes before signal', async () => {
  const f = fleet(); const n = f.nodes[0];
  await n.pause(); n.state.replace = true;
  await expect(n.halt()).rejects.toThrow();
  expect(f.intents).toEqual([n.machine]);
  expect(f.signals).toEqual([]);
});

it.each(['timer', 'detached', 'unknown', 'shell', 'newShell', 'compatible'] as const)('holds the whole set on %s before an intent', async fault => {
  const f = fleet(2);
  for (const n of f.nodes) await n.pause();
  f.nodes[1].state[fault] = true;
  await expect(f.nodes[0].halt()).rejects.toThrow();
  expect(f.revoked()).toBe(true);
  expect(f.intents).toEqual([]);
  expect(f.signals).toEqual([]);
});

it('does not restart the deadline after a marker-only crash', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.markerCrash = true;
  await expect(n.pause()).rejects.toThrow('marker');
  n.clock.advance(120000); n.state.markerCrash = false;
  await expect(n.pause()).rejects.toThrow();
  expect(n.state.closes).toBe(1);
  expect(n.state.legacy).toBe(false);
  expect(f.pins()).toEqual([]);
});

it('rechecks every permit, then independently records all eight cold proofs', async () => {
  const f = fleet(8, { scriptedPeers: true });
  for (const n of f.nodes) { await n.pause(); await n.observe(); }
  await f.gate();
  for (const n of f.nodes) {
    await n.halt();
    const reads = n.state.coldReads;
    const result = await n.verify();
    expect(n.state.coldReads).toBeGreaterThan(reads);
    expect(result.facts.quiet).toBe(true);
    expect(readFileSync(n.coldFile, 'utf8')).toContain('cold.json');
  }
  expect(f.signals).toEqual([32, 33, 34, 35, 36, 37, 38, 39]);
  expect(f.nodes.every(n => n.state.refreshes >= 8)).toBe(true);
  expect(f.revoked()).toBe(false);
  f.nodes[0].state.coldUnknown = true;
  await expect(f.nodes[0].verify()).rejects.toThrow();
});

it('requires a fresh strict empty census even without saved Pi', async () => {
  const f = fleet(1, { empty: true }); const n = f.nodes[0];
  await n.pause(); await n.halt();
  expect((await n.verify()).facts.quiet).toBe(true);
  n.state.coldUnknown = true;
  await expect(n.verify()).rejects.toThrow();
  expect(f.signals).toEqual([]);
});

it('holds a mismatched permit, never inferring its origin by name', async () => {
  const f = fleet(); const n = f.nodes[0];
  await n.pause();
  writeFileSync(n.permitFile, '{}');
  await expect(n.halt()).rejects.toThrow();
  expect(f.intents).toEqual([]);
});

it('keeps a partial inhibition journal without issuing a permit', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.timer = true;
  await expect(n.pause()).rejects.toThrow();
  expect(n.state.journal).toBe(true);
  expect(f.pins()).toEqual([]);
});

it.each(['generation', 'seq'] as const)('rejects changed %s after the permit', async key => {
  const f = fleet(); const n = f.nodes[0];
  await n.pause(); n.state[key]++;
  await expect(n.halt()).rejects.toThrow();
  expect(f.intents).toEqual([]);
});

it('refuses duplicate machines before an intent', async () => {
  const f = fleet(2);
  for (const n of f.nodes) await n.pause();
  await expect(f.gate([f.pins()[0], f.pins()[0]])).rejects.toThrow();
  expect(f.revoked()).toBe(true);
});

it('does not signal through a new child after the leaf was selected', async () => {
  const f = fleet(); const n = f.nodes[0];
  await n.pause(); n.state.lateChild = true;
  await expect(n.halt()).rejects.toThrow();
  expect(f.signals).toEqual([]);
});

it.each(['broker', 'subagent'] as const)('stops only the Pi and waits for its saved %s child', async kind => {
  const f = fleet(), n = f.nodes[0];
  n.children.push({session:n.stop.session!,pid:107,birth:'child-birth',kind,argv0:'/usr/bin/node',
    argvPrefix:kind === 'broker' ? ['/opt/spider/dist/intercom/broker.mjs'] : ['/opt/pi-coding-agent/dist/cli.js','--mode','rpc']});
  n.state.childLive = true; n.state.childOutlives = true; n.state.childExitAfterWait = 2; n.state.childHolds = kind === 'subagent';
  await n.pause();
  const permit = JSON.parse(readFileSync(n.permitFile,'utf8'));
  expect(permit.second.children).toEqual(n.children);
  await n.halt();
  expect(f.signals).toEqual([32]);
  expect(f.signalKinds).toEqual(['SIGTERM']);
  expect(n.state.childLive).toBe(false);
  expect(n.state.childWaits).toBe(2);
  expect(JSON.parse(readFileSync(n.coldFile,'utf8')).kind).toBe('cold');
});

it.each(['exit','holder','changed'] as const)('verifies the Herdr listener at pause and owner exit: %s', async scenario => {
  const f=fleet(),n=f.nodes[0],hc=join(n.site.agentDir,'hc');
  writeFileSync(hc,'client',{mode:0o755});
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'herdr-events',argv0:hc,
    argvPrefix:['events','--json'],clientSha256:digest('client')} as KnownPiChild);
  n.state.childLive=true;n.state.childOutlives=true;n.state.childExitAfterWait=2;
  n.state.childHolds=scenario==='holder';
  if(scenario==='holder'){
    await expect(n.pause()).rejects.toThrow();expect(f.signals).toEqual([]);return;
  }
  await n.pause();
  if(scenario==='changed'){
    writeFileSync(hc,'replacement');await expect(n.halt()).rejects.toThrow();expect(f.signals).toEqual([]);return;
  }
  await n.halt();expect(f.signals).toEqual([32]);expect(n.state.childWaits).toBe(2);
  expect(n.state.childLive).toBe(false);
});

it('uses the real drain to wait for the owner and its child without signalling the child', async () => {
  const f = fleet(), n = f.nodes[0], local = n.ports.local!;
  const authorize = local.authorize;
  local.authorize = async (...args) => ({...await authorize(...args),drain:drainRoster});
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']});
  n.state.childLive = true; n.state.childOutlives = true; n.state.childExitAfterWait = 2;
  await n.pause();
  await n.halt();
  expect(f.signals).toEqual([32]);
  expect(n.state.childWaits).toBe(2);
  expect(JSON.parse(readFileSync(n.coldFile,'utf8')).kind).toBe('cold');
});

it('stops a Pi with a configured MCP child without persisting its argv', async () => {
  const f = fleet(), n = f.nodes[0], argv = ['/usr/bin/node','/tools/mcp-server.mjs','--token=sensitive-fixture'];
  writeFileSync(join(n.site.agentDir,'mcp.json'), JSON.stringify({mcpServers:{tools:{command:argv[0],args:argv.slice(1)}}}), {mode:0o600});
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'mcp',argv0:argv[0],argvSha256:digest(canonicalJson(argv))} as unknown as KnownPiChild);
  n.childArgv.set(107,argv); n.state.childLive = true; n.state.childOutlives = true; n.state.childExitAfterWait = 2; n.state.childHolds = true;
  const local = n.ports.local!, authorize = local.authorize;
  local.authorize = async (...args) => ({...await authorize(...args),drain:drainRoster});
  await n.pause();
  expect(readFileSync(n.permitFile,'utf8')).not.toContain('sensitive-fixture');
  await n.halt();
  expect(f.signals).toEqual([32]);
  expect(f.signalKinds).toEqual(['SIGTERM']);
  expect(n.state.childWaits).toBe(2);
  expect(JSON.parse(readFileSync(n.coldFile,'utf8')).kind).toBe('cold');
});

it.each(['unmatched', 'missing'] as const)('holds an MCP child with %s configuration before signalling', async fault => {
  const f = fleet(), n = f.nodes[0], argv = ['/usr/bin/node','/tools/mcp-server.mjs'];
  if (fault === 'unmatched') writeFileSync(join(n.site.agentDir,'mcp.json'), JSON.stringify({mcpServers:{tools:{command:argv[0],args:['/tools/other.mjs']}}}), {mode:0o600});
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'mcp',argv0:argv[0],argvSha256:digest(canonicalJson(argv))} as unknown as KnownPiChild);
  n.childArgv.set(107,argv); n.state.childLive = true;
  await expect(n.pause()).rejects.toThrow();
  expect(f.signals).toEqual([]);
  expect(f.revoked()).toBe(true);
});

it('matches only the full enabled MCP argv and never executes config values', () => {
  const f = fleet(), n = f.nodes[0], argv = ['/usr/bin/node','/tools/mcp-server.mjs','--read-only'];
  const marker = join(n.site.agentDir,'must-not-exist');
  writeFileSync(join(n.site.agentDir,'mcp.json'), JSON.stringify({mcpServers:{tools:{command:argv[0],args:argv.slice(1),env:{X:`!touch ${marker}`}},
    noargs:{command:'/usr/bin/server'},disabled:{command:'/usr/bin/other',enabled:false},remote:{url:'https://example.test/mcp'}}}), {mode:0o644});
  const observed = {session:n.stop.session!,pid:107,birth:'birth',argv};
  const pin = configuredMcpChild(observed,n.site.agentDir);
  expect(pin).toEqual({kind:'mcp',session:observed.session,pid:107,birth:'birth',argv0:argv[0],argvSha256:digest(canonicalJson(argv))});
  expect(configuredMcpChild({...observed,argv:[...argv,'extra']},n.site.agentDir)).toBeNull();
  expect(configuredMcpChild({...observed,argv:['/usr/bin/server']},n.site.agentDir)).toMatchObject({kind:'mcp',argv0:'/usr/bin/server'});
  expect(configuredMcpChild({...observed,argv:['/usr/bin/other']},n.site.agentDir)).toBeNull();
  expect(readFileSync(join(n.site.agentDir,'mcp.json'),'utf8')).toContain('!touch');
  expect(() => readFileSync(marker)).toThrow();
});

it('does not follow a symlinked MCP configuration', () => {
  const f = fleet(), n = f.nodes[0], argv = ['/usr/bin/node','/tools/mcp-server.mjs'];
  const target = join(n.site.agentDir,'other.json');
  writeFileSync(target,JSON.stringify({mcpServers:{tools:{command:argv[0],args:argv.slice(1)}}}),{mode:0o600});
  symlinkSync(target,join(n.site.agentDir,'mcp.json'));
  expect(() => configuredMcpChild({session:n.stop.session!,pid:107,birth:'birth',argv},n.site.agentDir)).toThrow();
});

it('does not expose malformed MCP config contents or paths in errors', () => {
  const f = fleet(), n = f.nodes[0], file = join(n.site.agentDir,'mcp.json');
  writeFileSync(file,'{"mcpServers":{"secret-fixture":', {mode:0o600});
  let message = '';
  try { configuredMcpChild({session:n.stop.session!,pid:107,birth:'birth',argv:['/usr/bin/node']},n.site.agentDir); }
  catch (error) { message = (error as Error).message; }
  expect(message).toBe('ledger-fence-unproven');
  expect(message).not.toContain('secret-fixture');
  expect(message).not.toContain(n.site.agentDir);
});

it('holds if the configured MCP command changes after the pause', async () => {
  const f = fleet(), n = f.nodes[0], argv = ['/usr/bin/node','/tools/mcp-server.mjs'];
  const file = join(n.site.agentDir,'mcp.json');
  writeFileSync(file, JSON.stringify({mcpServers:{tools:{command:argv[0],args:argv.slice(1)}}}), {mode:0o600});
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'mcp',argv0:argv[0],argvSha256:digest(canonicalJson(argv))} as KnownPiChild);
  n.childArgv.set(107,argv); n.state.childLive = true;
  await n.pause();
  writeFileSync(`${file}.new`,JSON.stringify({mcpServers:{tools:{command:argv[0],args:['/tools/other.mjs']}}}),{mode:0o600});
  renameSync(`${file}.new`,file);
  await expect(n.halt()).rejects.toThrow();
  expect(f.signals).toEqual([]);
  expect(f.revoked()).toBe(true);
});

it('identifies only the pinned argv prefix, PID, birth and source-derived kind', () => {
  const broker:KnownPiChild = {session:piSessionId(30),pid:107,birth:'birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']};
  const actual = {session:piSessionId(30),pid:107,birth:'birth',argv:['/usr/bin/node','/opt/spider/dist/intercom/broker.mjs']};
  expect(identifyPiChild(actual,broker)).toEqual(broker);
  expect(identifyPiChild({...actual,birth:'reused'},broker)).toBeNull();
  expect(identifyPiChild({...actual,argv:['/usr/bin/node','/opt/other/broker.mjs']},broker)).toBeNull();
  expect(identifyPiChild(actual,{...broker,argv0:'/usr/bin/python3'})).toBeNull();
  expect(identifyPiChild({...actual,argv:['/usr/bin/node','/tmp/fake.mjs']},{...broker,argvPrefix:['/tmp/fake.mjs']})).toBeNull();
  const subagent:KnownPiChild = {...broker,kind:'subagent',argvPrefix:['/opt/pi-coding-agent/dist/cli.js','--mode','rpc']};
  expect(identifyPiChild({...actual,argv:[subagent.argv0,...subagent.argvPrefix,'--session','/session']},subagent)).toEqual(subagent);
  const worker = readFileSync(new URL('../../../memory/src/embeddings/worker.ts', import.meta.url),'utf8');
  const watchdog = /const watchdogSource = String\.raw`([\s\S]*?)`;/.exec(worker)![1];
  const source = /const source = String\.raw`([\s\S]*?)`;/.exec(worker)![1].replace('${JSON.stringify(watchdogSource)}',JSON.stringify(watchdog));
  const embedding:KnownPiChild = {...broker,kind:'embedding',argvPrefix:['--input-type=commonjs','--eval',source]};
  expect(identifyPiChild({...actual,argv:[embedding.argv0,...embedding.argvPrefix]},embedding)).toEqual(embedding);
  expect(identifyPiChild({...actual,argv:[embedding.argv0,...embedding.argvPrefix.slice(0,2),'other source']},embedding)).toBeNull();
  const impostor = '\n// After IPC closes, discard this worker without waiting for Node teardown.\nother';
  expect(identifyPiChild({...actual,argv:[embedding.argv0,'--input-type=commonjs','--eval',impostor]},
    {...embedding,argvPrefix:['--input-type=commonjs','--eval',impostor]})).toBeNull();
});

it.each(['childArgvChanged', 'childMissingCensus'] as const)('holds on %s before signalling', async fault => {
  const f = fleet(), n = f.nodes[0];
  n.children.push({session:n.stop.session!,pid:107,birth:'birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']});
  n.state.childLive = true;
  await n.pause();
  n.state[fault] = true;
  await expect(n.halt()).rejects.toThrow();
  expect(f.signals).toEqual([]);
  expect(f.revoked()).toBe(true);
});

it('holds when a saved descendant outlives the bounded wait', async () => {
  const f = fleet(), n = f.nodes[0];
  n.children.push({session:n.stop.session!,pid:107,birth:'child-birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']});
  n.state.childLive = true; n.state.childOutlives = true;
  await n.pause();
  await expect(n.halt()).rejects.toThrow();
  expect(f.signals).toEqual([32]);
  expect(f.signalKinds).toEqual(['SIGTERM']);
  expect(f.revoked()).toBe(true);
  expect(n.state.childLive).toBe(true);
  expect(n.state.coldReads).toBe(0);
});

it('never upgrades compatible proof or switches the original pause action', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.inputs.proof = ref('proof.json');
  await expect(n.pause()).rejects.toThrow();
  expect(n.state.closes).toBe(0);
  const other = fleet(); const second = other.nodes[0];
  await second.pause(); second.inputs.pauseAction = digest('another');
  await expect(second.halt()).rejects.toThrow();
  expect(other.intents).toEqual([]);
});

it('requires positive control of existing owners before inhibition', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.guarded = false;
  await expect(n.pause()).rejects.toThrow();
  expect(n.state.journal).toBe(false);
  expect(f.pins()).toEqual([]);
});

it('cannot combine idle readings across a login generation change', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.login = true;
  await expect(n.pause()).rejects.toThrow();
  expect(f.pins()).toEqual([]);
});

it('waits out the original budget without forcing a transaction', async () => {
  const f = fleet(); const n = f.nodes[0];
  n.state.transaction = true;
  await expect(n.pause()).rejects.toThrow('busy');
  expect(n.clock.now() - n.state.startedAt).toBe(120000);
  expect(f.intents).toEqual([]);
  expect(f.signals).toEqual([]);
});

it('a stop for another session never reaches the signal port', async () => {
  const f=fleet(), n=f.nodes[0];
  await n.pause();
  await expect(n.halt(id(987))).rejects.toThrow();
  expect(f.signals).toEqual([]);
});

it('permit refresh reads the saved permit and samples the current owners again',async()=>{
  const f=fleet(), n=f.nodes[0];
  await n.pause();
  const pin=f.pins()[0];
  await expect(refreshStopPermit(n.ports,n.site,n.q,pin)).resolves.toEqual(pin);
  n.state.busy=true;
  await expect(refreshStopPermit(n.ports,n.site,n.q,pin)).rejects.toThrow();
});

type ApplyFactory = (state:MigrationState,site:Site,ports:FencePorts,current:()=>Promise<MigrationState>)=>{pause:Provider;stop:Provider};
// The inert fallback makes missing apply support fail through the provider boundary.
const applyFactory = (applyStop as unknown as {journalApplyFenceProviders?:ApplyFactory}).journalApplyFenceProviders ?? (()=>{
  const unavailable:Provider={async act(){throw Error('apply-stop-unavailable');},async observe(){throw Error('apply-stop-unavailable');}};
  return {pause:unavailable,stop:unavailable};
});
async function applyFleet(mode:'apply'|'trial'='apply',quiesceFirst?:string[]) {
  const f=fleet(2), [one,two]=f.nodes;
  one.site.role='hub';one.clock.advance(500000);
  const first=await one.ports.local!.authorize(one.site,one.q,one.inputs);
  const second=await two.ports.local!.authorize(two.site,two.q,two.inputs);
  const rows=[first.roster.sessions[0],{...second.roster.sessions[0],home:{...second.roster.sessions[0].home,machine:one.machine}}];
  const machines=Array.from({length:8},(_,i)=>id(i+1)), hub=one.machine;
  const workers=Object.fromEntries(machines.map(m=>[m,digest(m)])), settings=Object.fromEntries(machines.map(m=>[m,digest('settings')]));
  const release=digest('inputs');
  const spec:MigrationSpec={version:3,run,hub,machines,homes:rows.map(r=>r.home),...(quiesceFirst?{quiesceFirst}:{}),schema:15,readyAt:1000,releaseSha256:release,
    archiveSha256:release,runtime:'node',build:fixtureBuild,rosterSha256:release,drainBudgetMs:120000,scopeSha256:release,authoritySha256:release,
    settings,...workerPins(run,workers),generations:Object.fromEntries(machines.map(m=>[m,mode==='trial'?2:1])),cutPin:{attempt:run,sha256:release,bytes:1},
    cut:{id:'ledger-v15',mode,attempt:run,approval:release,scope:release,release,old:workers,helper:helperPins(machines,release),helperManifestSha256:release,policy:release,
      window:{start:1000,end:999999999},environment:'isolated'}};
  const policy:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>digest(canonicalJson({parent,machine,verb,inputSha256,ordinal})),
    verify:()=>true,beforeIntent:async()=>true,confirmedRevocations:()=>machines};
  const journal=trialJournal(spec,policy);journal.pause();
  const replay=(count=journal.log.revision)=>replayMigration({...journal.log,revision:count,journal:journal.log.journal.slice(0,count)},spec,policy);
  const complete=replay(), pauseEntry=complete.targets.find(t=>t.target===hub)!.history.find(e=>e.intent.step==='pause')!;
  const inputs={...one.inputs,pauseAction:pauseEntry.intent.action}, inputHash=digest(canonicalJson(inputs));
  const pauseIntent=journal.log.journal[pauseEntry.revision-1].event;
  if(pauseIntent.kind!=='intent')throw Error('missing pause intent');
  pauseIntent.inputsSha256=inputHash;
  let current=replay(pauseEntry.revision);
  const request=(entry:typeof pauseEntry):Request=>({version:1,role:'act',run,parent:run,target:hub,step:entry.intent.step,verb:entry.intent.step,
    ...(entry.intent.session?{session:entry.intent.session}:{}),action:entry.intent.action,ordinal:entry.ordinal,revision:entry.revision,nonce:entry.nonce,
    intentAt:entry.intentAt,specSha256:current.specSha256,workerSha256:workers[hub],inputsSha256:entry.inputsSha256??null,
    input:{name:'spec.json',sha256:current.specSha256,bytes:Buffer.byteLength(canonicalJson(spec))}});
  const pause=request(current.targets.find(t=>t.target===hub)!.history.at(-1)!);
  const shim={...pause,action:actionId(pause.action,hub,'pause',pause.specSha256,0)};
  let savedPermit:Artifact|undefined, crash=false, realIntent=false;
  const refreshed:string[]=[];
  const ports:FencePorts={...one.ports,
    readInputs:(_site,q,parse)=>parse(q.action===shim.action?{capability:inputs.proof}:inputs),
    inhibit:async()=>({check:{ok:true,strictness:'migration'},journal:{artifact:ref('journal.json').artifact,from:{run,action:pause.action,slot:'act'}}}),
    async snapshot(site){
      const a=await one.ports.snapshot(site,[]),b=await two.ports.snapshot(site,[]);
      return {...a,rows:[...a.rows,...b.rows.map(row=>({...row,home:row.home && {...row.home,machine:hub}}))],
        busy:[...a.busy,...b.busy],details:[...a.details,...b.details],holders:[...a.holders,...b.holders],
        auxiliaries:[...a.auxiliaries,...b.auxiliaries],absent:[...a.absent,...b.absent],brokers:[...a.brokers,...b.brokers],children:[...a.children??[],...b.children??[]],
        unknown:a.unknown+b.unknown};
    },
    async cold(site,at){
      const a=await one.ports.cold(site,at),b=await two.ports.cold(site,at);
      return {...a,census:{...a.census,homes:[...a.census.homes,...b.census.homes.map(h=>({...h,machine:hub}))],turns:[...a.census.turns,...b.census.turns]}};
    },
    local:{parsePauseInputs:()=>inputs,revoke:one.ports.local!.revoke,async authorize(_site,q){
      const a=await one.ports.local!.authorize(one.site,one.q,one.inputs),b=await two.ports.local!.authorize(two.site,two.q,two.inputs);
      const stopped=current.targets.find(t=>t.target===hub)!.history.flatMap(e=>e.intent.step==='stop' && e.result?.kind==='success' && e.intent.session?[e.intent.session]:[]);
      const process={...a.process,wait:async(ms:number)=>{await a.process.wait(ms);await b.process.wait(ms);},
        tree:(pid:number)=>pid===rows[0].home.owner!.pid?a.process.tree(pid):b.process.tree(pid),
        probe:(pid:number)=>pid===rows[0].home.owner!.pid || one.children.some(c=>c.pid===pid)?a.process.probe(pid):b.process.probe(pid),
        released:(row:Session)=>row.home.sessionId===rows[0].home.sessionId?a.process.released(row):b.process.released(row),
        async intent(_row:Session,work:()=>Promise<void>,beforePublish?:()=>void){
          if(realIntent)return journalStep(one.site,q,0,digest(canonicalJson(_row)),work,undefined,beforePublish);
          beforePublish?.();
          // This fake keeps the exclusive, never-replayed intent contract of journalStep.
          writeFileSync(join(one.site.runDir,run,q.action,'act','stop-intent.json'),'intent',{flag:'wx',mode:0o600});
          await work();
        },
        async signal(pid:number,signal:NodeJS.Signals){
          if(signal!=='SIGTERM' && signal!=='SIGKILL')throw Error('unexpected signal');
          await (pid===rows[0].home.owner!.pid?a.process.signal(pid,signal):b.process.signal(pid,signal));
          if(crash)throw Error('lost reply');
        }};
      return {...a,stopped,children:[...one.children,...two.children],roster:{...a.roster,sessions:rows},
        owners:new Map([...a.owners,...b.owners]),legacyRequest:shim,
        permit:async()=>savedPermit && {artifact:savedPermit,from:{run,action:pause.action,slot:'act'}},process,drain:drainRoster,
        async cohort(){
          const permits=current.events.flatMap(e=>e.kind==='permit'?[e.pin]:[]);
          await checkStopSet({run:current,sites:machines,async check(){},stopSet:{async revoke(){await one.ports.local!.revoke();},
            async refresh(pin){refreshed.push(pin.machine);return pin;}}},permits);
        }};
    }},
  };
  const bind=()=>applyFactory(current,one.site,ports,async()=>current);
  async function pauseSite(){
    one.slot(pause,'act');
    const claim=await bind().pause.act(one.site,pause);
    savedPermit=claim.artifacts!.find(a=>a.name==='ledger-permit.json')!;
    const pin={machine:hub,ref:{artifact:savedPermit,from:{run,action:pause.action,slot:'act'}}};
    for(const row of journal.log.journal){const e=row.event;if((e.kind==='permit'||e.kind==='proof' && e.role==='permit') && e.pin.machine===hub)e.pin=pin;}
    current=replay();
  }
  function stop(index:number){
    const session=rows[index].home.sessionId,ordinal=current.targets.find(t=>t.target===hub)!.history.length;
    const action=actionId(run,hub,'stop',current.specSha256,ordinal);
    journal.add({kind:'intent',target:hub,step:'stop',session,action,inputsSha256:inputHash});current=replay();
    const entry=current.targets.find(t=>t.target===hub)!.history.at(-1)!;
    const q=request(entry);one.slot(q,'act');
    return q;
  }
  function completeStop(q:Request,resultDigest=release){
    journal.add({kind:'success',target:hub,step:'stop',session:q.session,action:q.action,digest:resultDigest});current=replay();
  }
  function prepareRealIntent(q:Request,job=false,onAdmission?:()=>void){
    const write=(file:string,data:Buffer)=>{mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,data,{mode:0o600});};
    for(const ref of [inputs.roster,inputs.external,inputs.writers,inputs.proof,inputs.stage])
      write(artifactPath(one.site,run,ref.from.action,ref.from.slot,ref.artifact.name),Buffer.from(ref.artifact.name));
    write(artifactPath(one.site,run,q.action,'inputs','inputs.json'),Buffer.from(canonicalJson(inputs)));
    write(artifactPath(one.site,run,q.action,'in','spec.json'),Buffer.from(canonicalJson(spec)));
    write(artifactPath(one.site,run,q.action,'act','request.json'),encodeRequest(q));
    const owner={pid:process.pid,birth:'fixture'}, a={state:'valid',mode:'closed',run,generation:1};
    if(!job)write(artifactPath(one.site,run,q.action,'act','started.json'),Buffer.from(canonicalJson(owner)));
    if(!job)write(artifactPath(one.site,run,q.action,'act','prepared.json'),Buffer.from(canonicalJson({request:q,owner,boot:'boot-1',admission:a})));
    const read=vi.spyOn(admission,'readAdmission').mockImplementation(async()=>{
      onAdmission?.();
      return a as Awaited<ReturnType<typeof admission.readAdmission>>;
    });
    onTestFinished(()=>read.mockRestore());
    realIntent=true;
  }
  return {f,one,two,rows,ports,bind,pauseSite,pause,spec,policy,journal,inputs,stop,completeStop,refreshed,getCurrent:()=>current,setCurrent:(v:MigrationState)=>{current=v;},
    setCrash:(v:boolean)=>{crash=v;},prepareRealIntent,withRecord:<T>(work:()=>T)=>withMigrationRecord(journal.log,spec,policy,work)};
}

it('apply stops one journal-bound session at a time and records the remaining writer',async()=>{
  const x=await applyFleet();await x.pauseSite();
  const first=x.stop(0), claim=await x.bind().stop.act(x.one.site,first);
  expect(x.f.signals).toEqual([32]);
  expect(claim.artifacts?.map(a=>a.name)).toContain('ledger-live.json');
  const census=claim.artifacts?.find(a=>/^census-[0-9a-f]{16}\.json$/.test(a.name));
  expect(census,'stopped session census').toBeDefined();
  const data=readFileSync(artifactPath(x.one.site,run,first.action,'act',census!.name));
  expect(digest(data.toString())).toBe(census!.sha256);
  expect(JSON.parse(data.toString())).toMatchObject({strictness:'migration',unknown:0,homes:[{...x.rows[0].home,owner:null}],
    final:[{session:x.rows[0].home.sessionId}],busy:[]});
  expect(x.two.state.alive).toBe(true);
  expect(new Set(x.refreshed).size).toBe(8);
  const receipt={version:1 as const,run,action:first.action,role:'act' as const,nonce:first.nonce,machine:x.one.machine,boot:x.rows[0].boot,
    workerSha256:first.workerSha256,outcome:'success' as const,effectSha256:claim.sha256,artifacts:[{name:claim.name,bytes:claim.bytes,sha256:claim.sha256},...claim.artifacts!]};
  writeFileSync(artifactPath(x.one.site,run,first.action,'act','receipt.json'),encodeReceipt(receipt),{mode:0o600,flag:'wx'});
  x.completeStop(first,claim.sha256);
  const pinned=stoppedCensus(x.getCurrent(),x.one.site,x.rows[0]);
  expect(pinned.ref).toEqual({from:{run,action:first.action,slot:'act'},artifact:census});
  expect(pinned.pin).toMatchObject({session:x.rows[0].home.sessionId,launchSha256:digest(x.rows[0].home.sessionId)});
  const file=artifactPath(x.one.site,run,first.action,'act','receipt.json'),original=readFileSync(file);
  const replacement=`${file}.next`;
  writeFileSync(replacement,encodeReceipt({...receipt,effectSha256:digest('different')}),{mode:0o600});renameSync(replacement,file);
  expect(()=>stoppedCensus(x.getCurrent(),x.one.site,x.rows[0])).toThrow(x.rows[0].home.sessionId);
  writeFileSync(replacement,original,{mode:0o600});renameSync(replacement,file);
  const second=x.stop(1), last=await x.bind().stop.act(x.one.site,second);
  expect(x.f.signals).toEqual([32,33]);
  expect(x.f.signalKinds).toEqual(['SIGTERM','SIGTERM']);
  expect(last.artifacts?.map(a=>a.name)).toContain('ledger-cold.json');
});

it('apply holds a busy session and revokes before any stop',async()=>{
  const x=await applyFleet();x.two.state.busy=true;
  await expect(x.pauseSite()).rejects.toThrow('busy');
  expect(x.f.signals).toEqual([]);expect(x.f.revoked()).toBe(true);
});

it('apply holds a surviving identified descendant after signalling only Pi',async()=>{
  const x=await applyFleet();
  x.one.children.push({session:x.rows[0].home.sessionId,pid:107,birth:'birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']});
  x.one.state.childLive=true;x.one.state.childOutlives=true;
  await x.pauseSite();const q=x.stop(0);
  await expect(x.bind().stop.act(x.one.site,q)).rejects.toThrow();
  expect(x.f.signals).toEqual([32]);expect(x.f.signalKinds).toEqual(['SIGTERM']);expect(x.f.revoked()).toBe(true);
});

it('apply never repeats the signal when a stop crashes after its journaled intent',async()=>{
  const x=await applyFleet();await x.pauseSite();const q=x.stop(0);x.prepareRealIntent(q);x.setCrash(true);
  await expect(x.withRecord(()=>x.bind().stop.act(x.one.site,q))).rejects.toThrow('lost reply');
  expect(readFileSync(artifactPath(x.one.site,run,q.action,'act','step-0.json'),'utf8')).toContain('expectedSha256');
  // SIGTERM may have been delivered while Pi remains alive.
  x.one.state.alive=true;x.setCrash(false);
  await expect(x.withRecord(()=>x.bind().stop.act(x.one.site,q))).rejects.toThrow();
  expect(x.f.signals).toEqual([32]);
});

it('apply refuses a different session, action or unverified journal before signalling',async()=>{
  const x=await applyFleet();await x.pauseSite();const q=x.stop(0),saved=x.getCurrent();
  await expect(x.bind().stop.act(x.one.site,{...q,session:x.rows[1].home.sessionId})).rejects.toThrow();
  await expect(x.bind().stop.act(x.one.site,{...q,action:digest('different')})).rejects.toThrow();
  x.setCurrent(structuredClone(saved));
  expect(()=>x.bind()).toThrow();
  expect(x.f.signals).toEqual([]);
});

it('the action claim and fresh stop readback agree without reusing the cold observation',async()=>{
  const f=fleet(), n=f.nodes[0];
  await n.pause();
  const p=journalFenceProviders(n.ports,digest('settings')).stop;
  const act=await p.act(n.site,n.stop);
  expect(act.name).toBe('claim.json');
  expect(act.artifacts?.map(a=>a.name)).toContain('ledger-cold.json');
  const nonce=id(990);n.slot(n.stop,`observe-${nonce.replaceAll('-','')}`);
  const observed=await p.observe(n.site,{...n.stop,role:'observe',nonce},nonce);
  expect(observed.facts).toMatchObject({quiet:true,homes:[{owner:null}]});
  expect(observed.artifacts?.map(a=>a.name)).toContain('ledger-cold.json');
});

it('closes maintenance and reads back inhibition before fencing live loaders and issuing a permit',async()=>{
  const n=fleet().nodes[0];await n.pause();
  expect(n.order.slice(0,5)).toEqual(['close','inhibit','readback','readback','shim']);
  expect(JSON.parse(readFileSync(n.permitFile,'utf8')).pauseLoaderExclusion).toEqual({admissionGeneration:1,
    restartersSha256:digest('restarters'),inertSha256:digest(inertNotice(run).toString())});
});
it.each(['checkpointDrift','readbackMissing','markerCrash','timer'] as const)('refuses %s before changing the live shim',async key=>{
  const n=fleet().nodes[0];n.state[key]=true;
  await expect(n.pause()).rejects.toThrow();expect(n.state.legacy).toBe(false);expect(n.pin()).toBeUndefined();
});

it('withholds the stop permit on a failed inert shim readback',async()=>{
  const n=fleet().nodes[0];n.state.shimDrift=true;
  await expect(n.pause()).rejects.toThrow();expect(n.state.legacy).toBe(true);expect(n.pin()).toBeUndefined();
});

it.each(['shim','keep','interrupted'])('restores a trial after a failed pause %s readback, without issuing a permit or completing the trial',async fault=>{
  const {spec,policy,journal,one,ports,pause,getCurrent,inputs}=await applyFleet('trial');
  // Trim the fixture to the actual pause intent before invoking the job.
  journal.log.journal.length=journal.log.revision=getCurrent().revision;
  const root=one.site.runDir;
  Object.assign(one.site,{root,agentDir:root,runDir:join(root,'roam/deploy/runs')});
  const site=one.site,at={run,action:pause.action,slot:'act'};
  const put=(slot:string,name:string,bytes:Buffer)=>writeFileSync(join(one.slot(pause,slot),name),bytes,{mode:0o600,flag:'wx'});
  put('act','request.json',encodeRequest(pause));put('in','spec.json',Buffer.from(canonicalJson(spec)));
  put('inputs','inputs.json',Buffer.from(canonicalJson(inputs)));
  for(const ref of [inputs.roster,inputs.writers,inputs.external,inputs.proof,inputs.stage]){
    const dir=one.slot({...pause,action:ref.from.action},ref.from.slot);
    writeFileSync(join(dir,ref.artifact.name),ref.artifact.name,{mode:0o600,flag:'wx'});
  }
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600,flag:'wx'});
  const checkpoint=localCheckpoint(site,at,spec.generations[one.machine]);
  const local=ports.local!;
  const fence=journalFenceProviders({...ports,local:{...local,revoke:()=>revokeSitePermits(getCurrent(),site),
    async authorize(target,request,input){
      const saved=await local.authorize(target,request,input);
      return {...saved,...checkpoint,async close(){
        const fence=await checkpoint.close();one.state.startedAt=fence.startedAt;return fence;
      },guard:async()=>null,process:{...saved.process,now:Date.now},
        async journal(ref){put('act','site-inhibition.json',Buffer.from(canonicalJson(ref)));}};
    }},async inhibit(){
      const bytes=canonicalJson({version:1,run,generation:2,source:at,prior:inputs.external.artifact.sha256});
      put('act','journal.json',Buffer.from(bytes));
      return {check:fault==='keep'?{ok:false,reason:'observe',strictness:'migration'}:{ok:true,strictness:'migration'},journal:{from:at,artifact:artifact('journal.json',bytes)}};
    }},spec.settings[one.machine]);
  if(fault==='interrupted'){
    const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
    const before=await admission.readAdmission(site.root),closed=await checkpoint.close();
    recordPauseSwitches(site,pause,{binding:digest('switches'),fence:closed,shimAction:actionId(pause.action,one.machine,'pause',pause.specSha256,0)});
    put('act','journal.json',encode({version:1,source:at,prior:inputs.external,generation:2}));
    put('act','inhibit-0.json',encode({version:1,run,generation:2,id:'keep:terminal',definition:digest('terminal')}));
    const owner=(pid:number)=>{
      const value={pid,birth:'fixture'};
      for(const [name,data] of [['started.json',value],['prepared.json',{request:pause,owner:value,boot:closed.boot,admission:before}]] as const)
        writeFileSync(artifactPath(site,run,pause.action,'act',name),encode(data),{mode:0o600});
    };
    const recover=()=>settleInterruptedPause(site,getCurrent(),pause.action,()=>revokeSitePermits(getCurrent(),site));
    owner(process.pid);
    await expect(recover()).rejects.toThrow();
    expect(existsSync(artifactPath(site,run,pause.action,'act','stop-revoked.json'))).toBe(false);
    const child=spawnSync(process.execPath,['-e','process.exit(73)'],{env:{}});
    expect(child.status).toBe(73);owner(child.pid);
    await expect(settleInterruptedPause(site,getCurrent(),digest('other'),async()=>{})).rejects.toThrow();
    const proof=await recover();
    expect(proof).toMatchObject({action:pause.action,request:digest(encodeRequest(pause).toString()),generation:2});
    expect(await recover()).toEqual(proof);
    for(const name of ['receipt.json','claim.json','result.json','inhibited-0.json'])
      expect(existsSync(artifactPath(site,run,pause.action,'act',name))).toBe(false);
    put('act','ledger-permit.json',encode({}));
    await expect(recover()).rejects.toThrow();
    rmSync(artifactPath(site,run,pause.action,'act','ledger-permit.json'));
  }else{
    const args=jobArgv('/node','/entry',pause,root,'act').slice(4);
    const code=await withMigrationRecord(journal.log,spec,policy,()=>runDeployJob(site,args,Buffer.alloc(0),
      {out(){},err(){}},new Map([['pause',fence.pause]])));
    expect(code).toBe(jobExit.failed);
    expect(parseReceipt(readFileSync(artifactPath(site,run,pause.action,'act','receipt.json'))).outcome).toBe('failed');
    expect(one.state.legacy).toBe(fault==='shim');
  }
  const evidence=JSON.parse(readFileSync(artifactPath(one.site,run,pause.action,'act','pause-hold.json'),'utf8'));
  expect(evidence.request).toBe(digest(encodeRequest(pause).toString()));
  expect(evidence.fence.generation).toBe(spec.generations[one.machine]);
  expect(existsSync(artifactPath(one.site,run,pause.action,'act','ledger-permit.json'))).toBe(false);
  journal.add({kind:'failed',step:'pause',target:one.machine,action:pause.action,reason:'explicit-failure'});
  const dir=join(one.site.runDir,run);
  for(const [name,value] of [['spec',spec],['fleet',journal.log]] as const)
    writeFileSync(join(dir,`${name}.json`),canonicalJson(value),{flag:'wx',mode:0o600});
  const clock=vi.spyOn(recordIO,'sample').mockResolvedValue({at:1500,mono:1500,up:1500,boot:id(100)});
  onTestFinished(()=>clock.mockRestore());
  const record=migrationJournal(dir,spec,{...policy,confirmedRevocations:(_,request)=>request.sites.map(s=>s.machine)});
  const unexpected=async():Promise<never>=>{throw Error('unexpected dispatch');};
  const recovery=driverJournal(record,{check:unexpected,read:unexpected,plan:unexpected,copy:unexpected,inputs:unexpected,
    cold:unexpected,observe:unexpected,dispatch:unexpected,settle:unexpected,revoke:async()=>one.ports.local!.revoke(),
    async restore(state,plan){
      expect(plan).toBeNull();
      expect(state.roots.map(r=>r.intent.target)).toEqual([one.machine]);
      expect(failedPause(state,site,pause)?.ref.artifact.name).toBe('pause-hold.json');
      // Exercise this guard independently of replay's permit barrier.
      const peer=state.targets.find(target=>target.target!==site.machine)!;
      const withStop={...state,targets:state.targets.map(target=>target===peer?{...target,history:[...target.history,
        {intent:{step:'stop'}} as typeof target.history[number]]}:target)};
      expect(()=>failedPause(withStop,site,pause)).toThrow('pause-recovery-unverified');
      const {action}=state.roots[0].intent;
      const pin={machine:one.machine,ref:ref('restored.json',action)};
      return [{kind:'proof',role:'restored',pin,observation:{...pin.ref,from:{run,action,slot:`observe-${'1'.repeat(32)}`}},expiresAt:2000}];
    }});
  expect(await recovery.recoverTrial!(await recovery.fleet.openRun(dir),new Map())).toBe('trial-restored');
  expect(await record.read()).toMatchObject({outcome:'trial-restored',firstApply:null,progress:{plan:null}});
});

it('recovers an already paused peer from its receipt when another proof fails before the permit barrier',async()=>{
  const {spec,policy,journal,one,ports,pause,getCurrent}=await applyFleet('trial');
  one.state.generation=spec.generations[one.machine];
  const dir=one.slot(pause,'act');
  const result=await journalFenceProviders(ports,spec.settings[one.machine]).pause.act(one.site,pause);
  const permit=result.artifacts!.find(a=>a.name==='ledger-permit.json')!;
  writeFileSync(join(dir,'request.json'),encodeRequest(pause),{mode:0o600,flag:'wx'});
  writeFileSync(join(dir,'receipt.json'),encodeReceipt({version:1,run,action:pause.action,role:'act',nonce:pause.nonce,
    boot:one.clock.boot,machine:one.machine,workerSha256:pause.workerSha256,outcome:'success',effectSha256:result.sha256,
    artifacts:[permit,{name:result.name,sha256:result.sha256,bytes:result.bytes}]}),{mode:0o600,flag:'wx'});
  journal.log.journal.length=journal.log.revision=getCurrent().revision+3;
  const peer=journal.log.journal.at(-1)!,success=journal.log.journal.at(-3)!.event;
  if(peer.event.kind!=='success' || success.kind!=='success')throw Error('pause missing');
  success.digest=result.sha256;
  peer.event={kind:'failed',action:peer.event.action,target:peer.event.target,step:'pause',reason:'explicit-failure'};
  const replay=()=>replayMigration(journal.log,spec,{...policy,confirmedRevocations:(_,request)=>request.sites.map(s=>s.machine)});
  expect(()=>applyStop.restorationPermit(replay(),one.site,pause)).toThrow();
  journal.add({kind:'revoke-permits'});journal.begin('restore',one.machine);
  const state=replay();
  expect(state.proofs).toHaveLength(0);
  expect(applyStop.restorationPermit(state,one.site,pause).artifact).toEqual(permit);
  writeFileSync(join(dir,'ledger-permit.json'),'{}');
  expect(()=>applyStop.restorationPermit(state,one.site,pause)).toThrow();
});


it.each([
  ['idle','exit 0',1,null],
  ['busy then idle','if [ -f "$2" ]; then exit 0; fi; : > "$2"; exit 75',2,null],
  ['still busy','exit 75',3,'owner-busy'],
  ['hash mismatch','exit 0',0,'owner-quiesce-unverified'],
  ['missing','exit 0',0,'owner-quiesce-unverified'],
  ['timeout','while :; do :; done',null,'owner-quiesce-unverified'],
  ['unknown exit','exit 2',1,'owner-quiesce-unverified'],
  ['output overflow','head -c 65537 /dev/zero; exit 0',1,'owner-quiesce-unverified'],
] as const)('owner quiesce: %s',async (kind,body,count,reason)=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!;
  if(kind==='still busy')legacyOwner(n);
  const authorize=local.authorize;
  const file=join(n.site.agentDir,'probe'),calls=file+'.calls';
  const script=`#!/bin/sh
if read line || [ -n "$PROBE_PARENT_ONLY" ] || [ "$(id -u)" != "$3" ]; then exit 3; fi
echo invoked >> "$1"
echo sensitive-output; echo sensitive-error >&2
${body}
`;
  vi.stubEnv('PROBE_PARENT_ONLY','not-in-child');onTestFinished(()=>{vi.unstubAllEnvs();});
  if(kind!=='missing')writeFileSync(file,script,{mode:0o700});
  const command={path:file,argv:[calls,file+'.once',String(process.getuid!())],sha256:digest(kind==='hash mismatch'?'other':script)};
  const probe={session:n.stop.session!,command,timeoutMs:kind==='timeout'?100:3000,deferMs:20,maxDefers:2};
  local.authorize=async(...args)=>({...await authorize(...args),quiesce:[probe]});
  await n.pause();
  expect(existsSync(calls)).toBe(false);
  if(reason)await expect(n.halt()).rejects.toThrow(reason);else await n.halt();
  expect(f.signals).toEqual(reason?[]:[32]);
  expect(f.intents).toEqual(reason?[]:[n.machine]);
  expect(f.revoked()).toBe(!!reason);
  if(count!==null)expect(existsSync(calls)?readFileSync(calls,'utf8'):'').toBe('invoked\n'.repeat(count));
  const text=readFileSync(join(n.slot(n.stop,'act'),'owner-quiesce.json'),'utf8');
  expect(text).not.toContain('sensitive');expect(text).not.toContain(file);
  expect(JSON.parse(text)).toMatchObject({session:n.stop.session,outcome:reason??'idle'});
});


it('never starts a probe with less time remaining than its timeout',async()=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!,authorize=local.authorize;
  const path=join(n.site.agentDir,'late'),calls=path+'.calls';
  const script='#!/bin/sh\necho run >> "$1"\nexit 0\n';
  writeFileSync(path,script,{mode:0o700});
  const probe={session:n.stop.session!,command:{path,argv:[calls],sha256:digest(script)},timeoutMs:5000,deferMs:1,maxDefers:0};
  local.authorize=async(...args)=>({...await authorize(...args),quiesce:[probe]});
  await n.pause();
  // Leave 2.5 seconds beyond the 25 seconds reserved for site checks and exit.
  n.clock.advance(n.state.startedAt+120000-n.clock.now()-25000-2500);
  await expect(n.halt()).rejects.toThrow('owner-stop-budget');
  expect(existsSync(calls)).toBe(false);
  expect(JSON.parse(readFileSync(join(n.slot(n.stop,'act'),'owner-quiesce.json'),'utf8')))
    .toMatchObject({outcome:'owner-stop-budget',attempts:[]});
  expect(f.intents).toEqual([]);
  expect(f.signals).toEqual([]);
});

it('rechecks the stop permit after a quiesce deferral before writing intent',async()=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!,authorize=local.authorize;
  const file=join(n.site.agentDir,'probe'),marker=file+'.once';
  const script='#!/bin/sh\nif [ -f "$1" ]; then exit 0; fi; : > "$1"; exit 75\n';
  writeFileSync(file,script,{mode:0o700});
  const probe={session:n.stop.session!,command:{path:file,argv:[marker],sha256:digest(script)},timeoutMs:3000,deferMs:20,maxDefers:2};
  let duringStop=false;
  local.authorize=async(...args)=>{
    const grant=await authorize(...args),wait=grant.process.wait;
    return {...grant,quiesce:[probe],process:{...grant.process,async wait(ms){await wait(ms);if(duringStop)n.state.guarded=false;}}};
  };
  await n.pause();duringStop=true;
  await expect(n.halt()).rejects.toThrow();
  expect(existsSync(marker)).toBe(true);
  expect(f.intents).toEqual([]);
  expect(f.signals).toEqual([]);
  expect(f.revoked()).toBe(true);
});

it.each(['idle','busy','unverified'])('stops the quiesce owner first when its probe is %s',async kind=>{
  const x=await applyFleet('apply',[piSessionId(31)]),site=x.one.site;
  const local=x.ports.local!,authorize=local.authorize,path=join(site.agentDir,'first-probe');
  const script=`#!/bin/sh\nexit ${kind==='idle'?0:kind==='busy'?75:2}\n`;
  writeFileSync(path,script,{mode:0o700});
  const probe={session:piSessionId(31),command:{path,argv:[],sha256:digest(script)},timeoutMs:5000,deferMs:20000,maxDefers:2};
  local.authorize=async(...args)=>({...await authorize(...args),quiesce:[probe]});
  await x.pauseSite();
  const state=x.getCurrent(),homes=x.rows.map(row=>row.home);
  expect(migrationActions(state,homes,state.lastAt).map(a=>a.session)).toEqual([piSessionId(31)]);
  const q=x.stop(1),result=x.bind().stop.act(site,q);
  if(kind==='idle'){
    x.completeStop(q,(await result).sha256);
    expect(x.f.signals).toEqual([33]);
    const next=x.getCurrent();
    expect(migrationActions(next,[homes[0],{...homes[1],owner:null}],next.lastAt).map(a=>a.session)).toEqual([piSessionId(30)]);
  }else{
    await expect(result).rejects.toThrow(kind==='busy'?'owner-busy':'owner-quiesce-unverified');
    expect(x.f.signals).toEqual([]);
    expect(existsSync(artifactPath(site,run,q.action,'act','stop-intent.json'))).toBe(false);
    const evidence=JSON.parse(readFileSync(artifactPath(site,run,q.action,'act','owner-quiesce.json'),'utf8'));
    expect(evidence.attempts).toEqual(kind==='busy'?['busy','busy','busy']:['unverified']);
  }
});

it('reserves the full cost of later probes before stopping the first owner',async()=>{
  const x=await applyFleet(),site=x.one.site,local=x.ports.local!,authorize=local.authorize;
  const path=join(site.agentDir,'idle-probe'),script='#!/bin/sh\nexit 0\n';
  writeFileSync(path,script,{mode:0o700});
  const quiesce=x.rows.map(({home},i)=>({session:home.sessionId,command:{path,argv:[],sha256:digest(script)},
    timeoutMs:1000,deferMs:20000,maxDefers:i}));
  local.authorize=async(...args)=>({...await authorize(...args),quiesce});
  await x.pauseSite();
  // The later probe needs 22s. Only 46s remain for that probe, site checks and one exit.
  x.one.clock.advance(72000);x.two.clock.advance(72000);
  const q=x.stop(0);
  await expect(x.bind().stop.act(site,q)).rejects.toThrow('owner-stop-budget');
  expect(x.f.signals).toEqual([]);
  expect(existsSync(artifactPath(site,run,q.action,'act','stop-intent.json'))).toBe(false);
});

it('names a spent stop budget when the owner check runs past the deadline',async()=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!,authorize=local.authorize;
  local.authorize=async(...args)=>{
    const b=await authorize(...args),io=b.process;
    return {...b,process:{...io,async permit(row,exited){await io.permit(row,exited);n.clock.advance(120000);}}};
  };
  await n.pause();
  await expect(n.halt()).rejects.toThrow('owner-stop-budget');
  expect(f.intents).toEqual([]);expect(f.signalKinds).toEqual([]);
});

it.each([25000,24999,0])('checks a stop without a probe with %i ms remaining on the fence',async available=>{
  const f=fleet(),n=f.nodes[0];
  await n.pause();
  n.clock.advance(n.state.startedAt+120000-n.clock.now()-available);
  if(available===25000)await n.halt();
  else await expect(n.halt()).rejects.toThrow('owner-stop-budget');
  expect(f.intents).toEqual(available===25000?[n.machine]:[]);
  expect(f.signalKinds).toEqual(available===25000?['SIGTERM']:[]);
});

it.each(['busy','unverified','no time','slow exit','late admission','missing revocation','started step'])('owner quiesce authorizes pre-write restore only after verified refusal: %s',async kind=>{
  const x=await applyFleet(),site=x.one.site,root=site.runDir;
  Object.assign(site,{root,runDir:join(root,'roam/deploy/runs')});
  await x.pauseSite();
  const local=x.ports.local!,authorize=local.authorize;
  if(kind==='slow exit'){
    // Start with 35s left. The first exit takes 11s of its allowed 15s.
    x.one.clock.advance(83000);x.two.clock.advance(83000);
    local.authorize=async(...args)=>{
      const b=await authorize(...args),io=b.process;
      return {...b,process:{...io,async signal(pid,signal){await io.signal(pid,signal);await io.wait(11000);}}};
    };
    const first=x.stop(0);
    x.completeStop(first,(await x.bind().stop.act(site,first)).sha256);
    local.authorize=authorize;
  }
  const q=x.stop(kind==='slow exit'?1:0),idle=artifactPath(site,run,q.action,'act','owner-quiesce.json');
  let delayed=false;
  x.prepareRealIntent(q,true,()=>{
    if(kind==='late admission' && !delayed && existsSync(idle)){
      delayed=true;
      x.one.clock.advance(94000);x.two.clock.advance(94000);
    }
  });
  if(kind!=='slow exit'){
    const script=`#!/bin/sh\nexit ${kind==='late admission'?0:75}\n`,file=join(root,'probe');
    if(kind!=='unverified')writeFileSync(file,script,{mode:0o700});
    if(kind==='no time'){x.one.clock.advance(100000);x.two.clock.advance(100000);}
    const probe={session:q.session!,command:{path:file,argv:[],sha256:digest(script)},timeoutMs:3000,deferMs:20,maxDefers:0};
    local.authorize=async(...args)=>({...await authorize(...args),quiesce:[probe]});
  }
  local.revoke=async()=>{
    if(kind==='missing revocation')return;
    writeFileSync(artifactPath(site,run,x.pause.action,'act','stop-revoked.json'),Buffer.from(canonicalJson({run,machine:site.machine,generation:1,specSha256:q.specSha256})),{mode:0o600,flag:'wx'});
    if(kind==='started step')writeFileSync(artifactPath(site,run,q.action,'act','step-0.json'),'{}',{mode:0o600,flag:'wx'});
  };
  const args=jobArgv('/node','/entry',q,root,'act').slice(4);
  const code=await x.withRecord(()=>runDeployJob(site,args,Buffer.alloc(0),{out(){},err(){}},new Map([['stop',x.bind().stop]])));
  expect(x.f.signals).toEqual(kind==='slow exit'?[32]:[]);
  const confirmed=kind!=='missing revocation' && kind!=='started step';
  if(kind==='no time'||kind==='slow exit'||kind==='late admission'){
    expect(existsSync(artifactPath(site,run,q.action,'act','step-0.json'))).toBe(false);
    if(kind==='late admission')expect(JSON.parse(readFileSync(idle,'utf8')).outcome).toBe('idle');
    const hold=kind==='late admission'?artifactPath(site,run,q.action,'act','owner-stop-budget.json'):idle;
    expect(JSON.parse(readFileSync(hold,'utf8'))).toMatchObject({attempts:[],outcome:'owner-stop-budget'});
  }
  expect(code).toBe(confirmed?jobExit.failed:jobExit.unknown);
  const receipt=parseReceipt(readFileSync(artifactPath(site,run,q.action,'act','receipt.json')));
  expect(receipt.outcome).toBe(confirmed?'failed':'unknown');
  if(confirmed){
    x.journal.add({kind:'failed',step:'stop',target:site.machine,session:q.session,action:q.action,reason:'explicit-failure'});
    const state=replayMigration(x.journal.log,x.spec,x.policy);
    expect(applyRestoreSettled(state)).toBe(true);
    expect(recoveryRows(state,site,x.rows)).toEqual(kind==='slow exit'?
      {stopped:[x.rows[0]],unchanged:[x.rows[1]]}:{stopped:[],unchanged:x.rows});
  }
});

it.each(['before','idle','after idle','defer','revoked during defer'] as const)('checks the remaining stop budget and permit %s',async phase=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!,authorize=local.authorize;
  const path=join(n.site.agentDir,'budget'),calls=path+'.calls';
  const script=`#!/bin/sh
if [ -f "$1" ]; then echo retry >> "$1";exit 0;fi
echo first > "$1"
exit ${phase.includes('defer')?75:0}
`;
  writeFileSync(path,script,{mode:0o700});
  const probe={session:n.stop.session!,command:{path,argv:[calls],sha256:digest(script)},timeoutMs:1000,deferMs:10000,maxDefers:1};
  local.authorize=async(...args)=>{
    const b=await authorize(...args),io=b.process;
    return {...b,quiesce:[probe],async cohort(){
      if(phase==='after idle' && existsSync(calls))n.state.guarded=false;
      await b.cohort();
    },process:{...io,
      now:()=>io.now()+(phase==='idle' && existsSync(calls)?120000:0),
      async wait(ms){await io.wait(ms);if(ms===probe.deferMs && phase==='revoked during defer')n.state.guarded=false;},
    }};
  };
  await n.pause();
  if(phase==='before')n.clock.advance(100000);
  if(phase==='defer')n.clock.advance(90000);
  const reason=phase==='before'||phase==='defer'?'owner-stop-budget':'owner-quiesce-unverified';
  await expect(n.halt()).rejects.toThrow(reason);
  expect(f.intents).toEqual([]);expect(f.signalKinds).toEqual([]);
  expect(existsSync(calls)?readFileSync(calls,'utf8'):'').toBe(phase==='before'?'':'first\n');
  expect(JSON.parse(readFileSync(join(n.slot(n.stop,'act'),'owner-quiesce.json'),'utf8')).outcome).toBe(reason);
});

it.each(['timeout','leader exit','inherited pipes'] as const)('reaps the entire quiesce probe group on %s',async phase=>{
  const f=fleet(),n=f.nodes[0],local=n.ports.local!,authorize=local.authorize;
  const path=join(n.site.agentDir,'group'),ids=path+'.ids';
  const script=`#!/bin/sh
sleep 3 ${phase==='inherited pipes'?'':'>/dev/null 2>&1'} &
echo "$$ $!" > "$1"
${phase==='timeout'?'while :; do :; done':'exit 0'}
`;
  writeFileSync(path,script,{mode:0o700});
  const probe={session:n.stop.session!,command:{path,argv:[ids],sha256:digest(script)},timeoutMs:500,deferMs:1,maxDefers:0};
  local.authorize=async(...args)=>({...await authorize(...args),quiesce:[probe]});
  await n.pause();await expect(n.halt()).rejects.toThrow('owner-quiesce-unverified');
  const [group,child]=readFileSync(ids,'utf8').trim().split(' ').map(Number);
  expect(group).toBeGreaterThan(1);expect(child).toBeGreaterThan(1);
  for(const pid of [-group,child])expect(()=>process.kill(pid,0)).toThrow(expect.objectContaining({code:'ESRCH'}));
  expect(f.intents).toEqual([]);expect(f.signals).toEqual([]);
});
