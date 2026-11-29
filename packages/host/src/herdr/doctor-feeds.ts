// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { invokeCli } from '@spider/herdr/client/hc';
import { HerdrError, object, parseTerminal } from '@spider/herdr/client/parse';
import type { CoreIdentity, Owner, SessionFeed, TerminalId, TerminalIdentity } from '@spider/herdr/contracts';
import { sessionFeedIsFresh } from '@spider/herdr/feed/freshness';
import { createSessionIpcClient } from '@spider/herdr/feed/ipc-client';
import { MAX_FEED_BYTES } from '@spider/herdr/feed/publisher';
import { observeFeedWriter } from '@spider/herdr/feed/writer';
import { createTerminalRegistry, terminalSafeText } from '@spider/herdr/sessions/registry';
import type { DoctorFailure, DoctorInformation, DoctorParts } from '@spider/herdr/setup/doctor';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import { createProcessInventory } from './process-inventory.js';

export type FeedDoctorItem = 'feed-permissions' | 'feed-freshness' | 'ipc-authentication';
type FeedInspection = (item: FeedDoctorItem) => ReturnType<DoctorParts['inspect']>;
type Finding = Pick<DoctorFailure, 'code' | 'message'>;
type FeedRead = { kind: 'fresh'; feed: SessionFeed; insecure: boolean } | ({ kind: 'failed' } & Finding);
type TerminalRead = { kind: 'live'; pid: number } | { kind: 'finished' | 'removed' | 'unavailable' };

const sameCore = (a: CoreIdentity, b: CoreIdentity) => a.coreId === b.coreId && a.socket === b.socket && a.sessionNamespace === b.sessionNamespace;
const sameTerminal = (a: TerminalIdentity, b: TerminalIdentity) => sameCore(a, b) && a.terminalId === b.terminalId && a.address === b.address;
const localAddressMatches = (address: string, core: CoreIdentity, id: TerminalId) => address === id || address === `${core.coreId}/${id}`;
const ownerName = (owner: Owner) => `Owner at ${terminalSafeText(owner.terminal.address)} (session ${terminalSafeText(owner.sessionId)})`;

async function readTerminal(binary: string, env: Readonly<NodeJS.ProcessEnv>, core: CoreIdentity, terminal: TerminalIdentity): Promise<TerminalRead> {
  // Use the unqualified ID only after the mapping has been bound to this local core.
  try {
    const raw = object(await invokeCli(binary, ['get', terminal.terminalId, '--json'], { ...env, HC_SOCKET: core.socket, HC_SESSION: core.sessionNamespace }));
    const row = parseTerminal(raw);
    if (!localAddressMatches(row.address, core, terminal.terminalId)) return { kind: 'unavailable' };
    if (row.state === 'finished') return { kind: 'finished' };
    const pid = raw.pid;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? { kind: 'live', pid } : { kind: 'unavailable' };
  } catch (error) { return { kind: error instanceof HerdrError && error.code === 'not_found' ? 'removed' : 'unavailable' }; }
}

function processTree() {
  // Read once. A failed or partial probe does not establish an idle shell.
  try {
    const rows = new Map<number, { parent: number; command: string }>();
    const parents = new Set<number>();
    const output = execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 1000, maxBuffer: 4 * 1024 * 1024 });
    for (const line of output.trim().split('\n')) {
      const match = /^\s*([1-9]\d*)\s+(\d+)\s+(\S.*)$/.exec(line);
      if (!match || rows.has(Number(match[1]))) return null;
      const parent = Number(match[2]);
      rows.set(Number(match[1]), { parent, command: basename(match[3]) });
      parents.add(parent);
    }
    return {
      idleShell(pid: number) {
        return /^(?:-)?(?:bash|csh|dash|fish|ksh|sh|tcsh|zsh)$/.test(rows.get(pid)?.command ?? '') && !parents.has(pid);
      },
      contains(root: number, pid: number) {
        const seen = new Set<number>();
        for (let cursor = pid; rows.has(cursor) && !seen.has(cursor); cursor = rows.get(cursor)!.parent) {
          if (cursor === root) return true;
          seen.add(cursor);
        }
        return false;
      },
    };
  } catch { return null; }
}

