import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import { isRoamUuid } from "./codec";
import { readLocal, writeLocal } from "./local-state";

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

/** A local role must be bound to the identity of this global store. */
export function readRoamMachineRole(globalDb: Db | undefined, globalRoot: string): "hub" | "box" | "neither" {
  try {
    const role = globalDb && globalDb.raw.transaction(() => {
      // Older databases may not have a local-state table yet.
      if (!globalDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'roam_cursors'").get()) return undefined;
      const record = readLocal<unknown>(globalDb, kind, key);
      if (record === undefined) return undefined;
      if (!isRoleRecord(record)) return "box";
      const meta = globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: unknown } | undefined;
      return meta?.machine_id === record.machineId ? record.role : "box";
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

/** Publish one canonical value so writeLocal can skip unchanged records. */
export function writeRoamMachineRole(globalDb: Db, record: RoamMachineRoleRecord | undefined): void {
  const value = record && { version: record.version, role: record.role, machineId: record.machineId, hubMachineId: record.hubMachineId };
  globalDb.raw.transaction(() => writeLocal(globalDb, kind, key, value)).immediate();
}
