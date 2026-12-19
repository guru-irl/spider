import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { SCHEMA_VERSION, assertTestConfigPath, migrate, openDb, type Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { assertPlannedStore, assertStartupUpgradeSafe } from "@spider/db-core/roam/upgrade-state";
import { sweepStoreArtifacts } from "./cleanup";
import { createAgentPorts } from "./agent";
import { ensureCutoverMachineRole, runContextCutover, type CutoverInventory } from "./relocate/context-cutover";
import { readLocalRoamIdentity } from "./local-identity";
import type { AgentPorts, RoamConfig } from "./contracts";
import { openJournal, type ArtifactJournal } from "./journal";
import { createStorePort, type StoreAdapter } from "./stores";

export interface LocalCore { root: string; config: RoamConfig; db: Db; cutover?: CutoverInventory; close(): void }
export interface LocalRuntime extends LocalCore { journal: ArtifactJournal; stores: StoreAdapter; agent: AgentPorts }

function existingFile(file: string, optional = false): void {
  let stat;
  try { stat = lstatSync(file); }
  catch (error) { if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== process.getuid())
    throw new Error("Unsafe roaming file");
}

export function readLocalIdentity(root: string): RoamConfig {
  return readLocalRoamIdentity(root, assertTestConfigPath);
}

/** Verify local identity and publish its role without creating a store. */
export function openLocalCore(root: string): LocalCore {
  if (!isAbsolute(root) || resolve(root) !== realpathSync(root)) throw new Error("Unsafe roaming root");
  const configFile = join(root, "roam", "config.json"), file = join(root, "spider.db");
  assertTestConfigPath(configFile); assertTestConfigPath(file);
  existingFile(configFile); existingFile(file); existingFile(`${file}-wal`, true); existingFile(`${file}-shm`, true);
  const config = readLocalIdentity(root);
  const db = openDb(file, { fileMustExist: true, checkpointOnClose: false, maxCoreSchemaVersion: SCHEMA_VERSION });
  try {
    if (db.pragma("user_version") === 14) migrate(db, "global", { machineId: config.machineId, globalRoot: root });
    if (Number(db.pragma("user_version")) !== SCHEMA_VERSION) throw new Error("Unsupported global store schema");
    assertStartupUpgradeSafe(db, SCHEMA_VERSION, config.machineId, "global");
    assertPlannedStore(db, "global", db);
    ensureCutoverMachineRole(root, db, config);
    const cutover = runContextCutover(root, db, config, true);
    return { root, config, db, cutover, close() { db.close(); } };
  } catch (error) { db.close(); throw error; }
}

export function openLocalRuntime(root: string): LocalRuntime {
  const core = openLocalCore(root);
  try {
    const stores = createStorePort(core.config, core.db, { allowUnassignedGlobal: true, blockedStores: core.cutover?.blockedStores });
    try {
      const journal = openJournal(join(root, "roam", "journal.db"));
      if (core.config.enabled && core.config.role === "box") {
        const now = Date.now(), last = readLocal<number>(core.db, "artifact-sweep", "last");
        if (last === undefined || now - last >= core.config.syncMs) {
          try {
            const referenced = journal.referenceCheck();
            sweepStoreArtifacts(stores, core.config, { now, root: join(root, "roam", "staging"), referenced, active: () => false,
              onProblem: (entry, error) => writeLocal(core.db, "artifact-sweep-problem", entry,
                { reason: error instanceof Error ? error.message : "Artifact sweep failed" }) });
            journal.prune(now, core.config.limits.retentionMs);
            writeLocal(core.db, "artifact-sweep", "last", now);
          } catch (error) { writeLocal(core.db, "artifact-sweep-problem", root, { reason: error instanceof Error ? error.message : "Artifact sweep unavailable" }); }
        }
      }
      const agent = createAgentPorts({ config: core.config, journal, openStore: stores.openStore, root: join(root, "roam", "staging") });
      return { ...core, journal, stores, agent, close() { stores.close(); core.close(); } };
    } catch (error) { stores.close(); throw error; }
  } catch (error) { core.close(); throw error; }
}
