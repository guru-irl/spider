import { openDbReadOnly, type Db } from "@spider/db-core";
import { dirname, join as joinPath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadConfig } from "./config";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import { readLocal } from "@spider/db-core/roam/local-state";
import { readBoxBirth } from "@spider/db-core/roam/repo-map";
import { openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import type { StoreKey } from "@spider/db-core/roam/types";
import type { RoamConfig } from "./contracts";

type Birth = { root: string; stream: string; instance: string; nonce: string };
type Grant = { hub: string; generation: string; manifest: string; id: string; birth: Birth };
type Join = { storeKey: StoreKey; sourceMachine: string; stream: string; instance: string; through: number; generation: string; manifest: string };
type Config = Pick<RoamConfig, "enabled" | "role" | "machineId" | "hubMachineId">;

function validBirth(value: unknown): value is Birth {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const birth = value as Birth;
  return Object.keys(birth).sort().join() === "instance,nonce,root,stream" &&
    typeof birth.root === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(birth.root) &&
    isRoamUuid(birth.stream) && isRoamUuid(birth.nonce) && typeof birth.instance === "string" && /^[a-f0-9]{64}$/.test(birth.instance);
}

/** Return undefined for an ordinary store; a born store needs every piece of its hub permission. */
export function boxBirthAuthorization(globalDb: Db | undefined, config: Config | undefined, key: StoreKey, store?: Db):
  { identity: string; root: string } | undefined {
  const marker = globalDb && readLocal(globalDb, "box-birth", key);
  const grant = globalDb && readLocal<Grant>(globalDb, "box-birth-grant", key);
  const stamp = store && readLocal(store, "box-birth", key);
  const pending = store && readLocal(store, "box-birth-pending", key);
  if (marker === undefined && grant === undefined && stamp === undefined && pending === undefined) return;
  if (!globalDb || marker === undefined || !grant || !validBirth(grant.birth)) throw new Error("Box birth permission is incomplete");
  const birth = readBoxBirth(globalDb, key);
  const receipt = readLocal<{ id: string; join: Join & { birth: Birth } }>(globalDb, "unplanned-join", key);
  const binding = readBinding(globalDb), proof = readUpgrade(globalDb), join = receipt?.join;
  const role = readLocal<{ version: number; role: string; machineId: string; hubMachineId: string }>(globalDb, "machine-role", "local");
  const configured = loadConfig(joinPath(dirname(globalDb.raw.name), "roam", "config.json"));
  if (!birth || !receipt || !join || !binding || !("manifest" in proof) || proof.scope !== "global" ||
      !role || role.version !== 1 || role.role !== "box" || role.machineId !== birth.machine || role.hubMachineId !== binding.hub ||
      !configured.enabled || configured.role !== "box" || configured.machineId !== role.machineId || configured.hubMachineId !== role.hubMachineId ||
      config && (!config.enabled || config.role !== "box" || config.machineId !== role.machineId || config.hubMachineId !== role.hubMachineId) ||
      Object.keys(grant).sort().join() !== "birth,generation,hub,id,manifest" ||
      Object.keys(join).sort().join() !== "birth,generation,instance,manifest,sourceMachine,storeKey,stream,through" ||
      !isDeepStrictEqual(join.birth, grant.birth) ||
      grant.hub !== binding.hub || grant.generation !== binding.generation || grant.manifest !== proof.manifest ||
      grant.id !== receipt.id || typeof grant.id !== "string" || !/^v0-[A-Za-z0-9._-]{1,120}$/.test(grant.id) ||
      grant.birth.stream !== birth.stream || grant.birth.instance !== birth.instance || grant.birth.nonce !== birth.nonce ||
      join.storeKey !== key || join.sourceMachine !== grant.hub || join.generation !== grant.generation ||
      join.manifest !== grant.manifest || join.through !== 0 || !isRoamUuid(join.stream) ||
      typeof join.instance !== "string" || !/^[a-f0-9]{64}$/.test(join.instance)) throw new Error("Box birth permission is incomplete");
  const link = readStoreLink(globalDb, key);
  if (!link || store && store.raw.name !== link.file) throw new Error("Box birth store changed");
  const checked = store ?? openLinkedStore(globalDb, link, openDbReadOnly);
  try {
    assertPlannedStore(globalDb, key, checked);
    if (!isDeepStrictEqual(readLocal(checked, "unplanned-join", key), receipt)) throw new Error("Box birth local receipt changed");
    const cursor = checked.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(join.sourceMachine, join.stream);
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Box birth cursor is missing");
  } finally { if (!store) checked.close(); }
  return { identity: JSON.stringify([grant, join]), root: grant.birth.root };
}
