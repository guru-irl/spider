import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { ensurePrivateStoreLink, readBoxBirth } from "@spider/db-core/roam/repo-map";
import { scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { openLinkedStore, readFolderAssociation, readStoreLink, verifyAssociatedFolder, verifyStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, readBinding, readUpgrade, recordHubUnplanned } from "@spider/db-core/roam/upgrade-state";
import type { JsonObject, StoreKey } from "@spider/db-core/roam/types";
import { isDeepStrictEqual } from "node:util";
import type { Operation, RoamConfig } from "./contracts";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { validBirthGrant, type BirthGrant } from "./unplanned-join";

type Join = { storeKey: StoreKey; sourceMachine: string; stream: string; instance: string; through: number; generation: string; manifest: string };
type BirthReceipt = { hub: string; generation: string; manifest: string; id: string; birth: BirthGrant };

/** A local creation proves ownership, not permission to replicate. */
export function boxBirthAuthorization(globalDb: Db, config: RoamConfig, key: StoreKey, store: Db):
  { identity: string; root: string } | undefined {
  const marker = readLocal(globalDb, "box-birth", key);
  const stamp = readLocal(store, "box-birth", key);
  const grant = readLocal<BirthReceipt>(globalDb, "box-birth-grant", key);
  if (marker === undefined && grant === undefined && stamp === undefined) return;
  if (marker === undefined || !isDeepStrictEqual(marker, stamp)) throw new Error("Box birth stamp is missing or changed");
  const receipt = readLocal<{ id: string; join: Join }>(globalDb, "unplanned-join", key);
  const binding = readBinding(globalDb), proof = readUpgrade(globalDb), join = receipt?.join;
  if (config.role !== "box" || !grant || !validBirthGrant(grant.birth) || !receipt || !join ||
      Object.keys(grant).sort().join() !== "birth,generation,hub,id,manifest" ||
      Object.keys(join).sort().join() !== "generation,instance,manifest,sourceMachine,storeKey,stream,through" ||
      !binding || binding.hub !== config.hubMachineId || !("manifest" in proof) ||
      grant.hub !== binding.hub || grant.generation !== binding.generation || grant.manifest !== proof.manifest ||
      grant.id !== receipt.id || join.storeKey !== key || join.sourceMachine !== grant.hub || join.generation !== grant.generation ||
      join.manifest !== grant.manifest || join.through !== 0 || !isRoamUuid(join.stream) ||
      typeof join.instance !== "string" || !/^[a-f0-9]{64}$/.test(join.instance)) throw new Error("Box birth permission is incomplete");
  checkBirthIdentity(globalDb, config, key, grant.birth);
  assertPlannedStore(globalDb, key, store);
  const cursor = store.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(join.sourceMachine, join.stream);
  if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Box birth cursor is missing");
  return { identity: JSON.stringify([grant, join]), root: grant.birth.root };
}

function checkBirthIdentity(globalDb: Db, config: RoamConfig, key: StoreKey, birth: BirthGrant): void {
  const saved = readBoxBirth(globalDb, key), link = verifyStoreLink(globalDb, key);
  if (!saved || saved.machine !== config.machineId || saved.key !== key || saved.stream !== birth.stream ||
      saved.instance !== birth.instance || saved.nonce !== birth.nonce || saved.file !== link.file ||
      link.storage !== "private" || link.streamId !== birth.stream || scopedFileIdentity(link.file).instance !== birth.instance)
    throw new Error("Box birth identity changed");
  const db = openLinkedStore(globalDb, link, openDbReadOnly);
  try { if (!isDeepStrictEqual(readLocal(db, "box-birth", key), saved)) throw new Error("Box birth stamp changed"); }
  finally { db.close(); }
}

function checkBirthRoot(globalDb: Db, config: RoamConfig, key: StoreKey, birth: BirthGrant): void {
  const location = globalDb.prepare("SELECT cwd,home_json,stores_json FROM roam_locations WHERE session_id=?").get(birth.root) as
    { cwd: string | null; home_json: string | null; stores_json: string } | undefined;
  if (!location?.cwd || location.home_json !== null || globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get(birth.root) ||
      globalDb.prepare("SELECT 1 FROM roam_home_actions WHERE session_id=?").get(birth.root) ||
      globalDb.prepare("SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key=?").get(birth.root))
    throw new Error("Box birth root already has a home");
  const folder = readFolderAssociation(globalDb, location.cwd);
  const stores: unknown = JSON.parse(location.stores_json);
  if (!folder || !Array.isArray(stores) || !stores.includes(folder.worktreeKey) ||
      key !== folder.worktreeKey && key !== folder.repoKey) throw new Error("Box birth folder pair changed");
  verifyAssociatedFolder(folder);
  verifyStoreLink(globalDb, folder.repoKey);
  const work = openLinkedStore(globalDb, verifyStoreLink(globalDb, folder.worktreeKey), openDbReadOnly);
  try {
    const root = work.prepare(`SELECT s.parent_session_id,s.origin_machine,r.epoch,r.state,r.move_id,r.freeze_seq
      FROM sessions s JOIN roam_sessions r ON r.session_id=s.id WHERE s.id=?`).get(birth.root) as
      { parent_session_id: string | null; origin_machine: string; epoch: number; state: string; move_id: string | null; freeze_seq: number | null } | undefined;
    if (!root || root.parent_session_id !== null || root.origin_machine !== config.machineId || root.epoch !== 1 ||
        root.state !== "active" || root.move_id !== null || root.freeze_seq !== null) throw new Error("Box birth root is not an active local session");
  } finally { work.close(); }
}

function receiveBirth(globalDb: Db, config: RoamConfig, key: StoreKey, join: Join, id: string, birth: BirthGrant): void {
  if (join.through !== 0 || !/^v0-[A-Za-z0-9._-]{1,120}$/.test(id)) throw new Error("Invalid birth join");
  checkBirthIdentity(globalDb, config, key, birth);
  const receipt = { id, join }, grant: BirthReceipt = { hub: join.sourceMachine, generation: join.generation, manifest: join.manifest, id, birth };
  const old = readLocal(globalDb, "unplanned-join", key), oldGrant = readLocal(globalDb, "box-birth-grant", key);
  if (old !== undefined) {
    if (!isDeepStrictEqual(old, receipt) || !isDeepStrictEqual(oldGrant, grant)) throw new Error("Conflicting birth receipt");
    const db = openLinkedStore(globalDb, verifyStoreLink(globalDb, key), openDbReadOnly);
    try {
      assertPlannedStore(globalDb, key, db);
      const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(join.sourceMachine, join.stream);
      if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Birth cursor is missing");
    } finally { db.close(); }
    return;
  }
  if (oldGrant !== undefined) throw new Error("Birth receipt is missing");
  checkBirthRoot(globalDb, config, key, birth);
  const link = verifyStoreLink(globalDb, key);
  const db = openLinkedStore(globalDb, link, file => openDb(file, { fileMustExist: true }));
  try {
    if (readUpgrade(db).kind !== "fresh") throw new Error("Box birth is not a fresh local store");
    db.raw.transaction(() => {
      const cursors = db.prepare("SELECT peer_machine,peer_stream,last_seq FROM roam_cursors WHERE peer_machine<>''").all() as
        { peer_machine: string; peer_stream: string; last_seq: number }[];
      if (cursors.some(cursor => cursor.peer_machine !== join.sourceMachine || cursor.peer_stream !== join.stream || cursor.last_seq !== 0) ||
          db.prepare("SELECT 1 FROM roam_receipts LIMIT 1").get()) throw new Error("Box birth already has remote history");
      db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,0) ON CONFLICT DO NOTHING")
        .run(join.sourceMachine, join.stream);
    }).immediate();
    if (storeScope(key) === "repo") enableMemoryCapture(db, key);
  } finally { db.close(); }
  recordHubUnplanned(globalDb, key, { hub: config.hubMachineId, instance: birth.instance, stream: birth.stream, file: link.file });
  writeLocal(globalDb, "box-birth-grant", key, grant);
  writeLocal(globalDb, "unplanned-join", key, receipt);
}

