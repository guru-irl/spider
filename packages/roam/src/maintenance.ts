/** Machine-local maintenance fence. A missing roam directory stays closed; create it before admission. */
import { lstatSync, realpathSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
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
      process.platform !== "win32" && (info.mode & 0o7777) !== 0o700) throw new Error("Unsafe roaming root");
  return root;
}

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

function readablePause(root: string): Pause | null {
  const pause = readPause(root);
  if (pause && "closed" in pause) throw new Error("Maintenance state unreadable");
  return pause;
}

function locked<T>(root: string, work: () => Promise<T>): Promise<T> {
  return withProcessLock(directory(root), key, work, { timeoutMs: 5000 });
}

/** Re-read and retry an unconfirmed pause before stopping agents. */
export async function beginPause(root: string, run: string): Promise<Pause & { status: "paused" | "paused-unconfirmed" }> {
  validateRun(run);
  return locked(root, async () => {
    const current = readablePause(root);
    if (current && current.run !== run) throw new Error("Maintenance owned by another run");
    const pause: Pause = current ?? { version: 1, run };
    let published = current !== null;
    try {
      if (current) await syncStateDirectory(directory(root));
      else await writePrivateJson(join(directory(root), "maintenance.json"), pause, async (source, target) => {
        await rename(source, target); published = true;
      });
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
    return pause ? { admitted: false, run: pause.run } : { admitted: true, value: await start() };
  });
}
