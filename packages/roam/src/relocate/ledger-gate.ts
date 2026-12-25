import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDbReadOnly, type Db } from "@spider/db-core";
import { compareHlc } from "@spider/db-core/roam/hlc";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "@spider/db-core/roam/ledger-descriptors";
import { DESCRIPTORS } from "@spider/db-core/roam/descriptors";
import { EVENT_POLICIES } from "@spider/db-core/roam/event-policy";
import { assertLedgerLoser, isLedgerChange } from "@spider/db-core/roam/ledger-import";
import { ledgerImportOwner } from "@spider/db-core/roam/row-authority";
import { canonicalScopedJson, portableEnvelope, readScopedStoreIdentity, scopedChangeDigest, scopedHomeDigest,
  type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import { assertHomeHistory, homeHistory } from "@spider/db-core/roam/upgrade-history";
import { localEntries, readLocal } from "@spider/db-core/roam/local-state";
import { listStoreLinks, openLinkedStore, readFolderAssociation, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { SESSION_ROW_ENTITIES } from "../../../db-core/src/session-row-keys";
import { sessionRowsActive } from "@spider/db-core/roam/layout";
import { readSeedConflict, unresolvedDependencies, verifySeedHistory } from "@spider/db-core/roam/upgrade-readback";
import { assertMoveBinding, assertPlannedStore, isPlanned, isUnprovedSeed, nativeSeedProject, readAck, readPlan, readRelease, readRoot, readUpgrade, saveRelease } from "@spider/db-core/roam/upgrade-state";
import type { Completion, Cut, HomeHistory, Pin, RootProof, Sha, StoreAck } from "@spider/db-core/roam/upgrade-contracts";
import { assertPeerAdmitted, assertReleased, releaseNativeHolder, sealedThrough } from "../ledger-upgrade-sync";
import { admittedSessions } from "../unplanned-join";
import type { ExchangeSeed, GateStage, VerifyLedger } from "../ledger-upgrade-contracts";
import { readPeerReservationDatabase } from "../journal";
import type { Journal, Peer } from "../contracts";
import type { LedgerChange, ReplicationHome, StoreKey } from "@spider/db-core/roam/types";
import type { StoreCut } from "../move-store-cuts";
import type { MovingHome, RelocateHome, RelocateId, RelocateRequest, SettledHome, V0Refusal } from "./types";
import { parseNativeOrigin } from "./journal";
import { nativeOriginRecord } from "./local-records";

export class LedgerRefusal extends Error {
  constructor(readonly refusal: V0Refusal = { code: "home-unavailable", message: "The Ledger home or store proof is incomplete or changed.",
    nextStep: "Run spider roam doctor on the hub and restore the verified stores before retrying." }) { super(); }
}

class OldUnplannedSession extends LedgerRefusal {
  constructor(history = false) { super({ code: "home-unavailable",
    message: history ? "This session has changes from before the upgrade that this machine cannot receive."
      : "This session was in an unplanned folder before the upgrade.",
    nextStep: "Keep the session on its current machine; moving this history to an unplanned store is not supported yet." }); }
}

export interface LedgerAccess {
  journal: Pick<Journal, "read" | "record">;
  movement(id: RelocateId): { source: SettledHome; destination: string; startedAt: number; installed: boolean;
    capture?: readonly StoreCut[]; compareRows?: true };
  syncGlobal(peer: Peer): Promise<void>;
  open(key: StoreKey): Db;
  peer(machine: string): Peer;
  exchange: ExchangeSeed;
}

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new LedgerRefusal();
}

function same(left: unknown, right: unknown): boolean {
  return canonicalScopedJson(left) === canonicalScopedJson(right);
}

function identity(pin: Pin): StoreAck["receiver"] {
  return { kind: "present", instance: pin.instance, store: { machineId: pin.machine, storeKey: pin.key, stream: pin.stream } };
}

const projection = `seq, change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
  writer_session, writer_epoch, schema_version, coalesce(wire_json, body_json) AS portable_json`;

// The latest home and cursor do not identify the original v14 prefix. Preserve
// schema and order, including when later moves append v15 home records.
function writers(globalDb: Db, hub: string, result: Completion, tip: HomeHistory) {
  const chain = homeChain(globalDb, result.root);
  requireProof(same(scopedHomeDigest(chain.slice(0, result.history.count)), result.history) && same(scopedHomeDigest(chain), tip));
  const owners = new Map<number, ReplicationHome>();
  for (const change of chain) {
    const body = change.body;
    requireProof(change.clock.machine === hub && body && body.session_id === result.root && typeof body.epoch === "number" &&
      typeof body.machine_id === "string" && typeof body.updated_at === "number");
    if (body.state === "moving" || body.epoch < result.epoch) continue;
    owners.set(body.epoch, { sessionId: result.root, epoch: body.epoch, machineId: body.machine_id,
      updatedAt: body.updated_at, moveId: typeof body.move_id === "string" ? body.move_id : null });
  }
  if (!chain.length && !result.history.count) owners.set(result.epoch, { sessionId: result.root, epoch: result.epoch,
    machineId: result.home.machine, updatedAt: 0, moveId: null });
  const original = owners.get(result.epoch);
  requireProof(original && typeof original === "object" && original.machineId === result.home.machine);
  return owners;
}

// Reuse the import authority and loser checks. Check persisted versions and
// rows without replaying transitions or mutating the receiving file. Include
// predecessors and deletes in the portable digest, not local sequence numbers.
export function ledgerMoveCut(globalDb: Db, db: Db, sender: Pin, result: Completion, tip: HomeHistory, holders?: readonly Pin[]): Cut {
  return { ...sender, ...verifyContents(globalDb, db, sender.machine, sender.key, result, tip, holders) };
}

function verifyContents(globalDb: Db, db: Db, hub: string, key: StoreKey, result: Completion, tip: HomeHistory, holders?: readonly Pin[]) {
  const root = result.root;
  // A saved receipt predates any later skipped row or partial import. Neither
  // matching winners nor a covering cursor proves that a missing row was safe.
  for (const store of [globalDb, db]) {
    const gaps = unresolvedDependencies(store, store === globalDb ? "global" : key);
    requireProof(!gaps.all && !gaps.roots.has(root) && !localEntries(store, "bulk-apply").length);
  }
  const owners = writers(globalDb, hub, result, tip);
  const changes = db.prepare(`SELECT ${projection} FROM roam_changes WHERE writer_session=? AND entity LIKE 'ledger_%'
    ORDER BY seq`).iterate(root) as IterableIterator<ScopedLedgerRow>;
  const versions = new Map<string, LedgerChange>();
  const hashes: string[] = [];
  for (const row of changes) {
    const change = portableEnvelope(row, key);
    requireProof(change.schema === 15 && isLedgerChange(change));
    if (holders) requireProof(holders.some(pin => pin.machine === change.clock.machine && pin.stream === change.clock.stream));
    ledgerImportOwner(change, owners.get(change.writerEpoch) ?? null, hub, hub);
    const id = canonicalScopedJson([change.entity, change.rowKey]);
    const prior = versions.get(id);
    if (prior) {
      const order = compareHlc(change.clock, prior.clock);
      requireProof(order !== 0);
      if (order < 0) assertLedgerLoser(db, change, key, Math.max(change.writerEpoch, prior.writerEpoch));
      else requireProof(change.writerEpoch >= prior.writerEpoch);
      if (order > 0) versions.set(id, change);
    } else {
      requireProof(change.op === "put");
      versions.set(id, change);
    }
    hashes.push(scopedChangeDigest(change));
  }
  const readVersion = db.prepare(`SELECT change_id, deleted, hlc_ms, hlc_count, origin_machine, origin_stream
    FROM roam_versions WHERE entity=? AND row_key=?`);
  for (const winner of versions.values()) {
    const { clock, entity, rowKey } = winner;
    requireProof(same(readVersion.get(entity, rowKey), { change_id: winner.changeId, deleted: Number(winner.op === "delete"),
      hlc_ms: clock.ms, hlc_count: clock.count, origin_machine: clock.machine, origin_stream: clock.stream }));
    const d = LEDGER_DESCRIPTORS[entity];
    const live = db.prepare(`SELECT ${d.columns.join(",")} FROM ${d.table} WHERE ${d.key}=?`).get(rowKey);
    requireProof(same(live ?? null, winner.body));
  }
  for (const entity of LEDGER_ENTITIES) {
    const d = LEDGER_DESCRIPTORS[entity];
    const rows = db.prepare(`SELECT source.${d.key} FROM ${d.table} AS source WHERE
      ${ledgerOwnerSql(d.owner, "source", "project")}=? AND ${ledgerOwnerSql(d.owner, "source", "session_id")}=?`)
      .pluck().iterate(key, root);
    for (const rowKey of rows) requireProof(versions.has(canonicalScopedJson([entity, rowKey])));
  }
  const through = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
  requireProof(Number.isSafeInteger(through) && through >= 0);
  const digest = createHash("sha256").update(canonicalScopedJson([result.result, tip, hashes.sort()])).digest("hex") as Sha;
  return { through, digest };
}

export const moveRowKinds: readonly ("sessions" | "runs" | "run_events" | typeof LEDGER_ENTITIES[number])[] =
  ["sessions", "runs", "run_events", ...LEDGER_ENTITIES];
export type MoveRows = Record<typeof moveRowKinds[number], { count: number; digest: string }>;

export function assertMoveRowRoot(db: Db, key: StoreKey, root: string): void {
  if (isUnprovedSeed(db, key, root)) return;
  const receiver = readScopedStoreIdentity(db), store = readUpgrade(db), proof = readRoot(db, key, root);
  const value = completion(proof), ack = readAck(db, key, receiver.store.machineId);
  if (store.kind === "native") requireProof(proof.kind === "native" && nativeSeedProject(db) === proof.owner.project);
  requireProof(value && value.root === root && value.home.key === key && "manifest" in store &&
    !readSeedConflict(db, key, receiver.store.machineId, root) && ack && same(ack.receiver, receiver) &&
    ack.manifest === store.manifest && ack.entries.some(entry => entry.root === root && entry.kind === "verified" &&
      entry.result === value.result && entry.rows === value.rows));
  verifySeedHistory(db, value);
}

/** Snapshot only the moving owner's portable rows, not a sibling's writes. */
export function moveRows(db: Db, key: StoreKey, root: string): MoveRows {
  const read = () => {
    assertMoveRowRoot(db, key, root);
    const gaps = unresolvedDependencies(db, key);
    requireProof(!gaps.all && !gaps.roots.has(root) && !localEntries(db, "bulk-apply").length);
    return Object.fromEntries(moveRowKinds.map(kind => {
      const ledger = kind.startsWith("ledger_");
      const d = ledger ? LEDGER_DESCRIPTORS[kind as typeof LEDGER_ENTITIES[number]] : DESCRIPTORS[kind as "sessions" | "runs" | "run_events"];
      const owner = ledger ? `${ledgerOwnerSql(LEDGER_DESCRIPTORS[kind as typeof LEDGER_ENTITIES[number]].owner, "source", "project")}=? AND
        ${ledgerOwnerSql(LEDGER_DESCRIPTORS[kind as typeof LEDGER_ENTITIES[number]].owner, "source", "session_id")}=?`
        : `source.${kind === "sessions" ? "id" : "session_id"}=?`;
      const rows = db.prepare(`SELECT ${d.columns.map(column => `source.${column}`).join(",")} FROM ${d.table} source
        WHERE ${owner} ORDER BY source.${d.key}`).iterate(...(ledger ? [key, root] : [root]));
      const hash = createHash("sha256").update("["); let count = 0;
      for (const row of rows) {
        if (count++) hash.update(",");
        const event = row as Record<string, unknown>;
        if (kind === "run_events" && typeof event.type === "string" && Object.hasOwn(EVENT_POLICIES, event.type) && EVENT_POLICIES[event.type] !== "inert") {
          const { tool: _tool, summary: _summary, payload: _payload, ...identity } = event;
          hash.update(canonicalScopedJson(identity));
        } else hash.update(canonicalScopedJson(row));
      }
      return [kind, { count, digest: hash.update("]").digest("hex") }];
    })) as MoveRows;
  };
  return db.raw.inTransaction ? read() : db.raw.transaction(read).deferred();
}

function completion(proof: RootProof) {
  return proof.kind === "native" ? proof.enrollment : proof.kind === "waiting" ? proof.expected : proof.value;
}

// A saved launch or successful install is not a lease on either database.
// Read the release only from the hub or from this receiver's own store.
export function assertLedgerArrival(globalDb: Db, local: Db, hub: string, home: RelocateHome,
  stage: "arrival" | "legacy-activation" = "arrival"): void {
  try {
    const root = home.sessionId;
    // Arrival precedes activation. An installed holder is not yet the active
    // editor, and stopped arrivals never acquire that authority.
    const receiver = readScopedStoreIdentity(local);
    const key = receiver.store.storeKey;
    assertPlannedStore(globalDb, key, local);
    const store = readUpgrade(local);
    const global = readUpgrade(globalDb);
    if ((store.kind === "fresh" || store.kind === "noLegacy") && (global.kind === "fresh" || global.kind === "noLegacy")) {
      assertNoUpgradeEvidence(globalDb);
      requireProof(receiver.store.machineId === home.machineId && home.state !== "moving");
      // Legacy membership can precede import or the first local startup upsert.
      const parent = local.prepare("SELECT parent_session_id FROM sessions WHERE id=?").pluck().get(root);
      requireProof(parent === null || (parent === undefined && stage === "legacy-activation"));
      return;
    }
    const release = readRelease(home.machineId === hub ? globalDb : local, key, root);
    if (!release && home.machineId === hub && store.kind === "upgrade" &&
        isPlanned(readPlan(globalDb), hub, key)) requireProof(isUnprovedSeed(local, key, root));
    if (release) {
      const proof = readRoot(local, key, root), value = completion(proof);
      requireProof(value && value.root === root && value.home.key === key && release.result === value.result &&
        !readSeedConflict(local, key, receiver.store.machineId, root));
      verifySeedHistory(local, value);
    } else assertMoveRowRoot(local, key, root);
    // A forced home leaves a gap in the chain; only a released session needs the whole chain.
    if (release) homeHistory(globalDb, hub, root, release.tip);
    requireProof(receiver.store.machineId === home.machineId && home.state !== "moving" &&
      same(receiver, readScopedStoreIdentity(accessLinked(globalDb, key, local))) &&
      same(homeChain(globalDb, root).at(-1)?.body, recordedHome(home)) &&
      same(globalDb.prepare(`SELECT machine_id AS machineId,session_id AS sessionId,epoch,state,destination,
        move_id AS moveId,updated_at AS updatedAt FROM session_homes WHERE session_id=?`).get(root), home) &&
      local.prepare("SELECT 1 FROM sessions WHERE id=? AND parent_session_id IS NULL").get(root));
  } catch { throw new LedgerRefusal(); }
}

// A home can return to the same machine and stream. Preserve the immutable
// set of envelopes that existed when each earlier writer stopped, including
// the empty set. A later change stamped with that epoch must not join it.
const frozenAction = "relocate-ledger-cut";
function frozenCut(local: Db, value: Completion, generation: Sha, movingEpoch: number) {
  const rows = local.prepare(`SELECT ${projection} FROM roam_changes WHERE writer_session=?
    AND entity LIKE 'ledger_%' AND writer_epoch < ?`).all(value.root, movingEpoch) as ScopedLedgerRow[];
  const hashes = rows.map(row => scopedChangeDigest(portableEnvelope(row, value.home.key))).sort();
  return { version: 1, key: value.home.key, root: value.root, result: value.result, generation, movingEpoch,
    digest: createHash("sha256").update(canonicalScopedJson(hashes)).digest("hex") };
}

function checkPreviousMoves(db: Db, local: Db, access: LedgerAccess, value: Completion, generation: Sha) {
  const chain = homeChain(db, value.root);
  for (let i = value.history.count; i + 1 < chain.length; i++) {
    const moving = chain[i].body;
    if (moving?.state !== "moving") continue;
    requireProof(typeof moving.move_id === "string" && typeof moving.epoch === "number");
    const records = access.journal.read(moving.move_id).filter(row => row.action === frozenAction);
    if (records.length) requireProof(records.length === 1 && same(records[0].result, frozenCut(local, value, generation, moving.epoch)));
  }
}

function checkMovement(db: Db, local: Db, access: LedgerAccess, home: MovingHome, target: string,
  stage: GateStage, sender: Pin, holders: readonly Pin[], strictHolders = true) {
  const movement = access.movement(home.moveId);
  const { source, installed, capture } = movement;
  const chain = homeChain(db, home.sessionId);
  const prior = chain.at(-2)?.body;
  // A first-home plan is checked before initialization assigns its timestamp.
  const initial = source.updatedAt === 0 && !source.moveId && (chain.length === 2 || chain.at(-3)?.body?.state === null);
  requireProof(prior && same(prior, { ...recordedHome(source), updated_at: initial ? prior.updated_at : source.updatedAt }) &&
    source.sessionId === home.sessionId && source.machineId === home.machineId && source.epoch + 1 === home.epoch &&
    movement.destination === home.destination && movement.startedAt === home.updatedAt);
  const undo = target === home.machineId;
  if (stage === "commit" && !undo) {
    const cut = capture?.find(item => item.key === sender.key);
    requireProof(installed && target === home.destination && cut && cut.sender === source.machineId &&
      (!strictHolders || holders.some(pin => pin.machine === cut.sender && pin.stream === cut.streamId)));
    if (cut.sender === sender.machine) {
      const head = local.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
      requireProof(head >= cut.through && !local.prepare(`SELECT 1 FROM roam_changes WHERE writer_session=?
        AND entity LIKE 'ledger_%' AND seq>? LIMIT 1`).get(home.sessionId, cut.through));
    } else {
      const cursor = local.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?")
        .pluck().get(cut.sender, cut.streamId) ?? 0;
      requireProof(typeof cursor === "number" && cursor >= cut.through);
      const ack = readAck(db, sender.key, sender.machine);
      let through = ack?.cuts.find(c => c.machine === cut.sender && c.stream === cut.streamId && c.key === cut.key)?.through ?? 0;
      const ranges = local.prepare(`SELECT after_seq,through_seq FROM roam_receipts WHERE peer_machine=? AND peer_stream=?
        AND through_seq>? ORDER BY after_seq`).iterate(cut.sender, cut.streamId, through) as IterableIterator<{ after_seq: number; through_seq: number }>;
      for (const row of ranges) {
        if (through >= cut.through || row.after_seq > through) break;
        through = Math.max(through, row.through_seq);
      }
      requireProof(through >= cut.through);
    }
  }
  return { ...movement, uninstalled: undo && !installed ? home.destination : null };
}

export function assertSeeded(local: Db, root: string, imported = false): void {
  requireProof(local.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND capture_enabled=1 AND roamable=1 AND importing=0 AND problem IS NULL").get());
  const progress = local.prepare("SELECT entity,complete FROM roam_seed_progress WHERE session_id=?").all(root) as { entity: string; complete: number }[];
  const required = ["sessions", "runs", "run_events", ...LEDGER_ENTITIES, ...(sessionRowsActive(local) ? SESSION_ROW_ENTITIES : [])];
  const complete = required.every(entity => progress.some(entry => entry.entity === entity && entry.complete === 1));
  requireProof(complete || (imported || local.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND epoch>1").get(root)) && !progress.length);
  for (const entity of required) {
    const ledger = entity.startsWith("ledger_");
    const d = ledger ? LEDGER_DESCRIPTORS[entity as typeof LEDGER_ENTITIES[number]] : DESCRIPTORS[entity as keyof typeof DESCRIPTORS];
    const owner = ledger ? ledgerOwnerSql(LEDGER_DESCRIPTORS[entity as typeof LEDGER_ENTITIES[number]].owner, "source", "session_id")
      : `source.${entity === "sessions" ? "id" : "session_id"}`;
    requireProof(!local.prepare(`SELECT 1 FROM ${d.table} source WHERE ${owner}=? AND NOT EXISTS
      (SELECT 1 FROM roam_versions v WHERE v.entity=? AND v.row_key=source.${d.key} AND v.deleted=0) LIMIT 1`).get(root, entity));
  }
  requireProof(local.prepare("SELECT 1 FROM sessions WHERE id=? AND parent_session_id IS NULL").get(root));
}

function accessLinked(globalDb: Db, key: StoreKey, local: Db): Db {
  requireProof(verifyStoreLink(globalDb, key).file === local.raw.name);
  return local;
}

function worktreeLinks(db: Db, root: string) {
  const all = listStoreLinks(db).filter(link => link.key.startsWith("worktree:"));
  const present = all.filter(link => lstatSync(link.file, { throwIfNoEntry: false }));
  let expected: StoreKey | undefined;
  if (present.length !== all.length) {
    const bound = db.prepare(`SELECT p.db_path FROM session_bindings b JOIN projects p ON p.project_key=b.worktree_root
      WHERE b.session_id=?`).pluck().get(root);
    const saved = readLocal(db, nativeOriginRecord, root);
    const origin = saved === undefined ? undefined : parseNativeOrigin(saved);
    const originKey = origin && readFolderAssociation(db, origin.folder.path)?.worktreeKey;
    const boundLink = bound === undefined ? undefined : all.find(link => link.file === bound);
    requireProof(bound === undefined || boundLink);
    requireProof(!origin || typeof originKey === "string");
    requireProof(!boundLink || !originKey || boundLink.key === originKey);
    expected = boundLink?.key ?? originKey as StoreKey | undefined;
    requireProof(expected && present.some(link => link.key === expected));
  }
  return { all, present, expected };
}

function inspect(db: Db, access: LedgerAccess | undefined, request: RelocateRequest, home: RelocateHome | null, stage: GateStage) {
  const store = readUpgrade(db);
  if (store.kind === "fresh" || store.kind === "noLegacy") {
    assertNoUpgradeEvidence(db);
    return null;
  }
  requireProof(access && "manifest" in store);
  const root = request.sessionId, plan = readPlan(db);
  const globalGaps = unresolvedDependencies(db, "global");
  requireProof(!globalGaps.all && !globalGaps.roots.has(root) && !localEntries(db, "bulk-apply").length);
  const actual = readScopedStoreIdentity(db);
  requireProof(plan.hub === store.machine && store.instance === actual.instance && actual.store.machineId === plan.hub &&
    actual.store.storeKey === "global" && store.stream === actual.store.stream);
  const current = db.prepare(`SELECT machine_id AS machineId, session_id AS sessionId, epoch, state, destination,
    move_id AS moveId, updated_at AS updatedAt FROM session_homes WHERE session_id=?`).get(root) as RelocateHome | (Omit<SettledHome, "state"> & { state: null }) | undefined;
  if (current?.state != null) requireProof(same(home, current) && same(homeChain(db, root).at(-1)?.body, recordedHome(current)));
  else requireProof(!home || stage === "initialize" && home.sessionId === root);
  const released = plan.holders.some(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:") && readRelease(db, pin.key, root));
  if (!released) {
    try {
    requireUnreleasedHistory(db, root);
    if (request.destinationMachine !== plan.hub) requireProof(access.peer(request.destinationMachine).machineId === request.destinationMachine);
    const { all, present, expected } = worktreeLinks(db, root);
    requireProof(plan.holders.filter(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:")).every(pin => all.some(link => link.key === pin.key &&
      (!present.includes(link) || same(identity(pin), readScopedStoreIdentity(access.open(pin.key)))))));
    const candidates = present.flatMap(link => {
      const local = access.open(link.key);
      accessLinked(db, link.key, local);
      const row = local.prepare("SELECT parent_session_id,origin_machine FROM sessions WHERE id=?").get(root) as
        { parent_session_id: string | null; origin_machine: string } | undefined;
      const proof = readUpgrade(local);
      if (!row) { if ("manifest" in proof) requireProof(isUnprovedSeed(local, link.key, root)); return []; }
      const participant = request.destinationMachine === plan.hub ? current?.machineId : request.destinationMachine;
      const receiver = readScopedStoreIdentity(local);
      const admitted = participant && participant !== plan.hub ? admittedSessions(db, participant, link.key, receiver.store.stream) : null;
      const hasStart = admitted !== null && Object.hasOwn(admitted, root);
      const nativeOriginal = proof.kind === "native" && !plan.holders.some(pin => pin.key === link.key) && proof.sessions?.includes(root) === true;
      if (!isPlanned(plan, plan.hub, link.key) && "manifest" in proof && proof.sessions?.includes(root) && !nativeOriginal)
        throw new OldUnplannedSession();
      requireProof(row.parent_session_id === null);
      if (nativeOriginal) {
        assertPlannedStore(db, link.key, local);
        assertMoveRowRoot(local, link.key, root);
      } else requireProof(isUnprovedSeed(local, link.key, root));
      if (!hasStart && request.destinationMachine !== plan.hub && !isPlanned(plan, request.destinationMachine, link.key) &&
          local.prepare(`SELECT 1 FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
            AND c.entity=v.entity AND c.row_key=v.row_key WHERE c.seq<=? AND (c.writer_session=? OR
              (c.entity='sessions' AND c.row_key=?) OR json_extract(coalesce(c.wire_json,c.body_json),'$.session_id')=?) LIMIT 1`)
            .get(sealedThrough(local), root, root, root)) throw new OldUnplannedSession(true);
      assertSeeded(local, root, row.origin_machine !== plan.hub);
      const gaps = unresolvedDependencies(local, link.key);
      requireProof(!gaps.all && !gaps.roots.has(root) && !localEntries(local, "bulk-apply").length);
      return [{ key: link.key, receiver, origin: row.origin_machine }];
    });
    requireProof(candidates.length === 1 && (!expected || candidates[0].key === expected) && (current || !home || home.machineId === candidates[0].origin) &&
      (current?.state !== "moving" || access.movement(current.moveId).compareRows === true));
    return { kind: "unreleased" as const, unreleased: candidates[0] };
    } catch (error) {
      if (error instanceof OldUnplannedSession) throw error;
      throw new LedgerRefusal({ code: "home-unavailable", message: "This session can't move yet.",
        nextStep: "Its move preparation or store proof is incomplete or changed. Run spider roam doctor on the hub before retrying." });
    }
  }
  const matches = [];
  for (const sender of plan.holders) {
    if (sender.machine !== plan.hub || !sender.key.startsWith("worktree:")) continue;
    const key = sender.key;
    const decision = readRelease(db, key, root);
    if (!decision) continue;
    const local = access.open(key);
    assertPlannedStore(db, key, local);
    requireProof(same(identity(sender), readScopedStoreIdentity(local)));
    assertMoveBinding(db, local, root);
    const proof = readRoot(local, key, root);
    const value = completion(proof);
    requireProof(value && value.root === root && value.home.key === key);
    if (!current) {
      // A waiting replica cannot nominate itself. A roaming home must have
      // verified the empty seed before its first epoch, just like the box.
      requireProof(proof.kind === "native" ? proof.owner.root === root && proof.owner.input === value.input
        : proof.kind === "home" && value.count === 0 && value.epoch === 1);
      requireProof(value.home.machine === plan.hub && same(value.history, scopedHomeDigest([])) &&
        (!home || home.machineId === plan.hub && home.epoch === value.epoch));
    } else if (current.state == null) {
      requireProof(current.machineId === value.home.machine && current.epoch === value.epoch && !current.moveId &&
        (!home || home.machineId === current.machineId && home.epoch === current.epoch));
    }
    requireProof(!readSeedConflict(local, key, sender.machine, root));
    const release = decision;
    requireProof(release.root === root && release.result === value.result);
    // The first receipt binds the empty prefix, not a missing projection
    // of an existing chain or the earlier native conversion digest.
    if (current) homeHistory(db, plan.hub, root, release.tip);
    else requireProof(same(release.tip, value.history) && homeChain(db, root).length === 0);
    verifySeedHistory(local, value);
    const pins = plan.holders.filter(pin => pin.key === key);
    let legacy = false;
    if (current?.moveId) {
      try { legacy = access.movement(current.moveId).compareRows !== true; }
      catch (error) { if (current.state === "moving") throw error; }
    }
    if (!legacy) {
      const tip = current ? homeHistory(db, plan.hub, root, release.tip) : value.history;
      local.raw.transaction(() => {
        checkPreviousMoves(db, local, access, value, release.generation);
        if (current?.state === "moving") {
          requireProof(access.movement(current.moveId).compareRows === true);
          checkMovement(db, local, access, current, request.destinationMachine, stage, sender, pins, false);
        }
        verifyContents(db, local, plan.hub, key, value, tip);
        assertSeeded(local, root, true);
      })();
      if (request.destinationMachine !== plan.hub) requireProof(access.peer(request.destinationMachine).machineId === request.destinationMachine);
      matches.push({ kind: "unreleased" as const, unreleased: { key, receiver: readScopedStoreIdentity(local), origin: value.home.machine } });
      continue;
    }
    requireProof(same(assertReleased(db, key, root), release));
    if (current) assertHomeHistory(db, plan.hub, root, release.tip);
    const { cut, frozen, movement } = local.raw.transaction(() => {
      checkPreviousMoves(db, local, access, value, release.generation);
      const movement = current?.state === "moving" ? checkMovement(db, local, access, current, request.destinationMachine, stage, sender, pins) : null;
      return { movement, cut: ledgerMoveCut(db, local, sender, value, release.tip, pins),
        frozen: stage === "commit" && current?.state === "moving" ? frozenCut(local, value, release.generation, current.epoch) : null };
    })();
    requireProof(new Set(pins.map(pin => pin.machine)).size === pins.length);
    requireProof(pins.some(pin => pin.machine === value.home.machine && pin.stream === value.home.stream && pin.instance === value.home.instance));
    if (home) requireProof(isPlanned(plan, home.machineId, key));
    if (stage !== "initialize" && (stage !== "enter" || current)) {
      requireProof(isPlanned(plan, request.destinationMachine, key));
    }
    const participants = pins.filter(receiver => receiver.machine === request.destinationMachine || receiver.machine === plan.hub).map(receiver => {
      const ack = readAck(db, key, receiver.machine);
      requireProof(ack && same(ack.receiver, identity(receiver)) && ack.generation === release.generation && ack.manifest === store.manifest);
      const entries = ack.entries.filter(entry => entry.root === root);
      requireProof(entries.length === 1 && entries[0].kind === "verified" && entries[0].result === value.result && entries[0].rows === value.rows);
      if (receiver.machine !== plan.hub) assertPeerAdmitted(db, receiver.machine);
      const remote = receiver.machine !== plan.hub && receiver.machine !== movement?.uninstalled;
      const peer = remote ? access.peer(receiver.machine) : null;
      if (remote) requireProof(peer?.machineId === receiver.machine);
      return { receiver, ack: { ...ack, entries }, peer };
    });
    matches.push({ kind: "released" as const, sender, release, participants, value, cut, frozen, movement, planDigest: plan.digest, current: current ?? null });
  }
  if (!matches.length) throw new LedgerRefusal({ code: "home-unavailable", message: "This session can't move yet.",
    nextStep: "Its move preparation or store proof is incomplete or changed. Run spider roam doctor on the hub before retrying." });
  requireProof(matches.length === 1);
  return matches[0];
}

// A verification lives for one locked operation only. A retry must observe
// the files again, even when the previous command reached the same stage.
type WriteCheck = { db: Db; request: RelocateRequest; home: RelocateHome | null; stage: GateStage; unreleased?: boolean; recheck(): void };
const operation = new AsyncLocalStorage<{ check?: WriteCheck }>();
export function withLedgerOperation<T>(run: () => Promise<T>): Promise<T> {
  const scope: { check?: WriteCheck } = {};
  return operation.run(scope, async () => {
    try { return await run(); } finally { delete scope.check; }
  });
}

// A recreated global file has a genuine fresh proof. The upgrade backups
// live outside that file and survive its replacement. Ordinary enrollment
// (machine.json and config.json) alone does not imply a Ledger upgrade.
function assertNoUpgradeEvidence(db: Db): void {
  requireProof(!db.prepare(`SELECT 1 FROM roam_ledger_upgrade WHERE k='["plan"]'`).get());
  const roam = join(dirname(db.raw.name), "roam");
  try {
    const backups = readdirSync(join(roam, "backups"));
    requireProof(!backups.some(name => /^(global|repo|worktree)-[a-f0-9]{64}-v14(?:-|\.db)/.test(name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Use the checked read-only journal opener: a missing journal is normal
  // before enrollment, but an unreadable journal is not evidence of absence.
  requireProof(!readPeerReservationDatabase(join(roam, "journal.db"), journal =>
    journal.prepare("SELECT 1 FROM roam_operations WHERE kind='ledger-proof' LIMIT 1").get()));
}

export function assertLegacyLedger(db: Db): void {
  const { kind } = readUpgrade(db);
  requireProof(kind === "fresh" || kind === "noLegacy");
  assertNoUpgradeEvidence(db);
}

export function checkInitialization(db: Db, id: string, machine: string): void {
  const check = operation.getStore()?.check;
  if (!check) return assertLegacyLedger(db);
  requireProof(check.db === db && check.stage === "initialize" && check.request.sessionId === id && check.home?.machineId === machine);
  check.recheck();
}

export function checkHomeWrite(db: Db, expected: RelocateHome, next: RelocateHome, replay = false): void {
  const check = operation.getStore()?.check;
  if (replay) {
    if (!check) return assertLegacyLedger(db);
    requireProof(check.db === db && check.stage === "resume" && same(check.home, next) &&
      check.request.destinationMachine === (next.destination ?? next.machineId));
    check.recheck();
    return;
  }
  // A local stop only withdraws authority. It must not depend on a live peer;
  // appendTip still checks the preceding release and the exact new record.
  if (!check && expected.state === "running" && next.state === "stopped" && expected.moveId === next.moveId &&
      expected.machineId === next.machineId) return;
  if (!check) return assertLegacyLedger(db);
  requireProof(check.db === db && check.request.sessionId === expected.sessionId &&
    (check.stage === "mark" || check.stage === "commit") && same(check.home, expected) &&
    check.request.destinationMachine === (next.destination ?? next.machineId));
  check.recheck();
}

export function createLedgerGate(db: Db, access?: LedgerAccess): VerifyLedger {
  return async (request, home, stage) => {
    const scope = operation.getStore();
    if (scope) delete scope.check;
    try {
      if (stage === "enter" && !home && scope && access && "manifest" in readUpgrade(db)) {
        const plan = readPlan(db), root = request.sessionId, { all, present } = worktreeLinks(db, root);
        const local = plan.holders.filter(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:"));
        const candidates = local.filter(({ key }) => {
          if (plan.holders.some(pin => pin.key === key && pin.machine !== plan.hub)) return false;
          const link = all.find(item => item.key === key);
          if (link && !present.includes(link)) return false;
          const holder = access.open(key);
          return readUpgrade(holder).kind === "native" &&
            readAck(holder, key, plan.hub)?.entries.some(entry => entry.root === root);
        });
        if (candidates.length) {
          const { key } = candidates[0];
          requireProof(candidates.length === 1 && !local.some(p => p.key !== key && readRelease(db, p.key, root)));
          releaseNativeHolder(db, access.open(key), key, root);
        }
      }
      const read = () => inspect(db, access, request, home, stage);
      const evidence = read();
      const pinned = canonicalScopedJson([request, home, evidence]);
      const unchanged = () => canonicalScopedJson([request, home, read()]) === pinned;
      if (evidence?.kind === "released") {
        requireProof(access && !db.raw.inTransaction);
        const { sender, participants, value, cut } = evidence;
        for (const { receiver, ack, peer } of participants) {
          if (!peer) continue;
          const context = { version: 1 as const, operation: randomUUID(), sender, receiver,
            manifest: ack.manifest, generation: ack.generation };
          const cuts = [...ack.cuts.filter(saved => saved.machine !== sender.machine || saved.key !== sender.key), cut];
          await access.syncGlobal(peer);
          requireProof(unchanged());
          const reply = await access.exchange(peer, sender.key,
            { ...context, kind: "verify", results: [value], cuts });
          requireProof(reply.kind === "verify");
          const observed = { ...reply, ack: { ...reply.ack, entries: reply.ack.entries.filter(entry => entry.root === value.root) } };
          requireProof(same(observed, { ...context, kind: "verify", ack: { ...ack, cuts } }) && unchanged());
        }
        if (evidence.frozen && home?.state === "moving") {
          const saved = access.journal.read(home.moveId).filter(row => row.action === frozenAction);
          if (!saved.length) access.journal.record(home.moveId, frozenAction, evidence.frozen);
          else requireProof(saved.length === 1 && same(saved[0].result, evidence.frozen));
        }
        // Publish the decision last. A crash before this reply leaves the
        // destination closed, and a retry repeats the complete observation.
        // Managing an initial box assignment appends its running record
        // without allocating a move ID. The box needs that tip to activate.
        if (stage === "resume" && home && home.state !== "moving" && home.machineId !== sender.machine &&
            request.destinationMachine === home.machineId && (home.moveId ||
              home.state === "running" && home.machineId === value.home.machine && home.epoch === value.epoch)) {
          const target = participants.find(p => p.receiver.machine === home.machineId);
          requireProof(target);
          const { receiver, ack, peer } = target;
          requireProof(peer);
          const context = { version: 1 as const, operation: randomUUID(), sender, receiver,
            manifest: ack.manifest, generation: ack.generation };
          const reply = await access.exchange(peer, sender.key, { ...context, kind: "release", decisions: [evidence.release] });
          requireProof(same(reply, { ...context, kind: "release", roots: [value.root] }) && unchanged());
        }
      }
      if (scope) {
        scope.check = { db, request, home, stage, unreleased: evidence?.kind === "unreleased", recheck() {
          try {
            requireProof(unchanged());
            if (evidence?.kind === "released" && evidence.frozen && home?.state === "moving") {
              const records = access?.journal.read(home.moveId).filter(row => row.action === frozenAction);
              requireProof(records?.length === 1 && same(records[0].result, evidence.frozen));
            }
          }
          catch { throw new LedgerRefusal(); }
        } };
      }
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, refusal: (error instanceof LedgerRefusal ? error : new LedgerRefusal()).refusal };
    }
  };
}

function homeChain(db: Db, root: string) {
  const rows = db.prepare(`SELECT ${projection} FROM roam_changes
    WHERE entity='session_homes' AND row_key=? ORDER BY seq`).all(root) as ScopedLedgerRow[];
  return rows.map(row => portableEnvelope(row, "global"));
}

function requireUnreleasedHistory(db: Db, root: string): void {
  requireProof(!db.prepare("SELECT 1 FROM roam_home_actions WHERE session_id=?").get(root) &&
    homeChain(db, root).every(change => change.schema === 15));
}

function unscopedStopIsUnreleased(db: Db, root: string): boolean {
  requireUnreleasedHistory(db, root);
  let matches = 0;
  const plan = readPlan(db), { all, present, expected } = worktreeLinks(db, root);
  requireProof(plan.holders.filter(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:")).every(pin => all.some(link => link.key === pin.key)));
  for (const link of present) {
    const local = openLinkedStore(db, link, file => openDbReadOnly(file, { busyTimeoutMs: 0 }));
    try {
      const pin = plan.holders.find(item => item.machine === plan.hub && item.key === link.key);
      if (pin) requireProof(same(identity(pin), readScopedStoreIdentity(local)));
      const unproved = isUnprovedSeed(local, link.key, root);
      if ("manifest" in readUpgrade(local)) requireProof(unproved);
      if (local.prepare("SELECT 1 FROM sessions WHERE id=?").get(root) && unproved) {
        requireProof(!expected || link.key === expected);
        matches++;
      }
    } finally { local.close(); }
  }
  return matches === 1;
}

function recordedHome(home: RelocateHome) {
  return { session_id: home.sessionId, machine_id: home.machineId, epoch: home.epoch,
    move_id: home.moveId, updated_at: home.updatedAt, state: home.state, destination: home.destination };
}

function appendTip(db: Db, expected: RelocateHome | null, next: RelocateHome): void {
  requireProof(db.raw.inTransaction);
  const store = readUpgrade(db);
  if (store.kind === "fresh" || store.kind === "noLegacy") return assertNoUpgradeEvidence(db);
  const plan = readPlan(db), root = next.sessionId;
  const chain = homeChain(db, root);
  const last = chain.pop();
  requireProof(last && last.schema === 15 && last.clock.machine === plan.hub && same(last.body, recordedHome(next)));
  if (expected) requireProof(same(chain.at(-1)?.body, recordedHome(expected)));
  const before = scopedHomeDigest(chain);
  const tip = scopedHomeDigest([...chain, last]) as HomeHistory;
  let linked = false;
  for (const pin of plan.holders) {
    if (pin.machine !== plan.hub || !pin.key.startsWith("worktree:")) continue;
    const release = readRelease(db, pin.key, root);
    if (!release) continue;
    requireProof(!linked && release.root === root && same(release.tip, before));
    saveRelease(db, pin.key, { ...release, tip });
    linked = true;
  }
  // Stop has no relocation operation scope, so check the same frozen-root proof locally.
  requireProof(linked || operation.getStore()?.check?.unreleased || expected?.state === "running" &&
    next.state === "stopped" && next.machineId === expected.machineId && next.moveId === expected.moveId &&
    unscopedStopIsUnreleased(db, root));
}

export function advanceInitialLineage(db: Db, next: RelocateHome): void {
  appendTip(db, null, next);
}

export function advanceLineage(db: Db, expected: RelocateHome, next: RelocateHome): void {
  requireProof(next.sessionId === expected.sessionId && next.epoch === expected.epoch + 1);
  if (next.state === "moving") requireProof(expected.state !== "moving" && next.machineId === expected.machineId);
  if (expected.state === "moving" && next.moveId === expected.moveId)
    requireProof(next.machineId === expected.destination || next.machineId === expected.machineId);
  appendTip(db, expected, next);
}
