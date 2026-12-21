import { isSessionId } from './session-id';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { link, mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { syncStateDirectory, writePrivateJson } from '@spider/herdr/sessions/registry';
import { strictFleetJson } from './deploy-wire';
import { maintenanceEnrolled as deployEnrolled, publishNextMaintenanceGeneration, readPause, readPauseGeneration, withMaintenanceLock } from './maintenance';
export { maintenanceEnrolled as deployEnrolled } from './maintenance';
import type { Job } from './maintenance-jobs';
import { processStartTime } from '../../subagents/src/process-identity';

export type LaunchPermit = { run: string; generation: number; session: string; action: string };
export type LaunchClaim = { permit: LaunchPermit; token: string };
type LaunchGrant = { permit: LaunchPermit; secretSha256: string };
type ConsumedLaunch = { permit: LaunchPermit; tokenSha256: string; revoked?: true };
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
/** A conversion hold may only narrow admission for its own generation. Do
 * not adopt a foreign run, reset a generation or invalidate a later grant. */
export async function recloseAdmission(root:string,run:string,expected:number):Promise<number>{
  if(!uuid.test(run) || !deployEnrolled(root) || !Number.isSafeInteger(expected) || expected<0)throw Error('containment-conflict');
  return withMaintenanceLock(root,async()=>{
    const current=await readAdmission(root);
    if(current.state!=='valid' || current.run!==run)throw Error('containment-conflict');
    if(current.mode==='closed' && (current.generation===expected || current.generation===expected+1))return current.generation;
    if(current.generation!==expected || state(root)?.generation!==expected)throw Error('containment-conflict');
    await publishNextMaintenanceGeneration(root,generation=>writePrivateJson(stateFile(root),{version:1,run,generation,mode:'closed'}));
    const after=await readAdmission(root);
    if(after.state!=='valid' || after.mode!=='closed' || after.run!==run || after.generation!==expected+1)throw Error('containment-conflict');
    return after.generation;
  });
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
    if (s.mode !== 'roster' || !isSessionId(id)) return false;
    if (kind === 'resume') return false;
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
  if (!uuid.test(p.run) || !isSessionId(p.session) || !digest.test(p.action) || !Number.isSafeInteger(p.generation) || p.generation < 0) throw Error('permit-invalid');
  return p;
}
function parseGrant(value: unknown): LaunchGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'permit,secretSha256') throw Error('permit-invalid');
  const row = value as LaunchGrant;
  if (typeof row.secretSha256 !== 'string' || !digest.test(row.secretSha256)) throw Error('permit-invalid');
  return { permit: parsePermit(row.permit), secretSha256: row.secretSha256 };
}
function parseConsumed(value: unknown): ConsumedLaunch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('permit-invalid');
  const row = value as ConsumedLaunch, keys = Object.keys(value).sort().join(',');
  if ((keys !== 'permit,tokenSha256' && keys !== 'permit,revoked,tokenSha256') ||
      typeof row.tokenSha256 !== 'string' || !digest.test(row.tokenSha256) || (row.revoked !== undefined && row.revoked !== true)) throw Error('permit-invalid');
  return { permit: parsePermit(row.permit), tokenSha256: row.tokenSha256, ...(row.revoked ? { revoked: true } : {}) };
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
export async function grantLaunch(root: string, input: LaunchPermit, secretSha256: string): Promise<void> {
  if (!deployEnrolled(root)) throw Error('admission-not-enrolled');
  if (typeof secretSha256 !== 'string' || !digest.test(secretSha256)) throw Error('permit-invalid');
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
    await writePrivateJson(file, { permit, secretSha256 }, async (source, target) => { await link(source, target); await unlink(source); });
  });
}
export function readBoundLaunch(root: string, action: string, purpose:"launch"|"final"="launch"): BoundLaunch | null {
  try {
    if (!digest.test(action) || readPause(root) !== null) return null;
    const s = state(root), generation = readPauseGeneration(root);
    if (!s || (s.mode !== 'roster' && !(purpose==='final' && s.mode==='normal')) || generation === null || s.generation !== generation) return null;
    const dirs = checkedPermitDirs(root), value = readPrivate(join(dirs.bound, action + '.json'));
    if (value === undefined) return null;
    const bound = parseBound(value);
    return bound.permit.action === action && bound.permit.run === s.run && bound.permit.generation === generation ? bound : null;
  } catch { return null; }
}

