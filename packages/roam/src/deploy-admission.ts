import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateJson } from '@spider/herdr/sessions/registry';
import { strictFleetJson } from './strict-json';
import { maintenanceEnrolled as deployEnrolled, publishNextMaintenanceGeneration, readPause, readPauseGeneration, withMaintenanceLock } from './maintenance';
export { maintenanceEnrolled as deployEnrolled } from './maintenance';
type Mode = 'closed' | 'services' | 'roster' | 'normal';
type State = { version: 1; run: string; generation: number; mode: Mode };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stateFile = (root: string) => join(root, 'roam', 'deploy-admission.json');
export async function readAdmission(root: string): Promise<{ state: 'valid'; mode: 'closed' | 'services' | 'roster' | 'normal'; run: string | null; generation: number } | { state: 'invalid'; reason: string; cause?: unknown }> {
  try {
    if (!deployEnrolled(root)) return { state: 'valid', mode: 'normal', run: null, generation: 0 };
    const generation = readPauseGeneration(root), first = state(root), pause = readPause(root);
    if (generation === null || pause && 'closed' in pause || first && first.mode !== 'normal' && first.generation !== generation ||
        pause && (!first || first.mode !== 'closed' || pause.run !== first.run) || readPauseGeneration(root) !== generation ||
        JSON.stringify(state(root)) !== JSON.stringify(first) || JSON.stringify(readPause(root)) !== JSON.stringify(pause)) {
      return { state: 'invalid', reason: 'admission-invalid' };
    }
    return { state: 'valid', mode: first?.mode ?? 'normal', run: first?.run ?? null, generation };
  } catch (cause) { return { state: 'invalid', reason: 'admission-invalid', cause }; }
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
export function admitDeploy(root: string, _kind: 'service' | 'session' | 'work' | 'resume', _id?: string): boolean {
  try {
    if (!deployEnrolled(root)) return true;
    if (readPause(root) !== null || readPauseGeneration(root) === null) return false;
    const s = state(root);
    return !s || s.mode === 'normal';
  } catch { return false; }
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
export async function withDeploySpawn<T>(root: string, generation: number, spawn: () => Promise<T>): Promise<T> {
  if (!deployEnrolled(root)) return spawn();
  return withMaintenanceLock(root, async () => {
    if (readPause(root) !== null || readPauseGeneration(root) !== generation) throw Error('admission-refused');
    const s = state(root);
    if (s && s.mode !== 'normal') throw Error('admission-refused');
    return spawn();
  });
}