async function observeOwners(root: string, binary: string, env: Readonly<NodeJS.ProcessEnv>, identity: () => Promise<CoreIdentity>) {
  const active: Owner[] = [], warnings: Finding[] = [], information: Finding[] = [];
  const unavailable = (message: string) => warnings.push({ code: 'inspection-unavailable', message });
  const registry = createTerminalRegistry(root);
  let mappings: Awaited<ReturnType<typeof registry.list>>;
  try {
    let invalid = false;
    mappings = await registry.list(() => { invalid = true; });
    if (invalid) unavailable('Some feed owner mappings could not be read.');
  } catch { unavailable('The feed owner registry could not be inspected.'); return { active, warnings, information }; }
  if (!mappings.length) {
    if (!warnings.length) warnings.push({ code: 'live-owner-unavailable', message: 'No registered live owner is available for this check.' });
    return { active, warnings, information };
  }
  const core = await identity().catch(() => null);
  const inventory = createProcessInventory(root, true);
  const presence = await inventory.presence.list().catch(() => null);
  let tree: ReturnType<typeof processTree> | undefined;
  const processes = () => { if (tree === undefined) tree = processTree(); return tree; };
  const terminals = new Map<string, TerminalRead>();
  const writers = new Map<string, Awaited<ReturnType<typeof observeFeedWriter>>>();
  const provenWriter = new Map<string, Owner>();
  const candidates = [];
  for (const { owner } of mappings) {
    const id = owner.terminal, name = ownerName(owner);
    if (!core || !sameCore(core, id) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id.terminalId) ||
        !localAddressMatches(id.address, core, id.terminalId) || !/^[a-zA-Z0-9_-]{1,160}$/.test(owner.sessionId)) {
      unavailable(`${name}: the mapping could not be bound to the selected core and terminal.`);
      continue;
    }
    let terminal = terminals.get(id.terminalId);
    if (!terminal) { terminal = await readTerminal(binary, env, core, id); terminals.set(id.terminalId, terminal); }
    let writer = writers.get(owner.sessionId);
    if (!writer) { writer = await observeFeedWriter(root, owner.sessionId); writers.set(owner.sessionId, writer); }
    const matchingWriter = writer.kind !== 'unknown' && writer.generation && !writer.generation.includes('\0') && writer.generation === owner.generation ? writer : null;
    const records = presence?.filter(p => p.kind === 'top-level' && p.sessionId === owner.sessionId &&
      p.sessionFile === owner.sessionFile && p.hcAddress === id.address);
    const writerOwnsTerminal = terminal.kind === 'live' && matchingWriter?.kind === 'alive' &&
      records?.some(p => p.pid === matchingWriter.pid && p.startIdentity === matchingWriter.startIdentity);
    if (writerOwnsTerminal) provenWriter.set(owner.sessionId, owner);
    candidates.push({ owner, terminal, matchingWriter, records, writerOwnsTerminal });
  }

  if (core && candidates.length) {
    const after = await identity().catch(() => null);
    if (!after || !sameCore(core, after)) {
      for (const { owner } of candidates) unavailable(`${ownerName(owner)}: the selected core changed or could not be rechecked.`);
      return { active, warnings, information };
    }
  }

  // A generation proved current on another terminal supersedes historical mappings,
  // even when one has a newer recordedAt. This does not retire any registry record.
  for (const { owner, terminal, matchingWriter, records, writerOwnsTerminal } of candidates) {
    const name = ownerName(owner), current = provenWriter.get(owner.sessionId);
    if (writerOwnsTerminal) { active.push(owner); continue; }
    if (current && current.generation !== owner.generation && !sameTerminal(current.terminal, owner.terminal)) {
      information.push({ code: 'feed-owner-superseded', message: `${name} was superseded by ${terminalSafeText(current.terminal.address)}.` });
      continue;
    }
    if (terminal.kind === 'unavailable') {
      unavailable(`${name}: the exact terminal state or process could not be inspected.`);
      continue;
    }
    // Independently bound live presence still requires a feed, even when the writer
    // record cannot corroborate it. Never use session.json to decide it is an owner.
    if (terminal.kind === 'live' && records?.length) {
      let livePresence = false;
      for (const record of records) {
        const observed = await inventory.probe(record.pid);
        if (observed.kind === 'live' && observed.startIdentity === record.startIdentity &&
            (terminal.pid === record.pid || processes()?.contains(terminal.pid, record.pid))) { livePresence = true; break; }
      }
      if (livePresence) {
        active.push(owner);
        unavailable(`${name}: live top-level presence was verified, but matching writer provenance was not.`);
        continue;
      }
    }
    if (matchingWriter?.kind === 'dead') {
      information.push({ code: 'feed-owner-ended', message: `${name}: feed was left by a session that ended without quitting; retained as information.` });
    } else if (terminal.kind === 'finished' || terminal.kind === 'removed') {
      information.push({ code: 'feed-owner-inactive', message: `${name}: the terminal is ${terminal.kind}.` });
    } else if (terminal.kind === 'live' && matchingWriter?.kind !== 'alive' && processes()?.idleShell(terminal.pid)) {
      information.push({ code: 'feed-owner-inactive', message: `${name}: the live terminal contains only an idle shell.` });
    } else {
      unavailable(`${name}: writer provenance or the live terminal's processes could not establish current ownership.`);
    }
  }
  return { active, warnings, information };
}

