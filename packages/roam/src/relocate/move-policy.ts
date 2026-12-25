// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { foldName, MoveRefusal, parseLogicalPath, type FolderIdentity, type LogicalPath } from './logical-path.js';

export type ApprovedParent = FolderIdentity & { namePattern: string };
export type OverrideMatch = { repoKey: string } | { hubAnchor: LogicalPath };
export type OverrideRule = { match: OverrideMatch; referenceClone: FolderIdentity; worktreeParent: FolderIdentity; removeWorktree: readonly [string, ...string[]] };
export type MovePolicyV1 = { version: 1; approvedParents: readonly ApprovedParent[]; protectedEntries: readonly string[]; overrides: readonly OverrideRule[]; requireOverride: readonly OverrideMatch[]; freeBytesFloor: number; blockedWindows: readonly { days: readonly number[]; start: string; end: string; offset: string }[]; installLock?: string };

export const policyMissing = (): MoveRefusal => new MoveRefusal('destination-policy-missing', 'The local move policy is missing, unsafe, or unapproved.');
export function compileNamePattern(pattern: string): RegExp {
  try {
    // Wrapping a fragment can make an invalid pattern compile.
    new RegExp(pattern, 'u');
    return new RegExp(`^(?:${pattern})$`, 'u');
  } catch { throw policyMissing(); }
}
function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw policyMissing();
  const obj = value as Record<string, unknown>;
  if (required.some(key => !Object.hasOwn(obj, key)) || Object.keys(obj).some(key => !required.includes(key) && !optional.includes(key))) throw policyMissing();
  return obj;
}
function array(value: unknown): unknown[] { if (!Array.isArray(value)) throw policyMissing(); return value; }
function underHome(value: unknown, home: string): string {
  if (typeof value !== 'string' || !isAbsolute(value) || resolve(value) !== value || value.includes('\0')) throw policyMissing();
  const rel = relative(home, value);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw policyMissing();
  return value;
}
function identity(value: unknown, home: string, extra: readonly string[] = []): FolderIdentity & Record<string, unknown> {
  const obj = object(value, ['path', 'dev', 'ino', ...extra]);
  if (typeof obj.dev !== 'string' || !/^(0|[1-9][0-9]*)$/.test(obj.dev) || typeof obj.ino !== 'string' || !/^[1-9][0-9]*$/.test(obj.ino)) throw policyMissing();
  return { ...obj, path: underHome(obj.path, home), dev: obj.dev, ino: obj.ino };
}
function match(value: unknown): OverrideMatch {
  const obj = object(value, [], ['repoKey', 'hubAnchor']);
  if (Object.keys(obj).length !== 1) throw policyMissing();
  if ('repoKey' in obj) {
    if (typeof obj.repoKey !== 'string' || !/^[A-Za-z0-9._-]{1,255}$/.test(obj.repoKey)) throw policyMissing();
    return { repoKey: obj.repoKey };
  }
  return { hubAnchor: parseLogicalPath(obj.hubAnchor) };
}
function uniqueMatches(matches: readonly OverrideMatch[]): void {
  for (let i = 0; i < matches.length; i++) for (let j = 0; j < i; j++) {
    const a = matches[i], b = matches[j];
    if ('repoKey' in a && 'repoKey' in b && a.repoKey === b.repoKey) throw policyMissing();
    if ('hubAnchor' in a && 'hubAnchor' in b && (a.hubAnchor.every((x, n) => b.hubAnchor[n] === x) || b.hubAnchor.every((x, n) => a.hubAnchor[n] === x))) throw policyMissing();
  }
}
function clock(value: unknown): number {
  if (typeof value !== 'string' || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) throw policyMissing();
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
function offset(value: unknown): number {
  if (typeof value !== 'string' || !/^[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) throw policyMissing();
  return (value[0] === '-' ? -1 : 1) * clock(value.slice(1));
}
function parsePolicy(input: unknown, home: string): MovePolicyV1 {
  const obj = object(input, ['version', 'approvedParents', 'protectedEntries', 'overrides', 'requireOverride', 'freeBytesFloor', 'blockedWindows'], ['installLock']);
  if (obj.version !== 1 || !Number.isSafeInteger(obj.freeBytesFloor) || (obj.freeBytesFloor as number) < 0) throw policyMissing();
  const approvedParents = array(obj.approvedParents).map(item => {
    const entry = identity(item, home, ['namePattern']);
    if (typeof entry.namePattern !== 'string' || Buffer.byteLength(entry.namePattern) > 256 || !entry.namePattern) throw policyMissing();
    compileNamePattern(entry.namePattern);
    return { path: entry.path, dev: entry.dev, ino: entry.ino, namePattern: entry.namePattern };
  });
  if (new Set(approvedParents.map(p => foldName(p.path))).size !== approvedParents.length) throw policyMissing();
  const protectedEntries = array(obj.protectedEntries).map(p => underHome(p, home));
  if (new Set(protectedEntries.map(foldName)).size !== protectedEntries.length) throw policyMissing();
  const overrides = array(obj.overrides).map(item => {
    const rule = object(item, ['match', 'referenceClone', 'worktreeParent', 'removeWorktree']);
    const command = array(rule.removeWorktree);
    if (!command.length || command.some(a => typeof a !== 'string' || a.includes('\0')) || !isAbsolute(command[0] as string) || resolve(command[0] as string) !== command[0]) throw policyMissing();
    return { match: match(rule.match), referenceClone: identity(rule.referenceClone, home), worktreeParent: identity(rule.worktreeParent, home), removeWorktree: command as [string, ...string[]] };
  });
  const requireOverride = array(obj.requireOverride).map(match);
  uniqueMatches(overrides.map(r => r.match)); uniqueMatches(requireOverride);
  const blockedWindows = array(obj.blockedWindows).map(item => {
    const entry = object(item, ['days', 'start', 'end', 'offset']);
    const days = array(entry.days);
    if (days.some(d => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6) || new Set(days).size !== days.length || clock(entry.start) === clock(entry.end)) throw policyMissing();
    offset(entry.offset);
    return { days: days as number[], start: entry.start as string, end: entry.end as string, offset: entry.offset as string };
  });
  const installLock = obj.installLock === undefined ? undefined : underHome(obj.installLock, home);
  if (installLock !== undefined) { const fd = openInstallLock(installLock); closeSync(fd); }
  return { version: 1, approvedParents, protectedEntries, overrides, requireOverride, freeBytesFloor: obj.freeBytesFloor as number, blockedWindows, ...(installLock === undefined ? {} : { installLock }) };
}
function privateFile(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true }); const pathStat = lstatSync(file, { bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o7777n) !== 0o600n || st.size > 1048576n || st.dev !== pathStat.dev || st.ino !== pathStat.ino) throw policyMissing();
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function policyDirectory(root: string): string {
  const roaming = join(root, 'roam');
  for (const dir of [root, roaming]) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0 || realpathSync(dir) !== resolve(dir)) throw policyMissing();
  }
  return roaming;
}