/** Read identity evidence after release; this does not authorize a launch. */
export function readCompletedLaunch(root:string,run:string,generation:number,session:string,action:string):Pick<BoundLaunch,'pid'|'birth'|'permit'|'session'>|null {
  try {
    if (!uuid.test(run) || !isSessionId(session) || !digest.test(action) || !Number.isSafeInteger(generation) || generation<0 || readPause(root)!==null) return null;
    const first=state(root);
    if (!first || first.mode!=='normal' || first.run!==run || first.generation!==generation || readPauseGeneration(root)!==generation) return null;
    const bound=parseBound(readPrivate(join(checkedPermitDirs(root).bound,action+'.json')));
    if (bound.session!==session || bound.permit.run!==run || bound.permit.generation!==generation || bound.permit.action!==action ||
        JSON.stringify(state(root))!==JSON.stringify(first) || readPauseGeneration(root)!==generation || readPause(root)!==null) return null;
    return {pid:bound.pid,birth:bound.birth,session:bound.session,permit:bound.permit};
  } catch {return null;}
}
function launchDirectory(root: string, run: string, action: string): string {
  if (resolve(root) !== root || realpathSync(root) !== root || !uuid.test(run) || !digest.test(action)) throw Error('launch-file-invalid');
  const dirs = [root, join(root, 'roam'), join(root, 'roam', 'deploy'), join(root, 'roam', 'deploy', 'runs'),
    join(root, 'roam', 'deploy', 'runs', run), join(root, 'roam', 'deploy', 'runs', run, action), join(root, 'roam', 'deploy', 'runs', run, action, 'act')];
  for (const dir of dirs) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() ||
        (dir === root ? (st.mode & 0o022) !== 0 : (st.mode & 0o7777) !== 0o700) || realpathSync(dir) !== dir) throw Error('launch-file-invalid');
  }
  return dirs[dirs.length - 1];
}
function removeLaunchFiles(root: string, run: string, action: string): void {
  const path = join(root, 'roam', 'deploy', 'runs', run, action, 'act');
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const dir = launchDirectory(root, run, action);
  let changed = false;
  for (const name of readdirSync(dir)) {
    if (!/^launch-[a-f0-9]{32}\.token$/.test(name)) continue;
    const file = join(dir, name), st = lstatSync(file);
    if (st.uid !== process.getuid?.() || (!st.isFile() && !st.isSymbolicLink()) || st.nlink !== 1) throw Error('launch-file-invalid');
    unlinkSync(file); changed = true;
  }
  if (changed) {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
// Persist only an operation-scoped reference in Herdr. The lease itself stays in the
// existing private handoff file and follows the normal adoption and removal checks.
function handoffReference(root:string,action:string) {
  const file=join(root,'herdr','handoffs',`${action}.json`),record=readPrivate(file) as {operationId?:unknown};
  if(!record || record.operationId!==action)throw Error('launch-file-invalid');
  return {file,digest:createHash('sha256').update(JSON.stringify(record)).digest('hex')};
}
export function publishDeployHandoff(root:string,permit:LaunchPermit):string {
  const {run,action}=parsePermit(permit),dir=launchDirectory(root,run,action),file=join(dir,'handoff.json');
  const reference=handoffReference(root,action);
  const fd=openSync(file,constants.O_WRONLY|constants.O_EXCL|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{writeFileSync(fd,JSON.stringify(reference.digest));fsyncSync(fd);}finally{closeSync(fd);}
  if(readPrivate(file)!==reference.digest)throw Error('launch-file-invalid');
  return file;
}
/** Remove the one-use file durably before any credential can be bound. */
export function takeLaunchFile(root: string, file: string, env?:NodeJS.ProcessEnv): string {
  const parts = relative(join(root, 'roam', 'deploy', 'runs'), file).split('/');
  if (resolve(file) !== file || parts.length !== 4 || parts[2] !== 'act' || !/^launch-[a-f0-9]{32}\.token$/.test(parts[3])) throw Error('launch-file-invalid');
  const [run, action] = parts, dir = launchDirectory(root, run, action);
  if (file !== join(dir, basename(file))) throw Error('launch-file-invalid');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || before.size !== 129n) throw Error('launch-file-invalid');
    const bytes = Buffer.alloc(130); let used = 0;
    while (used < bytes.length) { const n = readSync(fd, bytes, used, bytes.length - used, used); if (!n) break; used += n; }
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
    if (used !== 129 || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
        named.dev !== before.dev || named.ino !== before.ino || named.mode !== before.mode || named.uid !== before.uid || named.nlink !== 1n) throw Error('launch-file-invalid');
    const value = bytes.subarray(0, used).toString('utf8');
    if (!/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(value) || value.slice(0, 64) !== action) throw Error('launch-file-invalid');
    if(env?.SPIDER_HERDR_HANDOFF_FILE!==undefined){
      const handoff=env.SPIDER_HERDR_HANDOFF_FILE,reference=handoffReference(root,action);
      if(handoff!==join(dir,'handoff.json') || readPrivate(handoff)!==reference.digest)throw Error('launch-file-invalid');
      unlinkSync(handoff);
      env.SPIDER_HERDR_HANDOFF_FILE=reference.file;
    }
    unlinkSync(file);
    const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return value;
  } finally { closeSync(fd); }
}
export function findBoundLaunch(root:string, run:string, generation:number, session:string):BoundLaunch | null {
  try {
    if (!uuid.test(run) || !isSessionId(session) || !Number.isSafeInteger(generation) || generation < 0 || readPause(root) !== null) return null;
    const s = state(root);
    if (!s || s.mode !== 'roster' || s.run !== run || s.generation !== generation || readPauseGeneration(root) !== generation) return null;
    const dirs = checkedPermitDirs(root), names = readdirSync(dirs.bound);
    let found:BoundLaunch | null = null;
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const bound = parseBound(readPrivate(join(dirs.bound, name)));
      if (name !== bound.permit.action + '.json') throw Error('permit-invalid');
      if (bound.permit.run === run && bound.permit.generation === generation && bound.session === session) {
        if (found) throw Error('permit-conflict');
        found = bound;
      }
    }
    if (readPause(root) !== null || readPauseGeneration(root) !== generation || JSON.stringify(state(root)) !== JSON.stringify(s)) return null;
    return found;
  } catch { return null; }
}
export async function bindLaunch(root: string, session: string, credential: string, identity: { pid: number; birth: string }): Promise<BoundLaunch | null> {
  if (!deployEnrolled(root) || !isSessionId(session) || typeof credential !== 'string' || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(credential)) return null;
  const [action, token] = credential.split('.');
  return withMaintenanceLock(root, async () => {
    const s = state(root), generation = readPauseGeneration(root);
    if (!s || s.mode !== 'roster' || generation === null || s.generation !== generation || readPause(root) !== null) return null;
    const dirs = await permitDirs(root), file = join(dirs.consumed, action + '.json'), target = join(dirs.bound, action + '.json');
    const value = readPrivate(file);
    if (value === undefined) return null;
    const consumed = parseConsumed(value), p = consumed.permit;
    if (readPrivate(target) !== undefined) return null;
    if (consumed.revoked || p.action !== action || p.session !== session || p.run !== s.run || p.generation !== generation) return null;
    const supplied = createHash('sha256').update(Buffer.from(token, 'hex')).digest();
    if (!timingSafeEqual(supplied, Buffer.from(consumed.tokenSha256, 'hex'))) return null;
    const bound = parseBound({ ...consumed, pid: identity.pid, birth: identity.birth, session });
    // Spend before publication. A failed move leaves a parseable tombstone,
    // never a usable claim, even if this process exits during the write.
    await writePrivateJson(file, { ...consumed, revoked: true });
    await syncStateDirectory(dirs.consumed);
    await writePrivateJson(target, bound);
    await syncStateDirectory(dirs.bound);
    await unlink(file);
    await syncStateDirectory(dirs.consumed);
    return bound;
  });
}
const spawnLock = new AsyncLocalStorage<{ root: string; active: boolean; published: boolean }>();
/** Publish only while the same maintenance lock still guards the spawn. */
export function publishLaunchFile(root: string, claim: LaunchClaim): string {
  const held = spawnLock.getStore();
  if (!held?.active || held.root !== root || held.published) throw Error('admission-refused');
  held.published = true;
  const permit = parsePermit(claim.permit), s = state(root);
  if (!s || s.mode !== 'roster' || s.run !== permit.run || s.generation !== permit.generation || readPauseGeneration(root) !== permit.generation || readPause(root) !== null ||
      typeof claim.token !== 'string' || !digest.test(claim.token)) throw Error('admission-refused');
  const dirs = checkedPermitDirs(root), consumed = parseConsumed(readPrivate(join(dirs.consumed, permit.action + '.json')));
  if (consumed.revoked || JSON.stringify(consumed.permit) !== JSON.stringify(permit) ||
      !timingSafeEqual(createHash('sha256').update(Buffer.from(claim.token, 'hex')).digest(), Buffer.from(consumed.tokenSha256, 'hex'))) throw Error('admission-refused');
  const dir = launchDirectory(root, permit.run, permit.action);
  const file = join(dir, `launch-${randomBytes(16).toString('hex')}.token`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) throw Error('launch-file-invalid');
    writeFileSync(fd, `${permit.action}.${claim.token}`);
    fsyncSync(fd);
    const named = lstatSync(file), after = fstatSync(fd);
    if (!named.isFile() || named.dev !== st.dev || named.ino !== st.ino || after.dev !== st.dev || after.ino !== st.ino ||
        named.uid !== st.uid || named.nlink !== 1 || (named.mode & 0o7777) !== 0o600 || after.size !== 129) throw Error('launch-file-invalid');
  } finally { closeSync(fd); }
  const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
  return file;
}
async function consumeLocked(root: string, session: string, secret: Buffer): Promise<LaunchClaim | null> {
  const s = state(root), generation = readPauseGeneration(root);
  if (!s || s.mode !== 'roster' || generation === null || s.generation !== generation || readPause(root) !== null) return null;
  const dirs = await permitDirs(root), file = join(dirs.permits, permitName(session));
  const value = readPrivate(file);
  if (value === undefined) return null;
  const grant = parseGrant(value), permit = grant.permit;
  const supplied = createHash('sha256').update(secret).digest();
  if (!timingSafeEqual(supplied, Buffer.from(grant.secretSha256, 'hex')) || permit.run !== s.run || permit.generation !== generation || permit.session !== session) return null;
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
export async function consumeLaunch(root: string, session: string, secret: Buffer): Promise<LaunchClaim | null> {
  if (!deployEnrolled(root) || !isSessionId(session) || !Buffer.isBuffer(secret) || secret.length !== 32) return null;
  const held = spawnLock.getStore();
  return held?.active && held.root === root ? consumeLocked(root, session, secret) : withMaintenanceLock(root, () => consumeLocked(root, session, secret));
}
export async function withDeploySpawn<T>(root: string, session: string, generation: number, spawn: (claim: LaunchClaim | null) => Promise<T>, secret?: Buffer): Promise<T> {
  if (!deployEnrolled(root)) return spawn(null);
  return withMaintenanceLock(root, async () => {
    if (readPause(root) !== null || readPauseGeneration(root) !== generation) throw Error('admission-refused');
    const s = state(root);
    if (s && s.mode !== 'normal') {
      if (s.mode !== 'roster' || s.generation !== generation) throw Error('admission-refused');
      const held = { root, active: true, published: false };
      try {
        return await spawnLock.run(held, async () => {
          const claim = secret ? await consumeLaunch(root, session, secret) : null;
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
      try { permit = parseGrant(value).permit; }
      catch {
        permit = parseConsumed(value).permit;
        if (readPrivate(join(dirs.consumed, permit.action + '.json')) !== undefined || readPrivate(join(dirs.bound, permit.action + '.json')) !== undefined) throw Error('permit-invalid');
      }
      if (name !== permitName(permit.session)) throw Error('permit-invalid');
      if (permit.run === run) { await unlink(file); removed++; }
    }
    if (removed) await syncStateDirectory(dirs.permits);
    for (const name of await readdir(dirs.consumed)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const file = join(dirs.consumed, name), consumed = parseConsumed(readPrivate(file));
      if (name !== consumed.permit.action + '.json') throw Error('permit-invalid');
      if (consumed.permit.run !== run) continue;
      if (!consumed.revoked) await writePrivateJson(file, { ...consumed, revoked: true });
      removeLaunchFiles(root, run, consumed.permit.action);
    }
    for (const name of await readdir(dirs.bound)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) throw Error('permit-invalid');
      const bound = parseBound(readPrivate(join(dirs.bound, name)));
      if (name !== bound.permit.action + '.json') throw Error('permit-invalid');
      if (bound.permit.run === run) removeLaunchFiles(root, run, bound.permit.action);
    }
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
