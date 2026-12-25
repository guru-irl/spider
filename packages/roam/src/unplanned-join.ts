import { openDbReadOnly, type Db } from "@spider/db-core";
import { lstatSync, realpathSync } from "node:fs";
import { readBoxLanding, type BoxLanding } from "@spider/db-core/roam/box-landing";
import { isRoamUuid, parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { matchesSavedInodeAtSamePath, openLinkedStore, readFolderAssociation, readStoreLink, verifyAssociatedFolder, verifyStoreLink, type StoreLink } from "@spider/db-core/roam/store-links";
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

export type BirthGrant = { root: string; stream: string; instance: string; nonce: string };
type BirthAdmission = { peer: MachineId; key: StoreKey; birth: BirthGrant; operationId: string;
  hub: MachineId; hubStream: string; hubInstance: string; generation: string; manifest: string; landing: BoxLanding };

const pairName = (machine: MachineId, key: StoreKey) => JSON.stringify([machine, key]);

export function validBirthGrant(value: unknown): value is BirthGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const birth = value as BirthGrant;
  return Object.keys(birth).sort().join() === "instance,nonce,root,stream" &&
    typeof birth.root === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(birth.root) &&
    isRoamUuid(birth.stream) && isRoamUuid(birth.nonce) && typeof birth.instance === "string" && /^[a-f0-9]{64}$/.test(birth.instance);
}

