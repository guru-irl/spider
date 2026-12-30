/** Machine-local maintenance fence. A missing roam directory stays closed; create it before admission. */
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import { syncStateDirectory, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { readPrivateProvisionJson } from "./provision-input";
import { probeProcess } from "../../subagents/src/process-probe";

export type Pause = { version: 1; run: string };
const runId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const key = "roam-maintenance";

/** Missing enrollment is native; inaccessible or unsafe enrollment stays fenced. */
export function maintenanceEnrolled(globalRoot: string): boolean {
  try { lstatSync(join(globalRoot, "roam", "config.json")); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

function requireEnrollment(root: string): void {
  if (!maintenanceEnrolled(root)) throw new Error("Maintenance pause requires an enrolled roaming install");
}

function directoryInfo(globalRoot: string): { path: string; dev: bigint; ino: bigint; globalDev: bigint; globalIno: bigint } {
  const root = join(globalRoot, "roam");
  assertTestConfigPath(root);
  if (!isAbsolute(globalRoot) || resolve(globalRoot) !== realpathSync(globalRoot) || realpathSync(root) !== root) throw new Error("Unsafe roaming root");
  assertNotPlantable([{ path: globalRoot, kind: "source-dir" }, { path: root, kind: "source-dir" }]);
  const global = lstatSync(globalRoot, { bigint: true }), info = lstatSync(root, { bigint: true });
  if (!global.isDirectory() || global.isSymbolicLink() || !info.isDirectory() || info.isSymbolicLink() ||
      typeof process.getuid === "function" && (global.uid !== BigInt(process.getuid()) || info.uid !== BigInt(process.getuid())) ||
      process.platform !== "win32" && ((global.mode & 0o022n) !== 0n || (info.mode & 0o7777n) !== 0o700n)) throw new Error("Unsafe roaming root");
  return { path: root, dev: info.dev, ino: info.ino, globalDev: global.dev, globalIno: global.ino };
}
function directory(globalRoot: string): string { return directoryInfo(globalRoot).path; }

export function prepareMaintenanceSync(globalRoot: string): void {
  assertTestConfigPath(join(globalRoot, 'roam'));
  if (!isAbsolute(globalRoot) || resolve(globalRoot) !== globalRoot) throw Error('Unsafe roaming root');
  try { lstatSync(globalRoot); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(globalRoot), owner = lstatSync(parent);
    if (realpathSync(parent) !== parent || !owner.isDirectory() || owner.isSymbolicLink() || owner.uid !== process.getuid?.() || (owner.mode & 0o022) !== 0) throw Error('Unsafe roaming root');
    assertNotPlantable([{ path: parent, kind: 'source-dir' }]);
    try { mkdirSync(globalRoot, { mode: 0o700 }); }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure; }
    const fd = openSync(parent, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  if (resolve(globalRoot) !== realpathSync(globalRoot)) throw Error('Unsafe roaming root');
  assertNotPlantable([{ path: globalRoot, kind: 'source-dir' }]);
  const before = lstatSync(globalRoot, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid?.() ?? -1) || (before.mode & 0o022n) !== 0n) throw Error('Unsafe roaming root');
  try {
    mkdirSync(join(globalRoot, 'roam'), { mode: 0o700 });
    const fd = openSync(globalRoot, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const after = directoryInfo(globalRoot);
  if (after.globalDev !== before.dev || after.globalIno !== before.ino) throw Error('Roaming root changed during initialization');
}

export async function prepareMaintenance(globalRoot: string): Promise<void> { prepareMaintenanceSync(globalRoot); }

function validateRun(run: string): void {
  if (typeof run !== "string" || !runId.test(run)) throw new Error("Invalid maintenance run");
}

/** Null means verified absence; unreadable state stays closed. */
export function readPause(root: string): Pause | { closed: true } | null {
  try {
    const value = readPrivateProvisionJson(join(directory(root), "maintenance.json"), 1024);
    if (value === undefined) { directory(root); return null; }
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "run,version") throw new Error("Invalid maintenance state");
    const state = value as Record<string, unknown>;
    if (state.version !== 1 || typeof state.run !== "string" || !runId.test(state.run)) throw new Error("Invalid maintenance state");
    return { version: 1, run: state.run };
  } catch { return { closed: true }; }
}

type Generation = { version: 1; generation: number; pending?: true };
function generationState(root: string): Generation {
  const value = readPrivateProvisionJson(join(directory(root), "maintenance-generation.json"), 1024);
  if (value === undefined) { directory(root); return { version: 1, generation: 0 }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid maintenance generation");
  const state = value as Record<string, unknown>;
  const keys = Object.keys(state).sort().join(",");
  if ((keys !== "generation,version" && keys !== "generation,pending,version") || state.version !== 1 ||
      !Number.isSafeInteger(state.generation) || (state.generation as number) < 0 ||
      (keys === "generation,pending,version" && state.pending !== true)) throw new Error("Invalid maintenance generation");
  return state as Generation;
}

/** Verified absence is generation zero; unsafe or in-progress state is unavailable. */
export function readPauseGeneration(root: string): number | null {
  try { const state = generationState(root); return state.pending ? null : state.generation; }
  catch { return null; }
}

function readablePause(root: string): Pause | null {
  const pause = readPause(root);
  if (pause && "closed" in pause) throw new Error("Maintenance state unreadable");
  return pause;
}

export function withMaintenanceLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const before = directoryInfo(root), verified = new Set<string>();
  return withProcessLock(before.path, key, async () => {
    const after = directoryInfo(root);
    if (after.dev !== before.dev || after.ino !== before.ino || after.globalDev !== before.globalDev || after.globalIno !== before.globalIno)
      throw new Error("Roaming root changed during lock acquisition");
    return work();
  }, { timeoutMs: 5000, async probe(pid, owner) {
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? { kind: "absent" } : { kind: "unknown" }; }
    const previous = owner?.startIdentity, key = `${pid}:${previous}`;
    // On Linux an ended process can still look running here, so read it again.
    if (previous && process.platform !== "linux" && verified.has(key)) return { kind: "live", startIdentity: previous };
    const seen = probeProcess(pid);
    if (seen.kind !== "live") return seen;
    const current = seen.startIdentity;
    if (current === previous) verified.add(key);
    const linux = (value: string) => /^linux:\d+$/.test(value);
    const posix = (value: string) => /^posix:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
    if (previous && current !== previous && (linux(previous) && linux(current) || posix(previous) && posix(current))) return { kind: "absent" };
    return { kind: "live", startIdentity: current };
  } });
}

/** Retry only before the protected operation has begun. */
export async function retryMaintenanceLock<T>(lock: (work: () => Promise<T>) => Promise<T>, work: () => Promise<T>,
  retryUntil: number = performance.now() + 25_000, keepWaiting: () => boolean = () => true): Promise<T> {
  for (;;) {
    let entered = false;
    try { return await lock(() => { entered = true; return work(); }); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (entered || code !== "lock-occupied" && code !== "lock-owner-uncertain" || !keepWaiting() || performance.now() >= retryUntil) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, retryUntil - performance.now())));
      if (!keepWaiting() || performance.now() >= retryUntil) throw error;
    }
  }
}

