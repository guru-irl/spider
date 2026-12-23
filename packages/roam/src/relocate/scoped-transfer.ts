import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { assertScopedReadBack, type ScopedAdmission } from "@spider/db-core/roam/apply";
import type { ValidatedScopedExchange } from "@spider/db-core/roam/scoped-codec";
import { readScopedReceipt, type ScopedReceipt } from "@spider/db-core/roam/scoped-receipts";
import type { MachineId, ReplicationHome } from "@spider/db-core/roam/types";

export function verifyScopedStoreReceipt(db: Db, exchange: ValidatedScopedExchange, admission: ScopedAdmission & { hubMachine: MachineId; sessionHome(id: string): ReplicationHome }): ScopedReceipt {
  const { intent, cut } = exchange.header;
  const verify = () => {
    const stored = readScopedReceipt(db, intent.operationId);
    if (!stored || !isDeepStrictEqual(stored, { intent, cut, receiver: admission.receiver, sha256: exchange.sha256 }))
      throw new Error("Scoped receipt is not durable");
    assertScopedReadBack(db, exchange, admission);
    return stored;
  };
  return db.raw.inTransaction ? verify() : db.raw.transaction(verify).deferred();
}