/** A leave may observe this lock, but its result cannot admit or refuse a move. */
export function departureInstallLock(root: string, accountHome: string): string | undefined {
  try {
    const bytes = privateFile(join(policyDirectory(root), 'move-policy.json'));
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return underHome(raw.installLock, realpathSync(accountHome));
  } catch { return undefined; }
}

function readApprovedPolicy(root: string): { data: unknown; sha256: string } {
  try {
    const roaming = policyDirectory(root);
    const bytes = privateFile(join(roaming, 'move-policy.json'));
    const approved = new TextDecoder('utf-8', { fatal: true }).decode(privateFile(join(roaming, 'move-policy.sha256')));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (!/^[0-9a-f]{64}\n$/.test(approved) || approved !== `${sha256}\n`) throw policyMissing();
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { data: JSON.parse(json), sha256 };
  } catch { throw policyMissing(); }
}

export function readMovePolicy(root: string, accountHome: string): { policy: MovePolicyV1; sha256: string } {
  try {
    const home = realpathSync(accountHome), { data, sha256 } = readApprovedPolicy(root);
    return { policy: parsePolicy(data, home), sha256 };
  } catch { throw policyMissing(); }
}

/** A committed arrival needs the current approved floor, not another admission decision. */
export function readMoveSpaceFloor(root: string): number {
  const { data } = readApprovedPolicy(root);
  const floor = data as Partial<MovePolicyV1> | null;
  if (floor?.version !== 1 || typeof floor.freeBytesFloor !== 'number' ||
      !Number.isSafeInteger(floor.freeBytesFloor) || floor.freeBytesFloor < 0) throw policyMissing();
  return floor.freeBytesFloor;
}
function isBlocked(policy: MovePolicyV1): boolean {
  return policy.blockedWindows.some(w => {
    const now = new Date(Date.now() + offset(w.offset) * 60000); const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    const start = clock(w.start), end = clock(w.end), day = now.getUTCDay();
    return end > start ? w.days.includes(day) && minute >= start && minute < end : (w.days.includes(day) && minute >= start) || (w.days.includes((day + 6) % 7) && minute < end);
  });
}
function openInstallLock(file: string): number {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true }); const named = lstatSync(file, { bigint: true });
    if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino || st.uid !== BigInt(process.getuid!()) || realpathSync(file) !== file) throw policyMissing();
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
const installLocked = () => new MoveRefusal('destination-install-locked', 'The install lock is unavailable.');
async function withInstallLock<T>(file: string, flockPath: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!flockPath) throw installLocked();
  let fd: number;
  try { fd = openInstallLock(file); }
  catch { throw installLocked(); }
  try {
    // With no command, flock treats 3 as the inherited fd, not a file name.
    // The lock stays on the open file description after the child exits.
    const locked = await new Promise<boolean>((resolveExit, reject) => {
      const child = spawn(flockPath, ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      child.once('error', reject);
      child.once('close', status => resolveExit(status === 0));
    }).catch(() => false);
    if (!locked) throw installLocked();
    return await run();
  } finally { closeSync(fd); }
}
export function assertMoveSpace(floor: number, bytes: bigint, target: string): void {
  try {
    if (bytes < 0n) throw policyMissing();
    const fs = statfsSync(target, { bigint: true });
    if (fs.bavail * fs.bsize - bytes < BigInt(floor)) throw policyMissing();
  } catch { throw new MoveRefusal('destination-space-low', 'The destination has insufficient or unknown free space.'); }
}

export function assertMovePolicy(policy: MovePolicyV1, bytes: bigint, target: string): void {
  if (isBlocked(policy)) throw new MoveRefusal('destination-window-blocked', 'Moves are blocked at this time.');
  assertMoveSpace(policy.freeBytesFloor, bytes, target);
}

export async function withPolicyWrite<T>(policy: MovePolicyV1, bytes: bigint, target: string, run: () => Promise<T>, flockPath: string | undefined = process.platform === 'linux' ? '/usr/bin/flock' : undefined): Promise<T> {
  const checkAndRun = async () => {
    assertMovePolicy(policy, bytes, target);
    return run();
  };
  return policy.installLock ? withInstallLock(policy.installLock, flockPath, checkAndRun) : checkAndRun();
}
