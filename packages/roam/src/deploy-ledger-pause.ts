import { quiesceOwner, requireStopBudget } from './deploy-owner-quiesce';
import { drainBudget, exitWaitMs, stopReservation, type OwnerQuiesce } from './deploy-ledger-policy';
import {matchesEventsClient, type EventsCommand} from './deploy-events-client';
import {recordPauseHold,recordPauseSwitches} from './deploy-pause-hold';
import {inertNotice} from './deploy-legacy-shim';
import type { At, Ref, Pin } from './deploy-migration';
import type { PreStopAuthority } from './deploy-trial-authority';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { MachineId } from '@spider/db-core/roam/types';
import { requireMigrationRestarters, type PinnedCoreRoute, type RestarterCheck } from './deploy-inhibit';
import type { ProcessSnapshot } from './deploy-processes';
import type { Release } from './deploy-release';
import { missingLegacyTurn, unprovenTurn, requireMigrationQuiet, type CensusResult } from './deploy-roster';
import { artifactPath, canonicalJson, encodeRequest, parseReceipt, strictFleetJson, type Artifact, type Provider, type Request, type Roster, type Session, type Site } from './deploy-wire';
import { privateBytes, publishEvidence } from './fleet-observe';
import type { Digest, FleetRun } from './fleet-record';
import { requireApplyFence, type MigrationState } from './fleet-migration';

import type { LocalIO } from './relocate/local';
import type { SessionProcessTree } from './relocate/local-process';

type PauseInputs = { roster: Ref; external: Ref; writers: Ref; proof: Ref; stage: Ref; pauseAction: string };

export const knownPiChildKinds = ['broker', 'embedding', 'subagent', 'mcp', 'herdr-events'] as const;
export type KnownPiChildKind = typeof knownPiChildKinds[number];
type ChildIdentity = { session: string; pid: number; birth: string; argv0: string };
export type KnownPiChild = ChildIdentity & (
  EventsCommand |
  { kind: Exclude<KnownPiChildKind, 'mcp' | 'herdr-events'>; argvPrefix: readonly string[] } |
  { kind: 'mcp'; argvSha256: Digest }
);
export type ObservedPiChild = { session: string; pid: number; birth: string; argv: readonly string[] };
export type PiChildCensus = { children: readonly ObservedPiChild[] };

const absoluteCommand = (s: unknown): s is string => typeof s === 'string' && isAbsolute(s) && resolve(s) === s && !/[\x00-\x1f\x7f]/.test(s);
const commandName = (s: unknown): s is string => absoluteCommand(s) || typeof s === 'string' && /^[A-Za-z0-9_+.-]+$/.test(s) && s !== '.' && s !== '..';
const childArgvHash = (argv: readonly string[]) => createHash('sha256').update(canonicalJson(argv)).digest('hex');

// Read only the agent-level Pi config. Env, headers and auth are never evaluated or published.
function readMcpCommands(agentDir: string): string[][] {
  requireProof(absoluteCommand(agentDir));
  const beforeDir = lstatSync(agentDir);
  requireProof(beforeDir.isDirectory() && !beforeDir.isSymbolicLink() && realpathSync(agentDir) === agentDir &&
    (!process.getuid || beforeDir.uid === process.getuid()) && !(beforeDir.mode & 0o022));
  const file = join(agentDir, 'mcp.json');
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const afterDir = lstatSync(agentDir);
    requireProof(beforeDir.dev === afterDir.dev && beforeDir.ino === afterDir.ino && afterDir.isDirectory() &&
      (!process.getuid || afterDir.uid === process.getuid()) && !(afterDir.mode & 0o022) && !lstatSync(file, { throwIfNoEntry: false }));
    return [];
  }
  let bytes: Buffer;
  try {
    const before = fstatSync(fd);
    requireProof(before.isFile() && before.nlink === 1 && (!process.getuid || before.uid === process.getuid()) &&
      !(before.mode & 0o022) && before.size <= 1024 * 1024);
    const buffer = Buffer.alloc(before.size + 1); let size = 0;
    while (size < buffer.length) { const n = readSync(fd, buffer, size, buffer.length - size, size); if (!n) break; size += n; }
    const after = fstatSync(fd), named = lstatSync(file), afterDir = lstatSync(agentDir);
    requireProof(beforeDir.dev === afterDir.dev && beforeDir.ino === afterDir.ino && afterDir.isDirectory() &&
      (!process.getuid || afterDir.uid === process.getuid()) && !(afterDir.mode & 0o022) &&
      named.dev === before.dev && named.ino === before.ino && before.dev === after.dev && before.ino === after.ino && after.nlink === 1 &&
      before.size === after.size && size === before.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs);
    bytes = buffer.subarray(0, size);
  } finally { closeSync(fd); }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) bytes = bytes.subarray(3);
  const document = strictFleetJson(bytes);
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  requireProof(object(document) && (document.mcpServers === undefined || object(document.mcpServers)));
  const entries = Object.entries(document.mcpServers ?? {}), names = new Set<string>(), commands: string[][] = [];
  const expand = (value: string) => value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  for (const [name, raw] of entries) {
    const namespace = name.replaceAll('-', '_');
    requireProof(/^[A-Za-z0-9_-]+$/.test(name) && !names.has(namespace) && object(raw));
    names.add(namespace);
    requireProof(raw.enabled === undefined || typeof raw.enabled === 'boolean');
    if (raw.enabled === false || Object.hasOwn(raw, 'url')) continue;
    requireProof((raw.type === undefined || raw.type === 'stdio') && typeof raw.command === 'string' &&
      (raw.args === undefined || Array.isArray(raw.args) && raw.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))));
    const argv = [expand(raw.command), ...((raw.args ?? []) as string[]).map(expand)];
    requireProof(commandName(argv[0]) && argv.length <= 1024 && argv.every(arg => Buffer.byteLength(arg) <= 65536));
    commands.push(argv);
  }
  return commands;
}
function mcpCommands(agentDir: string): string[][] {
  try { return readMcpCommands(agentDir); } catch { throw Error('ledger-fence-unproven'); }
}