function emptyBirthSource(db: Db): void {
  if (readUpgrade(db).kind !== "fresh" || db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine<>'' LIMIT 1").get())
    throw new Error("Birth landing has prior history");
  const tables = db.prepare(`SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual')
    AND name NOT GLOB 'sqlite_*' AND name NOT IN ('roam_meta','roam_cursors','roam_ledger_upgrade','conversation_meta')`).all() as { name: string }[];
  if (tables.some(({ name }) => db.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get()))
    throw new Error("Birth landing is not empty");
}

function checkLandingStamp(store: Db, key: StoreKey, machine: MachineId, nonce: string): void {
  if (!isDeepStrictEqual(readLocal(store, "native-birth-pending", key), { machine, key, nonce }))
    throw new Error("Native birth publication is unproved");
}

function birthLanding(db: Db, peer: MachineId, key: StoreKey, birth: BirthGrant, link: StoreLink, saved?: BoxLanding): BoxLanding {
  const scope = storeScope(key);
  const reservations = (scope === "worktree" ? [readBoxLanding(db, key)] : localEntries(db, "box-landing")
    .map(row => readBoxLanding(db, row.key as StoreKey)).filter(landing => landing?.stores[1] === key))
    .filter(landing => !saved || isDeepStrictEqual(landing, saved));
  if (reservations.length !== 1) throw new Error("Box birth landing is not unique");
  const landing = reservations[0];
  if (!landing || landing.machine !== peer || landing.session !== birth.root || !landing.state ||
      (scope === "worktree" ? landing.stores[0] !== key || landing.files.worktree !== link.file
        : landing.stores[1] !== key || landing.files.repo !== link.file)) throw new Error("Box birth landing differs from its reservation");
  const folder = readFolderAssociation(db, landing.folder.path);
  if (!folder || folder.path !== landing.folder.path || folder.worktreeKey !== landing.stores[0] || folder.repoKey !== landing.stores[1] ||
      !matchesSavedInodeAtSamePath(landing.folder, folder)) throw new Error("Box birth folder association changed");
  verifyAssociatedFolder(folder);
  const state = lstatSync(landing.state.path, { bigint: true });
  if (!state.isDirectory() || state.isSymbolicLink() || realpathSync(landing.state.path) !== landing.state.path ||
      !matchesSavedInodeAtSamePath(landing.state, state) || (state.mode & 0o022n) !== 0n ||
      typeof process.getuid === "function" && state.uid !== BigInt(process.getuid())) throw new Error("Box birth state folder changed");
  for (const store of landing.stores) if (verifyStoreLink(db, store).storage !== "native") throw new Error("Box birth landing has a non-native store");
  return landing;
}

function noPriorBirthState(db: Db, peer: MachineId, key: StoreKey): void {
  const split = key.lastIndexOf(":"), scope = storeScope(key);
  const mapped = scope === "repo" ? db.prepare("SELECT 1 FROM roam_repo_maps WHERE repo_key=?").get(key.slice(5))
    : db.prepare("SELECT 1 FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(key.slice(9, split), key.slice(split + 1));
  if (mapped || readLocal(db, "mapping-redirect", key) !== undefined ||
      db.prepare("SELECT 1 FROM roam_locations, json_each(stores_json) WHERE value=? LIMIT 1").get(key) ||
      db.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE json_extract(k,'$[1]')=? LIMIT 1").get(key) ||
      localEntries<{ store_key?: string }>(db, "mapping-intent").some(row => row.value?.store_key === key) ||
      localEntries<{ storeKey?: string }>(db, "mapping-failure").some(row => row.value?.storeKey === key) ||
      readLocal(db, "unplanned-join", key) !== undefined ||
      localEntries(db, "unplanned-pair").some(row => { const name = JSON.parse(row.key); return Array.isArray(name) && name[1] === key; }) ||
      localEntries(db, "unplanned-join-operation").some(row => {
        const name = JSON.parse(row.key);
        if (!Array.isArray(name) || name.length !== 2 || name.some(value => typeof value !== "string")) throw new Error("Invalid join operation identity");
        return name[1] === key && name[0] !== peer;
      }) ||
      localEntries<PeerState>(db, "sync-peer").some(({ value }) => !value?.pending || typeof value.pending !== "object" || Array.isArray(value.pending) ||
        Object.entries(value.pending).some(([name, pending]) => name === `push:${key}` || name === `pull:${key}` || pending?.key === key)))
    throw new Error("Birth key has prior roaming state");
}

/** Reserve a proved box birth on the hub before joining it. */
export function admitBoxBirth(db: Db, peer: MachineId, key: StoreKey, birth: BirthGrant, operationId: string): void {
  transaction(db, () => {
    if (!isRoamUuid(peer) || storeScope(key) === "global" || !validBirthGrant(birth) ||
        typeof operationId !== "string" || !/^v0-[A-Za-z0-9._-]{1,120}$/.test(operationId)) throw new Error("Invalid birth admission");
    assertPeerAdmitted(db, peer);
    const plan = upgradePlan(db), binding = readBinding(db), proof = readUpgrade(db);
    if (!plan || !binding || !("manifest" in proof) || binding.hub !== proof.machine || plan.hub !== proof.machine ||
        plan.holders.some(holder => holder.key === key)) throw new Error("Birth key is planned or hub binding is unavailable");
    const link = readStoreLink(db, key);
    if (!link || link.storage !== "native" || link.machineId !== binding.hub) throw new Error("Birth landing is not a native hub link");
    const old = readLocal<BirthAdmission>(db, "box-birth-admission", pairName(peer, key));
    const landing = birthLanding(db, peer, key, birth, link, old?.landing);
    const source = openLinkedStore(db, link, openDbReadOnly);
    let admission: BirthAdmission;
    try {
      assertPlannedStore(db, key, source);
      checkLandingStamp(source, key, binding.hub, landing.nonce);
      const identity = readScopedStoreIdentity(source);
      admission = { peer, key, birth, operationId, hub: binding.hub, hubStream: identity.store.stream,
        hubInstance: identity.instance, generation: binding.generation, manifest: proof.manifest, landing };
      if (old !== undefined) {
        if (!isDeepStrictEqual(old, admission) || !isDeepStrictEqual(readLocal(db, "unplanned-join-operation", pairName(peer, key)), { id: operationId }))
          throw new Error("Conflicting birth admission");
        if (!pair(db, peer, key)) { noPriorBirthState(db, peer, key); emptyBirthSource(source); }
        return;
      }
      if (localEntries(db, "box-birth-admission").some(row => {
        const name = JSON.parse(row.key);
        if (!Array.isArray(name) || name.length !== 2 || name.some(value => typeof value !== "string")) throw new Error("Invalid birth reservation identity");
        return name[1] === key;
      })) throw new Error("Birth key already reserved");
      const saved = readLocal(db, "unplanned-join-operation", pairName(peer, key));
      if (saved !== undefined && !isDeepStrictEqual(saved, { id: operationId })) throw new Error("Conflicting join operation");
      noPriorBirthState(db, peer, key);
      emptyBirthSource(source);
      writeLocal(db, "unplanned-join-operation", pairName(peer, key), { id: operationId });
      writeLocal(db, "box-birth-admission", pairName(peer, key), admission);
    } finally { source.close(); }
  });
}

/** Only a completed join lets the hub exchange an unplanned store. A peer's own claim does not. */
export function isJoinedPair(globalDb: Db, machine: MachineId, key: StoreKey, stream: string): boolean {
  return readLocal<{ stream?: unknown }>(globalDb, "unplanned-pair", pairName(machine, key))?.stream === stream;
}

function assertNoPendingBirth(globalDb: Db, key: StoreKey): void {
  for (const row of localEntries<BirthAdmission>(globalDb, "box-birth-admission")) {
    const name = JSON.parse(row.key);
    if (!Array.isArray(name) || name.length !== 2 || name.some(value => typeof value !== "string")) throw new Error("Invalid birth reservation identity");
    if (name[1] !== key) continue;
    const admission = row.value, existing = pair(globalDb, name[0], key);
    if (!admission || admission.peer !== name[0] || admission.key !== key || !validBirthGrant(admission.birth) ||
        !isDeepStrictEqual(readLocal(globalDb, "unplanned-join-operation", row.key), { id: admission.operationId }) ||
        !existing || existing.stream !== admission.hubStream ||
        !isDeepStrictEqual(existing.receiver, { stream: admission.birth.stream, instance: admission.birth.instance }) ||
        storeScope(key) === "worktree" && !isDeepStrictEqual(existing.sessions?.[admission.birth.root], { rows: 0, ledger: 0 }))
      throw new Error("Box birth join is not committed");
  }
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
    const birth = readLocal<BirthAdmission>(globalDb, "box-birth-admission", pairName(machine, key));
    if (birth !== undefined && (!birth || !validBirthGrant(birth.birth) || birth.peer !== machine || birth.key !== key || birth.birth.root !== root))
      throw new Error("Box birth is already bound to another root");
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

export async function assertPeerFiltersSessions(peer: Peer, transport: Transport, config: RoamConfig): Promise<void> {
  if (!config.enabled || config.role !== "hub" || !config.peers.some(known => isDeepStrictEqual(known, peer)))
    throw new Error("Session filtering requires an enrolled peer");
  assertDispatch(config, peer);
  const handle = await transport.resolve(peer);
  if (!isDeepStrictEqual(handle, peer)) throw new Error("Peer identity changed");
  const reply = await callV0(transport, handle, { version: 1, kind: "hello" }, { controlMs: config.limits.controlMs, replyBytes: config.limits.replyBytes });
  if (!reply.ok || reply.value.machineId !== peer.machineId) throw new Error("Peer hello identity could not be verified");
  if (reply.value.sessionFilterV1 !== 1) throw new MoveRefusal("home-unavailable", `${peer.alias} has to be updated first`);
}

export async function joinUnplannedStore(input: { config: RoamConfig; globalDb: Db; peer: Peer; key: StoreKey;
  transport: Transport; operationId: string; birth?: BirthGrant }): Promise<{ through: number; warning: string }> {
  const { config, globalDb, peer, key, transport, operationId, birth } = input;
  if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || storeScope(key) === "global" ||
      !config.peers.some(known => isDeepStrictEqual(known, peer))) throw new Error("Unplanned join requires an enrolled peer");
  assertDispatch(config, peer);
  assertPeerAdmitted(globalDb, peer.machineId);
  await assertPeerFiltersSessions(peer, transport, config);
  const plan = upgradePlan(globalDb), binding = readBinding(globalDb), proof = readUpgrade(globalDb);
  if (!binding || binding.hub !== config.machineId || !("manifest" in proof)) throw new Error("Hub upgrade binding is unavailable");
  if (plan && isPlanned(plan, peer.machineId, key)) throw new Error("Store pair is planned");
  const savedBirth = readLocal<BirthAdmission>(globalDb, "box-birth-admission", pairName(peer.machineId, key));
  if (birth) {
    if (!savedBirth || !isDeepStrictEqual(savedBirth.birth, birth) || savedBirth.operationId !== operationId)
      throw new Error("Box birth was not admitted");
    admitBoxBirth(globalDb, peer.machineId, key, birth, operationId);
  } else {
    assertNoPendingBirth(globalDb, key);
  }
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
    if (birth) {
      if (!savedBirth || savedBirth.hubStream !== store.stream || savedBirth.hubInstance !== instance || through !== 0)
        throw new Error("Box birth landing identity changed");
      if (!pair(globalDb, peer.machineId, key)) emptyBirthSource(source);
    }
    args = { storeKey: key, sourceMachine: config.machineId, stream: store.stream, instance, through,
      generation: binding.generation, manifest: proof.manifest, ...(birth && { birth: { ...birth } }) };
  } finally { source.close(); }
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
  if (birth && (reply.value.receiverStream !== birth.stream || reply.value.receiverInstance !== birth.instance))
    throw new Error("Box birth receiver identity changed");
  const current = readStoreLink(globalDb, key);
  if (!current || !isDeepStrictEqual(current, link)) throw new Error("Hub store link changed");
  const checked = openLinkedStore(globalDb, current, openDbReadOnly);
  try { if (readScopedStoreIdentity(checked).instance !== args.instance) throw new Error("Hub store identity changed"); }
  finally { checked.close(); }
  const receiver = { stream: reply.value.receiverStream, instance: reply.value.receiverInstance };
  if (birth) {
    transaction(globalDb, () => {
      if (!isDeepStrictEqual(readLocal(globalDb, "box-birth-admission", pairName(peer.machineId, key)), savedBirth) ||
          !isDeepStrictEqual(readLocal(globalDb, "unplanned-join-operation", pairName(peer.machineId, key)), { id: operationId }) ||
          !isDeepStrictEqual(readStoreLink(globalDb, key), link)) throw new Error("Box birth reservation changed");
      const existing = pair(globalDb, peer.machineId, key);
      if (existing && (existing.stream !== args.stream || !isDeepStrictEqual(existing.receiver, receiver) ||
          storeScope(key) === "worktree" && !isDeepStrictEqual(existing.sessions?.[birth.root], { rows: 0, ledger: 0 })))
        throw new Error("Box birth pair changed");
      if (!existing) {
        noPriorBirthState(globalDb, peer.machineId, key);
        const source = openLinkedStore(globalDb, link, openDbReadOnly);
        try { checkLandingStamp(source, key, savedBirth!.hub, savedBirth!.landing.nonce); emptyBirthSource(source); } finally { source.close(); }
      }
      recordJoinedPair(globalDb, peer.machineId, key, args.stream as string, 0, receiver);
      if (storeScope(key) === "worktree" && admitSession(globalDb, peer.machineId, key, args.stream as string, birth.root, { rows: 0, ledger: 0 }) !== "admitted")
        throw new Error("Box birth admission was consumed");
    });
  } else transaction(globalDb, () => {
    assertNoPendingBirth(globalDb, key);
    recordJoinedPair(globalDb, peer.machineId, key, args.stream as string, args.through as number, receiver);
  });
  return { through: args.through as number, warning: "Rows at or below the sealed cut are not sent to this receiver; later changes sync normally." };
}
