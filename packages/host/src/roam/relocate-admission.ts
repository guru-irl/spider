import type { Db } from "@spider/db-core";
import type { HomeAdmission, HomeStore, RunningHome, SessionId, V0Refusal } from "@spider/roam/relocate/types";
import { resolve, join } from "node:path";
import { openDbReadOnly, openGlobalReadOnly, paths } from "@spider/db-core";
import { clearAwayHomeFence, readAwayHomeFence, type AwayHomeFence } from "@spider/roam/relocate/away-home";
import type { createLocalSessionMachinePorts } from "@spider/roam/relocate/local";
import { createHomeStore } from "@spider/roam/relocate/home";
import { readLocalIdentity } from "@spider/roam/runtime";
import type { RoamConfig } from "@spider/roam/contracts";
import { hasManagedMarker } from "@spider/intercom/broker/resident-admission";

function hasLocalDbIdentity(db: Db, config: RoamConfig): boolean {
  const meta = db.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null } | undefined;
  return meta?.machine_id === config.machineId && (meta.store_key === "global" || meta.store_key === null);
}

function isAuthoritativeHub(db: Db, config: RoamConfig): boolean {
  return config.role === "hub" && config.machineId === config.hubMachineId && hasLocalDbIdentity(db, config);
}

export const HOME_LOOKUP_BUSY_TIMEOUT_MS = 100;
type UnavailableHome = Extract<HomeAdmission, { kind: "unavailable" }> & { retryable?: true; fenceUnreadable?: true };
export type LocalHomeAdmission = Exclude<HomeAdmission, { kind: "unavailable" }> | UnavailableHome
  | { kind: "virgin-local" } | { kind: "legacy-record-unconverted" };

function unavailableHome(error: unknown): UnavailableHome {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)
    ? { kind: "unavailable", retryable: true } : { kind: "unavailable" };
}

export async function loadRelocateAdmission(sessionId: SessionId, root: string): Promise<LocalHomeAdmission> {
  let fence: AwayHomeFence | null;
  try { fence = await readAwayHomeFence(root, sessionId); }
  catch { return { kind: "unavailable", fenceUnreadable: true }; }
  let db: Db | undefined;
  const unavailable = (error?: unknown): UnavailableHome => fence
    ? { kind: "unavailable", awayMachine: fence.machineId } : unavailableHome(error);
  try {
    // Let the host retry contention without blocking Pi's prompt deadline inside SQLite.
    const options = { busyTimeoutMs: HOME_LOOKUP_BUSY_TIMEOUT_MS };
    db = root === paths.globalRoot ? openGlobalReadOnly(options) : openDbReadOnly(join(root, "spider.db"), options);
    if (fence) {
      if (!db) return unavailable();
      const config = readLocalIdentity(root);
      if (!isAuthoritativeHub(db, config)) return unavailable();
      const home = await createHomeStore({ db, hubMachineId: config.hubMachineId, localMachineId: config.machineId }).read(sessionId);
      if (home?.state !== "running" || home.machineId !== config.machineId || home.epoch <= fence.epoch ||
          !await clearAwayHomeFence(root, sessionId, fence)) return unavailable();
      return { kind: "managed", home };
    }
    if (!db) return { kind: "unmanaged" };
    const store = db;
    const knownManaged = (id: SessionId) => hasManagedMarker(store, id);
    if (!store.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_homes'").get())
      return knownManaged(sessionId) ? unavailable() : { kind: "unmanaged" };
    const result = await readRelocateAdmission(sessionId, store, () => {
      const config = readLocalIdentity(root);
      return createHomeStore({ db: store, hubMachineId: config.hubMachineId, localMachineId: config.machineId });
    }, knownManaged);
    if (result.kind === "managed" && result.home) {
      const config = readLocalIdentity(root);
      if (!hasLocalDbIdentity(store, config)) return unavailable();
      // A crash before the first moving CAS may strand an ordinary Mac session
      // with an initial home but no managed checkout. Keep the startup ID lock.
      if (result.home.state === "running" && result.home.moveId === null && !knownManaged(sessionId) &&
          result.home.machineId === config.machineId && config.role === "hub" && config.machineId === config.hubMachineId)
        return { kind: "virgin-local" };
    }
    return result;
  } catch (error) { return unavailable(error); }
  finally { db?.close(); }
}

export class RelocateLaunchRefused extends Error {
  constructor(refusal: V0Refusal) {
    super(`${refusal.message} ${refusal.nextStep}`);
  }
}

export async function prepareRelocateAdmission(home: RunningHome, file: string, machine: ReturnType<typeof createLocalSessionMachinePorts>, cwd: string): Promise<void> {
  const located = await machine.locate(home.machineId, home.sessionId);
  if (!located.ok) throw new Error(located.refusal.code);
  const placement = located.value;
  if (placement.sessionId !== home.sessionId || placement.machineId !== home.machineId || resolve(placement.file) !== resolve(file)) throw new Error("home-conflict");
  const ready = machine.checkLaunchReady(home, placement, cwd);
  if (!ready.ok) throw new RelocateLaunchRefused(ready.refusal);
  const activated = await machine.activate(home, placement);
  if (!activated.ok) throw new Error(activated.refusal.code);
}

/** A failed lookup is never evidence that a session is ordinary legacy work. */
export async function readRelocateAdmission(sessionId: SessionId, db: Db, homes: HomeStore | (() => HomeStore),
  knownManaged: (sessionId: SessionId) => boolean): Promise<Exclude<HomeAdmission, { kind: "unavailable" }> | UnavailableHome> {
  try {
    // A pre-v0 store has no state column. Its rows remain legacy.
    const row = db.prepare("SELECT * FROM session_homes WHERE session_id=?").get(sessionId) as { state?: unknown } | undefined;
    if (!row) return knownManaged(sessionId) ? { kind: "managed", home: null } : { kind: "unmanaged" };
    if (row.state == null) return knownManaged(sessionId) ? { kind: "managed", home: null } : { kind: "unmanaged" };
    const store = typeof homes === "function" ? homes() : homes;
    return { kind: "managed", home: await store.read(sessionId) };
  } catch (error) { return unavailableHome(error); }
}
