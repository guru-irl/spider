import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { assertTestDbPath, openDb, type Db } from "../db";
import { GENERATED_TRIGGERS } from "../roam/generated";
import { addRoamSchema } from "../roam/schema";
import type { MachineId, Scope, StoreKey } from "../roam/types";
import { GLOBAL_SCHEMA, REPO_SCHEMA, WORKTREE_SCHEMA } from "../schema";
import { SESSION_ROW_ENTITIES, sessionRowKeyIndex } from "../session-row-keys";
import type { ReplicaFixture } from "./roam-fixture";

const schemas = { global: GLOBAL_SCHEMA, repo: REPO_SCHEMA, worktree: WORKTREE_SCHEMA };
const keys: Record<Scope, StoreKey> = {
  global: "global", repo: "repo:fixture-repo", worktree: "worktree:fixture-repo:fixture-workspace",
};

/** Historical seed tests must not follow the current migration target. */
export function createReplica(scope: Scope, machineId: MachineId, registerCleanup: (close: () => void) => void = onTestFinished): ReplicaFixture {
  const parent = process.env.SPIDER_GLOBAL_ROOT;
  if (!process.env.VITEST || !parent) throw new Error("Expected Vitest scratch setup");
  const prefix = join(parent, "replica-v14-");
  assertTestDbPath(prefix);
  const root = mkdtempSync(prefix);
  let handle: Db | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { if (handle?.raw.open) handle.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  try {
    const db = openDb(join(root, "store.db"));
    handle = db;
    const storeKey = keys[scope];
    db.transaction(() => {
      db.exec(schemas[scope]);
      addRoamSchema(db, scope, machineId);
      if (scope === "worktree") {
        for (const table of SESSION_ROW_ENTITIES) {
          db.exec(`CREATE UNIQUE INDEX ${sessionRowKeyIndex(table)} ON ${table}(roam_key)`);
        }
        db.exec("CREATE INDEX idx_run_events_run_id ON run_events(run_id, id)");
      }
      if (scope !== "global") {
        db.exec(`CREATE INDEX idx_vector_map_owner ON vector_map(owner_kind, owner_id);
          CREATE INDEX idx_embed_queue_owner ON embed_queue(owner_kind, owner_id)`);
      }
      for (const trigger of GENERATED_TRIGGERS[scope]) db.exec(trigger.sql);
      db.exec("PRAGMA user_version = 14");
      db.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(storeKey);
    })();
    registerCleanup(close);
    return { root, db, storeKey, machineId, close };
  } catch (error) {
    close();
    throw error;
  }
}
