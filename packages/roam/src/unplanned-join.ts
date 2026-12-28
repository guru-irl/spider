import { openDbReadOnly, type Db } from "@spider/db-core";
import { isRoamUuid, parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, isPlanned, readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import type { SessionStart } from "@spider/db-core/roam/export";
import { isDeepStrictEqual } from "node:util";
import { assertDispatch } from "./peer-policy";
import { assertPeerAdmitted, sealedThrough, upgradePlan } from "./ledger-upgrade-sync";
import { MoveRefusal } from "./relocate/logical-path";
import { callV0 } from "./relocate/peer-call";
import type { Operation, Peer, RoamConfig, Transport } from "./contracts";
import type { PeerState, PendingBatch } from "./peer-state";

const pairName = (machine: MachineId, key: StoreKey) => JSON.stringify([machine, key]);

/** Only a completed join lets the hub exchange an unplanned store. A peer's own claim does not. */
export function isJoinedPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): boolean {
  return readLocal<{ stream?: unknown }>(globalDb, "unplanned-pair", pairName(machine, key))?.stream === stream;
}

export function repoStartNeeded(globalDb: Db, key: StoreKey): boolean {
  if (storeScope(key) !== "repo") return false;
  const link = readStoreLink(globalDb, key);
  if (!link || !localEntries<{ stream?: string }>(globalDb, "unplanned-pair").some(entry => {
    const pair = JSON.parse(entry.key) as unknown;
    return Array.isArray(pair) && pair[1] === key && entry.value?.stream === link.streamId;
  })) return false;
  const db = openLinkedStore(globalDb, link, openDbReadOnly);
  try { assertPlannedStore(globalDb, key, db); return sealedThrough(db) > 0; }
  finally { db.close(); }
}

type Receiver = { stream: string; instance: string };
type Pair = { stream: string; sessions?: Record<string, SessionStart>; cursor?: number; receiver?: Receiver };
const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function pair(globalDb: Db, machine: MachineId, key: StoreKey): Pair | undefined {
  return readLocal<Pair>(globalDb, "unplanned-pair", pairName(machine, key));
}
function transaction<T>(db: Db, work: () => T): T {
  return db.raw.inTransaction ? work() : db.raw.transaction(work).immediate();
}

export function recordJoinedPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string, through = 0, receiver?: Receiver): void {
  if (!natural(through)) throw new Error("Invalid joined cursor");
  transaction(globalDb, () => {
    const old = pair(globalDb, machine, key);
    const same = old?.stream === stream && (!receiver || !old.receiver || isDeepStrictEqual(old.receiver, receiver));
    const next = same ? { ...old, ...(receiver && { receiver }) }
      : { stream, sessions: {}, cursor: through, ...(receiver && { receiver }) };
    writeLocal(globalDb, "unplanned-pair", pairName(machine, key), next);
  });
}

export function admittedSessions(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): Readonly<Record<string, SessionStart>> | null {
  const saved = pair(globalDb, machine, key);
  if (!saved || saved.sessions === undefined) return null;
  const plan = upgradePlan(globalDb);
  if (plan && isPlanned(plan, machine, key)) return null;
  if (saved.stream !== stream) throw new Error("Joined sender stream changed");
  if (!saved.sessions || typeof saved.sessions !== "object" || Array.isArray(saved.sessions) ||
      Object.entries(saved.sessions).some(([root, start]) => !root || !start || !natural(start.rows) || !natural(start.ledger)))
    throw new Error("Invalid session admissions");
  return saved.sessions;
}

export function sessionFilterIdentity(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): string | undefined {
  if (admittedSessions(globalDb, machine, key, stream) === null) return;
  const saved = pair(globalDb, machine, key)!;
  return JSON.stringify([stream, saved.receiver ?? null]);
}

export function notePairCursor(globalDb: Db, machine: MachineId, key: StoreKey, stream: string, through: number): void {
  if (!natural(through)) throw new Error("Invalid joined cursor");
  transaction(globalDb, () => {
    const saved = pair(globalDb, machine, key);
    if (!saved || saved.stream !== stream || saved.sessions === undefined) return;
    if (!natural(saved.cursor)) throw new Error("Invalid joined cursor");
    if (through > saved.cursor) writeLocal(globalDb, "unplanned-pair", pairName(machine, key), { ...saved, cursor: through });
  });
}

