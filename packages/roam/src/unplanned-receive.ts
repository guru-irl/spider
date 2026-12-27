import { openDbReadOnly, type Db } from "@spider/db-core";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { ensurePrivateStoreLink } from "@spider/db-core/roam/repo-map";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { openLinkedStore, readStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, readBinding, readUpgrade, recordHubUnplanned } from "@spider/db-core/roam/upgrade-state";
import type { JsonObject, StoreKey } from "@spider/db-core/roam/types";
import { isDeepStrictEqual } from "node:util";
import type { Operation, RoamConfig } from "./contracts";

type Join = { storeKey: StoreKey; sourceMachine: string; stream: string; instance: string; through: number; generation: string; manifest: string };

export function receiveUnplannedJoin(globalDb: Db, config: RoamConfig, operation: Operation): JsonObject {
  const join = operation.args as unknown as Join;
  return withStoreLinkFence(globalDb, () => {
    const binding = readBinding(globalDb), proof = readUpgrade(globalDb);
    if (!config.enabled || config.role !== "box" || operation.machineId !== config.machineId || operation.expectedEpoch !== null ||
        Object.keys(join).sort().join() !== "generation,instance,manifest,sourceMachine,storeKey,stream,through" ||
        !binding || binding.hub !== config.hubMachineId || join.sourceMachine !== binding.hub ||
        binding.generation !== join.generation || !("manifest" in proof) || proof.manifest !== join.manifest ||
        proof.scope !== "global" || proof.machine !== config.machineId || !isRoamUuid(join.stream) ||
        typeof join.instance !== "string" || !/^[a-f0-9]{64}$/.test(join.instance) ||
        !Number.isSafeInteger(join.through) || join.through < 0 || storeScope(join.storeKey) === "global") {
      throw new Error("Invalid unplanned join");
    }
    const key = join.storeKey, receipt = { id: operation.id, join }, prior = readStoreLink(globalDb, key);
    if (prior) {
      if (!isDeepStrictEqual(readLocal(globalDb, "unplanned-join", key), receipt)) throw new Error("Store is already linked");
      const db = openLinkedStore(globalDb, prior, openDbReadOnly);
      try {
        assertPlannedStore(globalDb, key, db);
        const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(join.sourceMachine, join.stream);
        if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < join.through) throw new Error("Join cursor is missing");
      } finally { db.close(); }
    } else {
      if (readLocal(globalDb, "unplanned-join", key) !== undefined) throw new Error("Committed join link is missing");
      ensurePrivateStoreLink(globalDb, key, config.machineId, receipt);
    }
    const link = readStoreLink(globalDb, key);
    if (!link) throw new Error("Joined store link is missing");
    const receiver = openLinkedStore(globalDb, link, openDbReadOnly);
    try {
      const instance = readScopedStoreIdentity(receiver).instance;
      if (!prior) {
        recordHubUnplanned(globalDb, key, { hub: config.hubMachineId, instance, stream: link.streamId, file: link.file });
        writeLocal(globalDb, "unplanned-join", key, receipt);
      }
      return { storeKey: key, through: join.through, receiverStream: link.streamId, receiverInstance: instance };
    } finally { receiver.close(); }
  });
}
