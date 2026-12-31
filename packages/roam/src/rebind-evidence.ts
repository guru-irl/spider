import { createHash } from "node:crypto";
import { SCHEMA_VERSION, type Db } from "@spider/db-core";
import { storeScope } from "@spider/db-core/roam/codec";
import { localEntries } from "@spider/db-core/roam/local-state";
import { assertStoredBatchHeader, peerRemovalKind } from "./journal";
import { isMachineId } from "./machine-id";
import { decodeManagedHome, readManagedHome, sameManagedHome } from "./relocate/home";
import { json, object, parseCaptured, parseCheckpoint, parseContextCapture, parsePlacement, parsePlan, readLocalArrival, text } from "./relocate/journal";
import { decodeStopMode, decodeStopProof, localRecordRows, type Proof } from "./relocate/local-records";
import { createSessionStopStore, hasStopProof } from "./relocate/session-stop-store";
import type { ContextRelocatePlan, RelocateCheckpoint, RelocateHome, RelocateId, RelocatePlan, SettledHome } from "./relocate/types";

/** Stable, verified snapshots of one root. The caller owns opening, coordination, and closing. */
export interface RebindSnapshots {
  readonly global: Db | undefined;
  readonly journal: Db | undefined;
}

export interface AuthoritativeHubMoveReceipt {
  readonly hubMachineId: string;
  readonly operationId: RelocateId;
  readonly planDigest: string;
  readonly sourceMachineId: string;
  readonly destinationMachineId: string;
  readonly sourceEpoch: number;
  readonly disposition: "relocated" | "undone";
  readonly settledHome: Readonly<SettledHome>;
}

export type RebindEvidenceInput = Readonly<{
  snapshots: RebindSnapshots;
  oldMachineId: string;
  hubMachineId: string;
}> & (
  | { readonly scope: "hub"; readonly removalOperationId?: string }
  | { readonly scope: "box"; readonly hubMoves: readonly AuthoritativeHubMoveReceipt[];
      /** A root-wide observation from the caller's owner probes, not cached status. */
      readonly ownerState: "absent" | "present" | "unknown" }
);

export type RebindEvidence =
  | { kind: "clear" }
  | { kind: "blocked"; reason: "rebind-peer-has-homes" | "rebind-operation-incomplete" | "rebind-move-in-flight" }
  | { kind: "unknown"; reason: "rebind-pending" };

type HomeEvidence = RelocateHome | { sessionId: string; machineId: string; state: null };

function verifiedSnapshots(snapshots: RebindSnapshots, machineId: string) {
  const { global, journal } = snapshots;
  if (!isMachineId(machineId) || !global?.raw.readonly || !journal?.raw.readonly || global.pragma("user_version") !== SCHEMA_VERSION)
    throw new Error("Unavailable retirement snapshots");
  const identity = global.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as
    { machine_id: unknown; store_key: unknown } | undefined;
  if (identity?.machine_id !== machineId || (identity.store_key !== "global" && identity.store_key !== null))
    throw new Error("Retirement snapshot identity mismatch");
  return { global, journal };
}

function readHomes(db: Db): HomeEvidence[] {
  const rows = db.prepare(`SELECT session_id AS sessionId, machine_id AS machineId, epoch, move_id AS moveId,
    updated_at AS updatedAt, state, destination FROM session_homes`).all() as Record<string, unknown>[];
  return rows.map(row => {
    if (row.state === null && row.destination === null) {
      // The managed home decoder deliberately omits these legacy rows.
      text(row.sessionId);
      if (!isMachineId(row.machineId) || !Number.isSafeInteger(row.epoch) || Number(row.epoch) < 1 ||
          !Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < 0) throw new Error("Invalid legacy home");
      if (row.moveId !== null) text(row.moveId);
      return { sessionId: row.sessionId, machineId: row.machineId, state: null };
    }
    const home = decodeManagedHome(row);
    if (home.state === "moving" && home.machineId === home.destination) throw new Error("Invalid moving home");
    return home;
  });
}