function pendingBefore(globalDb: Db, machine: MachineId, key: StoreKey, stream: string, before: number): boolean {
  const state = readLocal<{ pending?: Record<string, { after?: unknown; batch?: { header?: { senderStream?: unknown; through?: unknown } } | null }> }>(globalDb, "sync-peer", machine);
  if (state && (!state.pending || typeof state.pending !== "object" || Array.isArray(state.pending))) return false;
  const pending = state?.pending?.[`push:${key}`];
  if (!pending) return true;
  const header = pending.batch?.header;
  return !!header && header.senderStream === stream && natural(pending.after) && natural(header.through) &&
    pending.after <= header.through && header.through <= before;
}

export function startReusable({ globalDb, machine, key, stream }: { globalDb: Db; machine: MachineId; key: StoreKey; stream: string }): (start: SessionStart) => boolean {
  return start => {
    if (!start || !natural(start.rows) || !natural(start.ledger)) return false;
    const saved = pair(globalDb, machine, key);
    if (saved && saved.sessions === undefined) return false;
    if (admittedSessions(globalDb, machine, key, stream) === null) return true;
    if (!saved) throw new Error("Joined pair disappeared");
    const before = Math.min(start.rows, start.ledger);
    if (!natural(saved.cursor) || saved.cursor > before) return false;
    return pendingBefore(globalDb, machine, key, stream, before);
  };
}

function legacySessions(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): Record<string, SessionStart> {
  const link = readStoreLink(globalDb, key);
  if (!link || link.streamId !== stream) throw new Error("Joined source identity changed");
  const local = openLinkedStore(globalDb, link, openDbReadOnly);
  try {
    const identity = readScopedStoreIdentity(local);
    if (identity.store.stream !== stream || identity.store.storeKey !== key || identity.store.machineId !== link.machineId)
      throw new Error("Joined source identity changed");
    const home = globalDb.prepare(`SELECT 1 FROM session_homes WHERE session_id=? AND machine_id=? UNION ALL
      SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key=? AND op='put'
        AND json_extract(coalesce(wire_json,body_json),'$.machine_id')=? LIMIT 1`);
    const sessions: Record<string, SessionStart> = Object.create(null);
    for (const row of local.prepare(`SELECT id FROM sessions WHERE parent_session_id IS NULL UNION
      SELECT row_key AS id FROM roam_changes WHERE entity='sessions' ORDER BY id`).iterate() as IterableIterator<{ id: string }>) {
      if (home.get(row.id, machine, row.id, machine)) {
        sessions[row.id] = { rows: 0, ledger: 0 };
      }
    }
    return sessions;
  } finally { local.close(); }
}

/** Run while the peer's sync queue is held, so an old active push has settled. */
export function convertLegacyPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): PendingBatch | null {
  return transaction(globalDb, () => {
    const saved = pair(globalDb, machine, key);
    const plan = upgradePlan(globalDb);
    if (!saved || plan && isPlanned(plan, machine, key)) return null;
    if (saved.stream !== stream) throw new Error("Joined sender stream changed");
    if (saved.sessions !== undefined) return null;
    if (saved.cursor !== undefined && !natural(saved.cursor)) throw new Error("Invalid joined cursor");
    const sessions = legacySessions(globalDb, machine, key, stream);
    const state = readLocal<PeerState>(globalDb, "sync-peer", machine);
    if (state && (!state.pending || typeof state.pending !== "object" || Array.isArray(state.pending))) throw new Error("Invalid peer sync state");
    const name = `push:${key}`, pending = state?.pending[name] ?? null;
    writeLocal(globalDb, "unplanned-pair", pairName(machine, key), { ...saved, sessions, cursor: saved.cursor ?? 0 });
    if (state && pending) {
      delete state.pending[name];
      writeLocal(globalDb, "sync-peer", machine, state);
    }
    return pending;
  });
}