/** A config-derived pin stores only a digest of argv, which can contain secrets. */
export function configuredMcpChild(observed: ObservedPiChild, agentDir: string, platform?: NodeJS.Platform): KnownPiChild | null {
  if (!Array.isArray(observed.argv) || !observed.argv.length || observed.argv.length > 1024 ||
      !observed.argv.every(arg => typeof arg === 'string' && !arg.includes('\0') && Buffer.byteLength(arg) <= 65536)) return null;
  if (platform === 'darwin' && mcpCommands(agentDir).some(argv => argv.join(' ') === observed.argv.join(' ') &&
      argv.some(arg => !arg || /[\s"']/.test(arg)))) throw Error('argv-ambiguous');
  const expected: KnownPiChild = { kind: 'mcp', session: observed.session, pid: observed.pid, birth: observed.birth,
    argv0: observed.argv[0], argvSha256: childArgvHash(observed.argv) };
  return identifyPiChild(observed, expected, agentDir);
}

// Expected prefixes must come from an authenticated launch or roster, not the observed process table.
export function identifyPiChild(observed: ObservedPiChild, expected: KnownPiChild, agentDir?: string): KnownPiChild | null {
  const { kind, argv0 } = expected;
  if (!knownPiChildKinds.includes(kind) || !Number.isSafeInteger(expected.pid) || expected.pid <= 1 ||
      typeof expected.birth !== 'string' || !expected.birth || typeof expected.session !== 'string' || !expected.session ||
      observed.pid !== expected.pid || observed.birth !== expected.birth || observed.session !== expected.session ||
      !Array.isArray(observed.argv) || observed.argv.length > 1024 ||
      !observed.argv.every(arg => typeof arg === 'string' && !arg.includes('\0') && Buffer.byteLength(arg) <= 65536) ||
      observed.argv[0] !== argv0) return null;
  if (kind === 'herdr-events') return matchesEventsClient(observed.argv, expected) ? structuredClone(expected) : null;
  if (kind === 'mcp') {
    if (!commandName(argv0) || !agentDir || !/^[a-f0-9]{64}$/.test(expected.argvSha256) ||
        childArgvHash(observed.argv) !== expected.argvSha256 ||
        !mcpCommands(agentDir).some(argv => canonicalJson(argv) === canonicalJson(observed.argv))) return null;
    return structuredClone(expected);
  }
  const { argvPrefix } = expected;
  if (!absoluteCommand(argv0) || !Array.isArray(argvPrefix) || !argvPrefix.length ||
      !argvPrefix.every(v => typeof v === 'string' && v.length > 0 && v.length <= 65536 && !v.includes('\0')) ||
      !argvPrefix.every((arg, i) => observed.argv[i + 1] === arg)) return null;
  const node = /^(?:node|nodejs)(?:\.exe)?$/i.test(basename(argv0));
  if (kind === 'broker') {
    if (!node || argvPrefix.length !== 1 || !absoluteCommand(argvPrefix[0]) || !argvPrefix[0].endsWith('/dist/intercom/broker.mjs')) return null;
  } else if (kind === 'embedding') {
    // Pin the complete inline program from embeddings/worker.ts, including its watchdog.
    if (!node || argvPrefix.length !== 3 || argvPrefix[0] !== '--input-type=commonjs' || argvPrefix[1] !== '--eval' ||
        createHash('sha256').update(argvPrefix[2]).digest('hex') !== '5a39d7db7833e266c510c4eee40bd6d4d0fe69d5677966d77897d6682ec3d3e8') return null;
  } else {
    const offset = node ? 1 : 0;
    if (node ? !absoluteCommand(argvPrefix[0]) || !argvPrefix[0].includes('/pi-coding-agent/') : !/^pi(?:\.exe)?$/i.test(basename(argv0))) return null;
    if (argvPrefix.length !== offset + (argvPrefix[offset + 1] === 'json' ? 3 : 2) || argvPrefix[offset] !== '--mode' ||
        !(argvPrefix[offset + 1] === 'rpc' || argvPrefix[offset + 1] === 'json' && argvPrefix[offset + 2] === '-p')) return null;
  }
  return structuredClone(expected);
}
type StrictSnapshot = ProcessSnapshot & { brokers: readonly { pid: number; birth: string; clients: readonly string[] }[]; coverage: Digest;
  /** Full argv is transient; only its authenticated prefix is published. */
  children?: readonly ObservedPiChild[] };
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
  owners: ({session:string;turn:typeof unprovenTurn} | {session:string;seq:number;renewedAt:number;since:number})[];
  children: KnownPiChild[];
};
type PauseLoaderExclusion={admissionGeneration:number;restartersSha256:string;inertSha256:string};
type Permit = {
  pauseLoaderExclusion:PauseLoaderExclusion;
  kind: 'permit'; strictness: 'migration'; binding: Digest; fence: Fence; journal: Ref; shim: Ref;
  first: Reading; second: Reading;
};
type Evidence = Permit | { kind: 'live'; binding: Digest; reading: Reading } |
  { kind: 'cold'; binding: Digest; reading: Reading; census: CensusResult; restarters: RestarterCheck };

// Only trusted local bindings can supply effects. No capability or callback comes from the wire.
type Bound = {
  legacyTree?:import('./deploy-site-physical').VerifiedLegacyTree;
  quiesce?:readonly OwnerQuiesce[];
  /** Successful earlier stops, authenticated by the current journal. */
  stopped: readonly string[];
  /** Authenticated launch identities from the original saved writer roster. */
  children?: readonly KnownPiChild[];
  proof: Ref; roster: Roster; route: PinnedCoreRoute; authority: PreStopAuthority; legacyRequest: Request;
  owners: ReadonlyMap<string, { terminalPid: number; terminalBirth: string; executable: string }>;
  close(): Promise<Fence>;
  checkpoint?():Promise<Fence|null>;
  guard(shim: Ref): Promise<Fence | null>;
  journal(ref: Ref): Promise<void>;
  permit(): Promise<Ref | undefined>;
  readback(at: At): Promise<At>;
  cohort(): Promise<void>;
  process: Omit<DrainPorts,'intent'> & {
    intent(row:Session,work:()=>Promise<void>,beforePublish:()=>void):Promise<void>;
  };
  drain(site: Site, roster: Roster, ports?: DrainPorts): Promise<void>;
  captureLaunch(row:Session):Promise<string>;
  pinStopped(row:Session):Promise<{session:string;leaf:string;bytes:number;sha256:string}>;
};
export type FencePorts = {
  readInputs<T>(site: Site, q: Request, parse: (v: unknown) => T): T;
  snapshot(site: Site, saved: readonly Session[]): Promise<StrictSnapshot>;
  inhibit(site: Site, prior: Ref, route: PinnedCoreRoute, at: At): Promise<{ check: RestarterCheck; journal: Ref | null }>;
  check(site: Site, prior: Ref, journal: Ref, route: PinnedCoreRoute, at: At): Promise<RestarterCheck & {readbackSha256?:string}>;
  legacy: { preflight(site: Site, release: Release, at: At): Promise<Artifact>; fence(site: Site, q: Request, recheck:()=>Promise<void>): Promise<Artifact> };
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

function readOwners(snapshot: StrictSnapshot, bound: Bound, stopped: ReadonlySet<string>, fence: Fence, at: number, agentDir: string): Reading | null {
  const { roster } = bound;
  const { rows, coverage, brokers, boot, uid } = snapshot;
  requireProof(boot === fence.boot && digest(coverage) && !snapshot.unknownWriters?.length && !snapshot.rosterProblems?.length &&
    snapshot.unknown === 0 && !snapshot.jobs.some(job => job.active) && rows.length + stopped.size === roster.sessions.length);
  const owners: Reading['owners'] = [];
  const seen = new Set<string>();
  const pids = new Set<number>();
  const savedChildren = bound.children ?? [], observedChildren = snapshot.children ?? [];
  requireProof(new Set(savedChildren.map(child => child.pid)).size === savedChildren.length &&
    new Set(observedChildren.map(child => child.pid)).size === observedChildren.length);
  const children = observedChildren.map(child => {
    const pin = savedChildren.find(saved => saved.pid === child.pid);
    requireProof(pin && roster.sessions.some(row => row.home.sessionId === pin.session) && !stopped.has(pin.session));
    const identified = identifyPiChild(child, pin, agentDir);
    requireProof(identified);
    return identified;
  });
  let busy = snapshot.busy.length !== snapshot.details.length;
  for (const [index, detail] of snapshot.details.entries()) {
    const activity = snapshot.busy[index];
    if (!activity || activity.kind !== detail.kind || activity.session !== detail.session || activity.ageMs !== detail.ageMs ||
        detail.kind !== 'child' || !children.some(child => child.session === detail.session && child.pid === detail.pid && child.birth === detail.birth)) busy = true;
  }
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
    if (missingLegacyTurn(bound.legacyTree,saved,row)) {
      owners.push({session,turn:unprovenTurn});
      continue;
    }
    const turn = presence.turn;
    requireProof(turn && typeof turn.active === 'boolean' && integer(turn.seq) && integer(turn.since) && turn.since <= at &&
      integer(turn.renewedAt) && turn.renewedAt <= at);
    if (turn.active || turn.renewedAt <= fence.startedAt || at - turn.renewedAt > 2 * renewalInterval) busy = true;
    owners.push({ session, seq: turn.seq, since: turn.since, renewedAt: turn.renewedAt });
  }
  requireProof(children.every(child => !pids.has(child.pid)));
  for (const broker of brokers) {
    requireProof(!pids.has(broker.pid) && broker.clients.length && new Set(broker.clients).size === broker.clients.length &&
      broker.clients.every(id => seen.has(id) && !stopped.has(id)));
    pids.add(broker.pid);
  }
  const related = (pid: number, birth: string | null) => rows.some(row => row.presence.pid === pid && row.presence.startIdentity === birth) ||
    brokers.some(broker => broker.pid === pid && broker.birth === birth) || children.some(child => child.kind !== 'herdr-events' && child.pid === pid && child.birth === birth);
  requireProof(snapshot.holders.every(holder => related(holder.pid, holder.birth)) &&
    snapshot.auxiliaries.every(aux => aux.uid === uid && aux.kind === 'broker' && brokers.some(broker => broker.pid === aux.pid && broker.birth === aux.birth)));
  if (!rows.length) requireProof(!brokers.length && !snapshot.holders.length && !snapshot.auxiliaries.length);
  return busy ? null : { at, owners, coverage, brokers, children };
}

function continuous(before: Reading, after: Reading, pair: boolean) {
  return after.at - before.at >= (pair ? renewalInterval : 0) && after.owners.every(owner => {
    const prior = before.owners.find(row => row.session === owner.session);
    if (!prior) return false;
    if ('turn' in prior || 'turn' in owner) return 'turn' in prior && 'turn' in owner;
    return prior.seq === owner.seq && prior.since === owner.since &&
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
  return fields(value, 'at brokers children coverage owners') && integer(value.at) && digest(value.coverage) &&
    Array.isArray(value.children) && new Set(value.children.map(child => child?.pid)).size === value.children.length &&
    value.children.every(child => child?.kind === 'mcp' ? fields(child, 'argv0 argvSha256 birth kind pid session') &&
      commandName(child.argv0) && digest(child.argvSha256) && integer(child.pid) && child.pid > 1 &&
      typeof child.birth === 'string' && !!child.birth && typeof child.session === 'string' && !!child.session :
      fields(child, child?.kind === 'herdr-events' ? 'argv0 argvPrefix birth clientSha256 kind pid session' : 'argv0 argvPrefix birth kind pid session') &&
      !!identifyPiChild({ session: child.session as string, pid: child.pid as number, birth: child.birth as string,
        argv: [child.argv0 as string, ...(Array.isArray(child.argvPrefix) ? child.argvPrefix : [])] }, child as unknown as KnownPiChild)) &&
    Array.isArray(value.brokers) && value.brokers.every(broker => fields(broker, 'birth clients pid') && integer(broker.pid) &&
      typeof broker.birth === 'string' && Array.isArray(broker.clients) && broker.clients.every((id: unknown) => typeof id === 'string')) &&
    Array.isArray(value.owners) && value.owners.every(owner =>
      fields(owner,'session turn') ? typeof owner.session==='string' && same(owner.turn,unprovenTurn) :
      fields(owner, 'renewedAt seq session since') && typeof owner.session === 'string' &&
      integer(owner.seq) && integer(owner.since) && integer(owner.renewedAt));
}
const inertDigest=(run:string)=>createHash('sha256').update(inertNotice(run)).digest('hex');
function validPermit(value: unknown,run:string): value is Permit {
  return fields(value, 'binding fence first journal kind second shim strictness pauseLoaderExclusion') &&
    fields(value.pauseLoaderExclusion,'admissionGeneration restartersSha256 inertSha256') && digest(value.pauseLoaderExclusion.restartersSha256) &&
    value.pauseLoaderExclusion.inertSha256===inertDigest(run) && value.kind === 'permit' &&
    value.strictness === 'migration' && digest(value.binding) && validRef(value.journal) && validRef(value.shim) &&
    fields(value.fence, 'boot generation startedAt') && typeof value.fence.boot === 'string' &&
    integer(value.fence.generation) && value.fence.generation===value.pauseLoaderExclusion.admissionGeneration && integer(value.fence.startedAt) && validReading(value.first) && validReading(value.second);
}

// The permit ref comes from the authenticated successful pause, never directory discovery.
function readPermit(site: Site, ref: Ref | undefined, at: At): Permit {
  requireProof(ref && same(ref.from, at) && ref.artifact.name === 'ledger-permit.json');
  const bytes = privateBytes(artifactPath(site, at.run, at.action, at.slot, ref.artifact.name), 1024 * 1024);
  requireProof(bytes.length === ref.artifact.bytes && createHash('sha256').update(bytes).digest('hex') === ref.artifact.sha256);
  const permit = strictFleetJson(bytes);
  requireProof(validPermit(permit,at.run) && Buffer.from(canonicalJson(permit)).equals(bytes));
  const { first, second, fence } = permit;
  for (const reading of [first, second]) {
    deadline(fence, reading.at);
    requireProof(new Set(reading.owners.map(owner => owner.session)).size === reading.owners.length &&
      reading.owners.every(owner => 'turn' in owner || owner.renewedAt > fence.startedAt && owner.renewedAt <= reading.at));
  }
  return permit;
}

/** The barrier collects hub proofs only after every pause succeeds. A revoked
 * peer can still restore from its own receipted pause. Never used for a stop. */
export function restorationPermit(state:MigrationState,site:Site,pause:Request):Ref {
  const machine=site.machine,generation=state.spec.generations[machine];
  const proof=state.proofs.find(p=>p.kind==='permit' && p.pin.machine===machine);
  if (proof) {
    requireProof(proof.generation===generation && proof.pin.ref.from.action===pause.action);
    return proof.pin.ref;
  }
  const entry=state.targets.find(t=>t.target===machine)?.history.at(-1);
  requireProof(!state.firstApply && !state.progress.plan && state.events.some(e=>e.kind==='revoke-permits') &&
    state.roots.some(r=>r.intent.step==='restore' && r.intent.target===machine) &&
    !state.targets.some(t=>t.history.some(e=>e.intent.step==='stop')) &&
    entry?.intent.step==='pause' && entry.result?.kind==='success' && entry.intent.action===pause.action &&
    pause.target===machine && pause.run===state.spec.run && pause.specSha256===state.specSha256 &&
    pause.workerSha256===state.spec.workers[machine] && pause.nonce===entry.nonce && pause.role==='act' &&
    pause.inputsSha256===entry.inputsSha256 && pause.revision===entry.revision && pause.intentAt===entry.intentAt);
  const from={run:pause.run,action:pause.action,slot:'act'};
  const data=(name:string)=>privateBytes(artifactPath(site,from.run,from.action,from.slot,name),1048576);
  const receipt=parseReceipt(data('receipt.json'));
  requireProof(data('request.json').equals(encodeRequest(pause)) && receipt.machine===machine && receipt.run===pause.run &&
    receipt.action===pause.action && receipt.nonce===pause.nonce && receipt.workerSha256===pause.workerSha256 &&
    receipt.role==='act' && receipt.outcome==='success' && receipt.effectSha256===entry.result.digest);
  const claim=data('claim.json'),artifact=receipt.artifacts.find(a=>a.name==='ledger-permit.json');
  requireProof(artifact && createHash('sha256').update(claim).digest('hex')===receipt.effectSha256 &&
    receipt.artifacts.some(a=>a.name==='claim.json' && a.sha256===receipt.effectSha256 && a.bytes===claim.length));
  const permit=readPermit(site,{from,artifact},from);
  requireProof(permit.fence.boot===receipt.boot && permit.fence.generation===generation && same(permit.journal.from,from));
  return {from,artifact};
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
    b.owners.size === roster.sessions.length && digest(b.authority.rosterSha256) && digest(b.authority.formerWritersSha256) && b.authority.snapshot.from.run===q.run && b.authority.snapshot.from.action==='snapshot' && digest(b.authority.snapshot.artifact.sha256) &&
    roster.sessions.every(row => row.home.machine === site.machine && b.owners.has(row.home.sessionId)) &&
    legacy.action !== pauseAction && legacy.run === q.run && legacy.target === site.machine && legacy.role === 'act' &&
    legacy.specSha256 === q.specSha256 && legacy.workerSha256 === q.workerSha256);
  p.readInputs(site, legacy, value => {
    requireProof(same(value, { capability: proof }));
    return proof;
  });
  const binding = hash({ run: q.run, machine: site.machine, spec: q.specSha256, worker: q.workerSha256, inputs,
    authority: b.authority, route: b.route, shimAction: legacy.action, children: b.children ?? [],
    ...(b.legacyTree?{legacyTree:b.legacyTree}:{}) });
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
  const previous = new Set(b.stopped);
  requireProof(Array.isArray(b.stopped) && previous.size === b.stopped.length &&
    b.stopped.every(id => roster.sessions.some(row => row.home.sessionId === id)));
  const selected = roster.sessions.filter(row => row.home.sessionId === q.session);
  if (step === 'stop') requireProof(roster.sessions.length ? selected.length === 1 && !previous.has(q.session!) : !q.session);
  // One request stops one owner. Only its probe can spend the time left after
  // reserving site checks, this exit and the full cost of all later probes.
  const reserve=stopReservation(b.quiesce?.filter(p=>p.session!==q.session && !previous.has(p.session)));
  const remaining=(fence:Fence,now=io.now())=>fence.startedAt+drainBudget-now-reserve;
  let checkingOwner:Session|undefined;
  const checkTime=(fence:Fence)=>{
    const now=io.now();
    if(checkingOwner)requireStopBudget(site,q,checkingOwner,pauseAction,fence,remaining(fence,now));
    deadline(fence,now);
  };
  const guard = async (fence: Fence, shim: Ref) => {
    requireProof(same(await b.guard(shim), fence));
    checkTime(fence);
  };
  // A10 publishes inhibited.json exclusively. Each recheck needs its own reserved evidence slot.
  const used = new Set([at.slot]);
  const sample = async (fence: Fence, journal: Ref, shim: Ref, stopped: ReadonlySet<string>) => {
    await guard(fence, shim);
    const checkAt = await b.readback(at);
    requireProof(checkAt.run === at.run && checkAt.action === at.action && /^observe-[a-f0-9]{32}$/.test(checkAt.slot) && !used.has(checkAt.slot));
    used.add(checkAt.slot);
    const snapshot = await p.snapshot(site, roster.sessions);
    const reading = readOwners(snapshot, b, stopped, fence, io.now(), site.agentDir);
    if (reading) for (const child of b.children ?? []) {
      if (stopped.has(child.session) || reading.children.some(current => current.pid === child.pid)) continue;
      const current = await io.probe(child.pid);
      requireProof(current.kind === 'absent' || current.kind === 'live' && current.startIdentity !== child.birth);
    }
    sampledGeneration=fence.generation;
    jobs=structuredClone(snapshot.jobs);
    requireMigrationRestarters(await p.check(site, external, journal, b.route, checkAt));
    await guard(fence, shim);
    return reading;
  };
  const issue = async () => {
    const fence = await b.close();
    deadline(fence, io.now());
    requireProof(b.checkpoint && same(await b.checkpoint(),fence));
    const inertSha256=inertDigest(q.run);
    recordPauseSwitches(site,q,{binding,fence,shimAction:legacy.action});
    const { check, journal } = await p.inhibit(site, external, b.route, at);
    if (journal) await b.journal(journal);
    requireProof(journal && same(journal.from, at));
    async function exclusion():Promise<PauseLoaderExclusion>{
      const read=await b.readback(at);
      requireProof(read.run===at.run && read.action===at.action && /^observe-[a-f0-9]{32}$/.test(read.slot) && !used.has(read.slot));
      used.add(read.slot);
      const result=await p.check(site,external,journal!,b.route,read);
      requireMigrationRestarters(result);
      requireProof(digest(result.readbackSha256) && b.checkpoint && same(await b.checkpoint(),fence));
      deadline(fence,io.now());
      return {admissionGeneration:fence.generation,restartersSha256:result.readbackSha256,inertSha256};
    }
    let pauseLoaderExclusion:PauseLoaderExclusion,shim:Ref;
    try {
      requireMigrationRestarters(check);
      pauseLoaderExclusion=await exclusion();
      const beforeWrite=async()=>requireProof(same(pauseLoaderExclusion,await exclusion()));
      shim={artifact:await p.legacy.fence(site,legacy,beforeWrite),from:{run:q.run,action:legacy.action,slot:'act'}};
      await guard(fence,shim);
    } catch (error) {
      // Exceptions before a durable close and inhibition journal are still unknown.
      if (!b.checkpoint || !same(await b.checkpoint(),fence)) throw error;
      throw recordPauseHold(site,q,{binding,fence,journal,shimAction:legacy.action});
    }
    let first: Reading | null = null;
    for (;;) {
      const second = await sample(fence, journal, shim, new Set());
      if (first && second && continuous(first, second, true)) {
        const permit: Permit = { kind: 'permit', strictness: 'migration', binding, fence, journal, shim, first, second,pauseLoaderExclusion };
        requireProof(validPermit(permit,q.run));
        return publish('ledger-permit.json', permit);
      }
      first = second;
      const now = io.now();
      deadline(fence, now);
      await io.wait(Math.min(renewalInterval, fence.startedAt + drainBudget - now));
      requireProof(io.now() > now);
    }
  };
  const boundPermit = async () => {
    const permit = readPermit(site, await b.permit(), { run: q.run, action: pauseAction, slot: 'act' });
    requireProof(permit.binding === binding &&
      same(permit.journal.from, { run: q.run, action: pauseAction, slot: 'act' }) &&
      same(permit.shim.from, { run: q.run, action: legacy.action, slot: 'act' }));
    const { first, second, fence } = permit;
    requireProof(first.owners.length === roster.sessions.length && second.owners.length === roster.sessions.length &&
      first.at >= fence.startedAt && continuous(first, second, true));
    return permit;
  };
  const refresh = async (stopped: ReadonlySet<string>) => {
    const permit = await boundPermit();
    const { second, fence } = permit;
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
  let stopCensus:Artifact|undefined;
  const after = async (stopped: ReadonlySet<string>) => {
    if (stopped.size === roster.sessions.length) return cold();
    const { fence, reading } = await refresh(stopped);
    return { fence, artifact: publish('ledger-live.json', { kind: 'live', binding, reading }) };
  };
  const halt = async () => {
    const stopped = new Set(previous);
    let active: Session | undefined, launchSha256:string|undefined;
    let sent: { children: KnownPiChild[]; until: number } | undefined;
    const verify = async (row: Session) => {
      await b.cohort();
      const result = await refresh(stopped);
      await io.permit(row, stopped);
      checkTime(result.fence);
      return result;
    };
    const waitForChildren = async () => {
      requireProof(sent);
      for (;;) {
        let alive = false;
        for (const child of sent.children) {
          requireProof(io.now() < sent.until);
          const current = await io.probe(child.pid);
          requireProof(current.kind !== 'unknown');
          if (current.kind === 'live' && current.startIdentity === child.birth) alive = true;
        }
        if (!alive) return;
        const now = io.now();
        requireProof(now < sent.until);
        await io.wait(Math.min(100, sent.until - now));
        requireProof(io.now() > now);
      }
    };
    checkingOwner=selected[0];
    if(checkingOwner)checkTime((await boundPermit()).fence);
    await b.cohort();
    await refresh(stopped);
    await b.drain(site, { ...roster, sessions: selected }, {
      now: () => io.now(), wait: ms => io.wait(ms), tree: pid => io.tree(pid),
      probe: (pid, started) => io.probe(pid, started), released: row => io.released(row),
      async permit(row, exited) {
        requireProof(same(row, selected[0]) && exited.size + previous.size === stopped.size && [...exited].every(id => id === q.session && stopped.has(id)));
        const {fence}=await refresh(stopped);
        await io.permit(row, stopped);
        checkTime(fence);
      },
      async intent(row, work) {
        requireProof(!active && !stopped.has(row.home.sessionId) && same(selected[0], row));
        const {fence}=await verify(row);
        // From here the probe records its own attempts and the journal checks
        // the clock again after admission, just before publishing the intent.
        checkingOwner=undefined;
        const probe=b.quiesce?.find(p=>p.session===row.home.sessionId);
        if(probe)await quiesceOwner(site,q,row,probe,pauseAction,fence,{
          remaining:()=>remaining(fence),wait:ms=>io.wait(ms),verify:async()=>{await verify(row);},
        });
        await io.intent(row, async () => {
          active = row;
          sent = undefined;
          try { await work(); await waitForChildren(); } finally { active = undefined; }
        },()=>requireStopBudget(site,q,row,pauseAction,fence,remaining(fence),!!probe));
        requireProof(await io.released(row));
        stopped.add(row.home.sessionId);
        await refresh(stopped);
      },
      async signal(pid, signal) {
        const owner = active?.home.owner;
        requireProof(active && owner && owner.pid === pid && signal === 'SIGTERM');
        const { fence, reading } = await verify(active);
        const children = reading.children.filter(child => child.session === active!.home.sessionId);
        const tree = (await io.tree(pid)).descendants;
        requireProof(!sent && tree.length === children.length && new Set(tree.map(child => child.pid)).size === tree.length &&
          tree.every(child => child.ancestryVerified !== false && children.some(pin => pin.pid === child.pid && pin.birth === child.startIdentity)));
        launchSha256=await b.captureLaunch(active);
        requireProof(digest(launchSha256));
        const current = await io.probe(pid);
        requireProof(current.kind === 'live' && current.pi && current.startIdentity === owner.birth);
        for (const child of children) if (child.kind === 'mcp') requireProof(mcpCommands(site.agentDir).some(argv =>
          argv[0] === child.argv0 && childArgvHash(argv) === child.argvSha256));
        for (const child of children) if (child.kind === 'herdr-events')
          requireProof(matchesEventsClient([child.argv0, ...child.argvPrefix], child));
        deadline(fence, io.now());
        sent = { children, until: Math.min(io.now() + exitWaitMs, fence.startedAt + drainBudget) };
        active = undefined;
        await io.signal(pid, 'SIGTERM');
      },
    });
    requireProof(stopped.size === previous.size + selected.length);
    const result=await after(stopped);
    if(selected.length){
      requireProof(launchSha256 && digest(launchSha256));
      const row=selected[0],first=await b.pinStopped(row);
      await refresh(stopped);
      const last=await b.pinStopped(row);
      requireProof(same(first,last) && first.session===row.home.sessionId && first.leaf && integer(first.bytes) && first.bytes>0 && digest(first.sha256) && row.home.owner);
      const turn={session:first.session,state:'stopped',ageMs:null,seq:null,since:null,renewedAt:null,observedAt:io.now(),boot:row.boot,owner:row.home.owner};
      const value={version:1,strictness:'migration',unknown:0,unknownSessions:[],unknownWriters:[],homes:[{...row.home,owner:null}],
        turns:[turn],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],final:[{...first,launchSha256}],writers:inputs.writers.artifact};
      const bytes=Buffer.from(canonicalJson(value)),name=`census-${createHash('sha256').update(first.session).digest('hex').slice(0,16)}.json`;
      publishEvidence(artifactPath(site,q.run,q.action,'act',name),bytes);
      stopCensus={name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
    }
    return result.artifact;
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
    if (stopCensus) artifacts.push(stopCensus);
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

/** Reuse the migration fence, but derive every owner and grant from the apply journal. */
export function journalApplyFenceProviders(state:MigrationState,site:Site,p:FencePorts,current:()=>Promise<MigrationState>):ReturnType<typeof journalFenceProviders> {
  requireApplyFence(state);
  requireProof(typeof current==='function' && p.local && state.spec.machines.includes(site.machine));
  const local=p.local, target=state.targets.find(t=>t.target===site.machine);
  requireProof(target && state.spec.settings[site.machine]);
  const homes=state.spec.homes.filter(h=>h.machine===site.machine);
  const seal=canonicalJson(state);
  async function live() {
    const head=await current();
    requireApplyFence(head);
    requireProof(canonicalJson(head)===seal);
  }
  function grant(q:Request,step:'pause'|'stop',role:'act'|'observe',nonce?:string) {
    const entry=target!.history.at(-1);
    requireProof(entry && entry.intent.target===site.machine && entry.intent.step===step && entry.intent.session===q.session &&
      entry.intent.action===q.action && entry.ordinal===q.ordinal && entry.revision===q.revision && entry.intentAt===q.intentAt &&
      entry.inputsSha256===q.inputsSha256 && (role==='act' ? !entry.result && q.nonce===entry.nonce :
        (!entry.result || entry.result.kind==='observe') && q.nonce===nonce && q.nonce!==entry.nonce) &&
      q.role===role && q.run===state.spec.run && q.parent===q.run && q.target===site.machine && q.step===step && q.verb===step &&
      q.specSha256===state.specSha256 && q.workerSha256===state.spec.workers[site.machine] && q.input.name==='spec.json' &&
      q.input.sha256===state.specSha256 && q.input.bytes===Buffer.byteLength(canonicalJson(state.spec)));
  }
  const guarded:FencePorts={...p,local:{...local,async authorize(targetSite,q,inputs) {
    requireProof(same(targetSite,site));
    await live();
    const bound=await local.authorize(targetSite,q,inputs);
    await live();
    const stopped=target!.history.filter(e=>e.revision<q.revision && e.intent.step==='stop' && e.result?.kind==='success')
      .map(e=>e.intent.session);
    requireProof(stopped.every((id):id is string=>typeof id==='string') && new Set(stopped).size===stopped.length &&
      same([...bound.stopped].sort(),[...stopped].sort()) && same(bound.roster.sessions.map(row=>row.home),homes));
    const process=bound.process;
    return {...bound,
      async close(){await live();const result=await bound.close();await live();return result;},
      async guard(shim){await live();const result=await bound.guard(shim);await live();return result;},
      async cohort(){await live();await bound.cohort();await live();},
      process:{...process,
        async permit(row,exited){await live();await process.permit(row,exited);await live();},
        async intent(row,work,beforePublish){await live();return process.intent(row,async()=>{await live();return work();},beforePublish);},
        async signal(pid,signal){await live();await process.signal(pid,signal);},
      }};
  }}};
  const shared=journalFenceProviders(guarded,state.spec.settings[site.machine]);
  function provider(step:'pause'|'stop'):Provider {
    return {
      async act(targetSite,q){requireProof(same(targetSite,site));grant(q,step,'act');await live();return shared[step].act(site,q);},
      async observe(targetSite,q,nonce){requireProof(same(targetSite,site));grant(q,step,'observe',nonce);await live();return shared[step].observe(site,q,nonce);},
    };
  }
  return {pause:provider('pause'),stop:provider('stop')};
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
