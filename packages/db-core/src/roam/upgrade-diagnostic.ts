import { lstatSync } from "node:fs";
import type { Db } from "../db";
import { SCHEMA_VERSION } from "../schema-version";
import { matchingSavedFileIdentity, scopedFileIdentity } from "./scoped-prefix";
import {
  assertStartupUpgradeSafe, LedgerUpgradeHold, readUpgrade, type UpgradeHold,
} from "./upgrade-state";

// Identities may come from an old or damaged file. Never render paths, text,
// terminal controls or arbitrary database error messages in a diagnostic.
function identity(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[a-z0-9_.:-]{1,256}$/i.test(value) ? value : fallback;
}

/** Read only: a diagnostic describes a hold, it never confers authority. */
export function upgradeDiagnostic(db: Db, root?: string, snapshotSource?: string): UpgradeHold[] {
  const version = Number(db.pragma("user_version"));
  if (version < SCHEMA_VERSION) {
    try { assertStartupUpgradeSafe(db, version); return []; }
    catch (error) {
      if (!(error instanceof LedgerUpgradeHold)) throw error;
      return [{ code: "migration-required", machine: identity(error.hold.machine, "unknown"),
        store: identity(error.hold.store, "unregistered"), root: null,
        needs: "Collect and inspect the legacy store with the offline migration CLI." }];
    }
  }
  let machine = "unknown", store = "unregistered";
  try {
    const proof = readUpgrade(db);
    machine = identity(proof.machine, machine);
    store = identity(proof.key, store);
    if (snapshotSource !== undefined) {
      const stat = lstatSync(snapshotSource);
      if (!db.raw.readonly || !stat.isFile() || stat.nlink !== 1 ||
          !matchingSavedFileIdentity(scopedFileIdentity(snapshotSource), proof.instance)) {
        throw Error("Diagnostic source does not match the store");
      }
    }
    const holds: UpgradeHold[] = [];
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_held_todos'").get()) {
      const held = db.prepare("SELECT session_id,count(*) AS n FROM ledger_held_todos WHERE done=0 GROUP BY session_id").all() as
        { session_id: unknown; n: number }[];
      for (const item of held) if (root === undefined || root === item.session_id) {
        const valid = typeof item.session_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.session_id);
        holds.push({ code: valid ? "ledger-held" : "invalid-session", machine, store,
          root: valid ? item.session_id as string : "unknown",
          needs: valid ? `${item.n} open legacy todo original(s) are archived; check for an existing conversion before recovery.`
            : `${item.n} open legacy todo original(s) have invalid or missing session IDs and remain archived.` });
      }
    }
    return holds;
  } catch {
    return [{ code: "proof-unavailable", machine, store, root: root === undefined ? null : identity(root, "unknown"),
      needs: "Verify the local upgrade proof and store identity." }];
  }
}
