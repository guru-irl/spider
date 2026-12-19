import { SCHEMA_VERSION } from "../schema-version";
import type { Db } from "../db";
import { parseRoamJson, storeScope } from "./codec";
import { isLedgerEntity } from "./ledger-codec";
import { LEDGER_DESCRIPTORS, ledgerOwnerSql } from "./ledger-descriptors";
import { inspectRoamLayoutV15 } from "./ledger-layout";
import type { Change, JsonObject, LedgerChange, StoreKey } from "./types";

export function isLedgerChange(change: Change): change is LedgerChange {
  return isLedgerEntity(change.entity);
}

export function assertImportStore(db: Db, key: StoreKey): void {
  if (db.pragma("user_version") !== SCHEMA_VERSION) throw new Error("Expected a schema 15 store");
  if (!inspectRoamLayoutV15(db, storeScope(key)).captureSafe) throw new Error("Unsafe schema 15 store");
  if (db.pragma("foreign_keys") !== 1) throw new Error("Ledger import requires foreign keys");
}

/** A loser still enters durable history. Bind it to independently owned data
 * without attempting a mutable transition or disturbing a local draft. */
export function assertLedgerLoser(db: Db, change: LedgerChange, key: StoreKey, maxPriorEpoch: number): void {
  const d = LEDGER_DESCRIPTORS[change.entity];
  const live = db.prepare(`SELECT ${d.columns.join(",")} FROM ${d.table} WHERE ${d.key}=?`).get(change.rowKey) as JsonObject | undefined;
  const prior = db.prepare(`SELECT body_json,writer_session,writer_epoch FROM roam_changes WHERE entity=? AND row_key=? AND op='put'
    ORDER BY hlc_ms DESC,hlc_count DESC,origin_machine DESC,origin_stream DESC LIMIT 1`)
    .get(change.entity, change.rowKey) as { body_json: string; writer_session: string; writer_epoch: number } | undefined;
  const old = live ?? (prior && parseRoamJson(prior.body_json) as JsonObject);
  if (!old || (prior && (prior.writer_session !== change.writerSession || prior.writer_epoch < 1 || prior.writer_epoch > maxPriorEpoch)) ||
      (change.body && d.immutable.some(column => old[column] !== change.body![column]))) {
    throw new Error("Unproved Ledger history identity");
  }
  const source = d.immutable.map(column => `? AS ${column}`).join(",");
  if (!db.prepare(`SELECT 1 FROM (SELECT ${source}) source WHERE ${ledgerOwnerSql(d.owner, "source", "project")}=?
    AND ${ledgerOwnerSql(d.owner, "source", "session_id")}=?`).get(...d.immutable.map(c => old[c]), key, change.writerSession)) {
    throw new Error("Unproved Ledger history owner");
  }
}
