import type { At, Ref, Pin } from './deploy-migration';
import type { Inventory } from './deploy-ledger-sources';
import { createHash } from 'node:crypto';
import type { MachineId } from '@spider/db-core/roam/types';
import { requireMigrationRestarters, type PinnedCoreRoute, type RestarterCheck } from './deploy-inhibit';
import type { ProcessSnapshot } from './deploy-processes';
import type { Release } from './deploy-release';
import { requireMigrationQuiet, type CensusResult } from './deploy-roster';
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Provider, type Request, type Roster, type Session, type Site } from './deploy-wire';
import { privateBytes, publishEvidence } from './fleet-observe';
import type { Digest, FleetRun } from './fleet-record';

import type { LocalIO } from './relocate/local';
import type { SessionProcessTree } from './relocate/local-process';

type PauseInputs = { roster: Ref; external: Ref; writers: Ref; proof: Ref; stage: Ref; pauseAction: string };

type Identity = { uid: number; boot: string; birth: string; executable: Digest; path?: string };
type Descriptor = { path: string; dev: bigint; ino: bigint; deleted: boolean };
type WriterPin = Identity & { pid: number; role: 'owner' | 'broker' | 'excluded' | 'service' };
type LedgerEvidence = {
  openSessions: string[]; groups: number[];
  claims: { session: string; pid: number; birth: string; boot?: string }[];
  panes: { session: string; core: string; terminal: string; file: string | null; cwd: string }[];
  files: Omit<Descriptor, 'deleted'>[];
  runs: { session: string; status: string; pid: number | null; birth: string | null; host: number | null }[];
  feeds: { session: string; pid: number; birth: string; generation: string }[];
  homes: { session: string; machine: string; epoch: number }[]; bindings: { session: string; root: string }[];
  pins: WriterPin[]; residents: { session: string; machine: string; root: string; file: string }[];
  sockets: { pid: number; path: string; clients: number[] }[];
};
type WriterIO = {
  table(): Promise<string>;
  descriptors(pid: number): Promise<readonly Descriptor[]>;
  probe(pid: number): Promise<Identity | null>;
  snapshot(site: Site, saved: readonly Session[]): Promise<ProcessSnapshot>;
  former?(): Promise<{ machine: Site['machine']; stores: string[]; state: string[]; transcripts: string[] }>;
  evidence?(inventory: Inventory): Promise<LedgerEvidence>;
};
type StrictSnapshot = ProcessSnapshot & { brokers: readonly { pid: number; birth: string; clients: readonly string[] }[]; coverage: Digest };
type DrainPorts = Pick<LocalIO, 'probe' | 'signal'> & {
  now(): number;
  wait(ms: number): Promise<void>;
  tree(pid: number): Promise<SessionProcessTree>;
  permit(row: Session, stopped: ReadonlySet<string>): Promise<void>;
  intent(row: Session, work: () => Promise<void>): Promise<void>;
  released(row: Session): Promise<boolean>;
};

type Fence = { startedAt: number; generation: number; boot: string };
type Reading = Pick<StrictSnapshot, 'coverage' | 'brokers'> & {
  at: number;
  owners: { session: string; seq: number; renewedAt: number; since: number }[];
};
type Permit = {
  kind: 'permit'; strictness: 'migration'; binding: Digest; fence: Fence; journal: Ref; shim: Ref;
  first: Reading; second: Reading;
};
type Evidence = Permit | { kind: 'live'; binding: Digest; reading: Reading } |
  { kind: 'cold'; binding: Digest; reading: Reading; census: CensusResult; restarters: RestarterCheck };

