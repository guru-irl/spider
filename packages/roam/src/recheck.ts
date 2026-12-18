import { SCHEMA_VERSION, type Db, validateRoamLayout } from "@spider/db-core";

export function recheckWorktree(db: Db): void {
  if (db.raw.inTransaction) throw new Error("Cannot recheck a worktree inside an open transaction");
  const unsafe = "Worktree store is not safe for roaming";
  const safe = db.raw.transaction(() => {
    if (db.pragma("user_version") !== SCHEMA_VERSION) throw new Error(`Roaming recheck requires schema ${SCHEMA_VERSION}`);
    // Commit any capture stop and drift diagnosis before reporting refusal.
    const layout = validateRoamLayout(db, "worktree");
    const roamableOutsideImport = db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND importing=0 AND roamable=?");
    return layout.captureSafe && !!roamableOutsideImport.get(1);
  }).immediate();
  if (!safe) throw new Error(unsafe);
}
