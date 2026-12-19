import { lstatSync } from "node:fs";
import type { Db } from "../db";
import { SCHEMA_VERSION } from "../schema-version";
import { scopedFileIdentity } from "./scoped-prefix";
import {
  assertLedgerReady, assertStartupUpgradeSafe, diagnoseSnapshotRoot, LedgerUpgradeHold, readRoot, readUpgrade, type UpgradeHold,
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
      if (!db.raw.readonly || !stat.isFile() || stat.nlink !== 1 || scopedFileIdentity(snapshotSource).instance !== proof.instance) {
        throw Error("Diagnostic source does not match the store");
      }
    }
    const rows = db.prepare("SELECT k FROM main.roam_ledger_upgrade ORDER BY k").all() as { k: string }[];
    const holds: UpgradeHold[] = [];
    for (const row of rows) {
      const key: unknown = JSON.parse(row.k);
      if (!Array.isArray(key) || key[0] !== "root") continue;
      if (key.length !== 3 || typeof key[1] !== "string" || typeof key[2] !== "string") throw Error("Invalid root key");
      if (root !== undefined && key[2] !== root) continue;
      const [_, project, session] = key as [string, string, string];
      let value: ReturnType<typeof readRoot>;
      try { value = readRoot(db, project, session); }
      catch {
        holds.push({ code: "proof-unavailable", machine, store: identity(project, store), root: identity(session, "unknown"),
          needs: "Verify the local root proof and store identity." });
        continue;
      }
      try {
        if (snapshotSource === undefined) {
          assertLedgerReady(db, project, session);
          continue;
        }
        if (diagnoseSnapshotRoot(db, snapshotSource, project, session)) continue;
      } catch (error) {
        if (!(error instanceof LedgerUpgradeHold)) throw error;
      }
      const needs = value.kind === "waiting" && value.expected?.count === 0
        ? "The zero item result is not yet verified; check the home's receipt and local readback."
        : value.kind === "waiting" ? "Await the home's committed readback and required receipts."
        : value.kind === "home" && value.value.count === 0 ? "Verify the home release and receipts for the zero item result."
        : value.kind === "home" ? "Verify the home release and required holder receipts."
        : "Verify native readback and enrollment evidence.";
      holds.push({ code: "ledger-held", machine, store: identity(project, store), root: identity(session, "unknown"), needs });
    }
    return holds;
  } catch {
    return [{ code: "proof-unavailable", machine, store, root: root === undefined ? null : identity(root, "unknown"),
      needs: "Verify the local upgrade proof and store identity." }];
  }
}