// Only trusted local bindings can supply effects. No capability or callback comes from the wire.
type Bound = {
  /** Successful earlier stops, authenticated by the current journal. */
  stopped: readonly string[];
  proof: Ref; roster: Roster; route: PinnedCoreRoute; inventory: Inventory; io: WriterIO; legacyRequest: Request;
  owners: ReadonlyMap<string, { terminalPid: number; terminalBirth: string; executable: string }>;
  close(): Promise<Fence>;
  guard(shim: Ref): Promise<Fence | null>;
  journal(ref: Ref): Promise<void>;
  permit(): Promise<Ref | undefined>;
  readback(at: At): Promise<At>;
  cohort(): Promise<void>;
  process: DrainPorts;
  drain(site: Site, roster: Roster, ports?: DrainPorts): Promise<void>;
};
export type FencePorts = {
  readInputs<T>(site: Site, q: Request, parse: (v: unknown) => T): T;
  snapshot(site: Site, saved: readonly Session[], inventory: Inventory, io: WriterIO): Promise<StrictSnapshot>;
  inhibit(site: Site, prior: Ref, route: PinnedCoreRoute, at: At): Promise<{ check: RestarterCheck; journal: Ref | null }>;
  check(site: Site, prior: Ref, journal: Ref, route: PinnedCoreRoute, at: At): Promise<RestarterCheck>;
  legacy: { preflight(site: Site, release: Release, at: At): Promise<Artifact>; fence(site: Site, q: Request): Promise<Artifact> };
  cold(site: Site, at: At): Promise<{ census: CensusResult; restarters: RestarterCheck }>;
  local?: {
    parsePauseInputs(value: unknown): PauseInputs;
    authorize(site: Site, q: Request, inputs: PauseInputs): Promise<Bound>;
    revoke(): Promise<void>;
  };
};
export type StopDriver = {
  run: { spec: Pick<FleetRun['spec'], 'machines' | 'run'> }; sites: readonly MachineId[];
  check(): Promise<void>;
  stopSet?: { refresh(pin: Pin): Promise<Pin>; revoke(): Promise<void> };
};

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw Error('ledger-fence-unproven');
}
const hash = (data: unknown) => createHash('sha256').update(canonicalJson(data)).digest('hex');
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const drainBudget = 120000;
const renewalInterval = 2000;

// Refresh on the owning machine's clock. Neither a hub timestamp nor an earlier receipt proves liveness.
export async function checkStopSet(d: StopDriver, permits: readonly Pin[]): Promise<void> {
  const authority = d.stopSet;
  requireProof(authority);
  try {
    await d.check();
    const { machines, run } = d.run.spec;
    const exact = (ids: readonly string[]) => ids.length === machines.length && new Set(ids).size === ids.length &&
      machines.every(machine => ids.includes(machine));
    requireProof(machines.length && exact(machines) && exact(d.sites) && exact(permits.map(pin => pin.machine)));
    for (const { ref: { from, artifact } } of permits) {
      requireProof(from.run === run && from.slot === 'act' && digest(from.action) &&
        artifact.name === 'ledger-permit.json' && digest(artifact.sha256) && integer(artifact.bytes) && artifact.bytes > 0);
    }
    const refreshed = await Promise.allSettled(permits.map(async pin => {
      const expected = hash(pin);
      requireProof(hash(await authority.refresh(pin)) === expected);
    }));
    const failed = refreshed.find(row => row.status === 'rejected');
    if (failed) throw failed.reason;
    await d.check();
  } catch (error) {
    await authority.revoke();
    throw error;
  }
}

function deadline(fence: Fence, now: number) {
  requireProof(integer(fence.startedAt) && integer(fence.generation) && fence.boot && integer(now) && now >= fence.startedAt);
  if (now - fence.startedAt >= drainBudget) throw Error('busy');
}

