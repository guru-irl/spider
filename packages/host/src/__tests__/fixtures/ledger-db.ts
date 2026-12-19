import { dirname } from "node:path";
import { migrate, type Db } from "@spider/db-core";

export function installLedgerDb(db: Db, machine: string, scope: "global" | "repo" | "worktree" = "worktree"): string {
  migrate(db, scope, { machineId: machine, globalRoot: dirname(db.raw.name) });
  return db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
}
