// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { constants } from 'node:fs';
import { mkdir, realpath, lstat, open, rename, unlink, readdir, rm, type FileHandle } from 'node:fs/promises';
import { dirname, basename, join, isAbsolute, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Owner, TerminalIdentity } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { setTimeout as delay } from 'node:timers/promises';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { probeProcess } from '../../../subagents/src/process-probe.js';
import type { ProcessIdentity, ProcessProbe } from './lease.js';
import { recordedLaunch, resumeRefusal, restrictionArguments, type RecordedLaunch } from './launch-environment.js';
import { PRIVATE_LAUNCH_DIRECTORY } from './launch-path.js';
export interface LaunchEnvironment { agentDirectory: string; extensionArguments: readonly string[] }
export interface TerminalAssociation { version: 1; owner: Owner; recordedAt: number; coreStartedAt: number; environment: LaunchEnvironment; activityId?: string; launchRecorded?: true; launchRecordId?: string }
export interface TerminalRegistry {
  record(record: Omit<TerminalAssociation, 'version' | 'launchRecorded' | 'launchRecordId'> & { launch?: RecordedLaunch }, started?: ProcessIdentity): Promise<void>;
  get(identity: TerminalIdentity): Promise<TerminalAssociation | null>;
  ended(identity: TerminalIdentity, activityId: string): Promise<boolean>;
  live(identity: TerminalIdentity, activityId: string): Promise<boolean>;
  list(onInvalid?: (file: string, error: unknown) => void): Promise<TerminalAssociation[]>;
  remove(identity: TerminalIdentity, provedRemoved: boolean): Promise<void>;
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
export async function canonicalSessionFile(file: string): Promise<string> {
  if (!isAbsolute(file)) throw new HerdrError('session-file-invalid', 'Session path must be absolute');
  try { return await realpath(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // An allocated persistent path may not have been flushed yet. Resolve the closest existing parent, without creating it.
    const parent = dirname(file); if (parent === file) throw error;
    return join(await canonicalSessionFile(parent), basename(file));
  }
}
export async function privateDirectory(path: string, create = true): Promise<void> {
  const parent = dirname(path); if (parent !== path) await privateDirectory(parent, create);
  const info = await lstat(path).catch(async error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!create) return;
    try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return lstat(path);
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new HerdrError('unsafe-state-path', 'State directories cannot be symlinks');
}
export async function readPrivateJson(path: string, inspect?: (handle: FileHandle) => Promise<void>, maximumBytes: number = 1024 * 1024): Promise<unknown | null> {
  let parent = dirname(path);
  for (;;) {
    try { const info = await lstat(parent); if (!info.isDirectory() || info.isSymbolicLink()) throw new HerdrError('unsafe-state-path', 'State readers cannot traverse symlinked directories'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const next = dirname(parent); if (next === parent) break; parent = next;
  }
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    await inspect?.(handle);
    const info = await handle.stat(); if (!info.isFile() || info.size > maximumBytes || process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new HerdrError('invalid-state-file', 'State must be a private regular file within the size limit');
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } finally { await handle.close(); }
}
export async function writePrivateJson(path: string, value: unknown, publish?: (source: string, destination: string) => Promise<void>, maximumBytes: number = 1024 * 1024): Promise<void> {
  await publishPrivateJson(path, value, `${path}.${randomBytes(8).toString('hex')}.new`, true, publish, maximumBytes);
}
async function publishPrivateJson(path: string, value: unknown, temporary: string, syncDirectory: boolean,
  publish: (source: string, destination: string) => Promise<void> = rename, maximumBytes = 1024 * 1024): Promise<void> {
  await privateDirectory(dirname(path));
  try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw new HerdrError('unsafe-state-path', 'Refusing a non-regular state destination'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const bytes = JSON.stringify(value); if (Buffer.byteLength(bytes) > maximumBytes) throw new HerdrError('state-too-large', 'State exceeds its size limit');
  if (!syncDirectory) {
    try {
      const info = await lstat(temporary);
      if (!info.isFile() || info.isSymbolicLink()) throw new HerdrError('unsafe-state-path', 'Refusing a non-regular staging file');
      await unlink(temporary);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await publish(temporary, path);
    if (syncDirectory) await syncStateDirectory(dirname(path));
  } finally { await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
}
export async function syncStateDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function jsonFiles(directory: string): Promise<string[]> {
  try {
    if (await realpath(directory) !== resolve(directory)) throw new HerdrError('unsafe-state-path', 'State readers cannot traverse symlinked directories');
    return (await readdir(directory)).filter(f => f.endsWith('.json')).sort().map(f => join(directory, f));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
export function recordedExtensionArguments(value: readonly string[]): readonly string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v || v.includes('\0'))) throw new HerdrError('launch-environment-invalid', 'Recorded extension arguments are invalid');
  for (let i = 0; i < value.length; i++) {
    const argument = value[i];
    if (argument === '--no-extensions') continue;
    if (argument === '--extension' || argument === '-e') { if (!value[++i] || value[i].startsWith('-')) throw new HerdrError('launch-environment-invalid', 'An explicit extension argument has no path'); continue; }
    if (/^(?:--extension|-e)=.+/.test(argument)) continue;
    throw new HerdrError('launch-environment-invalid', 'Only explicit extension arguments may be recorded');
  }
  return [...value];
}
export const terminalSafeText = (value: string): string => value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
export function refuseExplicitExtensions(session: string, arguments_: readonly string[], concise = false): void {
  if (arguments_.length) {
    const name = JSON.stringify(terminalSafeText(session));
    throw new HerdrError('session-explicit-extensions', concise ? `Session ${name} used explicit extensions. Resume it by hand.` : `Session ${name} used explicit extensions. Relaunch it by hand; legacy resume and cutover do not replay extension arguments.`);
  }
}
export function launchEnvironment(value: LaunchEnvironment): LaunchEnvironment {
  if (!isAbsolute(value.agentDirectory)) throw new HerdrError('launch-environment-invalid', 'Agent directory must be absolute');
  return { agentDirectory: value.agentDirectory, extensionArguments: recordedExtensionArguments(value.extensionArguments) };
}

export const terminalIdentityKey = (identity: TerminalIdentity): string => hash(JSON.stringify([identity.coreId, identity.terminalId, identity.socket, identity.sessionNamespace]));
const identityKey = terminalIdentityKey;
const LAUNCH_RECORD_BYTES = 8 * 1024 * 1024;
const launchRecordPath = (mapping: TerminalAssociation): string => join(mapping.environment.agentDirectory, ...PRIVATE_LAUNCH_DIRECTORY, `${identityKey(mapping.owner.terminal)}${mapping.launchRecordId ? '-' + mapping.launchRecordId : ''}.json`);
const invalidLaunchRecord = (mapping?: TerminalAssociation) => mapping ? resumeRefusal('launch-record-invalid', 'Private launch record is missing, unsafe, or invalid', mapping.owner) : new HerdrError('launch-record-invalid', 'Private launch record is missing, unsafe, or invalid');
async function checkLaunchDirectory(path: string): Promise<void> {
  const directory = dirname(path), info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== resolve(directory) ||
      process.platform !== 'win32' && ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.())) throw invalidLaunchRecord();
}
async function writeRecordedLaunch(mapping: TerminalAssociation, launch: RecordedLaunch): Promise<void> {
  try {
    const path = launchRecordPath(mapping);
    await privateDirectory(dirname(path)); await checkLaunchDirectory(path);
    await writePrivateJson(path, { version: 1, sessionId: mapping.owner.sessionId, sessionFile: mapping.owner.sessionFile, generation: mapping.owner.generation, recordedAt: mapping.recordedAt, launch: recordedLaunch(launch) }, undefined, LAUNCH_RECORD_BYTES);
  } catch { throw invalidLaunchRecord(mapping); } // JSON and OS errors must never expose an environment value.
}
export async function readRecordedLaunch(mapping: TerminalAssociation): Promise<RecordedLaunch | undefined> {
  if (!mapping.launchRecorded) return undefined;
  try {
    const path = launchRecordPath(mapping); await checkLaunchDirectory(path);
    const raw = await readPrivateJson(path, async handle => {
      const info = await handle.stat();
      if (info.nlink !== 1 || process.platform !== 'win32' && ((info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.())) throw invalidLaunchRecord();
    }, LAUNCH_RECORD_BYTES) as { version?: unknown; sessionId?: unknown; sessionFile?: unknown; generation?: unknown; recordedAt?: unknown; launch?: unknown } | null;
    if (!raw || raw.version !== 1 || raw.sessionId !== mapping.owner.sessionId || raw.sessionFile !== mapping.owner.sessionFile || raw.generation !== mapping.owner.generation || raw.recordedAt !== mapping.recordedAt) throw invalidLaunchRecord();
    return recordedLaunch(raw.launch);
  } catch { throw invalidLaunchRecord(mapping); }
}
/** Do not return or report the other private launch arguments or environment. */
export async function processRestrictionArguments(root: string, process: ProcessIdentity & { sessionId: string; sessionFile: string; address: string }): Promise<string[]> {
  try {
    const registry = createTerminalRegistry(root);
    const matches = (await registry.list()).filter(row => row.owner.sessionId === process.sessionId &&
      row.owner.sessionFile === process.sessionFile && row.owner.terminal.address === process.address);
    if (matches.length !== 1) throw new Error('No unique launch');
    const mapping = matches[0];
    if (!mapping.activityId || !mapping.launchRecorded) throw new Error('No launch identity');
    const markerPath = join(root, 'resume-starts', terminalIdentityKey(mapping.owner.terminal), `live-${mapping.activityId}-${process.pid}`);
    const launch = await readRecordedLaunch(mapping);
    if (!launch) throw new Error('No launch');
    const args = restrictionArguments(launch.argv);
    const current = await registry.get(mapping.owner.terminal);
    const latest = await readPrivateJson(markerPath) as { version?: unknown; pid?: unknown; startIdentity?: unknown } | null;
    if (!current || current.activityId !== mapping.activityId || current.launchRecordId !== mapping.launchRecordId ||
        current.owner.sessionId !== process.sessionId || current.owner.sessionFile !== process.sessionFile ||
        latest?.version !== 1 || latest.pid !== process.pid || latest.startIdentity !== process.startIdentity) throw new Error('Launch changed');
    return args;
  } catch (error) {
    if (error instanceof HerdrError && (error.code === 'launch-prompt-unsupported' || error.code === 'launch-option-unsupported')) throw error;
    throw new HerdrError('launch-record-unavailable', 'The launch options cannot be verified.');
  }
}

async function removeRecordedLaunch(mapping: TerminalAssociation): Promise<void> {
  if (!mapping.launchRecorded) return;
  try {
    const path = launchRecordPath(mapping); await checkLaunchDirectory(path);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw invalidLaunchRecord();
    await unlink(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw invalidLaunchRecord(); }
}
function association(value: unknown): TerminalAssociation {
  const r = value as TerminalAssociation;
  if (!r || r.version !== 1 || !r.owner || typeof r.owner.sessionId !== 'string' || typeof r.owner.generation !== 'string' || !r.owner.terminal || typeof r.owner.terminal.coreId !== 'string' || typeof r.owner.terminal.terminalId !== 'string' || typeof r.owner.terminal.socket !== 'string' || typeof r.owner.terminal.address !== 'string' || typeof r.owner.terminal.sessionNamespace !== 'string' || !isAbsolute(r.owner.cwd) || !(r.owner.sessionFile === null || typeof r.owner.sessionFile === 'string' && isAbsolute(r.owner.sessionFile)) || !(r.owner.name === null || typeof r.owner.name === 'string') || !Number.isFinite(r.recordedAt) || !Number.isFinite(r.coreStartedAt)) throw new HerdrError('invalid-terminal-mapping', 'Terminal association shape is invalid');
  if (r.activityId !== undefined && (typeof r.activityId !== 'string' || !/^[a-f0-9]{32}$/.test(r.activityId))) throw new HerdrError('invalid-terminal-mapping', 'Terminal association activity is invalid');
  if (r.launchRecordId !== undefined && (r.launchRecorded !== true || typeof r.launchRecordId !== 'string' || !/^[a-f0-9]{32}$/.test(r.launchRecordId))) throw new HerdrError('invalid-terminal-mapping', 'Terminal launch record identity is invalid');
  if (r.launchRecorded !== undefined && r.launchRecorded !== true) throw new HerdrError('invalid-terminal-mapping', 'Terminal launch record marker is invalid');
  launchEnvironment(r.environment); return r;
}
export function createTerminalRegistry(root: string): TerminalRegistry {
  const directory = join(root, 'terminals'); const path = (id: TerminalIdentity) => join(directory, `${identityKey(id)}.json`);
  return {
    async record(r, started) {
      const owner: Owner = { sessionId: r.owner.sessionId, generation: r.owner.generation, terminal: { coreId: r.owner.terminal.coreId, terminalId: r.owner.terminal.terminalId, address: r.owner.terminal.address, socket: r.owner.terminal.socket, sessionNamespace: r.owner.terminal.sessionNamespace }, cwd: r.owner.cwd, name: r.owner.name, sessionFile: r.owner.sessionFile === null ? null : await canonicalSessionFile(r.owner.sessionFile) };
      const key = identityKey(owner.terminal);
      const mapping = association({ version: 1, owner, recordedAt: r.recordedAt, coreStartedAt: r.coreStartedAt, environment: launchEnvironment(r.environment), ...(r.activityId ? { activityId: r.activityId } : {}), ...(r.launch ? { launchRecorded: true, launchRecordId: randomBytes(16).toString('hex') } : {}) });
      if (started && (!mapping.activityId || !Number.isSafeInteger(started.pid) || started.pid <= 0)) throw new HerdrError('invalid-terminal-mapping', 'A started session requires an activity identifier and process ID');
      await withProcessLock(root, `resume-start:${key}`, async () => {
        await withProcessLock(root, `terminal:${key}`, async () => {
          const previousRaw = await readPrivateJson(path(owner.terminal));
          const previous = previousRaw === null ? null : association(previousRaw);
          const markers = join(root, 'resume-starts', key);
          const live = started ? `live-${mapping.activityId}-${started.pid}` : '';
          if (started) await writePrivateJson(join(markers, live), { version: 1, ...started });
          try {
            if (r.launch) {
              const privatePath = launchRecordPath(mapping);
              try { await privateDirectory(dirname(privatePath)); await checkLaunchDirectory(privatePath); }
              catch { throw invalidLaunchRecord(mapping); }
              // Same-terminal writers hold this lock. Do not sweep another terminal's in-flight files.
              for (const name of await readdir(dirname(privatePath))) if (name.startsWith(key) && name.endsWith('.new')) await unlink(join(dirname(privatePath), name));
              await writeRecordedLaunch(mapping, r.launch);
            }
            await writePrivateJson(path(owner.terminal), mapping);
          } catch (error) {
            if (r.launch) {
              try {
                // A failed directory sync can follow a successful rename. Keep any published record.
                const published = await readPrivateJson(path(owner.terminal)) as TerminalAssociation | null;
                if (published?.launchRecordId !== mapping.launchRecordId) await removeRecordedLaunch(mapping);
              } catch { /* An uncertain publication retains its private record until the next write. */ }
            }
            throw error;
          }
          if (previous?.launchRecorded && (!mapping.launchRecorded || launchRecordPath(previous) !== launchRecordPath(mapping))) await removeRecordedLaunch(previous);
          if (mapping.launchRecorded) {
            const currentPath = launchRecordPath(mapping), directory = dirname(currentPath);
            for (const name of await readdir(directory)) if (name.startsWith(key) && name.endsWith('.json') && join(directory, name) !== currentPath) await unlink(join(directory, name));
            await syncStateDirectory(directory);
          }
          if (started) for (const name of await readdir(markers)) {
            if (/^(?:live-[a-f0-9]{32}-[1-9]\d*|ended-[a-f0-9]{32})$/.test(name) && name !== live) await unlink(join(markers, name)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
          }
        }, { reclaimReusedOwner: true });
      }, { reclaimReusedOwner: true });
    },
    async get(id) { const r = await readPrivateJson(path(id)); if (r === null) return null; const a = association(r); if (identityKey(a.owner.terminal) !== identityKey(id)) throw new HerdrError('terminal-identity-mismatch', 'Mapping belongs to another terminal'); return a.owner.terminal.address === id.address ? a : null; },
    async ended(id, activityId) {
      if (!/^[a-f0-9]{32}$/.test(activityId)) throw new HerdrError('invalid-terminal-mapping', 'Terminal association activity is invalid');
      return await readPrivateJson(join(root, 'resume-starts', identityKey(id), `ended-${activityId}`)) !== null;
    },
    async live(id, activityId) {
      if (!/^[a-f0-9]{32}$/.test(activityId)) throw new HerdrError('invalid-terminal-mapping', 'Terminal association activity is invalid');
      const directory = join(root, 'resume-starts', identityKey(id));
      try {
        if (await realpath(directory) !== resolve(directory)) throw new HerdrError('unsafe-state-path', 'State readers cannot traverse symlinked directories');
        for (const name of await readdir(directory)) {
          const match = new RegExp(`^live-${activityId}-([1-9]\\d*)$`).exec(name); if (!match) continue;
          const marker = await readPrivateJson(join(directory, name)) as Partial<ProcessIdentity> & { version?: number } | null;
          if (marker?.version === 1 && marker.pid === Number(match[1])) return true;
        }
        return false;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    },
    async list(onInvalid) {
      const records = [];
      for (const p of await jsonFiles(directory)) {
        try { const r = await readPrivateJson(p); if (r !== null) records.push(association(r)); }
        catch (error) { if (!onInvalid) throw error; onInvalid(p, error); }
      }
      return records;
    },
    async remove(id, provedRemoved) {
      if (!provedRemoved) throw new HerdrError('terminal-may-exist', 'Mapping cleanup requires proof of terminal removal');
      const key = identityKey(id);
      await withProcessLock(root, `resume-start:${key}`, async () => {
        await withProcessLock(root, `terminal:${key}`, async () => {
          const raw = await readPrivateJson(path(id));
          if (raw !== null) await removeRecordedLaunch(association(raw));
          await unlink(path(id)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
        }, { reclaimReusedOwner: true });
        const markers = join(root, 'resume-starts');
        try {
          if (await realpath(markers) !== resolve(markers)) throw new HerdrError('unsafe-state-path', 'State cleanup cannot traverse symlinked directories');
          await rm(join(markers, key), { recursive: true, force: true });
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }, { reclaimReusedOwner: true });
    },
  };
}

interface LockTicket extends ProcessIdentity { version: 1; number: number | null }
export interface ProcessLockOptions { signal?: AbortSignal; identity?: ProcessIdentity; probe?(pid: number, owner?: ProcessIdentity): Promise<ProcessProbe>; timeoutMs?: number; reclaimReusedOwner?: boolean }
const localLocks = new Map<string, Promise<void>>();
const stagingId = randomBytes(16).toString('hex');
/** Local contenders queue before entering the cross-process bakery lock. */
export async function withProcessLock<T>(root: string, key: string, operation: () => Promise<T>, options: ProcessLockOptions = {}): Promise<T> {
  const queueKey = join(resolve(root), 'locks', hash(key));
  const previous = localLocks.get(queueKey);
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  let release!: () => void;
  const turn = new Promise<void>(resolveTurn => { release = resolveTurn; });
  const tail = (previous ?? Promise.resolve()).then(() => turn); localLocks.set(queueKey, tail);
  const { signal } = options;
  let onAbort: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (signal?.aborted) throw new HerdrError('aborted', 'Lock acquisition aborted');
    if (previous) {
      if (Date.now() >= deadline) throw new HerdrError('lock-occupied', 'The operation lock is busy');
      await Promise.race([previous, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new HerdrError('lock-occupied', 'The operation lock is busy')), Math.max(0, deadline - Date.now()));
        if (signal) {
          onAbort = () => reject(new HerdrError('aborted', 'Lock acquisition aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })]);
      if (Date.now() >= deadline) throw new HerdrError('lock-occupied', 'The operation lock is busy');
    }
    if (signal?.aborted) throw new HerdrError('aborted', 'Lock acquisition aborted');
    clearTimeout(timer);
    return await acquireProcessLock(root, key, operation, options, deadline);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    release(); void tail.then(() => { if (localLocks.get(queueKey) === tail) localLocks.delete(queueKey); });
  }
}
/** Each contender owns a unique ticket, so reclamation cannot unlink a new owner's ticket. */
async function acquireProcessLock<T>(root: string, key: string, operation: () => Promise<T>, options: ProcessLockOptions, deadline: number): Promise<T> {
  const identity = options.identity ?? { pid: process.pid, startIdentity: processStartTime(process.pid) ?? '' };
  if (!identity.startIdentity) throw new HerdrError('process-identity-unavailable', 'Cannot acquire a lock without a process start identity');
  const verified = new Map<string, string>();
  const probe = async (pid: number, file: string, owner: ProcessIdentity): Promise<ProcessProbe> => {
    if (options.probe) return options.probe(pid, owner);
    if (options.reclaimReusedOwner && !options.identity && pid === process.pid) return { kind: 'live', startIdentity: identity.startIdentity };
    // New ticket names always get a fresh foreign identity, even after PID reuse.
    const known = options.reclaimReusedOwner ? undefined : verified.get(file);
    // On Linux kill(0) also succeeds for zombies; reread their state on every poll.
    if (known && process.platform !== 'linux') try { process.kill(pid, 0); return { kind: 'live', startIdentity: known }; } catch { /* Look again below. */ }
    const observed = probeProcess(pid);
    if (observed.kind === 'live') verified.set(file, observed.startIdentity);
    return observed;
  };
  const directory = join(root, 'locks', hash(key)); await privateDirectory(directory);
  const name = `${identity.pid}-${hash(identity.startIdentity)}-${randomBytes(16).toString('hex')}.json`; const path = join(directory, name);
  // The local queue owns staging for this key. Only the .json destination is
  // visible to contenders, and its name is never reused. Sync each payload so
  // a ticket that survives a crash is parseable, but need not sync its name.
  const temporary = join(directory, `.ticket-${stagingId}-${hash(resolve(directory)).slice(0, 16)}.new`);
  const publishTicket = (number: number | null) => publishPrivateJson(path, { version: 1, ...identity, number }, temporary, false);
  async function tickets(): Promise<{ name: string; ticket: LockTicket }[]> {
    const rows: { name: string; ticket: LockTicket }[] = [];
    for (const file of await jsonFiles(directory)) {
      const raw = await readPrivateJson(file); if (raw === null) continue; const ticket = raw as LockTicket;
      if (ticket.version !== 1 || !Number.isInteger(ticket.pid) || ticket.pid <= 0 || typeof ticket.startIdentity !== 'string' || !ticket.startIdentity || !(ticket.number === null || Number.isSafeInteger(ticket.number) && ticket.number > 0)) throw new HerdrError('invalid-lock-ticket', 'Lock ticket is malformed');
      const observed = await probe(ticket.pid, file, ticket);
      if (observed.kind === 'absent' || options.reclaimReusedOwner === true && observed.kind === 'live' && observed.startIdentity !== ticket.startIdentity) {
        // Ticket names are never reused, so reclaiming this absent actor cannot remove a new contender's file.
        await unlink(file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
        continue;
      }
      if (observed.kind !== 'live' || observed.startIdentity !== ticket.startIdentity) throw new HerdrError('lock-owner-uncertain', 'Cannot prove the previous lock owner absent');
      rows.push({ name: basename(file), ticket });
    }
    return rows;
  }
  try {
    await publishTicket(null);
    const number = Math.max(0, ...(await tickets()).map(r => r.ticket.number ?? 0)) + 1;
    if (!Number.isSafeInteger(number)) throw new HerdrError('invalid-lock-ticket', 'Lock ticket sequence is exhausted');
    await publishTicket(number);
    for (;;) {
      if (options.signal?.aborted) throw new HerdrError('aborted', 'Lock acquisition aborted');
      const rows = await tickets();
      const blocked = rows.some(r => r.name !== name && (r.ticket.number === null || r.ticket.number < number || r.ticket.number === number && r.name < name));
      if (!blocked) return await operation();
      if (Date.now() >= deadline) throw new HerdrError('lock-occupied', 'The operation lock is busy');
      await delay(10, undefined, { signal: options.signal });
    }
  } finally { await unlink(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
}