function readOwners(snapshot: StrictSnapshot, bound: Bound, stopped: ReadonlySet<string>, fence: Fence, at: number): Reading | null {
  const { roster } = bound;
  const { rows, coverage, brokers, boot, uid } = snapshot;
  requireProof(boot === fence.boot && digest(coverage) && !snapshot.unknownWriters?.length && !snapshot.rosterProblems?.length &&
    snapshot.unknown === 0 && !snapshot.jobs.some(job => job.active) && rows.length + stopped.size === roster.sessions.length);
  const owners: Reading['owners'] = [];
  const seen = new Set<string>();
  const pids = new Set<number>();
  let busy = snapshot.busy.length > 0 || snapshot.details.length > 0;
  for (const saved of roster.sessions) {
    const { sessionId: session, owner } = saved.home;
    requireProof(owner && !pids.has(owner.pid) && !seen.has(session) && saved.boot === boot && saved.uid === uid);
    pids.add(owner.pid);
    seen.add(session);
    const row = rows.find(item => item.presence.sessionId === session);
    if (stopped.has(session)) {
      requireProof(!row && snapshot.absent.some(item => same(item, owner)));
      continue;
    }
    const pin = bound.owners.get(session);
    requireProof(row && pin && !snapshot.absent.some(item => same(item, owner)));
    const { presence, process: pi, lock, terminal } = row;
    // Role is assigned by the saved fleet roster, not discovered by the process reader.
    requireProof(row.home && same({ ...row.home, role: saved.home.role }, saved.home) && presence.pid === owner.pid && presence.startIdentity === owner.birth &&
      presence.sessionFile === saved.file && presence.kind === 'top-level' && presence.mode === 'tui' && !presence.extensionArguments.length &&
      pi.kind === 'live' && pi.executable === pin.executable && pi.pi && pi.uid === uid && pi.pid === owner.pid && pi.birth === owner.birth &&
      lock && lock.bootId === boot && lock.identity.pid === owner.pid && lock.identity.startIdentity === owner.birth &&
      lock.pendingOperationId === null && lock.pendingFile === null && lock.pendingCoreId === null &&
      terminal && terminal.pid === pin.terminalPid && terminal.birth === pin.terminalBirth && terminal.address === presence.hcAddress &&
      terminal.id === saved.terminal && terminal.createdAt === saved.createdAt && terminal.core === saved.core &&
      terminal.cwd === saved.cwd && (saved.launcher === 'herdr-pane' ? terminal.pid === owner.pid && terminal.birth === owner.birth :
        terminal.pid !== owner.pid && terminal.members.some(member => same(member, owner))));
    const turn = presence.turn;
    requireProof(turn && typeof turn.active === 'boolean' && integer(turn.seq) && integer(turn.since) && turn.since <= at &&
      integer(turn.renewedAt) && turn.renewedAt <= at);
    if (turn.active || turn.renewedAt <= fence.startedAt || at - turn.renewedAt > 2 * renewalInterval) busy = true;
    owners.push({ session, seq: turn.seq, since: turn.since, renewedAt: turn.renewedAt });
  }
  for (const broker of brokers) {
    requireProof(!pids.has(broker.pid) && broker.clients.length && new Set(broker.clients).size === broker.clients.length &&
      broker.clients.every(id => seen.has(id) && !stopped.has(id)));
    pids.add(broker.pid);
  }
  const related = (pid: number, birth: string | null) => rows.some(row => row.presence.pid === pid && row.presence.startIdentity === birth) ||
    brokers.some(broker => broker.pid === pid && broker.birth === birth);
  requireProof(snapshot.holders.every(holder => related(holder.pid, holder.birth)) &&
    snapshot.auxiliaries.every(aux => aux.uid === uid && aux.kind === 'broker' && brokers.some(broker => broker.pid === aux.pid && broker.birth === aux.birth)));
  if (!rows.length) requireProof(!brokers.length && !snapshot.holders.length && !snapshot.auxiliaries.length);
  return busy ? null : { at, owners, coverage, brokers };
}

function continuous(before: Reading, after: Reading, pair: boolean) {
  return after.at - before.at >= (pair ? renewalInterval : 0) && after.owners.every(owner => {
    const prior = before.owners.find(row => row.session === owner.session);
    return prior && prior.seq === owner.seq && prior.since === owner.since &&
      (pair ? prior.renewedAt < owner.renewedAt : prior.renewedAt <= owner.renewedAt);
  });
}

