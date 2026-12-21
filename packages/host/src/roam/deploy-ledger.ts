import { createLedgerMigration, type LedgerBindings, type Migration } from "@spider/roam/deploy-ledger";

/** Selection alone does not grant an approval or start a deployment. */
export function selectLedgerMigration(id:string|undefined,bindings:LedgerBindings):Migration|undefined {
  if (id === undefined) return undefined;
  if (id !== "ledger-v15") throw Error("unsupported-migration");
  return createLedgerMigration(bindings);
}
