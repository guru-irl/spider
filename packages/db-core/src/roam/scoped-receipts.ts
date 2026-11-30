import type { Db } from "../db";
import { parseRoamJson } from "./codec";
import type { ScopedIntent, ScopedPresentReceiver } from "./scoped-types";

export type ScopedReceipt = { intent: ScopedIntent; receiver: ScopedPresentReceiver; cut: number; sha256: string };

export function readScopedReceipt(db: Db, operationId: string): ScopedReceipt | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'roam_scoped_receipts'").get()) return null;
  const row = db.prepare("SELECT receipt_json FROM roam_scoped_receipts WHERE operation_id = ?").get(operationId) as { receipt_json: string } | undefined;
  return row ? parseRoamJson(row.receipt_json) as ScopedReceipt : null;
}

/** A successful scoped store transaction owns the first creation of this table. */
export function writeScopedReceipt(db: Db, receipt: ScopedReceipt): void {
  if (!db.raw.inTransaction) throw new Error("Scoped receipt requires the apply transaction");
  db.exec("CREATE TABLE IF NOT EXISTS roam_scoped_receipts(operation_id TEXT PRIMARY KEY NOT NULL, receipt_json TEXT NOT NULL)");
  db.prepare("INSERT INTO roam_scoped_receipts(operation_id, receipt_json) VALUES (?, ?)")
    .run(receipt.intent.operationId, JSON.stringify(receipt));
}
