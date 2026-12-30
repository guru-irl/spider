import { isIdLockCause, type IdLockCause } from './setup-failure';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHcClient, getTerminalRecord, invokeCli, observeCoreIdentity } from '@spider/herdr/client/hc';
import type { TerminalAddress } from '@spider/herdr';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { createProcessPresence, type PresenceRecord } from '@spider/herdr/sessions/presence';
import { processRestrictionArguments } from '@spider/herdr/sessions/registry';
import { bootIdChanged, inspectIdLock, localBootId } from '@spider/herdr/sessions/id-lock';
import { createSessionLeases } from '@spider/herdr/sessions/lease';
import { readSessionHeader } from '@spider/herdr/sessions/launcher';
import { isCredentialName, openDbReadOnly, scrubSecrets } from '@spider/db-core';
import { IntercomClient } from '@spider/intercom/broker/client';
import { getIntercomScopeId } from '@spider/intercom/config';
import { readManagedHome } from './relocate/home';
import { supervisorOwnsHome } from './relocate/supervisor';
import type { SessionId } from './relocate/types';
import { definition, replayTerminal, terminalKeep, type TerminalDefinition } from './deploy-min-terminal';
import { localHerdrConnection, probeLocalProcess } from './relocate/local';
import { localShellInspection, shellProgram } from './relocate/restored-shell';
import { localPiInventory } from './relocate/local-process';
import { hubServiceFile, hubServiceLabel } from './launchd';
import { launchctlBinary, systemctlBinary } from './service-manager';

const supervisor = 'spider-roam-supervisor-v0.service';
export const routerTimerUnits = ['steamer-autostart.timer', 'steamer-watchdog.timer'] as const;
type CapturedShell = { pid: number; birth: string; program: string; coreId: string };
export type Agent = { address: string; file: string; record: TerminalDefinition; session?: string; name?: 'steamer'; shell?: CapturedShell };
type CapturedAgent = Agent & { registeredBefore?: boolean | null };
export type RestartItem = { session: string; agent: CapturedAgent; launcher: 'supervisor' | 'deploy' };
export type RestartOwner = { kind: 'free' | 'uncertain' } | { kind: 'live'; pid: number; birth: string; address: string | null };
export type RestartPorts = {
  observe(item: RestartItem): Promise<RestartOwner>;
  replay(item: RestartItem): Promise<string>;
  terminal(address: string): Promise<{ state: 'live' | 'finished'; pid?: number; text?: string }>;
  restore(item: RestartItem, owner: Extract<RestartOwner, { kind: 'live' }>): Promise<void>;
  registered(item: RestartItem, owner: Extract<RestartOwner, { kind: 'live' }>): Promise<boolean | undefined>;
  locked(item: RestartItem, owner: Extract<RestartOwner, { kind: 'live' }>): Promise<boolean>;
  cleanup?(item: RestartItem, owner: Extract<RestartOwner, { kind: 'live' }>): Promise<void>;
  servicesActive(): Promise<boolean>;
  now(): number; pause(ms: number): Promise<void>; log(message: string): void;
};
export type RestartFailure = { session: string; reason: string; causeCode?: IdLockCause };

type ShellCleanupPorts = {
  coreId: string;
  record(address: string): Promise<unknown>;
  birth(pid: number, program: string): Promise<string | null | undefined> | string | null | undefined;
  children(pid: number): Promise<boolean>;
  confirmed(): Promise<boolean>;
  kill(address: string): Promise<void>;
};

/** Leave the old pane alone unless it is still the same idle shell and the replacement still holds. */
export async function closeCapturedShell(agent: Agent, ports: ShellCleanupPorts): Promise<void> {
  const shell = agent.shell;
  if (!shell || shell.coreId !== ports.coreId) throw Error('old shell identity unavailable');
  if (!await ports.confirmed()) throw Error('replacement Pi is no longer confirmed');
  if (await ports.children(shell.pid)) throw Error('old shell has children');
  // Read the terminal last, so anything started during the checks above still shows.
  const row = await ports.record(agent.address) as { address?: unknown; state?: unknown; pid?: unknown; argv?: unknown; foreground?: { pid?: unknown } | null };
  // The supervisor may have closed it already.
  if (row?.state === 'finished') return;
  if (row?.address !== agent.address || row.state !== 'live' || row.pid !== shell.pid || shellProgram(row.argv) !== shell.program ||
      row.foreground?.pid !== shell.pid || await ports.birth(shell.pid, shell.program) !== shell.birth) throw Error('old shell changed or is not in the foreground');
  // The full address keeps a replaced Herdr, which reuses short ones, from closing another pane.
  await ports.kill(`${shell.coreId}/${agent.address}`);
}

async function readIntercomRoster(scopeId: string) {
  // Use the ordinary roster protocol so trial/rollback can check a restored
  // broker too. Never start a broker or use the ID of a saved session.
  const client = new IntercomClient();
  client.on('error', () => { /* The list request will reject on disconnect. */ });
  try {
    const now = Date.now();
    await client.connect({ cwd: process.cwd(), model: 'deploy verification', pid: process.pid,
      startedAt: now, lastActivity: now }, undefined, { scopeId, timeoutMs: 3000 });
    return (await client.listSessions({ timeoutMs: 3000 })).filter(row => row.id !== client.sessionId);
  } catch { return undefined; }
  finally { await client.disconnect(); }
}

export function createRestartIntercomCheck(): RestartPorts['registered'] {
  // Concurrent checks share a query, but a failed query is never an empty roster.
  const inFlight = new Map<string, ReturnType<typeof readIntercomRoster>>();
  return async (item, owner) => {
    const scope = item.agent.record.restart_env.PI_INTERCOM_SCOPE_ID?.trim() || getIntercomScopeId() || '';
    let listing = inFlight.get(scope);
    if (!listing) {
      listing = readIntercomRoster(scope).finally(() => inFlight.delete(scope));
      inFlight.set(scope, listing);
    }
    const rows = await listing;
    return rows?.some(row => !row.remote && row.pid === owner.pid &&
      (row.address?.sessionId ?? row.id) === item.session);
  };
}

