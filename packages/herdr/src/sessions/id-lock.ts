// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstat, readFile, unlink, type FileHandle } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { HerdrError } from '../client/parse.js';
import type { ProcessIdentity, ProcessProbe } from './lease.js';
import { hash, jsonFiles, privateDirectory, readPrivateJson, withProcessLock, writePrivateJson } from './registry.js';

export interface IdLockHandoff { operationId: string; nonce: string; file?: string; coreId?: string }
export interface IdLockObservation {
  identity: ProcessIdentity; bootId: string; pendingOperationId: string | null; pendingFile: string | null; pendingCoreId: string | null; operationId: string | null;
}
export interface ReleasedIdLock { sessionId: string; operationId: string; identity: ProcessIdentity; bootId: string }
export interface IdLockHandle {
  isHeldByClaim?(): Promise<boolean>;
  release(): Promise<void>;
  transfer(next: ProcessIdentity): Promise<void>;
  prepareHandoff(operationId: string, file?: string, coreId?: string): Promise<IdLockHandoff>;
  clearHandoff(operationId: string): Promise<boolean>;
  cancelHandoff(operationId: string): Promise<boolean>;
}
interface IdLockRecord {
  version: 1;
  sessionId: string;
  identity: ProcessIdentity;
  bootId?: string;
  adoptionPending: boolean;
  token: string;
  handoff?: IdLockHandoff;
  operationId?: string;
}

const execFileAsync = promisify(execFile);
// Keep the full record, including claim and handoff secrets, out of observations.
const observedRecords = new WeakMap<IdLockObservation, string>();

export async function localBootId(readers: {
  platform?: NodeJS.Platform;
  readLinuxBootId?: () => Promise<string>;
  readSysctl?: (key: string) => Promise<string>;
} = {}): Promise<string> {
  const platform = readers.platform ?? process.platform;
  if (platform === 'darwin') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const readSysctl = readers.readSysctl ?? (async key => (await execFileAsync('/usr/sbin/sysctl', ['-n', key],
        { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 15_000, maxBuffer: 4096, killSignal: 'SIGKILL' })).stdout);
      const result = await Promise.race([readSysctl('kern.bootsessionuuid'), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('boot-id-timeout')), 15_000);
      })]);
      return result.trim();
    } catch { const error = Error('boot-id-unavailable'); error.name = 'BootIdUnavailableError'; throw error; }
    finally { clearTimeout(timer); }
  }
  try {
    if (platform === 'linux') return (await (readers.readLinuxBootId ?? (() => readFile('/proc/sys/kernel/random/boot_id', 'utf8')))()).trim();
  } catch { /* Treat unavailable boot identity as unknown. */ }
  return '';
}

const bootUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function bootIdChanged(previous: string, current: string): boolean {
  return !!previous && !!current && previous !== current && bootUuid.test(previous) === bootUuid.test(current);
}

function validIdentity(identity: ProcessIdentity): boolean {
  return !!identity && Number.isSafeInteger(identity.pid) && identity.pid > 0 && typeof identity.startIdentity === 'string' && identity.startIdentity.length > 0;
}

async function checkPrivate(path: string, directory: boolean): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) ||
      process.platform !== 'win32' && ((info.mode & 0o777) !== (directory ? 0o700 : 0o600) || info.uid !== process.getuid?.())) {
    throw new HerdrError('unsafe-state-path', 'Session ownership requires private, locally owned state');
  }
}

