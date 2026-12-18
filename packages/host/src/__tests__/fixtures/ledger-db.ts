import { GLOBAL_SCHEMA, REPO_SCHEMA, installLedgerSchema, installLedgerReviewSchema,
  installLedgerSnapshotSchema, installLedgerPublicationSchema, type Db } from "@spider/db-core";
import { WORKTREE_SCHEMA_V15 } from "../../../../db-core/src/schema";
import { addRoamSchemaV15 } from "@spider/db-core/roam/schema";
import { GENERATED_V15_TRIGGERS } from "@spider/db-core/roam/generated-v15";

export function installLedgerDb(db: Db, machine: string, scope: "global" | "repo" | "worktree" = "worktree"): string {
  db.exec({ global: GLOBAL_SCHEMA, repo: REPO_SCHEMA, worktree: WORKTREE_SCHEMA_V15 }[scope]);
  addRoamSchemaV15(db, scope, machine);
  if (scope === "worktree") {
    db.exec("CREATE INDEX idx_run_events_run_id ON run_events(run_id,id)");
    installLedgerSchema(db);
    installLedgerReviewSchema(db);
    installLedgerSnapshotSchema(db);
    installLedgerPublicationSchema(db);
  }
  for (const trigger of GENERATED_V15_TRIGGERS[scope]) db.exec(trigger.sql);
  db.exec("PRAGMA user_version=15");
  return db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
}
