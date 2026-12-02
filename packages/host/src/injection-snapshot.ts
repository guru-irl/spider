import { openGlobalReadOnly, openRepoReadOnly, type Db, type ProjectInfo } from "@spider/db-core";
import { assembleSnapshotFromRecords, listActive, type SnapshotResult } from "@spider/memory";
import { resolveSessionRunProject } from "./session-run-db";
import { controlConfig, globalConfigValue } from "./control";

export interface InjectionSnapshot extends SnapshotResult {
  errors: { global?: string; repo?: string; config?: string };
  capped: boolean;
}

const errorMessage = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** The hook and doctor read the same files, with no migrations or registry writes.
 *  Each tier is independent: a broken file cannot hide another tier's active rows. */
export function readInjectionSnapshot(cwd: string, sessionId?: string, resolved?: ProjectInfo): InjectionSnapshot {
  const errors: InjectionSnapshot["errors"] = {};
  let project = resolved;
  let globalDb: Db | undefined;
  let machineId: string | undefined;
  const active: Parameters<typeof assembleSnapshotFromRecords>[0] = {};
  try {
    globalDb = openGlobalReadOnly();
    if (globalDb) {
      if (globalDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'roam_meta'").get()) {
        machineId = (globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: string } | undefined)?.machine_id;
      }
      active.global = listActive(globalDb, "global");
    }
  } catch (e) {
    errors.global = errorMessage(e);
  } finally {
    globalDb?.close();
  }

  let repoDb: Db | undefined;
  try {
    project ??= resolveSessionRunProject(cwd, sessionId ?? "", "read-only");
    repoDb = openRepoReadOnly(project);
    if (repoDb) active.repo = listActive(repoDb, "repo");
  } catch (e) {
    errors.repo = errorMessage(e);
  } finally {
    repoDb?.close();
  }

  let cap: number | undefined;
  try {
    const value = project ? controlConfig("get", project, "memory.snapshotCharCap")
      : globalConfigValue(cwd, "memory.snapshotCharCap").value;
    if (value !== undefined && value !== "unlimited") {
      const parsed = typeof value === "number" || typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value) : NaN;
      if (Number.isFinite(parsed) && parsed >= 0) cap = parsed;
      else errors.config = `memory.snapshotCharCap invalid (${String(value)}), ignored`;
    }
  } catch (e) {
    errors.config = `memory.snapshotCharCap unreadable: ${errorMessage(e)}`;
  }
  return { ...assembleSnapshotFromRecords(active, { charCap: cap, machineId }), errors, capped: cap !== undefined };
}