const locked = withMaintenanceLock;

/** The caller holds withMaintenanceLock through the publication callback. */
export async function publishNextMaintenanceGeneration(root: string, publish: (generation: number) => Promise<void>): Promise<void> {
  requireEnrollment(root);
  const previous = generationState(root);
  if (previous.generation === Number.MAX_SAFE_INTEGER) throw Error('Maintenance generation exhausted');
  const generation = previous.generation + 1, file = join(directory(root), 'maintenance-generation.json');
  await writePrivateJson(file, { version: 1, generation, pending: true });
  await publish(generation);
  await writePrivateJson(file, { version: 1, generation });
}

/** Re-read and retry an unconfirmed pause before stopping agents. */
export async function beginPause(root: string, run: string): Promise<Pause & { status: "paused" | "paused-unconfirmed" }> {
  validateRun(run);
  requireEnrollment(root);
  return locked(root, async () => {
    requireEnrollment(root);
    const current = readablePause(root);
    if (current && current.run !== run) throw new Error("Maintenance owned by another run");
    const previous = generationState(root);
    if (previous.generation === Number.MAX_SAFE_INTEGER) throw new Error("Maintenance generation exhausted");
    const generation = previous.generation + 1;
    const generationFile = join(directory(root), "maintenance-generation.json");
    // Pending closes readers until both generation and marker are durable.
    await writePrivateJson(generationFile, { version: 1, generation, pending: true });
    const pause: Pause = current ?? { version: 1, run };
    let published = current !== null;
    try {
      if (current) await syncStateDirectory(directory(root));
      else await writePrivateJson(join(directory(root), "maintenance.json"), pause, async (source, target) => {
        await rename(source, target); published = true;
      });
      await writePrivateJson(generationFile, { version: 1, generation });
    } catch (error) {
      if (!published) throw error;
      return { ...pause, status: "paused-unconfirmed" };
    }
    return { ...pause, status: "paused" };
  });
}

export async function endPause(root: string, run: string): Promise<"released" | "released-unconfirmed"> {
  validateRun(run);
  return locked(root, async () => {
    const current = readablePause(root);
    if (current && current.run !== run) throw new Error("Maintenance run does not own pause");
    const dir = directory(root);
    if (current) await unlink(join(dir, "maintenance.json"));
    try { await syncStateDirectory(dir); return "released"; }
    catch { return "released-unconfirmed"; }
  });
}

export async function withAdmission<T>(root: string, start: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false; run: string }> {
  return locked(root, async () => {
    const pause = readablePause(root);
    if (pause) return { admitted: false, run: pause.run };
    if (readPauseGeneration(root) === null) throw new Error("Maintenance generation unavailable");
    return { admitted: true, value: await start() };
  });
}

/** Refuse a directory whose parents another user could replace. */
function assertNotPlantable(paths: readonly { path: string; kind: "source-dir" }[]): void {
  if (typeof process.getuid !== "function") throw new Error();
  const uid = process.getuid();
  for (const { path: root } of paths) {
    if (!isAbsolute(root)) throw new Error();
    let child = lstatSync(root);
    if (!child.isDirectory() || child.isSymbolicLink() || child.uid !== uid || (child.mode & 0o022) !== 0) throw new Error();
    for (let dir = dirname(root);;) {
      const stat = lstatSync(dir), sticky = (stat.mode & 0o1000) !== 0 && child.uid === uid;
      if (!stat.isDirectory() || stat.uid !== 0 && stat.uid !== uid || (stat.mode & 0o022) !== 0 && !sticky) throw new Error();
      const parent = dirname(dir); if (parent === dir) break;
      child = stat; dir = parent;
    }
  }
}