function fields(value: unknown, keys: string): value is Record<string, unknown> {
  const names = keys.split(' ');
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}
function validRef(value: unknown): value is Ref {
  return fields(value, 'artifact from') && fields(value.artifact, 'bytes name sha256') && fields(value.from, 'action run slot') &&
    digest(value.artifact.sha256) && integer(value.artifact.bytes) && typeof value.artifact.name === 'string' &&
    digest(value.from.action) && typeof value.from.run === 'string' && value.from.slot === 'act';
}
function validReading(value: unknown): value is Reading {
  return fields(value, 'at brokers coverage owners') && integer(value.at) && digest(value.coverage) &&
    Array.isArray(value.brokers) && value.brokers.every(broker => fields(broker, 'birth clients pid') && integer(broker.pid) &&
      typeof broker.birth === 'string' && Array.isArray(broker.clients) && broker.clients.every((id: unknown) => typeof id === 'string')) &&
    Array.isArray(value.owners) && value.owners.every(owner => fields(owner, 'renewedAt seq session since') &&
      typeof owner.session === 'string' && integer(owner.seq) && integer(owner.since) && integer(owner.renewedAt));
}
function validPermit(value: unknown): value is Permit {
  return fields(value, 'binding fence first journal kind second shim strictness') && value.kind === 'permit' &&
    value.strictness === 'migration' && digest(value.binding) && validRef(value.journal) && validRef(value.shim) &&
    fields(value.fence, 'boot generation startedAt') && typeof value.fence.boot === 'string' &&
    integer(value.fence.generation) && integer(value.fence.startedAt) && validReading(value.first) && validReading(value.second);
}

// The permit ref comes from the authenticated successful pause, never directory discovery.
function readPermit(site: Site, ref: Ref | undefined, at: At): Permit {
  requireProof(ref && same(ref.from, at) && ref.artifact.name === 'ledger-permit.json');
  const bytes = privateBytes(artifactPath(site, at.run, at.action, at.slot, ref.artifact.name), 1024 * 1024);
  requireProof(bytes.length === ref.artifact.bytes && createHash('sha256').update(bytes).digest('hex') === ref.artifact.sha256);
  const permit = strictFleetJson(bytes);
  requireProof(validPermit(permit) && Buffer.from(canonicalJson(permit)).equals(bytes));
  const { first, second, fence } = permit;
  for (const reading of [first, second]) {
    deadline(fence, reading.at);
    requireProof(new Set(reading.owners.map(owner => owner.session)).size === reading.owners.length &&
      reading.owners.every(owner => owner.renewedAt > fence.startedAt && owner.renewedAt <= reading.at));
  }
  return permit;
}