async function readOwnerFeed(root: string, owner: Owner, now: number): Promise<FeedRead> {
  const path = join(root, 'sessions', owner.sessionId, 'session.json'), name = ownerName(owner);
  const failed = (code: string, message: string): FeedRead => ({ kind: 'failed', code, message: `${name}: ${message}` });
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const directory = await lstat(dirname(path));
    if (!directory.isDirectory()) return failed('doctor-inspection-failed', 'the feed directory is not a real directory.');
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return failed('doctor-inspection-failed', 'the feed is not a regular file.');
    if (stat.size > MAX_FEED_BYTES) return failed('feed-stale', 'the feed exceeds the size limit.');
    const feed = parseFeed(await handle.readFile('utf8'));
    if (!feed || feed.sessionId !== owner.sessionId || feed.generation !== owner.generation || !sameTerminal(feed.owner.terminal, owner.terminal) ||
        !await sessionFeedIsFresh(root, feed, now)) return failed('feed-stale', 'the feed is invalid, stale, or bound to a different owner.');
    const uid = process.getuid?.();
    const insecure = ((stat.mode | directory.mode) & 0o077) !== 0 || stat.nlink !== 1 ||
      (uid !== undefined && (stat.uid !== uid || directory.uid !== uid));
    return { kind: 'fresh', feed, insecure };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? failed('feed-stale', 'the feed is missing.') : failed('doctor-inspection-failed', 'the feed could not be read.');
  } finally { await handle?.close(); }
}

export function createDoctorFeedInspection(root: string, binary: string, env: Readonly<NodeJS.ProcessEnv>, identity: () => Promise<CoreIdentity>): FeedInspection {
  const observe = async () => {
    const owners = await observeOwners(root, binary, env, identity), now = Date.now();
    const feeds = await Promise.all(owners.active.map(async owner => ({ owner, result: await readOwnerFeed(root, owner, now) })));
    return { ...owners, feeds };
  };
  // Each DoctorParts instance is for one doctor invocation, including setup verification.
  let observation: ReturnType<typeof observe> | undefined;
  return async (item: FeedDoctorItem) => {
    const { feeds, warnings, information } = await (observation ??= observe());
    const failures: DoctorFailure[] = [];
    const fail = (code: string, message: string) => failures.push({ item, code, message, repair: 'Inspect the owner in Herdr and rerun doctor.' });
    for (const { owner, result } of feeds) {
      if (result.kind === 'failed') { fail(result.code, result.message); continue; }
      const name = ownerName(owner), feed = result.feed;
      if (item === 'feed-permissions' && result.insecure) fail('feed-permissions', `${name}: the feed or its directory is not private.`);
      if (item !== 'ipc-authentication') continue;
      if (!feed.ipc) { fail('ipc-unavailable', `${name}: the feed has no authenticated IPC descriptor.`); continue; }
      const ipc = createSessionIpcClient({ version: 1, sessionId: feed.sessionId, generation: feed.generation, ...feed.ipc });
      try {
        const ping = await ipc.ping();
        if (!ping.ok) fail(ping.code, `${name}: the IPC endpoint rejected the authenticated ping (${ping.code}).`);
      } catch (error) {
        fail(error instanceof HerdrError ? error.code : 'ipc-unavailable', `${name}: the IPC endpoint could not be authenticated.`);
      } finally { ipc.dispose(); }
    }
    return { failures, warnings: warnings.map(warning => ({ item, ...warning, repair: 'Check the terminal and start an installed interactive owner, then rerun doctor.' })),
      information: item === 'feed-freshness' ? information.map((finding): DoctorInformation => ({ item, ...finding })) : [] };
  };
}