export function admitSession(globalDb: Db, machine: MachineId, key: StoreKey, stream: string, root: string, start: SessionStart): "admitted" | "consumed" {
  if (!root || !natural(start.rows) || !natural(start.ledger)) throw new Error("Invalid session admission");
  return transaction(globalDb, () => {
    const saved = pair(globalDb, machine, key);
    const plan = upgradePlan(globalDb);
    if (!saved || plan && isPlanned(plan, machine, key)) return "admitted";
    if (saved.stream !== stream) throw new Error("Joined sender stream changed");
    if (saved.sessions === undefined) throw new Error("Legacy pair must be converted before the start");
    const sessions = admittedSessions(globalDb, machine, key, stream);
    if (sessions === null || Object.hasOwn(sessions, root)) return "admitted";
    if (!startReusable({ globalDb, machine, key, stream })(start)) return "consumed";
    writeLocal(globalDb, "unplanned-pair", pairName(machine, key), { ...saved, sessions: { ...sessions, [root]: start } });
    return "admitted";
  });
}

export async function assertPeerFiltersSessions(peer: Peer, transport: Transport, config: RoamConfig, repoStart = false): Promise<void> {
  if (!config.enabled || config.role !== "hub" || !config.peers.some(known => isDeepStrictEqual(known, peer)))
    throw new Error("Session filtering requires an enrolled peer");
  assertDispatch(config, peer);
  const handle = await transport.resolve(peer);
  if (!isDeepStrictEqual(handle, peer)) throw new Error("Peer identity changed");
  const reply = await callV0(transport, handle, { version: 1, kind: "hello" }, { controlMs: config.limits.controlMs, replyBytes: config.limits.replyBytes });
  if (!reply.ok || reply.value.machineId !== peer.machineId) throw new Error("Peer hello identity could not be verified");
  if (reply.value.sessionFilterV1 !== 1 || repoStart && reply.value.repoMemoryStartV1 !== true)
    throw new MoveRefusal("home-unavailable", `${peer.alias} has to be updated first`);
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
  await assertPeerFiltersSessions(peer, transport, config, storeScope(key) === "repo" && (args.through as number) > 0);
  const operation: Operation = { id: operationId, kind: "join-unplanned", machineId: peer.machineId, expectedEpoch: null, args };
  const handle = await transport.resolve(peer);
  if (!isDeepStrictEqual(handle, peer)) throw new Error("Peer identity changed");
  const bytes = await transport.exec(handle, ["roam", "agent", JSON.stringify(operation)],
    { timeoutMs: config.limits.controlMs, maxBytes: config.limits.replyBytes });
  if (!Buffer.isBuffer(bytes) || bytes.length > config.limits.replyBytes) throw new Error("Invalid join reply");
  const reply = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as
    { code?: unknown; operationId?: unknown; reason?: unknown; value?: { storeKey?: unknown; through?: unknown; receiverStream?: unknown; receiverInstance?: unknown } };
  if (reply?.operationId === operationId && (reply.code === 1 || reply.code === 2 || reply.code === 3))
    throw new MoveRefusal("home-unavailable", reply.code === 1 && reply.reason === "registered-store-unavailable"
      ? "The destination has a registered store with a conflicting or unverified identity."
      : "The destination refused to establish a receiving store. Check its roaming setup before retrying.");
  if (reply?.code !== 0 || reply.operationId !== operationId || reply.value?.storeKey !== key || reply.value?.through !== args.through ||
      !isRoamUuid(reply.value.receiverStream) ||
      typeof reply.value.receiverInstance !== "string" || !/^[a-f0-9]{64}$/.test(reply.value.receiverInstance))
    throw new Error("Unplanned receiver was not established");
  const current = readStoreLink(globalDb, key);
  if (!current || !isDeepStrictEqual(current, link)) throw new Error("Hub store link changed");
  const checked = openLinkedStore(globalDb, current, openDbReadOnly);
  try { if (readScopedStoreIdentity(checked).instance !== args.instance) throw new Error("Hub store identity changed"); }
  finally { checked.close(); }
  recordJoinedPair(globalDb, peer.machineId, key, args.stream as string, args.through as number,
    { stream: reply.value.receiverStream, instance: reply.value.receiverInstance });
  return { through: args.through as number, warning: "Rows at or below the sealed cut are not sent to this receiver; later changes sync normally." };
}
