import { lstatSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import { syncStateDirectory, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { readPrivateProvisionJson } from "./provision-input";

export type Pause = { version: 1; run: string };
const runId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const key = "roam-maintenance";

function directory(globalRoot: string): string {
  const root = join(globalRoot, "roam");
  assertTestConfigPath(root);
  if (!isAbsolute(globalRoot) || resolve(globalRoot) !== realpathSync(globalRoot) || realpathSync(root) !== root) throw new Error("Unsafe roaming root");
  const global = lstatSync(globalRoot), info = lstatSync(root);
  if (!global.isDirectory() || global.isSymbolicLink() || !info.isDirectory() || info.isSymbolicLink() ||
      typeof process.getuid === "function" && (global.uid !== process.getuid() || info.uid !== process.getuid()) ||
      process.platform !== "win32" && ((global.mode & 0o022) !== 0 || (info.mode & 0o7777) !== 0o700)) throw new Error("Unsafe roaming root");
  return root;
}

function validateRun(run: string): void {
  if (typeof run !== "string" || !runId.test(run)) throw new Error("Invalid maintenance run");
}

export function readPause(root: string): Pause | null {
  const value = readPrivateProvisionJson(join(directory(root), "maintenance.json"), 1024);
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "run,version") throw new Error("Invalid maintenance state");
  const state = value as Record<string, unknown>;
  if (state.version !== 1 || typeof state.run !== "string" || !runId.test(state.run)) throw new Error("Invalid maintenance state");
  return { version: 1, run: state.run };
}

function locked<T>(root: string, work: () => Promise<T>): Promise<T> {
  return withProcessLock(directory(root), key, work, { timeoutMs: 5000 });
}

export async function beginPause(root: string, run: string): Promise<Pause> {
  validateRun(run);
  return locked(root, async () => {
    const current = readPause(root);
    if (current && current.run !== run) throw new Error("Maintenance owned by another run");
    const pause: Pause = current ?? { version: 1, run };
    if (!current) await writePrivateJson(join(directory(root), "maintenance.json"), pause);
    else await syncStateDirectory(directory(root));
    return pause;
  });
}

export async function endPause(root: string, run: string): Promise<void> {
  validateRun(run);
  await locked(root, async () => {
    const current = readPause(root);
    if (!current || current.run !== run) throw new Error("Maintenance run does not own pause");
    const dir = directory(root), file = join(dir, "maintenance.json");
    await unlink(file);
    try { await syncStateDirectory(dir); }
    catch (error) {
      // Removal was visible but not confirmed durable. Re-publish before unlocking.
      try { await writePrivateJson(file, current); }
      catch (restoreError) { throw new AggregateError([error, restoreError], "Maintenance pause restoration failed"); }
      throw error;
    }
  });
}

export async function withAdmission<T>(root: string, start: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false; run: string }> {
  return locked(root, async () => {
    const pause = readPause(root);
    return pause ? { admitted: false, run: pause.run } : { admitted: true, value: await start() };
  });
}
