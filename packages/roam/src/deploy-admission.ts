import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { link, mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { syncStateDirectory, writePrivateJson } from '@spider/herdr/sessions/registry';
import { strictFleetJson } from './deploy-wire';
import { maintenanceEnrolled as deployEnrolled, publishNextMaintenanceGeneration, readPause, readPauseGeneration, withMaintenanceLock } from './maintenance';
export { maintenanceEnrolled as deployEnrolled } from './maintenance';
import type { Job } from './maintenance-jobs';
import { processStartTime } from '../../subagents/src/process-identity';

export type LaunchPermit = { run: string; generation: number; session: string; action: string };
export type LaunchClaim = { permit: LaunchPermit; token: string };
type ConsumedLaunch = { permit: LaunchPermit; tokenSha256: string };
export type BoundLaunch = { permit: LaunchPermit; tokenSha256: string; pid: number; birth: string; session: string };
export type ServicePermit = { run: string; generation: number; mode: Job['mode']; label: string; definitionSha256: string };
type Mode = 'closed' | 'services' | 'roster' | 'normal';
type State = { version: 1; run: string; generation: number; mode: Mode };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stateFile = (root: string) => join(root, 'roam', 'deploy-admission.json');
export async function readAdmission(root: string): Promise<{ state: 'valid'; mode: 'closed' | 'services' | 'roster' | 'normal'; run: string | null; generation: number } | { state: 'invalid'; reason: string }> {
  try {
    if (!deployEnrolled(root)) return { state: 'valid', mode: 'normal', run: null, generation: 0 };
    const generation = readPauseGeneration(root), first = state(root), pause = readPause(root);
    if (generation === null || pause && 'closed' in pause || first && first.mode !== 'normal' && first.generation !== generation ||
        pause && (!first || first.mode !== 'closed' || pause.run !== first.run) || readPauseGeneration(root) !== generation ||
        JSON.stringify(state(root)) !== JSON.stringify(first) || JSON.stringify(readPause(root)) !== JSON.stringify(pause)) {
      return { state: 'invalid', reason: 'admission-invalid' };
    }
    return { state: 'valid', mode: first?.mode ?? 'normal', run: first?.run ?? null, generation };
  } catch { return { state: 'invalid', reason: 'admission-invalid' }; }
}
export function deployGeneration(root: string): number | null { return deployEnrolled(root) ? readPauseGeneration(root) : 0; }
export function deployPause(root: string): ReturnType<typeof readPause> { return deployEnrolled(root) ? readPause(root) : null; }
export function withDeployAdmission<T>(root: string, work: () => Promise<T>): Promise<T> {
  return deployEnrolled(root) ? withMaintenanceLock(root, work) : work();
}
function readPrivate(file: string): unknown | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || before.size > 2048n) throw Error('permit-invalid');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < bytes.length) { const n = readSync(fd, bytes, used, bytes.length - used, used); if (!n) break; used += n; }
    const after = fstatSync(fd, { bigint: true }), path = lstatSync(file, { bigint: true });
    if (used !== Number(before.size) || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
        path.dev !== before.dev || path.ino !== before.ino || path.nlink !== 1n || path.mode !== before.mode || path.uid !== before.uid) throw Error('permit-changed');
    return strictFleetJson(bytes.subarray(0, used));
  } finally { closeSync(fd); }
}
function state(root: string): State | null {
  const value = readPrivate(stateFile(root));
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'generation,mode,run,version') throw Error('admission-invalid');
  const s = value as State;
  if (s.version !== 1 || !uuid.test(s.run) || !Number.isSafeInteger(s.generation) || s.generation < 0 || !['closed', 'services', 'roster', 'normal'].includes(s.mode)) throw Error('admission-invalid');
  return s;
}
export async function setAdmission(root: string, run: string, mode: Mode): Promise<void> {
  if (!deployEnrolled(root)) throw Error('admission-not-enrolled');
  if (!uuid.test(run) || !['closed', 'services', 'roster', 'normal'].includes(mode)) throw Error('admission-invalid');
  await withMaintenanceLock(root, async () => {
    const generation = readPauseGeneration(root), pause = readPause(root), current = state(root);
    if (generation === null || pause && ('closed' in pause || pause.run !== run) || current && current.mode !== 'normal' && current.run !== run) throw Error('admission-invalid');
    if (mode === 'normal' && pause) throw Error('admission-paused');
    if (mode === 'normal' && current?.mode !== 'normal' && hasOutstandingPermits(root)) throw Error('admission-permits-outstanding');
    if (mode === 'closed' && (!current || current.mode !== 'closed' || current.run !== run)) {
      await publishNextMaintenanceGeneration(root, next => writePrivateJson(stateFile(root), { version: 1, run, generation: next, mode }));
    } else await writePrivateJson(stateFile(root), { version: 1, run, generation, mode });
  });
}
export function deployAdmissionNotice(root: string): string {
  try {
    const pause = readPause(root);
    const run = pause && 'run' in pause ? pause.run : state(root)?.run;
    return run ? `Maintenance ${run} is in progress. Try again after it finishes.` : 'Maintenance admission is unavailable.';
  } catch { return 'Maintenance admission is unavailable.'; }
}
export function admitDeploy(root: string, kind: 'service' | 'session' | 'work' | 'resume', id?: string): boolean {
  try {
    if (!deployEnrolled(root)) return true;
    if (readPause(root) !== null) return false;
    const generation = readPauseGeneration(root);
    if (generation === null) return false;
    const s = state(root);
    if (!s || s.mode === 'normal') return true;
    if (s.generation !== generation || !id) return false;
    if (kind === 'service') return readServicePermit(root, id) !== null;
    if (s.mode !== 'roster' || !uuid.test(id)) return false;
    if (kind === 'resume') {
      const dirs = checkedPermitDirs(root);
      const value = readPrivate(join(dirs.permits, permitName(id)));
      if (value === undefined) return false;
      const p = parsePermit(value);
      return p.run === s.run && p.generation === generation && p.session === id;
    }
    if (kind === 'session') {
      const birth = processStartTime(process.pid);
      if (!birth) return false;
      const dirs = checkedPermitDirs(root);
      for (const name of readdirSync(dirs.bound)) {
        if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
        const bound = parseBound(readPrivate(join(dirs.bound, name)));
        if (name !== bound.permit.action + '.json') throw Error('permit-invalid');
        if (bound.permit.run === s.run && bound.permit.generation === generation && bound.session === id && bound.pid === process.pid && bound.birth === birth) return true;
      }
      return false;
    }
    return false;
  } catch { return false; }
}
const digest = /^[0-9a-f]{64}$/;
const permitName = (session: string) => createHash('sha256').update(session).digest('hex') + '.json';
function parsePermit(value: unknown): LaunchPermit {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'action,generation,run,session') throw Error('permit-invalid');
  const p = value as LaunchPermit;
  if (!uuid.test(p.run) || !uuid.test(p.session) || !digest.test(p.action) || !Number.isSafeInteger(p.generation) || p.generation < 0) throw Error('permit-invalid');
  return p;
}
function parseConsumed(value: unknown): ConsumedLaunch {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'permit,tokenSha256') throw Error('permit-invalid');
  const row = value as ConsumedLaunch;
  if (!digest.test(row.tokenSha256)) throw Error('permit-invalid');
  return { permit: parsePermit(row.permit), tokenSha256: row.tokenSha256 };
}
function parseBound(value: unknown): BoundLaunch {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'birth,permit,pid,session,tokenSha256') throw Error('permit-invalid');
  const row = value as BoundLaunch, permit = parsePermit(row.permit);
  if (!digest.test(row.tokenSha256) || !Number.isSafeInteger(row.pid) || row.pid < 1 || typeof row.birth !== 'string' || row.birth.length < 1 || row.birth.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(row.birth) || row.session !== permit.session) throw Error('permit-invalid');
  return { permit, tokenSha256: row.tokenSha256, pid: row.pid, birth: row.birth, session: row.session };
}
function checkedPermitDirs(root: string): { permits: string; consumed: string; services: string; bound: string } {
  const base = join(root, 'roam', 'deploy-admission');
  const dirs = [base, join(base, 'permits'), join(base, 'consumed'), join(base, 'services'), join(base, 'bound')];
  for (const dir of dirs) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700) throw Error('admission-directory-invalid');
  }
  return { permits: dirs[1], consumed: dirs[2], services: dirs[3], bound: dirs[4] };
}
function hasOutstandingPermits(root: string): boolean {
  try { lstatSync(join(root, 'roam', 'deploy-admission')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  const dirs = checkedPermitDirs(root);
  return readdirSync(dirs.permits).length > 0 || readdirSync(dirs.services).length > 0;
}
async function permitDirs(root: string): Promise<{ permits: string; consumed: string; services: string; bound: string }> {
  const base = join(root, 'roam', 'deploy-admission');
  const dirs = [base, join(base, 'permits'), join(base, 'consumed'), join(base, 'services'), join(base, 'bound')];
  for (const dir of dirs) {
    try { await mkdir(dir, { mode: 0o700 }); await syncStateDirectory(join(dir, '..')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700) throw Error('admission-directory-invalid');
  }
  return { permits: dirs[1], consumed: dirs[2], services: dirs[3], bound: dirs[4] };
}
function parseService(value: unknown): ServicePermit {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'definitionSha256,generation,label,mode,run') throw Error('permit-invalid');
  const p = value as ServicePermit;
  if (!uuid.test(p.run) || !Number.isSafeInteger(p.generation) || p.generation < 0 || !['hub', 'hub-v0', 'supervisor', 'supervisor-v0'].includes(p.mode) ||
      typeof p.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(p.label) || !digest.test(p.definitionSha256)) throw Error('permit-invalid');
  return p;
}
export function readServicePermit(root: string, label: string): ServicePermit | null {
  try {
    if (readPause(root) !== null) return null;
    const generation = readPauseGeneration(root), s = state(root);
    if (!s || (s.mode !== 'services' && s.mode !== 'roster') || generation === null || s.generation !== generation || typeof label !== 'string') return null;
    const dirs = checkedPermitDirs(root), value = readPrivate(join(dirs.services, permitName(label)));
    if (value === undefined) return null;
    const p = parseService(value);
    return p.run === s.run && p.generation === generation && p.label === label ? p : null;
  } catch { return null; }
}
export async function hasServicePermit(root: string, run: string, generation: number, label: string): Promise<boolean> {
  const permit = readServicePermit(root, label);
  return permit !== null && permit.run === run && permit.generation === generation && permit.label === label;
}
export async function grantService(root: string, input: ServicePermit): Promise<void> {
  if (!deployEnrolled(root)) throw Error('admission-not-enrolled');
  const permit = parseService(input);
  await withMaintenanceLock(root, async () => {
    const s = state(root), pause = readPause(root);
    if (!s || (s.mode !== 'services' && s.mode !== 'roster') || s.run !== permit.run || s.generation !== permit.generation || readPauseGeneration(root) !== permit.generation || pause && ('closed' in pause || pause.run !== permit.run)) throw Error('admission-refused');
    const dirs = await permitDirs(root), file = join(dirs.services, permitName(permit.label));
    const previous = readPrivate(file);
    if (previous !== undefined) {
      const p = parseService(previous);
      if (p.run !== permit.run || p.generation !== permit.generation || p.mode !== permit.mode || p.label !== permit.label || p.definitionSha256 !== permit.definitionSha256) throw Error('permit-conflict');
      return;
    }
    await writePrivateJson(file, permit, async (source, target) => { await link(source, target); await unlink(source); });
  });
}
export async function grantLaunch(root: string, input: LaunchPermit): Promise<void> {
  if (!deployEnrolled(root)) throw Error('admission-not-enrolled');
  const permit = parsePermit(input);
  await withMaintenanceLock(root, async () => {
    const s = state(root), pause = readPause(root);
    if (!s || s.mode !== 'roster' || s.run !== permit.run || s.generation !== permit.generation || readPauseGeneration(root) !== permit.generation || pause && ('closed' in pause || pause.run !== permit.run)) throw Error('admission-refused');
    const dirs = await permitDirs(root);
    for (const name of await readdir(dirs.consumed)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const old = parseConsumed(readPrivate(join(dirs.consumed, name))).permit;
      if (name !== old.action + '.json') throw Error('permit-invalid');
      if (old.run === permit.run && old.session === permit.session) throw Error('permit-already-consumed');
    }
    for (const name of await readdir(dirs.bound)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const old = parseBound(readPrivate(join(dirs.bound, name))).permit;
      if (name !== old.action + '.json') throw Error('permit-invalid');
      if (old.run === permit.run && old.session === permit.session) throw Error('permit-already-consumed');
    }
    const file = join(dirs.permits, permitName(permit.session));
    await writePrivateJson(file, permit, async (source, target) => { await link(source, target); await unlink(source); });
  });
}
export function readBoundLaunch(root: string, action: string): BoundLaunch | null {
  try {
    if (!digest.test(action) || readPause(root) !== null) return null;
    const s = state(root), generation = readPauseGeneration(root);
    if (!s || s.mode !== 'roster' || generation === null || s.generation !== generation) return null;
    const dirs = checkedPermitDirs(root), value = readPrivate(join(dirs.bound, action + '.json'));
    if (value === undefined) return null;
    const bound = parseBound(value);
    return bound.permit.action === action && bound.permit.run === s.run && bound.permit.generation === generation ? bound : null;
  } catch { return null; }
}
export async function bindLaunch(root: string, session: string, credential: string, identity: { pid: number; birth: string }): Promise<BoundLaunch | null> {
  if (!deployEnrolled(root) || !uuid.test(session) || typeof credential !== 'string' || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(credential)) return null;
  const [action, token] = credential.split('.');
  return withMaintenanceLock(root, async () => {
    const s = state(root), generation = readPauseGeneration(root);
    if (!s || s.mode !== 'roster' || generation === null || s.generation !== generation || readPause(root) !== null) return null;
    const dirs = await permitDirs(root), file = join(dirs.consumed, action + '.json'), target = join(dirs.bound, action + '.json');
    const value = readPrivate(file);
    if (value === undefined) return null;
    const consumed = parseConsumed(value), p = consumed.permit;
    if (readPrivate(target) !== undefined) return null;
    if (p.action !== action || p.session !== session || p.run !== s.run || p.generation !== generation) return null;
    const supplied = createHash('sha256').update(Buffer.from(token, 'hex')).digest();
    if (!timingSafeEqual(supplied, Buffer.from(consumed.tokenSha256, 'hex'))) return null;
    const bound = parseBound({ ...consumed, pid: identity.pid, birth: identity.birth, session });
    await writePrivateJson(file, bound);
    await rename(file, target);
    await syncStateDirectory(dirs.bound);
    await syncStateDirectory(dirs.consumed);
    return bound;
  });
}
const spawnLock = new AsyncLocalStorage<{ root: string; active: boolean }>();
async function consumeLocked(root: string, session: string): Promise<LaunchClaim | null> {
  const s = state(root), generation = readPauseGeneration(root);
  if (!s || s.mode !== 'roster' || generation === null || s.generation !== generation || readPause(root) !== null) return null;
  const dirs = await permitDirs(root), file = join(dirs.permits, permitName(session));
  const value = readPrivate(file);
  if (value === undefined) return null;
  const permit = parsePermit(value);
  if (permit.run !== s.run || permit.generation !== generation || permit.session !== session) return null;
  const target = join(dirs.consumed, permit.action + '.json');
  if (readPrivate(target) !== undefined || readPrivate(join(dirs.bound, permit.action + '.json')) !== undefined) throw Error('permit-already-consumed');
  const token = randomBytes(32).toString('hex');
  const tokenSha256 = createHash('sha256').update(Buffer.from(token, 'hex')).digest('hex');
  await writePrivateJson(file, { permit, tokenSha256 });
  await rename(file, target);
  await syncStateDirectory(dirs.consumed);
  await syncStateDirectory(dirs.permits);
  return { permit, token };
}
export async function consumeLaunch(root: string, session: string): Promise<LaunchClaim | null> {
  if (!deployEnrolled(root) || !uuid.test(session)) return null;
  const held = spawnLock.getStore();
  return held?.active && held.root === root ? consumeLocked(root, session) : withMaintenanceLock(root, () => consumeLocked(root, session));
}
export async function withDeploySpawn<T>(root: string, session: string, generation: number, spawn: (claim: LaunchClaim | null) => Promise<T>): Promise<T> {
  if (!deployEnrolled(root)) return spawn(null);
  return withMaintenanceLock(root, async () => {
    if (readPause(root) !== null || readPauseGeneration(root) !== generation) throw Error('admission-refused');
    const s = state(root);
    if (s && s.mode !== 'normal') {
      if (s.mode !== 'roster' || s.generation !== generation) throw Error('admission-refused');
      const held = { root, active: true };
      try {
        return await spawnLock.run(held, async () => {
          const claim = await consumeLaunch(root, session);
          if (!claim) throw Error('admission-refused');
          return spawn(claim);
        });
      } finally { held.active = false; }
    }
    return spawn(null);
  });
}
export async function revokePermits(root: string, run: string): Promise<number> {
  if (!deployEnrolled(root)) throw Error('admission-not-enrolled');
  if (!uuid.test(run)) throw Error('admission-invalid');
  return withMaintenanceLock(root, async () => {
    const s = state(root);
    if (!s || s.run !== run) throw Error('admission-refused');
    const dirs = await permitDirs(root);
    let removed = 0;
    for (const name of await readdir(dirs.permits)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const file = join(dirs.permits, name), value = readPrivate(file);
      let permit: LaunchPermit;
      try { permit = parsePermit(value); }
      catch {
        permit = parseConsumed(value).permit;
        if (readPrivate(join(dirs.consumed, permit.action + '.json')) !== undefined || readPrivate(join(dirs.bound, permit.action + '.json')) !== undefined) throw Error('permit-invalid');
      }
      if (name !== permitName(permit.session)) throw Error('permit-invalid');
      if (permit.run === run) { await unlink(file); removed++; }
    }
    if (removed) await syncStateDirectory(dirs.permits);
    let servicesRemoved = 0;
    for (const name of await readdir(dirs.services)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const file = join(dirs.services, name), permit = parseService(readPrivate(file));
      if (name !== permitName(permit.label)) throw Error('permit-invalid');
      if (permit.run === run) { await unlink(file); servicesRemoved++; }
    }
    if (servicesRemoved) await syncStateDirectory(dirs.services);
    return removed + servicesRemoved;
  });
}