export async function captureRegistrations(entries: { agent: Agent; session: string; pid: number; birth: string }[],
  registered: RestartPorts['registered'] = createRestartIntercomCheck(),
  clock: Pick<RestartPorts, 'now' | 'pause'> = { now: () => performance.now(), pause: delay }): Promise<CapturedAgent[]> {
  return Promise.all(entries.map(async ({ agent, session, pid, birth }) => {
    const deadline = clock.now() + 15_000;
    for (;;) {
      let before: boolean | undefined;
      try { before = await registered({ agent, session, launcher: 'deploy' }, { kind: 'live', pid, birth, address: agent.address }); }
      catch { /* An unavailable broker cannot establish prior registration. */ }
      if (before !== undefined || clock.now() >= deadline) return { ...agent, registeredBefore: before ?? null };
      await clock.pause(Math.min(1000, deadline - clock.now()));
    }
  }));
}

/** Never treat an away, stopped or moving home as an unmanaged local session. */
export function classifyRestartHome(database: string, session: string, machine: string): 'supervisor' | 'deploy' | 'other-home' {
  const db = openDbReadOnly(database);
  if (!db) throw Error('Cannot read the local home catalog');
  try {
    const home = readManagedHome(db, session as SessionId);
    return supervisorOwnsHome(home, machine) ? 'supervisor' : home ? 'other-home' : 'deploy';
  } finally { db.close(); }
}
export async function prepareRestartItems(saved: Agent[], options: { database: string; machine: string; managed: boolean; timerReady: boolean }):
  Promise<{ items: RestartItem[]; failures: RestartFailure[]; warnings: string[] }> {
  const items: RestartItem[] = [], failures: RestartFailure[] = [], warnings: string[] = [];
  for (const agent of saved) {
    try {
      const header = await readSessionHeader(agent.file), session = header.id;
      if (agent.session && agent.session !== session) throw Error('Saved session identity changed');
      if (agent.name === 'steamer') {
        if (!options.timerReady) throw Error('Router autostart timer is not active');
        warnings.push(`${session}: Steamer autostart timer active; Steamer returns on its own. Return not verified.`);
        continue;
      }
      const owner = options.managed ? classifyRestartHome(options.database, session, options.machine) : 'deploy';
      if (owner === 'other-home') throw Error('The saved home is not running on this machine');
      items.push({ agent, session, launcher: owner });
    } catch (error) { failures.push({ session: agent.session ?? agent.address, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { items, failures, warnings };
}

export async function findRunningTerminal(pid: number, list: () => Promise<string[]>,
  record: (address: string) => Promise<{ state: string; pid: number }>): Promise<string | null> {
  for (const address of await list()) {
    try { const row = await record(address); if (row.state === 'live' && row.pid === pid) return address; }
    catch { /* Another terminal can exit between list and get. */ }
  }
  return null;
}

type LiveOwner = Extract<RestartOwner, { kind: 'live' }>;
export type RestartMetadataPorts = {
  find(owner: LiveOwner): Promise<string | null>;
  record(address: string): Promise<{ pid: number; state: string; argv: unknown; labels: unknown }>;
  keep(address: string, value: boolean): Promise<void>;
  labels(address: string, values: Record<string, string>): Promise<void>;
  current(owner: LiveOwner): Promise<boolean | undefined>;
  log(message: string): void;
};

export async function restoreRestartMetadata(item: RestartItem, owner: LiveOwner, ports: RestartMetadataPorts): Promise<void> {
  async function current() {
    const result = await ports.current(owner);
    if (result === undefined) throw Object.assign(Error('Cannot verify running Pi terminal'), { code: 'terminal-pending' });
    return result;
  }
  const address = await ports.find(owner);
  if (!address) {
    if (item.launcher !== 'deploy') throw Object.assign(Error('Cannot find the running Pi terminal to restore keep'), { code: 'terminal-pending' });
    ports.log(`${item.session}: running Pi has no verified terminal; keep was not restored`);
    return;
  }
  const record = await ports.record(address);
  if (record.state !== 'live' || record.pid !== owner.pid || !await current()) throw Error('Running Pi terminal changed');
  if (item.launcher !== 'deploy' || item.agent.record.keep) await ports.keep(address, item.agent.record.keep);
  if (item.launcher === 'deploy') return;
  if (JSON.stringify(record.argv) !== JSON.stringify(item.agent.record.argv)) ports.log(`${item.session}: supervisor argv differs from the saved launch`);
  const saved = item.agent.record.labels;
  const values = Object.fromEntries(['herdr.space', 'herdr.tab', 'spider.pane-id']
    .filter(key => saved[key] !== undefined).map(key => [key, saved[key]]));
  if (Object.keys(values).length) {
    try {
      if (!await current()) throw Error('owner changed');
      await ports.labels(address, values);
    } catch (error) {
      if ((error as { code?: string }).code === 'terminal-pending') throw error;
      ports.log(`${item.session}: pane labels could not be restored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** A live lock or lease is evidence even when its presence record vanished. */
export async function inspectRestartOwner(root: string, session: string, file: string,
  probe: (pid: number) => ReturnType<typeof probeLocalProcess> = probeLocalProcess,
  boot?: string): Promise<RestartOwner> {
  const currentBoot = boot ?? await localBootId();
  const rows = (await createProcessPresence(root).list()).filter(row => row.sessionId === session || row.sessionFile === file);
  let uncertain = false;
  const check = async (pid: number, birth: string, address: string | null): Promise<RestartOwner | null> => {
    const current = await probe(pid);
    if (current.kind === 'unknown') { uncertain = true; return null; }
    if (current.kind !== 'live' || current.startIdentity !== birth) return null;
    if (!current.pi) { uncertain = true; return null; }
    return { kind: 'live', pid, birth, address };
  };
  for (const row of rows) {
    if (row.sessionId && row.sessionId !== session) { uncertain = true; continue; }
    const live = await check(row.pid, row.startIdentity, row.hcAddress);
    if (live) return live;
  }
  const lock = await inspectIdLock(root, session);
  if (lock && !bootIdChanged(lock.bootId, currentBoot)) {
    const address = rows.find(row => row.pid === lock.identity.pid && row.startIdentity === lock.identity.startIdentity)?.hcAddress ?? null;
    const live = await check(lock.identity.pid, lock.identity.startIdentity, address);
    if (live) return live;
  }
  const lease = await createSessionLeases(root).get(file);
  if (lease && !bootIdChanged(lease.bootId ?? '', currentBoot)) {
    const address = rows.find(row => row.pid === lease.pid && row.startIdentity === lease.startIdentity)?.hcAddress ?? null;
    const live = await check(lease.pid, lease.startIdentity, address);
    if (live) return live;
  }
  return { kind: uncertain ? 'uncertain' : 'free' };
}
class RestartRefusal extends Error {
  constructor(message: string, readonly causeCode?: IdLockCause) { super(message); }
}
function transientRefusal(text: string): RestartRefusal | undefined {
  const match = /The installed context could not be verified|Cannot verify a local running home|Cannot lock this session on this machine/i.exec(text);
  if (!match) return;
  // The pane can wrap the guidance. Retain the allowlisted code, never the pane text.
  const code = match[0].toLowerCase().startsWith('cannot lock')
    ? /^.{0,240}?\[([a-z-]+)\]/s.exec(text.slice(match.index + match[0].length, match.index + match[0].length + 270))?.[1] : undefined;
  return new RestartRefusal(match[0], isIdLockCause(code) ? code : undefined);
}

type LaunchAttempt = { address: string | null; attempts: number };

/** Exclusive per-attempt claims prevent overlapping recovery passes from replaying. */
function restartJournal(dir?: string) {
  const directory = dir && join(dir, 'restart-launched');
  const memory = new Map<string, LaunchAttempt>();
  const path = (session: string, attempts: number) => join(directory!,
    `${createHash('sha256').update(session).digest('hex')}-${attempts}.json`);
  function get(session: string): LaunchAttempt | undefined {
    if (!directory) return memory.get(session);
    for (const attempts of [2, 1]) {
      const file = path(session, attempts);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      let value: unknown;
      try { value = JSON.parse(text); }
      catch { return { address: null, attempts }; } // A writer may have claimed but not filled the file.
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          (value as { session?: unknown }).session !== session) throw Error('Cannot read the restart launch journal');
      const address = (value as { address?: unknown }).address;
      if (address !== null && (typeof address !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(address)))
        throw Error('Cannot read the restart launch journal');
      return { address, attempts };
    }
    return undefined;
  }
  return {
    get,
    claim(session: string, attempts: number): boolean {
      if (!directory) {
        if ((memory.get(session)?.attempts ?? 0) >= attempts) return false;
        memory.set(session, { address: null, attempts });
        return true;
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path(session, attempts), JSON.stringify({ session, address: null }), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
    complete(session: string, attempt: LaunchAttempt) {
      if (!directory) { memory.set(session, attempt); return; }
      const file = path(session, attempt.attempts), temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ session, address: attempt.address }), { mode: 0o600 });
      renameSync(temp, file);
    },
  };
}

export function stoppedRouterTimers(units: readonly string[]): RestartFailure[] {
  return units.length ? [{ session: 'router-timers', reason: `left stopped (${units.join(', ')}); start them after the service` }] : [];
}

/** A supervised session is observed, never replayed by deploy. */
export async function restartSaved(items: RestartItem[], ports: RestartPorts,
  options: { requireServices?: boolean; runDirectory?: string; signalled?: readonly { session: string; pid: number; birth: string }[] } = {}): Promise<RestartFailure[]> {
  const journal = restartJournal(options.runDirectory);
  const ordered = [...items.filter(item => item.launcher !== 'deploy'), ...items.filter(item => item.launcher === 'deploy')];
  const pending: Promise<RestartFailure | null>[] = [];
  let available = 3;
  const waiting: (() => void)[] = [];
  async function takeLane(): Promise<() => void> {
    if (available) available--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    return () => { const next = waiting.shift(); if (next) next(); else available++; };
  }
  async function restartOne(item: RestartItem, initialLane: () => void, release: () => void): Promise<RestartFailure | null> {
    let releaseLane: (() => void) | undefined = initialLane, initialReleased = false;
    const hasLane = () => releaseLane !== undefined;
    const next = () => {
      releaseLane?.();
      releaseLane = undefined;
      if (!initialReleased) { initialReleased = true; release(); }
    };
    try {
      const owned = item.launcher !== 'deploy';
      const started = ports.now();
      let settleDeadline = started + 45_000;
      let deadline = started + (owned ? 300_000 : 60_000);
      let attempt = !owned ? journal.get(item.session) : undefined;
      let address = attempt?.address ?? undefined, warned = false;
      let stable: { pid: number; birth: string; since: number; address: string | null; registered?: boolean;
        checked?: boolean; registrationDone?: boolean; nextCheck?: number; restored?: boolean; reported?: boolean } | undefined;
      let failedOwner: { pid: number; birth: string } | undefined, ownedRefusal: RestartRefusal | undefined, missingSince: number | undefined;
      const settleMs = 35_000; // Admission can retry for 30 seconds after pinning the ID.
      for (;;) {
        if (ports.now() >= settleDeadline) next();
        if (!owned && attempt) {
          const latest = journal.get(item.session);
          if (latest && (latest.attempts > attempt.attempts || !address)) {
            attempt = latest; address = latest.address ?? undefined;
          }
        }
        const owner = await ports.observe(item);
        if (owner.kind === 'uncertain' && !warned) { ports.log(`${item.session}: owner is unverified; not replayed`); warned = true; }
        if (owner.kind === 'live') {
          if (options.signalled?.some(old => old.session === item.session && old.pid === owner.pid && old.birth === owner.birth)) {
            stable = undefined;
            if (ports.now() >= deadline) throw Error('Pi is still stopping');
            await ports.pause(1000);
            continue;
          }
          if (!await ports.locked(item, owner)) {
            stable = undefined;
            if (ports.now() >= deadline) throw Error('Pi did not acquire its session ID lock');
            await ports.pause(250);
            continue;
          }
          if (failedOwner && owner.pid === failedOwner.pid && owner.birth === failedOwner.birth) {
            if (ports.now() >= deadline) throw ownedRefusal ?? Error('Pi exited after starting');
            await ports.pause(1000);
            continue;
          }
          const changed = !stable || stable.pid !== owner.pid || stable.birth !== owner.birth;
          if (address && (!stable || changed || ports.now() - stable.since >= settleMs)) {
            const launched = await ports.terminal(address);
            if (launched.state === 'finished') {
              // The terminal can finish just before the ID lock disappears.
              if (ports.now() >= deadline) throw transientRefusal(launched.text ?? '') ?? Error('Pi exited after starting');
              await ports.pause(250);
              continue;
            }
            if (launched.pid !== undefined && launched.pid !== owner.pid) throw Error('A different process owns the session');
            if (launched.pid === undefined && owner.address !== address) {
              if (ports.now() >= deadline) throw Error('Cannot verify the launched Pi owner');
              await ports.pause(250);
              continue;
            }
          }
          if (!stable || changed) stable = { pid: owner.pid, birth: owner.birth, since: ports.now(), address: owner.address };
          else if (owner.address) stable.address = owner.address;
          missingSince = undefined;
          if (hasLane()) {
            if (item.agent.registeredBefore !== true) next();
            else {
              let registered: boolean | undefined;
              try { registered = await ports.registered(item, owner); } catch { /* Retry until the settle deadline. */ }
              if ((registered && await ports.locked(item, owner)) || ports.now() >= settleDeadline) next();
            }
          }
          if (ports.now() - stable.since >= settleMs) {
            // Delayed terminal metadata must not extend the broker's window.
            const registrationDeadline = stable.since + settleMs + 15_000;
            if (!stable.registrationDone) {
              if (item.agent.registeredBefore !== true) {
                ports.log(`${item.session}: prior broker registration ${item.agent.registeredBefore === false ? 'was absent' : 'could not be verified'}; not required`);
                stable.registrationDone = true;
              } else if (stable.checked && ports.now() > registrationDeadline + 1000) {
                // A long metadata wait missed the last sample; the old result is stale.
                stable.registered = undefined;
                stable.registrationDone = true;
              } else if (ports.now() >= (stable.nextCheck ?? 0) || ports.now() >= registrationDeadline) {
                try { stable.registered = await ports.registered(item, owner); }
                catch { stable.registered = undefined; }
                stable.checked = true;
                stable.nextCheck = ports.now() + 1000;
                if (stable.registered === true || ports.now() >= registrationDeadline) stable.registrationDone = true;
              }
            }
            if (!owned && !address && !stable.reported) {
              ports.log(`${item.session}: already running; not replayed`);
              stable.reported = true;
            }
            if ((owned || !address) && !stable.restored) {
              try { await ports.restore(item, owner); stable.restored = true; }
              catch (error) {
                if ((error as { code?: string }).code !== 'terminal-pending' || ports.now() >= deadline + settleMs) throw error;
                await ports.pause(250);
                continue;
              }
            }
            if (!stable.registrationDone) {
              await ports.pause(Math.min(1000, Math.max(1, registrationDeadline - ports.now())));
              continue;
            }
            if (!await ports.locked(item, owner)) { stable = undefined; continue; }
            if (item.agent.registeredBefore === true && stable.registered === false) throw Error('Pi did not register with the local intercom broker');
            if (item.agent.registeredBefore === true && stable.registered === undefined) ports.log(`${item.session}: broker registration could not be verified`);
            const replaced = !owned && !!address || owned && options.signalled?.some(old => old.session === item.session &&
              (old.pid !== owner.pid || old.birth !== owner.birth));
            if (item.agent.shell) {
              if (!replaced || !ports.cleanup) ports.log(`${item.session}: old shell left open: replacement launch not confirmed`);
              else try { await ports.cleanup(item, owner); }
              catch (error) { ports.log(`${item.session}: old shell left open: ${error instanceof Error ? error.message : String(error)}`); }
            }
            return null;
          }
          if (ports.now() >= deadline + settleMs) throw Error('Pi did not remain stable');
          await ports.pause(1000);
          continue;
        }
        if (stable && owner.kind === 'free' && owned) {
          let text = '', finishing = false;
          if (stable.address) {
            try { const terminal = await ports.terminal(stable.address); finishing = terminal.state === 'live'; text = terminal.text ?? ''; }
            catch { /* The terminal may already have disappeared. */ }
          }
          missingSince ??= ports.now();
          if (finishing && ports.now() - missingSince < 5_000) { await ports.pause(250); continue; }
          const refusal = transientRefusal(text);
          if (refusal && !failedOwner && await ports.servicesActive()) {
            failedOwner = { pid: stable.pid, birth: stable.birth };
            ownedRefusal = refusal;
            stable = undefined;
            deadline = Math.min(started + 540_000, deadline + 60_000);
            await ports.pause(250);
            continue;
          }
          throw refusal ?? Error('Pi exited after starting');
        }
        stable = undefined;
        if (owner.kind === 'free' && !owned && !attempt) {
          if (!hasLane()) {
            // The old process outlived this lane. Another launcher can act while a new one is awaited.
            releaseLane = await takeLane();
            const current = await ports.observe(item);
            if (current.kind !== 'free') { next(); await ports.pause(250); continue; }
          }
          if (options.requireServices && !await ports.servicesActive()) throw Error('Roaming service is not active');
          if (journal.claim(item.session, 1)) {
            attempt = { address: null, attempts: 1 };
            address = await ports.replay(item);
            deadline = ports.now() + 60_000;
            if (hasLane()) settleDeadline = ports.now() + 45_000;
            attempt = { ...attempt, address };
            journal.complete(item.session, attempt);
          } else attempt = journal.get(item.session);
        }
        if (attempt && !address) {
          attempt = journal.get(item.session) ?? attempt;
          address = attempt.address ?? undefined;
        }
        if (address) {
          const terminal = await ports.terminal(address);
          if (terminal.state === 'finished') {
            const refusal = transientRefusal(terminal.text ?? '');
            if (refusal && attempt && attempt.attempts < 2 && await ports.servicesActive()) {
              // Recheck the owner before recording and issuing the one retry.
              const again = await ports.observe(item);
              if (again.kind === 'live') { await ports.pause(250); continue; }
              if (again.kind === 'free') {
                if (!hasLane()) {
                  releaseLane = await takeLane();
                  // Another launcher can act while this retry waits for the lane.
                  const current = await ports.observe(item);
                  if (current.kind !== 'free') { next(); await ports.pause(250); continue; }
                }
                if (options.requireServices && !await ports.servicesActive()) throw Error('Roaming service is not active');
                settleDeadline = ports.now() + 45_000;
                const nextAttempt = attempt.attempts + 1;
                if (journal.claim(item.session, nextAttempt)) {
                  attempt = { address: null, attempts: nextAttempt };
                  address = await ports.replay(item);
                  settleDeadline = ports.now() + 45_000;
                  attempt = { ...attempt, address };
                  journal.complete(item.session, attempt);
                } else {
                  attempt = journal.get(item.session);
                  address = attempt?.address ?? undefined;
                }
                deadline = ports.now() + 60_000;
                continue;
              }
            }
            throw refusal ?? Error('Pi exited before resuming its saved session');
          }
        }
        if (ports.now() >= deadline) {
          if (owner.kind === 'uncertain') throw Error('Cannot verify the session owner');
          throw ownedRefusal ?? Error(attempt && !address ? 'Earlier launch has an unknown terminal' : 'Pi did not resume its saved session');
        }
        await ports.pause(250);
      }
    } catch (error) {
      const causeCode = error instanceof RestartRefusal ? error.causeCode : undefined;
      return { session: item.session, reason: error instanceof Error ? error.message : String(error), ...(causeCode && { causeCode }) };
    } finally { next(); }
  }
  const ownedAdmissions: Promise<void>[] = [];
  let startingNative = false;
  for (const item of ordered) {
    if (item.launcher === 'deploy' && !startingNative) {
      startingNative = true;
      await Promise.all(ownedAdmissions);
    }
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    pending.push(restartOne(item, await takeLane(), release));
    if (item.launcher !== 'deploy') ownedAdmissions.push(settled);
  }
  const results = await Promise.all(pending);
  return results.filter((result): result is RestartFailure => result !== null);
}
const identity = (pid: number): string | null | undefined => {
  try { return processStartIdentity(pid); }
  catch { return undefined; }
};
const alive = (p: PresenceRecord): boolean | undefined => {
  const current = identity(p.pid);
  return current === undefined ? undefined : current === p.startIdentity;
};
export async function waitForService(active: () => boolean, clock: { now(): number; pause(ms: number): Promise<void> } = {
  now: Date.now, pause: async ms => { await delay(ms); },
}, limit = 60_000): Promise<void> {
  const until = clock.now() + limit;
  while (!active()) {
    if (clock.now() >= until) throw Error('Roaming service did not become active');
    await clock.pause(Math.min(250, until - clock.now()));
  }
}

// A scheduled prompt or a message can start one more turn after the signal.
// With child drain, service shutdown and identity checks, stop can outlast an hc call.
const EXIT_LIMIT_MS = 6 * 60_000;

async function waitFor(done: () => Promise<boolean>, message: string, limit = 60_000, every = 250) {
  const until = Date.now() + limit;
  while (!await done()) {
    if (Date.now() > until) throw Error(message);
    await delay(every);
  }
}

export async function drainChildren<T>(children: () => Promise<T[]>, now: () => number = Date.now, pause: (ms: number) => Promise<void> = delay): Promise<T[]> {
  const end = now() + 120_000;
  for (;;) {
    const pending = await children(), left = end - now();
    if (!pending.length || left <= 0) return pending;
    await pause(Math.min(left, 1000));
  }
}

export function agents(root: string, dir: string, alias: string, controller: string, machine: string): {
  stop(switchingPi?: boolean): Promise<void>; quiet(): Promise<void>; services(committed?: boolean): Promise<void>;
  restart(last: boolean, committed?: boolean, hubSyncSuppressed?: boolean, trial?: boolean): Promise<void>;
} {
  const presence = createProcessPresence(join(root, 'herdr'));
  const { binary, env } = localHerdrConnection(root);
  const roster = join(dir, 'agents.json'), timers = join(dir, 'timers.json'), service = join(dir, 'service');
  const hub = process.platform === 'darwin', domain = `gui/${process.getuid!()}`;
  const active = (unit: string) => spawnSync(systemctlBinary(), ['--user', 'is-active', '--quiet', unit]).status === 0;
  function system(action: 'stop' | 'start', units: string[]) {
    if (units.length) execFileSync(systemctlBinary(), ['--user', action, ...units]);
  }
  async function quiet() {
    if (hub) {
      const job = `${domain}/${hubServiceLabel(root, 'v0')}`;
      const printed = spawnSync(launchctlBinary(), ['print', job], { encoding: 'utf8' });
      if (printed.status === 0) {
        writeFileSync(service, job);
        const pid = Number(/^\s*pid = (\d+)$/m.exec(printed.stdout)?.[1] ?? 0);
        execFileSync(launchctlBinary(), ['bootout', job]);
        // bootout can return while the hub still closes (and checkpoints) its stores.
        const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
        if (pid > 0) await waitFor(async () => !running(), 'Roaming hub did not exit');
      }
    } else {
      const state = spawnSync(systemctlBinary(), ['--user', 'is-active', supervisor], { encoding: 'utf8' });
      if (state.status === 0 || ['activating', 'reloading'].includes(state.stdout?.trim() ?? '')) {
        writeFileSync(service, supervisor);
        system('stop', [supervisor]);
      }
    }
  }
  const hubJob = () => existsSync(service) ? readFileSync(service, 'utf8') : `${domain}/${hubServiceLabel(root, 'v0')}`;
  function servicesActive(): boolean | undefined {
    if (!hub) return active(supervisor);
    const printed = spawnSync(launchctlBinary(), ['print', hubJob()], { encoding: 'utf8' });
    const pid = Number(/^\s*pid = (\d+)$/m.exec(printed.stdout ?? '')?.[1] ?? 0);
    if (printed.status !== 0 || !/^\s*state = running$/m.test(printed.stdout) || pid <= 0) return false;
    const current = identity(pid);
    return current === undefined ? undefined : current !== null;
  }
  async function knownService(): Promise<boolean> {
    let state = servicesActive();
    if (state === undefined) await waitFor(async () => (state = servicesActive()) !== undefined, 'Cannot verify roaming service');
    return state!;
  }
  const savedTimers = (committed = false): string[] => existsSync(timers)
    ? committed ? [...routerTimerUnits] : JSON.parse(readFileSync(timers, 'utf8')) : [];
  async function startTimers(units: string[]): Promise<RestartFailure[]> {
    if (!units.length) return [];
    try {
      system('start', units);
      for (const unit of units) await waitForService(() => active(unit));
      return [];
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return [{ session: 'router-timers', reason: `could not confirm timers active (${units.join(', ')}): ${reason}` }];
    }
  }
  const terminalAddresses = async () => {
    const result = await invokeCli(binary, ['ls', '--json'], env) as { terminals?: { address?: unknown }[] };
    if (!Array.isArray(result.terminals)) throw Error('Cannot list running Pi terminals');
    return result.terminals.flatMap(row => typeof row.address === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(row.address) ? [row.address] : []);
  };
  const timerFile = join(dir, 'timer-failures.json');
  const reportTimers = (failures: RestartFailure[]) => writeFileSync(timerFile, JSON.stringify(failures), { mode: 0o600 });
  async function services(committed = false) {
    const units = savedTimers(committed);
    if (!committed && !existsSync(service)) {
      if (units.length) reportTimers(stoppedRouterTimers(units));
      return;
    }
    if (hub) {
      const job = hubJob();
      if (spawnSync(launchctlBinary(), ['print', job]).status !== 0)
        execFileSync(launchctlBinary(), ['bootstrap', domain, hubServiceFile(root, join(homedir(), 'Library/LaunchAgents'), 'v0')]);
      else if (!await knownService()) execFileSync(launchctlBinary(), ['kickstart', job]);
    } else if (!active(supervisor)) system('start', [supervisor]);
    await waitForService(() => servicesActive() === true);
    if (units.length) reportTimers(await startTimers(units));
  }
  async function stop(switchingPi = false) {
    if (alias.toLowerCase() === 'gpn-hp') {
      const units = [...routerTimerUnits];
      if (!existsSync(timers)) writeFileSync(timers, JSON.stringify(units.filter(active)));
      system('stop', units);
      system('stop', units.map(unit => unit.replace('.timer', '.service')).filter(active));
    }
    const children = async () => (await presence.list()).filter(p => p.kind === 'child' && alive(p) !== false);
    const pending = await drainChildren(children);
    const known = await presence.list();
    const discovered = known.filter(p => p.kind === 'top-level' && alive(p) !== false);
    const core = await observeCoreIdentity(binary, env);
    const live: PresenceRecord[] = [], gone: PresenceRecord[] = [];
    const saved: Agent[] = [], captures: { agent: Agent; session: string; pid: number; birth: string }[] = [], warnings: string[] = [];
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const p of discovered) {
      let state = await probeLocalProcess(p.pid);
      for (let attempt = 1; state.kind === 'unknown' && attempt < 3; attempt++) {
        await delay(250);
        state = await probeLocalProcess(p.pid);
      }
      if (state.kind === 'absent' || state.kind === 'live' && state.startIdentity !== p.startIdentity) { gone.push(p); continue; }
      if (state.kind !== 'live' || !state.pi) throw Error(`Cannot identify Pi ${p.sessionId ?? p.pid} (PID ${p.pid})`);
      live.push(p);
      const file = p.sessionFile;
      let address = p.hcAddress, raw: ({ pid: number } & Record<string, unknown>) | undefined, record: TerminalDefinition | undefined;
      const readTerminal = async (target: string) => {
        const value = await getTerminalRecord(binary, env, core.coreId, target) as { pid: number } & Record<string, unknown>;
        return { raw: value, record: definition(value) };
      };
      let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
      const lookup = async () => {
        for (let attempt = 0; attempt < 10 && !expired; attempt++) {
          address = p.hcAddress; raw = undefined; record = undefined;
          if (address) try { ({ raw, record } = await readTerminal(address)); } catch { /* Look for the current pane. */ }
          if (expired) return;
          if (!record && file) try {
            address = await findRunningTerminal(p.pid, terminalAddresses, async target => {
              if (expired) throw Error('Terminal lookup expired');
              const value = await readTerminal(target); return { state: 'live', pid: value.raw.pid };
            }) as PresenceRecord['hcAddress'];
            if (address && !expired) {
              ({ raw, record } = await readTerminal(address));
              if (raw.pid !== p.pid) { raw = undefined; record = undefined; }
            }
          } catch { /* A missing pane is not a deploy gate. */ }
          if (expired || address && raw && record || !file) return;
          if (attempt < 9) await delay(1000);
        }
      };
      try { await Promise.race([lookup(), new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000); })]); }
      finally { expired = true; clearTimeout(timer); }
      if (file) try { lstatSync(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const warning = `${p.sessionName || p.sessionId || `PID ${p.pid}`}: no saved conversation; not restarted`;
          warnings.push(warning); console.warn(warning); continue;
        }
      }
      // A damaged or replaced conversation stops the deploy before any agent is stopped.
      const header = file ? await readSessionHeader(file) : undefined;
      if (header && p.sessionId && p.sessionId !== header.id) throw Error(`Session identity changed for Pi ${p.pid}`);
      if (!address || !file || !header || !record || !raw) {
        const command = `${quote(process.env.SPIDER_ROAM_PI || join(dirname(process.execPath), 'pi'))} ${file ? `--session ${quote(file)}` : '--resume'}`;
        const warning = `${p.sessionName || p.sessionId || `PID ${p.pid}`}: pane unavailable; if not already running, resume manually with ${command}${file ? '' : ' and select the session'}`;
        warnings.push(warning); console.warn(warning); continue;
      }
      let shell: CapturedShell | undefined;
      if (raw.pid !== p.pid) {
        // Prove the recorded terminal really contained this Pi before keeping it as a cleanup candidate.
        try {
          const program = shellProgram(raw.argv);
          if (program && Number.isSafeInteger(raw.pid) && raw.pid > 1) {
            const birth = await localShellInspection.shell(raw.pid, program);
            const tree = birth && await localShellInspection.tree(raw.pid);
            if (birth && tree && tree.descendants.some(child => child.pid === p.pid && child.startIdentity === p.startIdentity) &&
                await localShellInspection.shell(raw.pid, program) === birth)
              shell = { pid: raw.pid, birth, program, coreId: core.coreId };
          }
        } catch { /* Missing process evidence only prevents cleanup. */ }
        if (!shell) { const warning = `${header.id}: old shell could not be verified; it will be left open`; warnings.push(warning); console.warn(warning); }
        // A shell's argv would reopen only the shell, not its interactive Pi.
        const { restart_env: own } = record;
        const install = ['PI_CODING_AGENT_DIR', 'SPIDER_GLOBAL_ROOT'].flatMap(key =>
          own[key] !== undefined || env[key] === undefined ? [] : [`${key}=${env[key]}`]);
        const restrictions = await processRestrictionArguments(join(root, 'herdr'), { pid: p.pid, startIdentity: p.startIdentity,
          sessionId: header.id, sessionFile: file, address });
        record.argv = ['/usr/bin/env', `PATH=${env.PATH}`, ...install, process.env.SPIDER_ROAM_PI || join(dirname(process.execPath), 'pi'), ...p.extensionArguments, ...restrictions, '--session', file];
        record.cwd = header.cwd;
      } else {
        if (record.argv.some(arg => /^(?:--system-prompt|--append-system-prompt)(?:=|$)/.test(arg)))
          throw Error('A custom system prompt cannot be preserved safely. Resume manually.');
        record.argv = record.argv.filter((arg, i, argv) => !arg.startsWith('--session=') && arg !== '--session' && argv[i - 1] !== '--session');
        record.argv.push('--session', file);
      }
      const credentialArgument = record.argv.some(arg => {
        const name = arg.startsWith('--') ? arg.slice(2).split('=', 1)[0] : /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(arg)?.[1];
        return name !== undefined && isCredentialName(name);
      });
      const serialized = JSON.stringify(record);
      if (credentialArgument || Object.keys(record.restart_env).some(isCredentialName) || scrubSecrets(serialized).text !== serialized)
        throw Error('Cannot save a terminal launch containing credentials. Resume it manually without recording secrets.');
      saved.push({ address, file, record, session: header.id, name: (raw as { name?: unknown }).name === 'steamer' ? 'steamer' : undefined, ...(shell && { shell }) });
      captures.push({ agent: saved[saved.length - 1], session: header.id, pid: p.pid, birth: p.startIdentity });
    }
    const saveWarnings = () => {
      try { writeFileSync(join(dir, 'stop-warnings.json'), JSON.stringify(warnings), { mode: 0o600 }); }
      catch { console.warn('Could not save stop warnings'); }
    };
    saveWarnings();
    writeFileSync(join(dir, 'exited-agents.json'), JSON.stringify(gone.map(p => p.sessionId ?? `PID ${p.pid}`)), { mode: 0o600 });
    if (!existsSync(roster)) writeFileSync(roster, JSON.stringify(await captureRegistrations(captures)), { mode: 0o600 });
    const targets = [...pending, ...live];
    let readings: (boolean | undefined)[] = [], retryUntil: number | undefined, unknown: PresenceRecord | undefined;
    // Keep checking every target in each pass, within one shared retry window.
    for (;;) {
      readings = [];
      for (const p of targets) {
        if (retryUntil !== undefined && performance.now() >= retryUntil) break;
        const reading = alive(p);
        readings.push(reading);
        if (reading === undefined) { unknown = p; retryUntil ??= performance.now() + 30_000; }
      }
      if (readings.length === targets.length && !readings.includes(undefined)) break;
      if (performance.now() >= retryUntil!) throw Error(`Cannot verify Pi ${unknown!.sessionId ?? unknown!.pid} (PID ${unknown!.pid})`);
      await delay(Math.min(250, retryUntil! - performance.now()));
    }
    for (const a of saved) if (a.record.keep) await terminalKeep(core.socket, core.coreId, a.address, false);
    const stopped = [];
    // Record the old identities before any signal, including a partial stop.
    const signalling = captures.filter(({ pid, birth }) => targets.some((p, index) => readings[index] && p.pid === pid && p.startIdentity === birth));
    const recordSignalled = (list: typeof signalling) => writeFileSync(join(dir, 'signalled-agents.json'), JSON.stringify(
      list.map(({ session, pid, birth }) => ({ session, pid, birth }))), { mode: 0o600 });
    if (signalling.length) recordSignalled(signalling);
    try {
      for (const [index, p] of targets.entries()) {
        if (!readings[index]) continue;
        try { process.kill(p.pid, 'SIGTERM'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
          // The rest keep running, so a recovery must not wait for them to end.
          const reached = new Set(targets.slice(0, index).map(target => target.pid));
          recordSignalled(signalling.filter(({ pid }) => reached.has(pid)));
          throw error;
        }
        if (p.kind === 'child') stopped.push({ pid: p.pid, session: p.sessionId, transcript: p.sessionFile });
      }
    } finally {
      writeFileSync(join(dir, 'signalled-children.json'), JSON.stringify(stopped), { mode: 0o600 });
    }
    await waitFor(async () => !targets.some(p => alive(p) !== false) &&
      !(await presence.list()).some(p => !gone.some(g => g.pid === p.pid && g.startIdentity === p.startIdentity) && alive(p) !== false), 'Pi did not exit', EXIT_LIMIT_MS);
    writeFileSync(join(dir, 'stopped-children.json'), JSON.stringify(stopped));
    const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 512);
    try {
      for (const pi of await localPiInventory()) {
        if (known.some(p => p.pid === pi.pid && p.startIdentity === pi.birth)) continue;
        const warning = `${clean(alias)}: PID ${pi.pid} ${pi.cwd ? clean(pi.cwd) : 'unknown folder'}: ${switchingPi
          ? 'not registered; keeps running the old version and may fail on a late import; restart it by hand.'
          : 'not registered, not updated; restart it yourself'}`;
        warnings.push(warning); console.warn(warning);
      }
    } catch { const warning = `${clean(alias)}: Pi process inventory unavailable`; warnings.push(warning); console.warn(warning); }
    saveWarnings();
  }
  async function restart(last: boolean, committed = false, hubSyncSuppressed = false, trial = false) {
    const failures: RestartFailure[] = [], warnings: string[] = [];
    if (trial && !hub && !last) warnings.push('supervisor from installed release; launches not serialized');
    const note = (message: string) => warnings.push(message);
    const failure = (session: string, error: unknown) => failures.push({ session, reason: error instanceof Error ? error.message : String(error) });
    const stem = last ? 'controller' : 'restart';
    let client: ReturnType<typeof createHcClient> | undefined;
    let selected: Agent[] = [], items: RestartItem[] = [];
    try {
      const exited = join(dir, 'exited-agents.json');
      if (!last && existsSync(exited)) for (const session of JSON.parse(readFileSync(exited, 'utf8')) as string[])
        note(`${session}: exited before the deploy stopped it; not restarted`);
      const saved: Agent[] = existsSync(roster) ? JSON.parse(readFileSync(roster, 'utf8')) : [];
      selected = saved.filter(a => (hub && a.address === controller) === last);
      const units = !last ? savedTimers(committed) : [];
      const requireServices = committed || (existsSync(service) && !(hub && hubSyncSuppressed));
      if (requireServices && !await knownService()) {
        failures.push(...stoppedRouterTimers(units));
        throw Error('Roaming service is not active');
      }
      if (!last && existsSync(timerFile)) failures.push(...JSON.parse(readFileSync(timerFile, 'utf8')) as RestartFailure[]);
      const timerReady = units.includes('steamer-autostart.timer') && active('steamer-autostart.timer');
      const prepared = await prepareRestartItems(selected, { database: join(root, 'spider.db'), machine, managed: !hub, timerReady });
      failures.push(...prepared.failures);
      warnings.push(...prepared.warnings);
      items = prepared.items;
      if (items.length) {
        const core = await observeCoreIdentity(binary, env), boot = await localBootId();
        client = createHcClient({ binary, env });
        const currentClient = client;
        const record = async (address: string) => await getTerminalRecord(binary, env, core.coreId, address) as
          { pid: number; state: string; argv: unknown; labels: unknown };
        const metadata: Omit<RestartMetadataPorts, 'current'> = {
          async find(owner) {
            if (owner.address) {
              try { const found = await record(owner.address); if (found.state === 'live' && found.pid === owner.pid) return owner.address; }
              catch { /* Fall back to the current terminal list. */ }
            }
            return findRunningTerminal(owner.pid, terminalAddresses, record);
          }, record,
          async keep(address, value) { await terminalKeep(core.socket, core.coreId, address, value); },
          async labels(address, values) { await currentClient.setLabels(address as TerminalAddress, values); }, log: note,
        };
        const registered = createRestartIntercomCheck();
        const ports: RestartPorts = {
          async registered(item, owner) {
            const result = await registered(item, owner);
            return identity(owner.pid) === owner.birth ? result : undefined;
          },
          observe: item => inspectRestartOwner(join(root, 'herdr'), item.session, item.agent.file, probeLocalProcess, boot),
          async locked(item, owner) {
            const lock = await inspectIdLock(join(root, 'herdr'), item.session);
            return !!lock && !bootIdChanged(lock.bootId, boot) && lock.pendingOperationId === null &&
              lock.identity.pid === owner.pid && lock.identity.startIdentity === owner.birth &&
              identity(owner.pid) === owner.birth;
          },
          async replay(item) {
            const result = await replayTerminal(core.socket, core.coreId, item.agent.record) as { address?: unknown };
            if (typeof result?.address !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(result.address)) throw Error('Cannot identify the launched terminal');
            return result.address;
          },
          async terminal(address) {
            const result = await record(address);
            if (result.state === 'live') return { state: 'live', ...(Number.isSafeInteger(result.pid) && result.pid > 0 ? { pid: result.pid } : {}) };
            if (result.state !== 'finished') throw Error('Cannot verify the launched terminal');
            let text = '';
            try { text = await currentClient.read(address as TerminalAddress, { lines: 100 }); } catch { /* No screen means no safe retry. */ }
            return { state: 'finished', text };
          },
          restore: (item, owner) => restoreRestartMetadata(item, owner, { ...metadata, async current(candidate) {
            const current = await inspectRestartOwner(join(root, 'herdr'), item.session, item.agent.file, probeLocalProcess, boot);
            return current.kind === 'uncertain' ? undefined : current.kind === 'live' && current.pid === candidate.pid && current.birth === candidate.birth;
          } }),
          async cleanup(item, owner) {
            await closeCapturedShell(item.agent, {
              coreId: core.coreId,
              record: address => getTerminalRecord(binary, env, core.coreId, address),
              birth: (pid, program) => localShellInspection.shell(pid, program),
              async children(pid) {
                const tree = await localShellInspection.tree(pid);
                if (!tree) throw Error('cannot inspect shell children');
                return tree.descendants.length > 0;
              },
              async confirmed() {
                const current = await inspectRestartOwner(join(root, 'herdr'), item.session, item.agent.file, probeLocalProcess, boot);
                return current.kind === 'live' && current.pid === owner.pid && current.birth === owner.birth && await ports.locked(item, owner);
              },
              kill: address => currentClient.kill(address as TerminalAddress),
            });
          },
          servicesActive: knownService, now: () => performance.now(), pause: delay, log: note,
        };
        const file = join(dir, 'signalled-agents.json');
        const signalled = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as { session: string; pid: number; birth: string }[] : [];
        failures.push(...await restartSaved(items, ports, { requireServices, runDirectory: dir, signalled }));
      }
    } catch (error) {
      const affected = items.length ? items.map(item => item.session) : selected.map(agent => agent.session ?? agent.address);
      const existing = new Set(failures.map(row => row.session));
      for (const session of affected.filter(session => !existing.has(session))) failure(session, error);
      if (!affected.length && !failures.length) failure(last ? 'controller' : 'site', error);
    } finally {
      try { await client?.dispose(); } catch (error) { note(`Herdr client cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    writeFileSync(join(dir, `${stem}-failures.json`), JSON.stringify(failures), { mode: 0o600 });
    writeFileSync(join(dir, `${stem}-warnings.json`), JSON.stringify(warnings), { mode: 0o600 });
    if (failures.length) throw new AggregateError(failures.map(row => Error(`${row.session}: ${row.reason}`)), failures.map(row => `${row.session}: ${row.reason}`).join('; '));
  }
  return { stop, quiet, services, restart };
}
