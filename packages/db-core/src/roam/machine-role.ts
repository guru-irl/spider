import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { isRoamUuid } from "./codec";
import { localEntries, readLocal, writeLocal } from "./local-state";
import { readMachineIdentity } from "./machine";

export interface RoamMachineRoleRecord {
  version: 1;
  role: "hub" | "box";
  machineId: string;
  hubMachineId: string;
}

const kind = "machine-role", key = "local";

function isRoleRecord(value: unknown): value is RoamMachineRoleRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { version, role, machineId, hubMachineId } = value as Record<string, unknown>;
  return Object.keys(value).length === 4 && version === 1 && (role === "hub" || role === "box") &&
    isRoamUuid(machineId) && isRoamUuid(hubMachineId) && (role === "hub") === (machineId === hubMachineId);
}

/** Bind a role to the store and the identity on disk. A copy of the whole root, including roam/, is indistinguishable locally. */
export function readRoamMachineRole(globalDb: Db | undefined, globalRoot: string): "hub" | "box" | "neither" {
  try {
    if (globalDb && realpathSync(dirname(globalDb.raw.name)) !== realpathSync(globalRoot)) return "box";
    const role = globalDb && globalDb.raw.transaction(() => {
      // Older databases may not have a local-state table yet.
      if (!globalDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'roam_cursors'").get()) return undefined;
      const record = readLocal<unknown>(globalDb, kind, key);
      if (record === undefined) return localEntries(globalDb, "supervisor-revoked").length > 0 ? "box" : undefined;
      if (!isRoleRecord(record)) return "box";
      const meta = globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: unknown } | undefined;
      return meta?.machine_id === record.machineId && readMachineIdentity(globalRoot) === record.machineId ? record.role : "box";
    })();
    if (role !== undefined) return role;
    const directory = join(globalRoot, "roam");
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return "neither";
    if (!stat.isDirectory()) return "box";
    // The entry itself is evidence, even if it is a dangling symlink.
    return lstatSync(join(directory, "config.json"), { throwIfNoEntry: false }) ? "box" : "neither";
  } catch {
    return "box";
  }
}

/** Compare stored and desired records without acquiring a write lock. */
export function roamMachineRoleMatches(globalDb: Db, record: RoamMachineRoleRecord): boolean {
  return isDeepStrictEqual(readLocal<unknown>(globalDb, kind, key), record);
}

/** Publish one canonical value so writeLocal can skip unchanged records. */
export function writeRoamMachineRole(globalDb: Db, record: RoamMachineRoleRecord | undefined): void {
  const value = record && { version: record.version, role: record.role, machineId: record.machineId, hubMachineId: record.hubMachineId };
  globalDb.raw.transaction(() => writeLocal(globalDb, kind, key, value)).immediate();
}