export function receiveUnplannedJoin(globalDb: Db, config: RoamConfig, operation: Operation): JsonObject {
  const args = operation.args as unknown as Join & { birth?: unknown };
  const { birth, ...join } = args;
  return withStoreLinkFence(globalDb, () => {
    const binding = readBinding(globalDb), proof = readUpgrade(globalDb);
    if (!config.enabled || config.role !== "box" || operation.machineId !== config.machineId || operation.expectedEpoch !== null ||
        Object.keys(join).sort().join() !== "generation,instance,manifest,sourceMachine,storeKey,stream,through" ||
        !binding || binding.hub !== config.hubMachineId || join.sourceMachine !== binding.hub ||
        binding.generation !== join.generation || !("manifest" in proof) || proof.manifest !== join.manifest ||
        proof.scope !== "global" || proof.machine !== config.machineId || !isRoamUuid(join.stream) ||
        typeof join.instance !== "string" || !/^[a-f0-9]{64}$/.test(join.instance) ||
        !Number.isSafeInteger(join.through) || join.through < 0 || storeScope(join.storeKey) === "global" ||
        (birth !== undefined && !validBirthGrant(birth)) || Object.keys(args).length !== Object.keys(join).length + (birth === undefined ? 0 : 1)) {
      throw new Error("Invalid unplanned join");
    }
    const key = join.storeKey, receipt = { id: operation.id, join }, prior = readStoreLink(globalDb, key);
    if (birth !== undefined) receiveBirth(globalDb, config, key, join, operation.id, birth as BirthGrant);
    else if (prior) {
      if (!isDeepStrictEqual(readLocal(globalDb, "unplanned-join", key), receipt)) throw new Error("Store is already linked");
      const db = openLinkedStore(globalDb, prior, openDbReadOnly);
      try {
        assertPlannedStore(globalDb, key, db);
        const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(join.sourceMachine, join.stream);
        if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < join.through) throw new Error("Join cursor is missing");
      } finally { db.close(); }
    } else {
      if (readLocal(globalDb, "unplanned-join", key) !== undefined) throw new Error("Committed join link is missing");
      const link = ensurePrivateStoreLink(globalDb, key, config.machineId, receipt);
      recordHubUnplanned(globalDb, key, { hub: config.hubMachineId, instance: scopedFileIdentity(link.file).instance,
        stream: link.streamId, file: link.file });
      writeLocal(globalDb, "unplanned-join", key, receipt);
    }
    const link = readStoreLink(globalDb, key);
    if (!link) throw new Error("Joined store link is missing");
    return { storeKey: key, through: join.through, receiverStream: link.streamId, receiverInstance: scopedFileIdentity(link.file).instance };
  });
}