async function open(p: FencePorts, site: Site, q: Request, step: 'pause' | 'stop', nonce?: string) {
  const local = p.local;
  requireProof(local && q.target === site.machine && (step === 'stop' || q.session === undefined) && q.verb === step && q.step === step &&
    q.role === (nonce === undefined ? 'act' : 'observe') && (nonce === undefined || q.nonce === nonce));
  const inputs = p.readInputs(site, q, local.parsePauseInputs);
  const { pauseAction, external, proof } = inputs;
  requireProof(digest(pauseAction) && (step === 'pause') === (pauseAction === q.action) &&
    [inputs.roster, external, inputs.writers, proof, inputs.stage].every(ref => ref.from.run === q.run));
  const b = await local.authorize(site, q, inputs);
  const { roster, legacyRequest: legacy, process: io } = b;
  requireProof(proof.artifact.name === 'legacy-capability.json' && same(proof, b.proof) &&
    same(roster.writers, inputs.writers.artifact) && same(roster.external, external.artifact) &&
    b.owners.size === roster.sessions.length && b.inventory.sources.machine === site.machine && digest(b.inventory.digest) &&
    roster.sessions.every(row => row.home.machine === site.machine && b.owners.has(row.home.sessionId)) &&
    legacy.action !== pauseAction && legacy.run === q.run && legacy.target === site.machine && legacy.role === 'act' &&
    legacy.specSha256 === q.specSha256 && legacy.workerSha256 === q.workerSha256);
  p.readInputs(site, legacy, value => {
    requireProof(same(value, { capability: proof }));
    return proof;
  });
  const binding = hash({ run: q.run, machine: site.machine, spec: q.specSha256, worker: q.workerSha256, inputs,
    inventory: b.inventory.digest, route: b.route, shimAction: legacy.action });
  const at = { run: q.run, action: q.action, slot: nonce === undefined ? 'act' : `observe-${nonce.replaceAll('-', '')}` };
  let latest: {evidence:Evidence;artifact:Artifact}|undefined;
  let sampledGeneration:number|undefined;
  let jobs:StrictSnapshot['jobs']|undefined;
  function publish(name: string, data: Evidence): Artifact {
    const bytes = Buffer.from(canonicalJson(data));
    requireProof(bytes.length <= 1024 * 1024);
    publishEvidence(artifactPath(site, at.run, at.action, at.slot, name), bytes);
    const artifact={ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    latest={artifact,evidence:data};
    return artifact;
  }
  const guard = async (fence: Fence, shim: Ref) => {
    requireProof(same(await b.guard(shim), fence));
    deadline(fence, io.now());
  };
  // A10 publishes inhibited.json exclusively. Each recheck needs its own reserved evidence slot.
  const used = new Set([at.slot]);
  const sample = async (fence: Fence, journal: Ref, shim: Ref, stopped: ReadonlySet<string>) => {
    await guard(fence, shim);
    const checkAt = await b.readback(at);
    requireProof(checkAt.run === at.run && checkAt.action === at.action && /^observe-[a-f0-9]{32}$/.test(checkAt.slot) && !used.has(checkAt.slot));
    used.add(checkAt.slot);
    const snapshot = await p.snapshot(site, roster.sessions, b.inventory, b.io);
    const reading = readOwners(snapshot, b, stopped, fence, io.now());
    sampledGeneration=fence.generation;
    jobs=structuredClone(snapshot.jobs);
    requireMigrationRestarters(await p.check(site, external, journal, b.route, checkAt));
    await guard(fence, shim);
    return reading;
  };
  const issue = async () => {
    const fence = await b.close();
    deadline(fence, io.now());
    const shim = { artifact: await p.legacy.fence(site, legacy), from: { run: q.run, action: legacy.action, slot: 'act' } };
    await guard(fence, shim);
    const { check, journal } = await p.inhibit(site, external, b.route, at);
    if (journal) await b.journal(journal);
    requireMigrationRestarters(check);
    requireProof(journal && same(journal.from, at));
    let first: Reading | null = null;
    for (;;) {
      const second = await sample(fence, journal, shim, new Set());
      if (first && second && continuous(first, second, true)) {
        const permit: Permit = { kind: 'permit', strictness: 'migration', binding, fence, journal, shim, first, second };
        requireProof(validPermit(permit));
        return publish('ledger-permit.json', permit);
      }
      first = second;
      const now = io.now();
      deadline(fence, now);
      await io.wait(Math.min(renewalInterval, fence.startedAt + drainBudget - now));
      requireProof(io.now() > now);
    }
  };
  const refresh = async (stopped: ReadonlySet<string>) => {
    const permit = readPermit(site, await b.permit(), { run: q.run, action: pauseAction, slot: 'act' });
    requireProof(permit.binding === binding &&
      same(permit.journal.from, { run: q.run, action: pauseAction, slot: 'act' }) &&
      same(permit.shim.from, { run: q.run, action: legacy.action, slot: 'act' }));
    const { first, second, fence } = permit;
    requireProof(first.owners.length === roster.sessions.length && second.owners.length === roster.sessions.length &&
      first.at >= fence.startedAt && continuous(first, second, true));
    const reading = await sample(fence, permit.journal, permit.shim, stopped);
    requireProof(reading && continuous(second, reading, false));
    return { fence, reading, shim: permit.shim };
  };
  const cold = async () => {
    const ids = new Set(roster.sessions.map(row => row.home.sessionId));
    const { fence, reading, shim } = await refresh(ids);
    const { census, restarters } = await p.cold(site, at);
    requireMigrationQuiet(census);
    requireMigrationRestarters(restarters);
    requireProof(census.homes.length === ids.size && census.turns.length === ids.size && roster.sessions.every(({ home }) =>
      census.homes.some(item => same(item, { ...home, owner: null })) &&
      census.turns.some(turn => turn.session === home.sessionId && turn.boot === fence.boot && same(turn.owner, home.owner))));
    await guard(fence, shim);
    const artifact = publish('ledger-cold.json', { kind: 'cold', binding, reading, census, restarters });
    return { artifact, fence };
  };
  const previous = new Set(b.stopped);
  requireProof(Array.isArray(b.stopped) && previous.size === b.stopped.length &&
    b.stopped.every(id => roster.sessions.some(row => row.home.sessionId === id)));
  const selected = roster.sessions.filter(row => row.home.sessionId === q.session);
  if (step === 'stop') requireProof(roster.sessions.length ? selected.length === 1 && !previous.has(q.session!) : !q.session);
  const after = async (stopped: ReadonlySet<string>) => {
    if (stopped.size === roster.sessions.length) return cold();
    const { fence, reading } = await refresh(stopped);
    return { fence, artifact: publish('ledger-live.json', { kind: 'live', binding, reading }) };
  };
  const halt = async () => {
    const stopped = new Set(previous);
    let active: Session | undefined;
    const verify = async (row: Session) => {
      await b.cohort();
      const { fence } = await refresh(stopped);
      await io.permit(row, stopped);
      deadline(fence, io.now());
      return fence;
    };
    await b.cohort();
    await refresh(stopped);
    await b.drain(site, { ...roster, sessions: selected }, {
      now: () => io.now(), wait: ms => io.wait(ms), tree: pid => io.tree(pid),
      probe: (pid, started) => io.probe(pid, started), released: row => io.released(row),
      async permit(row, exited) {
        requireProof(same(row, selected[0]) && exited.size + previous.size === stopped.size && [...exited].every(id => id === q.session && stopped.has(id)));
        await refresh(stopped);
        await io.permit(row, stopped);
      },
      async intent(row, work) {
        requireProof(!active && !stopped.has(row.home.sessionId) && same(selected[0], row));
        await verify(row);
        await io.intent(row, async () => {
          active = row;
          try { await work(); } finally { active = undefined; }
        });
        requireProof(await io.released(row));
        stopped.add(row.home.sessionId);
        await refresh(stopped);
      },
      async signal(pid, signal) {
        const owner = active?.home.owner;
        requireProof(active && owner && owner.pid === pid && signal === 'SIGTERM');
        const fence = await verify(active);
        requireProof(!(await io.tree(pid)).descendants.length);
        const current = await io.probe(pid);
        requireProof(current.kind === 'live' && current.pi && current.startIdentity === owner.birth);
        deadline(fence, io.now());
        active = undefined;
        await io.signal(pid, 'SIGTERM');
      },
    });
    requireProof(stopped.size === previous.size + selected.length);
    return (await after(stopped)).artifact;
  };
  const live = async () => {
    const { fence, reading } = await refresh(previous);
    return { fence, artifact: publish('ledger-live.json', { kind: 'live', binding, reading }) };
  };
  const observe = async (job: string) => {
    const { fence, artifact } = await (step === 'stop' ? after(new Set([...previous, ...selected.map(row => row.home.sessionId)])) : live());
    const facts = { run: q.run, step, revision: q.revision, generation: fence.generation, quiet: artifact.name === 'ledger-cold.json',
      filesSha256: artifact.sha256, workerSha256: q.workerSha256, rosterSha256: inputs.roster.artifact.sha256 };
    return { target: site.machine, action: q.action, job, at: io.now(), facts,
      digest: createHash('sha256').update(canonicalJson(facts) + '\n').digest('hex') };
  };
  async function renew(pin:Pin):Promise<Pin> {
    const ref=await b.permit();
    requireProof(ref && same(ref,pin.ref) && pin.machine===site.machine);
    const {fence,shim}=await refresh(previous);
    if (previous.size===roster.sessions.length) {
      const fresh=await b.readback(at);
      requireProof(fresh.run===at.run && fresh.action===at.action && /^observe-[a-f0-9]{32}$/.test(fresh.slot) && !used.has(fresh.slot));
      const result=await p.cold(site,fresh);
      requireMigrationQuiet(result.census);
      requireMigrationRestarters(result.restarters);
      await guard(fence,shim);
    }
    const actual=readPermit(site,ref,{run:q.run,action:pauseAction,slot:'act'});
    requireProof(actual.binding===binding && same(actual.fence,fence));
    return {machine:site.machine,ref};
  }
  function receipt(settingsSha256:string) {
    const generation=sampledGeneration;
    requireProof(integer(generation) && latest && jobs && digest(settingsSha256));
    const {artifact,evidence}=latest, artifacts=[artifact];
    const common={run:q.run,step,revision:q.revision,specSha256:q.specSha256,settingsSha256,generation};
    if (step==='pause') {
      if (evidence.kind==='permit') artifacts.push(evidence.journal.artifact);
      return {facts:{...common,jobs},artifacts};
    }
    requireProof(evidence.kind!=='permit');
    if (evidence.kind==='cold') artifacts.push(evidence.census.writers);
    const live=new Set(evidence.reading.owners.map(o=>o.session));
    const homes=roster.sessions.map(({home})=>live.has(home.sessionId)?home:{...home,owner:null});
    return {facts:{...common,quiet:evidence.kind==='cold',homes,censusAt:evidence.reading.at},artifacts};
  }
  return { issue, halt, observe, renew, receipt };
}

export function migrationPause(p: FencePorts): { pause: Provider; stop: Provider } {
  function provider(step: 'pause' | 'stop'): Provider {
    return {
      async act(site, q) {
        try {
          const action = await open(p, site, q, step);
          return await (step === 'pause' ? action.issue() : action.halt());
        } catch (error) {
          await p.local?.revoke();
          throw error;
        }
      },
      async observe(site, q, nonce) {
        return (await open(p, site, q, step, nonce)).observe(nonce);
      },
    };
  }
  return { pause: provider('pause'), stop: provider('stop') };
}

export async function refreshStopPermit(p:FencePorts,site:Site,pause:Request,pin:Pin):Promise<Pin> {
  requireProof(pause.role==='act' && pin.ref.from.action===pause.action);
  return (await open(p,site,pause,'pause')).renew(pin);
}

/** Separate immutable phase facts from the fresh evidence artifacts in each slot. */
export function journalFenceProviders(p:FencePorts,settings:string):ReturnType<typeof migrationPause> {
  function provider(step:'pause'|'stop'):Provider {
    return {
      async act(site,q){
        try {
          const action=await open(p,site,q,step);
          if (step==='pause') await action.issue(); else await action.halt();
          const {facts,artifacts}=action.receipt(settings);
          const {censusAt,...stable}:Record<string,unknown>=facts;
          const bytes=Buffer.from(canonicalJson(stable)+'\n');
          publishEvidence(artifactPath(site,q.run,q.action,'act','claim.json'),bytes);
          return {name:'claim.json',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),artifacts};
        } catch(error){await p.local?.revoke();throw error;}
      },
      async observe(site,q,nonce){
        try {
          const action=await open(p,site,q,step,nonce);
          const result=await action.observe(nonce);
          const {facts,artifacts}=action.receipt(settings);
          return {...result,facts,artifacts,digest:createHash('sha256').update(canonicalJson(facts)+'\n').digest('hex')};
        } catch(error){await p.local?.revoke();throw error;}
      },
    };
  }
  return {pause:provider('pause'),stop:provider('stop')};
}