async function checkPrivateFile(handle: FileHandle): Promise<void> {
  const info = await handle.stat();
  if (!info.isFile() ||
      process.platform !== 'win32' && ((info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.())) {
    throw new HerdrError('unsafe-state-path', 'Session ownership requires private, locally owned state');
  }
}

async function readIdLockJson(file: string): Promise<unknown | null> {
  // Windows has no O_NOFOLLOW; Herdr and roaming do not run there.
  if (process.platform === 'win32') {
    try { await checkPrivate(file, false); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  let opened = false;
  const value = await readPrivateJson(file, handle => { opened = true; return checkPrivateFile(handle); });
  if (opened && value === null) throw new HerdrError('invalid-session-id-lock', 'Session ID ownership record is invalid');
  return value;
}

const operationIdValid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const nonceValid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const coreIdValid = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);

function parseRecord(value: unknown, sessionId: string): IdLockRecord {
  const record = value as IdLockRecord;
  if (!record || record.version !== 1 || record.sessionId !== sessionId || !validIdentity(record.identity) || record.bootId !== undefined && (typeof record.bootId !== 'string' || record.bootId !== record.bootId.trim()) || typeof record.adoptionPending !== 'boolean' || typeof record.token !== 'string' || !/^[a-f0-9]{64}$/.test(record.token)) {
    throw new HerdrError('invalid-session-id-lock', 'Session ID ownership record is invalid');
  }
  if (record.handoff !== undefined && (!record.handoff || !operationIdValid(record.handoff.operationId) || !nonceValid(record.handoff.nonce) ||
      record.handoff.file !== undefined && (typeof record.handoff.file !== 'string' || !isAbsolute(record.handoff.file) || record.handoff.file.includes('\0')) ||
      record.handoff.coreId !== undefined && !coreIdValid(record.handoff.coreId)) ||
      record.operationId !== undefined && !operationIdValid(record.operationId)) throw new HerdrError('invalid-session-id-lock', 'Session ID handoff record is invalid');
  return record;
}

export async function inspectIdLock(root: string, sessionId: string): Promise<IdLockObservation | null> {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('\0')) throw new HerdrError('invalid-session-id-lock', 'Session ID is required');
  const stateRoot = resolve(root), directory = join(stateRoot, 'id-locks'), file = join(directory, `${hash(sessionId)}.json`);
  try { await checkPrivate(stateRoot, true); await checkPrivate(directory, true); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const value = await readIdLockJson(file);
  if (value === null) return null;
  const record = parseRecord(value, sessionId);
  const observation = { identity: { ...record.identity }, bootId: record.bootId ?? '', pendingOperationId: record.handoff?.operationId ?? null,
    pendingFile: record.handoff?.file ?? null, pendingCoreId: record.handoff?.coreId ?? null, operationId: record.operationId ?? null };
  observedRecords.set(observation, JSON.stringify([file, record]));
  return observation;
}

/** The last released adoption is retained per session so a clean exit is distinguishable from no launch. */
export async function inspectReleasedIdLock(root: string, sessionId: string, operationId: string): Promise<ReleasedIdLock | null> {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('\0') || !operationIdValid(operationId)) {
    throw new HerdrError('invalid-session-id-lock', 'Session and operation identities are required');
  }
  const stateRoot = resolve(root), directory = join(stateRoot, 'id-lock-releases'), file = join(directory, `${hash(sessionId)}.json`);
  try { await checkPrivate(stateRoot, true); await checkPrivate(directory, true); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const value = await readIdLockJson(file) as (ReleasedIdLock & { version: number }) | null;
  if (value === null) return null;
  if (value.version !== 1 || value.sessionId !== sessionId || !operationIdValid(value.operationId) || !validIdentity(value.identity) ||
      typeof value.bootId !== 'string' || !value.bootId || value.bootId !== value.bootId.trim()) {
    throw new HerdrError('invalid-session-id-lock', 'Released session ownership record is invalid');
  }
  return value.operationId === operationId ? { sessionId, operationId, identity: { ...value.identity }, bootId: value.bootId } : null;
}

async function* idLockRecords(root: string): AsyncGenerator<IdLockRecord> {
  const stateRoot = resolve(root), directory = join(stateRoot, 'id-locks');
  try { await checkPrivate(stateRoot, true); await checkPrivate(directory, true); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const file of await jsonFiles(directory)) {
    const value = await readIdLockJson(file) as { sessionId?: unknown } | null;
    if (value === null) continue;
    if (!value || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.includes('\0') || file !== join(directory, `${hash(value.sessionId)}.json`)) {
      throw new HerdrError('invalid-session-id-lock', 'Session ID ownership record is invalid');
    }
    yield parseRecord(value, value.sessionId);
  }
}

/** List recorded owners. Callers must verify the boot and process identities before treating an owner as live. */
export async function listIdLockOwners(root: string): Promise<Array<{ sessionId: string; identity: ProcessIdentity; bootId: string }>> {
  const owners = [];
  for await (const { sessionId, identity: { pid, startIdentity }, bootId } of idLockRecords(root)) {
    owners.push({ sessionId, identity: { pid, startIdentity }, bootId: bootId ?? '' });
  }
  return owners;
}

/** Inspect pending handoffs without returning their nonce, token, or file contents. */
export async function listPendingIdLocks(root: string): Promise<Array<{ sessionId: string; operationId: string; coreId: string | null }>> {
  const pending = [];
  for await (const record of idLockRecords(root)) {
    if (record.handoff) pending.push({ sessionId: record.sessionId, operationId: record.handoff.operationId, coreId: record.handoff.coreId ?? null });
  }
  return pending;
}

/** Cancel only after the launcher exited and the caller verifies and releases the launch under the ownership mutex. */
export async function cancelExitedIdLockHandoff(root: string, sessionId: string, operationId: string, input: {
  bootId(): Promise<string>;
  probe(pid: number): Promise<ProcessProbe>;
  reconcileAndRelease(lock: IdLockObservation): Promise<boolean>;
}): Promise<boolean> {
  if (!sessionId || sessionId.includes('\0') || !operationIdValid(operationId)) throw new HerdrError('invalid-session-id-lock', 'Session and operation identities are required');
  const stateRoot = resolve(root), directory = join(stateRoot, 'id-locks'), file = join(directory, `${hash(sessionId)}.json`);
  const first = await inspectIdLock(stateRoot, sessionId);
  if (!first || first.pendingOperationId !== operationId) return false;
  return withIdLock(stateRoot, sessionId, async () => {
    const current = await inspectIdLock(stateRoot, sessionId);
    if (!current || current.pendingOperationId !== operationId || JSON.stringify(current) !== JSON.stringify(first)) return false;
    const boot = await input.bootId();
    if (!boot || !current.bootId) return false;
    const exited = async () => {
      if (bootIdChanged(current.bootId, boot)) return true;
      const owner = await input.probe(current.identity.pid);
      return owner.kind === 'absent' || owner.kind === 'live' && owner.startIdentity !== current.identity.startIdentity;
    };
    if (!await exited() || !await input.reconcileAndRelease(current)) return false;
    // Adoption and other ID-lock writers use this same mutex. Keep the pending record
    // until the handoff and file lease have both been released, so crashes can retry.
    await checkPrivate(directory, true); await checkPrivate(file, false);
    await unlink(file);
    return true;
  });
}

async function withIdLock<T>(stateRoot: string, sessionId: string, operation: () => Promise<T>): Promise<T> {
  await checkPrivate(stateRoot, true);
  const lockRoot = join(stateRoot, 'locks');
  await privateDirectory(lockRoot); await checkPrivate(lockRoot, true);
  const key = `session-id:${sessionId}`, lockDirectory = join(lockRoot, hash(key));
  await privateDirectory(lockDirectory); await checkPrivate(lockDirectory, true);
  return withProcessLock(stateRoot, key, operation, { reclaimReusedOwner: true });
}

export async function removeStaleIdLock(root: string, sessionId: string, observed: IdLockObservation,
  probe: (pid: number) => Promise<ProcessProbe>, readBootId: () => Promise<string> = localBootId): Promise<void> {
  const stateRoot = resolve(root), bootId = await readBootId().catch(() => '');
  await withIdLock(stateRoot, sessionId, async () => {
    const current = await inspectIdLock(stateRoot, sessionId);
    if (!current) return;
    if (current.pendingOperationId !== null || observedRecords.get(current) !== observedRecords.get(observed))
      throw new HerdrError('session-id-owner', 'Session ID ownership changed or handoff is pending');
    const exited = bootIdChanged(current.bootId, bootId) || await probe(current.identity.pid).then(owner =>
      owner.kind === 'absent' || owner.kind === 'live' && owner.startIdentity !== current.identity.startIdentity);
    if (!exited) throw new HerdrError('session-id-owner', 'Cannot prove the session ID owner absent');
    await unlink(join(stateRoot, 'id-locks', `${hash(sessionId)}.json`));
  });
}

export async function claimIdLock(root: string, sessionId: string, identity: ProcessIdentity, probe: (pid: number) => Promise<ProcessProbe>, options: { bootId?: () => Promise<string>; handoff?: IdLockHandoff; exclusive?: boolean; recoverPending?: string } = {}): Promise<IdLockHandle> {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('\0') || !validIdentity(identity)) throw new HerdrError('invalid-session-id-lock', 'Session ID and process identity are required');
  const readBootId = () => (options.bootId ?? localBootId)().then(value => value.trim()).catch(() => '');
  const bootId = await readBootId() || await readBootId();
  const stateRoot = resolve(root);
  await privateDirectory(stateRoot);
  const directory = join(stateRoot, 'id-locks');
  const file = join(directory, `${hash(sessionId)}.json`);

  async function locked<T>(operation: () => Promise<T>): Promise<T> {
    return withIdLock(stateRoot, sessionId, async () => {
      await checkPrivate(stateRoot, true);
      await privateDirectory(directory);
      await checkPrivate(directory, true);
      return operation();
    });
  }
  async function read(): Promise<IdLockRecord | null> {
    const value = await readIdLockJson(file);
    if (value === null) return null;
    return parseRecord(value, sessionId);
  }
  let claimBootId = bootId;
  const token = await locked(async () => {
    const previous = await read();
    if (options.handoff) {
      const handoff = options.handoff;
      if (!previous?.handoff || !operationIdValid(handoff.operationId) || !nonceValid(handoff.nonce) ||
          previous.handoff.operationId !== handoff.operationId || previous.handoff.file !== undefined && previous.handoff.file !== handoff.file ||
          !previous.bootId || previous.bootId !== bootId ||
          previous.identity.pid === identity.pid && previous.identity.startIdentity === identity.startIdentity ||
          !timingSafeEqual(Buffer.from(previous.handoff.nonce, 'hex'), Buffer.from(handoff.nonce, 'hex'))) {
        throw new HerdrError('session-id-owner', 'Cannot adopt the session ID handoff');
      }
      const { handoff: _handoff, ...record } = previous;
      claimBootId = previous.bootId ?? '';
      const nextToken = randomBytes(32).toString('hex');
      await writePrivateJson(file, { ...record, identity: { pid: identity.pid, startIdentity: identity.startIdentity },
        operationId: handoff.operationId, adoptionPending: false, token: nextToken });
      return nextToken;
    }
    if (previous) {
      if (previous.handoff && (!options.exclusive || options.recoverPending !== previous.handoff.operationId)) {
        throw new HerdrError('session-id-owner', 'Session ID handoff has not been reconciled');
      }
      // Old macOS records contain formatted kern.boottime, not a UUID. A format
      // change alone is not evidence of a reboot; keep probing the prior owner.
      const sameOrUnknownBoot = !bootIdChanged(previous.bootId ?? '', bootId);
      const sameIdentity = previous.identity.pid === identity.pid && previous.identity.startIdentity === identity.startIdentity;
      if (sameOrUnknownBoot && sameIdentity) {
        if (previous.handoff && options.exclusive && options.recoverPending === previous.handoff.operationId && previous.bootId === bootId) return previous.token;
        if (previous.handoff || options.exclusive) throw new HerdrError('session-id-owner', 'Session ID is already owned');
        claimBootId = bootId || previous.bootId || '';
        if (!previous.adoptionPending && (previous.bootId === bootId || !bootId)) return previous.token;
        // After handoff, the launcher must not release the adopted owner's lock.
        const token = previous.adoptionPending ? randomBytes(32).toString('hex') : previous.token;
        const { bootId: _bootId, ...withoutBoot } = previous;
        await writePrivateJson(file, { ...withoutBoot, ...(claimBootId ? { bootId: claimBootId } : {}), adoptionPending: false, token });
        return token;
      }
      if (sameOrUnknownBoot) {
        const observed = await probe(previous.identity.pid);
        if (observed.kind !== 'absent' && !(observed.kind === 'live' && observed.startIdentity !== previous.identity.startIdentity))
          throw new HerdrError('session-id-owner', 'Cannot prove the session ID owner absent');
      }
    }
    const token = randomBytes(32).toString('hex');
    await writePrivateJson(file, { version: 1, sessionId, identity: { pid: identity.pid, startIdentity: identity.startIdentity }, ...(bootId ? { bootId } : {}), adoptionPending: false, token } satisfies IdLockRecord);
    return token;
  });
  return {
    async isHeldByClaim() {
      return locked(async () => {
        const current = await read();
        return !!current && current.token === token && current.identity.pid === identity.pid && current.identity.startIdentity === identity.startIdentity &&
          (current.bootId ?? '') === claimBootId && !current.handoff && !current.adoptionPending;
      });
    },
    async release() {
      await locked(async () => {
        const current = await read();
        if (current?.token === token) {
          if (current.handoff) throw new HerdrError('session-id-owner', 'Session ID handoff is pending');
          if (current.operationId) {
            const releases = join(stateRoot, 'id-lock-releases');
            await privateDirectory(releases); await checkPrivate(releases, true);
            await writePrivateJson(join(releases, `${hash(sessionId)}.json`), { version: 1, sessionId,
              operationId: current.operationId, identity: current.identity, bootId: current.bootId });
          }
          await unlink(file);
        }
      });
    },
    async clearHandoff(operationId) {
      return locked(async () => {
        const current = await read();
        if (!current || current.token !== token || current.handoff?.operationId !== operationId) return false;
        const { handoff: _handoff, ...record } = current;
        await writePrivateJson(file, record);
        return true;
      });
    },
    async cancelHandoff(operationId) {
      return locked(async () => {
        const current = await read();
        if (!current || current.token !== token || current.handoff?.operationId !== operationId) return false;
        await unlink(file);
        return true;
      });
    },
    async prepareHandoff(operationId, sessionFile, coreId) {
      if (!operationIdValid(operationId) || sessionFile !== undefined && (!isAbsolute(sessionFile) || sessionFile.includes('\0')) ||
          coreId !== undefined && !coreIdValid(coreId)) throw new HerdrError('invalid-session-id-lock', 'Launch operation ID, file, or core is invalid');
      return locked(async () => {
        const current = await read();
        if (!current || current.token !== token || current.handoff || !current.bootId) throw new HerdrError('session-id-owner', 'Session ID handoff is unavailable');
        const handoff = { operationId, nonce: randomBytes(32).toString('hex'), ...(sessionFile === undefined ? {} : { file: sessionFile }),
          ...(coreId === undefined ? {} : { coreId }) };
        await writePrivateJson(file, { ...current, handoff });
        return handoff;
      });
    },
    async transfer(next) {
      if (!validIdentity(next)) throw new HerdrError('invalid-session-id-lock', 'Process identity is required');
      await locked(async () => {
        const current = await read();
        if (!current || current.token !== token || current.handoff) throw new HerdrError('session-id-owner', 'Session ID ownership transfer is unauthorized');
        const changedOwner = current.identity.pid !== next.pid || current.identity.startIdentity !== next.startIdentity;
        await writePrivateJson(file, { ...current, identity: { pid: next.pid, startIdentity: next.startIdentity }, adoptionPending: current.adoptionPending || changedOwner });
      });
    },
  };
}
