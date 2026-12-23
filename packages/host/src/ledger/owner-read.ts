import type { Db } from "@spider/db-core";
import { assertOwner, type Owner } from "@spider/ledger";

/** A grant can be retired after it is issued. Recheck before reading in the same snapshot. */
export function readOwned<T>(db: Db, owner: Owner, read: () => T, assertCurrent?: () => void): T {
  const snapshot = () => {
    assertCurrent?.();
    assertOwner(db, owner);
    const result = read();
    assertCurrent?.();
    return result;
  };
  return db.raw.readonly ? db.raw.transaction(snapshot)() : db.transaction(snapshot)();
}
