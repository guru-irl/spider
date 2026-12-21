import {inertNotice} from '../deploy-legacy-shim';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionId, TerminalAddress } from '@spider/herdr/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { deployFakes } from './deploy-fakes';
import { drainRoster } from '../deploy-drain';
import { canonicalJson, type Artifact, type Request, type Session } from '../deploy-wire';
import { journalFenceProviders, refreshStopPermit, migrationPause, checkStopSet, identifyPiChild, configuredMcpChild, type FencePorts, type StopDriver, type KnownPiChild } from '../deploy-ledger-pause';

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
      home: { sessionId: id(30 + i), machine, owner, epoch: 1, role: i === 7 ? 'controller' : 'ordinary', build: 'old' },
      boot: clock.boot, uid: 100, terminal: 'pane', core: 'core', createdAt: 1, launcher: 'herdr-shell-child',
      cwd: '/work', file: '/session', kind: 'managed', provider: 'p', model: 'm', thinking: 'low',
    };
    const session = row.home.sessionId;
    const pauseAction = digest(machine);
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
  const broker:KnownPiChild = {session:id(30),pid:107,birth:'birth',kind:'broker',argv0:'/usr/bin/node',argvPrefix:['/opt/spider/dist/intercom/broker.mjs']};
  const actual = {session:id(30),pid:107,birth:'birth',argv:['/usr/bin/node','/opt/spider/dist/intercom/broker.mjs']};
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
