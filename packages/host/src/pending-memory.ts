import { dirname } from "node:path";
import type { Db } from "@spider/db-core";
import { listPending, memoryOrigin, type MemoryRecord, type MemoryScope } from "@spider/memory";
import type { RoamConfig } from "@spider/roam/contracts";
import { readLocalIdentity } from "@spider/roam/runtime";
import { enrolledPeerAlias } from "./roam/machine-alias";

export function memoryOriginLabels(globalDb: Db): (machineId: string) => string {
  const root = dirname(globalDb.raw.name);
  let config: RoamConfig | null | undefined;
  return machineId => {
    if (config === undefined) {
      try { config = readLocalIdentity(root); }
      catch { config = null; } // A missing enrollment must not hide a peer origin.
    }
    const alias = config ? enrolledPeerAlias(config, machineId) : undefined;
    return alias?.replace(/[\p{C}\u2028\u2029]/gu, "?").slice(0, 255) ?? machineId;
  };
}

export function listPendingWithOrigin(db: Db, scope: MemoryScope, label: (machineId: string) => string): Array<MemoryRecord & { origin?: string }> {
  const pending = db.raw.transaction(() => listPending(db, scope).map(record => ({
    record, origin: memoryOrigin(db, scope, record.uuid),
  })))();
  return pending.map(({ record, origin }) => origin === "local" ? record : { ...record, origin: label(origin) });
}