interface JournalOperation {
  id: string;
  machineId: string;
  kind: string;
  epoch: number | null;
  digest: string;
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isInteger = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

const operationFields = "operation_id AS id, machine_id AS machineId, kind, expected_epoch AS epoch, digest";

function decodeOperation({ id, machineId, kind, epoch, digest }: Record<string, unknown>): JournalOperation {
  text(id); text(kind);
  if (!isMachineId(machineId) || !(epoch === null || isInteger(epoch, 1)) || !isDigest(digest))
    throw new Error("Invalid journal operation");
  return { id, machineId, kind, epoch, digest };
}

function readPendingOperations(db: Db): JournalOperation[] {
  // The writer stores the result column and last done action atomically.
  // A snapshot that disagrees cannot prove that the operation was completed.
  if (db.prepare(`SELECT 1 FROM roam_operations o WHERE o.result_json IS NOT NULL AND (
    CASE WHEN json_valid(o.result_json) THEN json_type(o.result_json) <> 'object' ELSE 1 END OR
    COALESCE((SELECT a.action = 'done' AND a.result_json = o.result_json
      FROM roam_operation_actions a WHERE a.operation_id = o.operation_id ORDER BY a.seq DESC LIMIT 1), 0) = 0
  ) LIMIT 1`).get()) throw new Error("Invalid journal result");
  if (db.prepare(`SELECT 1 FROM roam_operation_actions a LEFT JOIN roam_operations o USING (operation_id)
    WHERE o.operation_id IS NULL OR (o.result_json IS NULL AND (a.action = 'done' OR
    CASE WHEN json_valid(a.result_json) THEN json_type(a.result_json) <> 'object' ELSE 1 END)) LIMIT 1`).get())
    throw new Error("Invalid pending journal action");
  const rows = db.prepare(`SELECT ${operationFields} FROM roam_operations WHERE result_json IS NULL`).all() as Record<string, unknown>[];
  return rows.map(decodeOperation);
}

function readActions(db: Db, operationId: string) {
  const rows = db.prepare("SELECT action, result_json AS json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq")
    .all(operationId) as { action: string; json: string }[];
  return rows.map(row => ({ ...row, value: object(JSON.parse(row.json)) }));
}

function isRelocateId(value: unknown): value is RelocateId {
  return typeof value === "string" && value.startsWith("v0-") && isMachineId(value.slice(3));
}

// Match journal.ts's operation binding exactly. The digest confirms a decoded
// plan; it never supplies endpoints or stands in for a terminal checkpoint.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const row = object(value);
    return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function matchesPlan(operation: JournalOperation, hubMachineId: string, plan: RelocatePlan): boolean {
  if (operation.id !== plan.moveId || operation.machineId !== hubMachineId || operation.epoch !== plan.source.epoch) return false;
  const encoded = canonical({ machineId: hubMachineId, expectedEpoch: plan.source.epoch, kind: "relocate-v0", args: { plan } });
  return operation.digest === createHash("sha256").update(encoded).digest("hex");
}

/** Read one exact authoritative result. The caller must capture the two snapshots together under the appropriate locks. */
export function readAuthoritativeHubMoveReceipt(
  snapshots: RebindSnapshots, hubMachineId: string, operationId: string,
): AuthoritativeHubMoveReceipt | null {
  try {
    if (!isRelocateId(operationId)) return null;
    const { global, journal } = verifiedSnapshots(snapshots, hubMachineId);
    const row = journal.prepare(`SELECT ${operationFields}, result_json AS resultJson FROM roam_operations WHERE operation_id=?`)
      .get(operationId) as Record<string, unknown> | undefined;
    if (!row || row.kind !== "relocate-v0" || typeof row.resultJson !== "string") return null;
    const operation = decodeOperation(row);
    const actions = readActions(journal, operationId), done = actions.at(-1);
    if (done?.action !== "done" || done.json !== row.resultJson || actions.filter(action => action.action === "done").length !== 1)
      return null;
    let last: RelocateCheckpoint | undefined;
    for (const action of actions) {
      if (action.action !== "relocate-checkpoint") continue;
      const checkpoint = parseCheckpoint(action.value.checkpoint);
      if (!matchesPlan(operation, hubMachineId, checkpoint.plan) || last?.result ||
          last && last.completed.length > checkpoint.completed.length) return null;
      last = checkpoint;
    }
    if (!last?.result || canonical(last.result) !== canonical(done.value.result)) return null;
    const { plan, result } = last;
    const terminalHome = decodeManagedHome(object(result.home));
    const disposition = result.disposition;
    if ((disposition !== "relocated" && disposition !== "undone") || terminalHome.state === "moving" ||
        result.moveId !== operationId || terminalHome.moveId !== operationId || terminalHome.sessionId !== plan.source.sessionId ||
        terminalHome.updatedAt !== plan.startedAt || terminalHome.epoch !== plan.source.epoch + 2) return null;
    const placement = disposition === "relocated" ? plan.destinationPlacement : plan.sourcePlacement;
    if (terminalHome.machineId !== placement.machineId || !last.completed.includes("check")) return null;
    if (disposition === "relocated" && (!last.captured || !last.installed ||
        canonical(last.installed.placement) !== canonical(placement) ||
        last.completed.at(-1) !== (terminalHome.state === "running" ? "confirm" : "commit-home"))) return null;
    if (disposition === "undone" && terminalHome.state !== plan.source.state) return null;
    // Stopped moves have no launch terminal. The shared checkpoint parser owns
    // their format; do not infer a stopped result when none is recorded.
    if (terminalHome.state === "running" && (object(result).terminal !== last.terminal ||
        canonical(object(result).placement) !== canonical(placement))) return null;

    const settledHome = readManagedHome(global, terminalHome.sessionId);
    if (!settledHome || settledHome.state === "moving" || settledHome.epoch < terminalHome.epoch ||
        settledHome.epoch === terminalHome.epoch && !sameManagedHome(settledHome, terminalHome)) return null;
    return { hubMachineId, operationId, planDigest: operation.digest, sourceMachineId: plan.source.machineId,
      destinationMachineId: plan.destinationPlacement.machineId, sourceEpoch: plan.source.epoch, disposition, settledHome };
  } catch {
    return null;
  }
}

export function readPendingSync(db: Db, localMachineId: string): { acceptPeers: Map<string, string>; pendingPeers: Set<string>; batchIds: Set<string> } {
  const acceptPeers = new Map<string, string>();
  const pendingPeers = new Set<string>();
  const peers = new Set<string>();
  const batchIds = new Set<string>();
  for (const { key: peer, value } of localEntries<unknown>(db, "sync-peer")) {
    if (!isMachineId(peer) || peer === localMachineId || peers.has(peer)) throw new Error("Invalid sync peer evidence");
    peers.add(peer);
    for (const [slot, storedBatch] of Object.entries(object(object(value).pending))) {
      const batch = object(storedBatch), { id, key, after, targetBytes } = batch;
      if (!isMachineId(id) || batchIds.has(id) || typeof key !== "string" || !isInteger(after, 0) || !isInteger(targetBytes, 1))
        throw new Error("Invalid pending sync batch");
      storeScope(key);
      batchIds.add(id);
      pendingPeers.add(peer);
      const pull = slot === `pull:${key}`;
      if (pull ? batch.batch !== null : slot !== `push:${key}` || batch.exported !== null) throw new Error("Invalid sync direction");
      const saved = pull ? batch.exported : batch.batch;
      if (saved === null) continue;
      const header = object(saved).header;
      assertStoredBatchHeader(header);
      if (header.batchId !== id || header.storeKey !== key || header.after !== after || header.senderMachine !== (pull ? peer : localMachineId))
        throw new Error("Pending sync header mismatch");
      if (pull && header.count > 0) acceptPeers.set(`accept-${id}`, peer);
    }
  }
  return { acceptPeers, pendingPeers, batchIds };
}

function hasUnboundMirror(global: Db, journal: Db, localMachineId: string): boolean {
  const mirrors = localEntries<unknown>(global, "sync-mirror");
  if (!mirrors.length) return false;
  const lookup = journal.prepare(`SELECT ${operationFields} FROM roam_operations WHERE operation_id=?`);
  return mirrors.some(({ key, value }) => {
    if (!isDigest(key) || !isMachineId(value)) throw new Error("Invalid pending mirror binding");
    const row = lookup.get(value) as Record<string, unknown> | undefined;
    if (!row) return true;
    const operation = decodeOperation(row);
    return operation.kind !== "sync-mirror" || operation.epoch === null || operation.machineId === localMachineId;
  });
}

// These producers journal the one remote endpoint on the hub. An inbound row
// on the local machine is not equivalent: its sender may not be in the row.
const peerTargetKinds = new Set([
  "artifact-pull", "artifact-transfer", "enable-capture", "export", "import", "release-export",
  "provision", "provision-cli", "sync-mirror", peerRemovalKind,
]);

function operationPeer(operation: JournalOperation, localMachineId: string, acceptPeers: ReadonlyMap<string, string>): string | undefined {
  if (operation.kind === "sync-accept")
    return operation.machineId === localMachineId && operation.epoch === null ? acceptPeers.get(operation.id) : undefined;
  if (operation.machineId !== localMachineId && peerTargetKinds.has(operation.kind)) return operation.machineId;
}

function hasUnsettledTransition(db: Db, machineId: string): boolean {
  return createSessionStopStore(db).list().some(record => {
    if (record.action === "start") return record.committed.machineId === machineId && record.observedAt === null;
    return (record.committed.machineId === machineId || record.displaced.includes(machineId)) &&
      !hasStopProof(record.committed, machineId, record);
  });
}

function hasActiveFreeze(journal: Db): boolean {
  // The legacy participant creates this table only when it uses its freeze journal.
  if (!journal.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='freeze_journal'").get()) return false;
  const rows = journal.prepare("SELECT session_id, move_id, epoch, state FROM freeze_journal").all() as Record<string, unknown>[];
  let active = false;
  for (const row of rows) {
    text(row.session_id); text(row.move_id);
    if (!isInteger(row.epoch, 1)) throw new Error("Invalid freeze epoch");
    switch (row.state) {
      case "freezing": case "frozen": case "aborting": active = true; break;
      case "complete": case "aborted": break;
      default: throw new Error("Invalid freeze state");
    }
  }
  return active;
}

function hasLocalPlacementWork(db: Db, machineId: string): boolean {
  const pointers = localEntries<unknown>(db, "relocate-incoming");
  const mappings = localEntries<unknown>(db, "mapping-intent");
  for (const { key, value } of pointers) {
    if (storeScope(key) !== "worktree" || !isRelocateId(object(value).moveId)) throw new Error("Invalid incoming pointer");
  }
  for (const { key, value } of mappings) {
    const { kind, identity, store_key: store } = object(value);
    text(identity); text(store);
    const scope = storeScope(store);
    if (key !== JSON.stringify([kind, identity]) ||
        !(kind === "workspace" && scope === "worktree" || kind === "repo" && scope === "repo"))
      throw new Error("Invalid pending mapping");
  }
  if (pointers.length || mappings.length) return true;

  const placements = new Set<string>();
  for (const { key, value, valid } of localRecordRows(db, "relocate-managed")) {
    if (!valid || key === null) throw new Error("Unverified local placement record");
    const placement = parsePlacement(value);
    if (placement.sessionId !== key || placement.machineId !== machineId || placements.has(key) || !readManagedHome(db, placement.sessionId))
      throw new Error("Unverified local placement home");
    placements.add(key);
  }
  const proofs = new Map<string, Proof>();
  for (const { key, value } of localEntries<unknown>(db, "relocate-stop-proof")) {
    if (proofs.has(key)) throw new Error("Conflicting local Stop proof");
    proofs.set(key, decodeStopProof(value, key));
  }
  for (const { key, value } of localEntries<unknown>(db, "relocate-stop-mode")) {
    const mode = decodeStopMode(value, key), proof = proofs.get(key);
    if (!proof || !sameManagedHome(proof.home, mode.home)) return true;
  }
  return [...proofs.values()].some(proof => proof.evidence.kind !== "confirmed");
}

function participantSettled(
  global: Db, journal: Db, operation: JournalOperation, input: Extract<RebindEvidenceInput, { scope: "box" }>,
): boolean {
  const receipts = input.hubMoves.filter(receipt => receipt.operationId === operation.id);
  if (receipts.length !== 1 || !isRelocateId(operation.id)) return false;
  const receipt = receipts[0], { hubMachineId, oldMachineId } = input;
  if (receipt.hubMachineId !== hubMachineId || operation.machineId !== hubMachineId ||
      receipt.planDigest !== operation.digest || receipt.sourceEpoch !== operation.epoch ||
      !isInteger(receipt.sourceEpoch, 1) || !isMachineId(receipt.sourceMachineId) || !isMachineId(receipt.destinationMachineId) ||
      receipt.sourceMachineId === receipt.destinationMachineId ||
      (receipt.disposition !== "relocated" && receipt.disposition !== "undone")) return false;
  const source = receipt.sourceMachineId === oldMachineId;
  if (!source && receipt.destinationMachineId !== oldMachineId) return false;
  const settled = decodeManagedHome(object(receipt.settledHome));
  const terminalEpoch = receipt.sourceEpoch + 2;
  const terminalMachine = receipt.disposition === "relocated" ? receipt.destinationMachineId : receipt.sourceMachineId;
  if (settled.state === "moving" || settled.epoch < terminalEpoch || settled.machineId === oldMachineId ||
      settled.epoch === terminalEpoch && (settled.moveId !== operation.id || settled.machineId !== terminalMachine) ||
      !sameManagedHome(readManagedHome(global, settled.sessionId), settled)) return false;

  let captured = false, installed = false;
  let incoming: RelocatePlan | undefined, outgoing: ContextRelocatePlan | undefined;
  const actions = readActions(journal, operation.id);
  for (const { action, value } of actions) {
    switch (action) {
      case "done":
      case "relocate-checkpoint": return false;
      case "relocate-context-source": {
        const plan = parsePlan(value.plan);
        if (!source || plan.version !== 1 || !matchesPlan(operation, hubMachineId, plan) ||
            plan.source.sessionId !== settled.sessionId || plan.source.machineId !== receipt.sourceMachineId ||
            plan.destinationPlacement.machineId !== receipt.destinationMachineId) return false;
        outgoing = plan;
        break;
      }
      case "relocate-capture": {
        if (!source) return false;
        if (outgoing) parseContextCapture(value.captured, outgoing);
        else {
          const capture = parseCaptured(value.captured);
          if (capture.session.sessionId !== settled.sessionId || capture.workspace.moveId !== operation.id) return false;
        }
        captured = true;
        break;
      }
      case "relocate-incoming": {
        const plan = parsePlan(value.plan), placement = plan.destinationPlacement;
        if (source || !matchesPlan(operation, hubMachineId, plan) || plan.source.sessionId !== settled.sessionId ||
            plan.source.machineId !== receipt.sourceMachineId || placement.machineId !== oldMachineId) return false;
        if (plan.version !== 1 && (placement.version === 1 || value.expectedKey !== `worktree:${placement.repoKey}:${placement.workspaceId}`)) return false;
        incoming = plan;
        break;
      }
      case "relocate-installed": {
        const placement = parsePlacement(object(value.installed).placement);
        if (!incoming || canonical(placement) !== canonical(incoming.destinationPlacement)) return false;
        installed = true;
        break;
      }
    }
  }
  if (incoming?.version === 1 && receipt.disposition !== "undone") {
    const arrival = { ...incoming.source, machineId: incoming.destinationPlacement.machineId, moveId: incoming.moveId,
      destination: null, epoch: terminalEpoch, updatedAt: incoming.startedAt } as SettledHome;
    return readLocalArrival({ read: () => actions.map(({ action, value }) => ({ action, result: json(value) })) },
      arrival, incoming.destinationPlacement)?.finalized === true;
  }
  return receipt.disposition === "undone" || (source ? captured : installed);
}

/** Inspect retirement prerequisites without imposing a command or writing to either store. */
export function inspectRebindEvidence(input: RebindEvidenceInput): RebindEvidence {
  try {
    if (!isMachineId(input.oldMachineId) || !isMachineId(input.hubMachineId) || input.oldMachineId === input.hubMachineId)
      throw new Error("Invalid retirement target");
    const localMachineId = input.scope === "hub" ? input.hubMachineId : input.oldMachineId;
    const { global, journal } = verifiedSnapshots(input.snapshots, localMachineId);
    const homes = readHomes(global);
    const removalId = input.scope === "hub" ? input.removalOperationId : undefined;
    const ownsHome = homes.some(home => home.machineId === input.oldMachineId);
    const hasHomes = { kind: "blocked", reason: "rebind-peer-has-homes" } as const;
    const inFlight = { kind: "blocked", reason: "rebind-move-in-flight" } as const;
    const incomplete = { kind: "blocked", reason: "rebind-operation-incomplete" } as const;
    if (removalId && ownsHome) return hasHomes;
    const operations = readPendingOperations(journal);
    const moveOperation = (op: JournalOperation) => op.kind === "move" || op.kind === "relocate-v0";
    const movesInFlight = homes.some(home => home.state === "moving" &&
        (input.scope === "hub" || home.machineId === input.oldMachineId || home.destination === input.oldMachineId)) ||
      input.scope === "hub" && operations.some(moveOperation);
    if (!removalId && movesInFlight) return inFlight;
    if (ownsHome) return hasHomes;

    const sync = readPendingSync(global, localMachineId);
    const activeFreeze = hasActiveFreeze(journal);
    if (sync.pendingPeers.has(input.oldMachineId) || hasUnsettledTransition(global, input.oldMachineId) ||
        input.scope === "box" && (input.ownerState === "present" || activeFreeze || hasLocalPlacementWork(global, localMachineId)))
      return incomplete;
    const unresolvedLegacyCas = global.prepare("SELECT 1 FROM roam_home_actions WHERE cancelled=0 AND committed_home_json IS NULL LIMIT 1").get();
    // A hub freeze or CAS alone does not name both endpoints.
    let unattributed = !!unresolvedLegacyCas || hasUnboundMirror(global, journal, localMachineId) ||
      (input.scope === "box" ? input.ownerState !== "absent" : activeFreeze);
    for (const operation of operations) {
      if (removalId && (moveOperation(operation) ||
          operation.kind === peerRemovalKind && operation.id === removalId && operation.machineId === input.oldMachineId)) continue;
      if (input.scope === "box" && operation.kind === "relocate-v0") {
        if (!participantSettled(global, journal, operation, input)) unattributed = true;
        continue;
      }
      const peer = operationPeer(operation, localMachineId, sync.acceptPeers);
      if (operation.machineId === input.oldMachineId || peer === input.oldMachineId) return incomplete;
      if (peer === undefined || input.scope === "box") unattributed = true;
    }
    if (unattributed) return removalId ? incomplete : { kind: "unknown", reason: "rebind-pending" };
    return movesInFlight ? inFlight : { kind: "clear" };
  } catch {
    return { kind: "unknown", reason: "rebind-pending" };
  }
}
