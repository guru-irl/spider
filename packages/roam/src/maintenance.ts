/** Machine-local maintenance fence. A missing roam directory stays closed; create it before admission. */
import { lstatSync, realpathSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import { syncStateDirectory, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { readPrivateProvisionJson } from "./provision-input";
import { assertNotPlantable } from "./preflight-launch.js";

export type Pause = { version: 1; run: string };
const runId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const key = "roam-maintenance";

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

function locked<T>(root: string, work: () => Promise<T>): Promise<T> {
  const before = directoryInfo(root);
  return withProcessLock(before.path, key, async () => {
    const after = directoryInfo(root);
    if (after.dev !== before.dev || after.ino !== before.ino || after.globalDev !== before.globalDev || after.globalIno !== before.globalIno)
      throw new Error("Roaming root changed during lock acquisition");
    return work();
  }, { timeoutMs: 5000 });
}

/** Re-read and retry an unconfirmed pause before stopping agents. */
export async function beginPause(root: string, run: string): Promise<Pause & { status: "paused" | "paused-unconfirmed" }> {
  validateRun(run);
  return locked(root, async () => {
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
