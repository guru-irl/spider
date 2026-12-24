import { openDbReadOnly, type Db } from "@spider/db-core";
import { parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, isPlanned, readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { isDeepStrictEqual } from "node:util";
import { assertDispatch } from "./peer-policy";
import { assertPeerAdmitted, sealedThrough, upgradePlan } from "./ledger-upgrade-sync";
import { MoveRefusal } from "./relocate/logical-path";
import type { Operation, Peer, RoamConfig, Transport } from "./contracts";

const pairName = (machine: MachineId, key: StoreKey) => JSON.stringify([machine, key]);

/** Only a completed join lets the hub exchange an unplanned store. A peer's own claim does not. */
export function isJoinedPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): boolean {
  return readLocal<{ stream?: unknown }>(globalDb, "unplanned-pair", pairName(machine, key))?.stream === stream;
}

export function recordJoinedPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): void {
  globalDb.raw.transaction(() => writeLocal(globalDb, "unplanned-pair", pairName(machine, key), { stream })).immediate();
}

export async function joinUnplannedStore(input: { config: RoamConfig; globalDb: Db; peer: Peer; key: StoreKey;
  transport: Transport; operationId: string }): Promise<{ through: number; warning: string }> {
  const { config, globalDb, peer, key, transport, operationId } = input;
  if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || storeScope(key) === "global" ||
      !config.peers.some(known => isDeepStrictEqual(known, peer))) throw new Error("Unplanned join requires an enrolled peer");
  assertDispatch(config, peer);
  assertPeerAdmitted(globalDb, peer.machineId);
  const plan = upgradePlan(globalDb), binding = readBinding(globalDb), proof = readUpgrade(globalDb);
  if (!binding || binding.hub !== config.machineId || !("manifest" in proof)) throw new Error("Hub upgrade binding is unavailable");
  if (plan && isPlanned(plan, peer.machineId, key)) throw new Error("Store pair is planned");
  const link = readStoreLink(globalDb, key);
  if (!link) throw new Error("Missing hub store link");
  const source = openLinkedStore(globalDb, link, openDbReadOnly);
  let args: Operation["args"];
  try {
    assertPlannedStore(globalDb, key, source);
    const { instance, store } = readScopedStoreIdentity(source);
    const through = sealedThrough(source);
    const head = source.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
    if (through > head || source.prepare("SELECT 1 FROM roam_changes WHERE seq>? AND (schema_version<>15 OR entity='todos') LIMIT 1").get(through))
      throw new Error("Store has unsendable history after its sealed position");
    args = { storeKey: key, sourceMachine: config.machineId, stream: store.stream, instance, through,
      generation: binding.generation, manifest: proof.manifest };
  } finally { source.close(); }
  const operation: Operation = { id: operationId, kind: "join-unplanned", machineId: peer.machineId, expectedEpoch: null, args };
  const handle = await transport.resolve(peer);
  if (!isDeepStrictEqual(handle, peer)) throw new Error("Peer identity changed");
  const bytes = await transport.exec(handle, ["roam", "agent", JSON.stringify(operation)],
    { timeoutMs: config.limits.controlMs, maxBytes: config.limits.replyBytes });
  if (!Buffer.isBuffer(bytes) || bytes.length > config.limits.replyBytes) throw new Error("Invalid join reply");
  const reply = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as
    { code?: unknown; operationId?: unknown; reason?: unknown; value?: { storeKey?: unknown; through?: unknown } };
  if (reply?.operationId === operationId && (reply.code === 1 || reply.code === 2 || reply.code === 3))
    throw new MoveRefusal("home-unavailable", reply.code === 1 && reply.reason === "registered-store-unavailable"
      ? "The destination has a registered store with a conflicting or unverified identity."
      : "The destination refused to establish a receiving store. Check its roaming setup before retrying.");
  if (reply?.code !== 0 || reply.operationId !== operationId || reply.value?.storeKey !== key || reply.value?.through !== args.through)
    throw new Error("Unplanned receiver was not established");
  const current = readStoreLink(globalDb, key);
  if (!current || !isDeepStrictEqual(current, link)) throw new Error("Hub store link changed");
  const checked = openLinkedStore(globalDb, current, openDbReadOnly);
  try { if (readScopedStoreIdentity(checked).instance !== args.instance) throw new Error("Hub store identity changed"); }
  finally { checked.close(); }
  recordJoinedPair(globalDb, peer.machineId, key, args.stream as string);
  return { through: args.through as number, warning: "Rows at or below the sealed cut are not sent to this receiver; later changes sync normally." };
}
