import { readLocalRecord } from "./local-records";
import type { Db } from "@spider/db-core";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import type { MachineId } from "@spider/db-core/roam/types";
import { decodeManagedHome, readManagedHome, sameManagedHome } from "./home";
import { clearCheckoutConfigReview, configWorktree, isConfigReviewGeneration, parseWorkspaceConfigHold,
  readCheckoutConfigReview, rememberCheckoutConfigChanges, type WorkspaceConfigHold } from "./project-config";
import { decodeStopBlocker, type OperationBinding, type SessionStatus, type SessionStopStore, type SessionTransition, type StopBlocker, type StopMode, type StopObservation } from "./session-stop-types";
import type { RelocateHome, SessionId, SessionPlacement, StoppedHome } from "./types";

const TRANSITION = "session-transition";
const OPERATION = "session-transition-operation";
const CONFIG_LOCATION = "workspace-config-location";

/** Write the hub's review view atomically with the held home. The install owns the destination copy. */
export function cacheWorkspaceConfigHold(db: Db, placement: SessionPlacement, generation: string, hold: WorkspaceConfigHold): void {
  rememberCheckoutConfigChanges(db, placement, generation, hold.paths);
  writeLocal(db, CONFIG_LOCATION, placement.sessionId, configWorktree(placement));
}

function invalid(): never {
  throw new Error("Invalid stored session transition or operation binding");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function array(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) invalid();
  return value;
}
function text(value: unknown): string {
  if (!validUnicode(value) || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value;
}
function integer(value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) invalid();
  return value;
}
function timestamp(value: unknown): number | null {
  return value === null ? null : integer(value, 0);
}
function machine(value: unknown): string {
  if (!isRoamUuid(value)) invalid();
  return value;
}
function mode(value: unknown): StopMode {
  if (value !== "graceful" && value !== "hard") invalid();
  return value;
}
function parseObservation(value: unknown, sessionId: SessionId): StopObservation {
  const o = object(value);
  const home = o.home === null ? null : decodeManagedHome(object(o.home));
  if (o.sessionId !== sessionId || (home && home.sessionId !== sessionId)) invalid();
  const fields = { sessionId, machineId: machine(o.machineId), home, observedAt: timestamp(o.observedAt),
    bootId: o.bootId === null ? null : text(o.bootId) };
  const e = object(o.evidence);
  switch (e.kind) {
    case "checking": return { ...fields, evidence: { kind: e.kind } };
    case "pending": return { ...fields, evidence: { kind: e.kind, reason: text(e.reason), blockers: array(e.blockers).map(decodeStopBlocker) } };
    case "confirmed": {
      const p = e.owner === null ? null : object(e.owner);
      const owner = p && { pid: integer(p.pid, 1), startIdentity: text(p.startIdentity), bootId: text(p.bootId) };
      return { ...fields, evidence: { kind: e.kind, owner } };
    }
    default: return invalid();
  }
}
function parseTransition(value: unknown, key: string): SessionTransition {
  const r = object(value);
  const expected = decodeManagedHome(object(r.expected));
  const committed = decodeManagedHome(object(r.committed));
  if (committed.sessionId !== key || expected.sessionId !== key || expected.epoch > committed.epoch) invalid();
  const fields = { operationId: text(r.operationId), expected, contactReason: r.contactReason === null ? null : text(r.contactReason) };
  if (r.workspaceConfigHold !== undefined && r.action !== "relocate") invalid();
  if (r.action === "start" && committed.state === "running") {
    return { ...fields, action: r.action, committed, observedAt: timestamp(r.observedAt) };
  }
  if ((r.action === "stop" || r.action === "relocate" || r.action === "force") && committed.state === "stopped") {
    const displaced = array(r.displaced).map(machine);
    const observations = array(r.observations).map(o => parseObservation(o, committed.sessionId));
    const unseenObservers = new Set(displaced);
    if (unseenObservers.size !== displaced.length) invalid();
    // Force can return the home to a machine that has not yet proved exit.
    unseenObservers.add(committed.machineId);
    if (observations.some(o => !unseenObservers.delete(o.machineId))) invalid();
    const hold = r.workspaceConfigHold === undefined ? undefined : parseWorkspaceConfigHold(r.workspaceConfigHold);
    return { ...fields, action: r.action, committed, mode: mode(r.mode), displaced, observations,
      ...(hold && { workspaceConfigHold: hold }) };
  }
  return invalid();
}
function parseBinding(value: unknown, key: string): OperationBinding {
  const b = object(value), r = object(b.request);
  const committed = decodeManagedHome(object(b.committed));
  const operationId = text(r.operationId);
  const homeEpoch = integer(r.homeEpoch, 1);
  if (operationId !== key || r.sessionId !== committed.sessionId || homeEpoch > committed.epoch) invalid();
  const request = { operationId, sessionId: committed.sessionId, machineId: machine(r.machineId), homeEpoch };
  if (b.action === "start" && committed.state === "running") {
    if (r.configReview !== undefined && !isConfigReviewGeneration(r.configReview)) invalid();
    return { action: b.action, request: { ...request, ...(r.configReview && { configReview: r.configReview }) }, committed };
  }
  if (b.action === "stop" && committed.state === "stopped") return { action: b.action, request: { ...request, mode: mode(r.mode) }, committed };
  return invalid();
}
function sameBinding(a: OperationBinding, b: OperationBinding): boolean {
  return a.action === b.action && a.request.operationId === b.request.operationId &&
    a.request.sessionId === b.request.sessionId && a.request.machineId === b.request.machineId &&
    a.request.homeEpoch === b.request.homeEpoch && sameManagedHome(a.committed, b.committed) &&
    (a.action === "start" ? b.action === "start" && a.request.configReview === b.request.configReview
      : b.action === "stop" && a.request.mode === b.request.mode);
}

interface ObservableStopStore extends SessionStopStore {
  subscribe(id: SessionId, changed: () => void): () => void;
}

/** Hub global store only. Call write under the session operation lock, on the same connection as the home CAS. */
export function createSessionStopStore(db: Db): ObservableStopStore {
  const listeners = new Map<SessionId, Set<() => void>>();
  function operation(id: string): OperationBinding | null {
    const saved = readLocal<unknown>(db, OPERATION, id);
    return saved === undefined ? null : parseBinding(saved, id);
  }
  return {
    current(id) {
      const saved = readLocal<unknown>(db, TRANSITION, id);
      return saved === undefined ? null : parseTransition(saved, id);
    },
    list() {
      const seen = new Set<string>();
      return localEntries<unknown>(db, TRANSITION).map(({ key, value }) => {
        if (seen.has(key)) invalid();
        seen.add(key);
        return parseTransition(value, key);
      });
    },
    operation,
    configReview(home, placement) {
      if (placement) return readCheckoutConfigReview(db, home.machineId, configWorktree(placement));
      const known = readLocal<unknown>(db, CONFIG_LOCATION, home.sessionId);
      if (typeof known === "string") return readCheckoutConfigReview(db, home.machineId, known);
      const row = db.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").get(home.sessionId) as { stores_json: string } | undefined;
      if (!row) return undefined;
      const worktrees = parseLocationStores(JSON.parse(row.stores_json), { allowEmpty: true }).filter(key => key.startsWith("worktree:"));
      if (worktrees.length === 1) return readCheckoutConfigReview(db, home.machineId, worktrees[0]);
    },
    clearConfigReview: (placement, generation) => clearCheckoutConfigReview(db, placement, generation),
    subscribe(id, changed) {
      let group = listeners.get(id);
      if (!group) listeners.set(id, group = new Set());
      group.add(changed);
      return () => { if (group.delete(changed) && group.size === 0) listeners.delete(id); };
    },
    write(record, binding) {
      const id = record.committed.sessionId;
      const saved = parseTransition(record, id);
      // In a CAS hook this is a savepoint. Without a CAS it takes the write lock itself.
      db.withRetry(() => db.raw.transaction(() => {
        if (!binding) {
          writeLocal(db, TRANSITION, id, saved);
          return;
        }
        const opId = binding.request.operationId;
        const next = parseBinding(binding, opId);
        if (!sameManagedHome(saved.committed, next.committed)) invalid();
        const existing = operation(opId);
        if (existing && !sameBinding(existing, next)) throw new Error("Session operation ID is already bound");
        writeLocal(db, TRANSITION, id, saved);
        if (!existing) writeLocal(db, OPERATION, opId, next);
      }).immediate());
      // A CAS hook uses a savepoint. Notify after the outer synchronous transaction unwinds.
      if (listeners.has(id)) queueMicrotask(() => { for (const changed of listeners.get(id) ?? []) changed(); });
      return undefined;
    },
  };
}

function confirmedExit(observation: StopObservation | undefined): boolean {
  return observation?.evidence.kind === "confirmed" && observation.observedAt !== null && observation.bootId !== null &&
    (observation.evidence.owner === null || observation.evidence.owner.bootId === observation.bootId);
}

export function hasStopProof(home: StoppedHome, observer: string, record: { observations: readonly StopObservation[] }): boolean {
  const observation = record.observations.find(item => item.machineId === observer);
  return !!observation && observation.sessionId === home.sessionId && sameManagedHome(observation.home, home) && confirmedExit(observation);
}

export function displacedByForce(expected: RelocateHome, home: StoppedHome, record: SessionTransition | null): MachineId[] {
  const prior = record && record.action !== "start" ? record : null;
  const displaced = new Set(prior?.displaced.filter(machine => !hasStopProof(prior.committed, machine, prior)));
  const sourceConfirmed = expected.state === "stopped" && prior && sameManagedHome(prior.committed, expected) &&
    hasStopProof(expected, expected.machineId, prior);
  if (expected.machineId !== home.machineId && !sourceConfirmed) displaced.add(expected.machineId);
  return [...displaced];
}

/** Read one cached snapshot without contacting a machine or changing evidence. */
export function readCachedSessionStatus(db: Db, sessionId: SessionId, now: number): SessionStatus {
  return db.raw.transaction(() => {
    const home = readManagedHome(db, sessionId);
    const store = createSessionStopStore(db);
    const record = store.current(sessionId);
    const status = projectSessionStatus(home, record, sessionId, now, home?.state === "stopped" ? store.configReview?.(home)?.hold : undefined);
    if (!home) {
      const placement = readLocalRecord(db, "relocate-managed", sessionId).own;
      // The shared home decoder recognizes legacy rows by state alone. Check
      // their remaining fields before using one as evidence of non-management.
      const row = db.prepare("SELECT machine_id, epoch, move_id, updated_at FROM session_homes WHERE session_id=?").get(sessionId) as Record<string, unknown> | undefined;
      if (row) {
        machine(row.machine_id);
        integer(row.epoch, 1);
        integer(row.updated_at, 0);
        if (row.move_id !== null) text(row.move_id);
      }
      const bound = !record && !placement && localEntries<unknown>(db, OPERATION)
        .some(({ key, value }) => parseBinding(value, key).request.sessionId === sessionId);
      return { ...status, reason: record || placement || bound ? "home-unavailable" : "unmanaged-session" };
    }
    return status;
  })();
}

function describeBlocker(blocker: StopBlocker, machineId: MachineId): string {
  if (blocker.kind === "check") return "Exit checks could not verify absence.";
  if (blocker.kind === "record") {
    const who = blocker.sessionId === null ? "unattributable" : `session ${JSON.stringify(blocker.sessionId)}`;
    const context = `Unreadable ${blocker.record} record (${who}) on ${machineId}. The session's home stays stopped; enforcement continues.`;
    const doctor = `Run spider roam doctor ${machineId} to see the record.`;
    if (blocker.sessionId === null || blocker.record === "relocate-managed")
      return `${context} No command clears this record yet. Stop stays pending on ${machineId} until it is repaired. ${doctor}`;
    const target = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(blocker.sessionId) ? blocker.sessionId : "<session>";
    const retry = `Rerun spider roam stop ${target}.`;
    if (blocker.record === "relocate-stop-mode")
      return `${context} The next Stop check rewrites this record when you rerun Stop. ${retry}`;
    return `${context} ${retry} The next Stop check rewrites this record only if it captures fresh owner evidence. Until then, Stop stays pending on ${machineId}. ${doctor}`;
  }
  const job = `Job ${JSON.stringify(blocker.id)} is still running or unverified.`;
  return blocker.cancelFromOwner ? `${job} Run \`spider kill id:${JSON.stringify(blocker.id)}\` from the owning session.` : job;
}

export function projectSessionStatus(home: RelocateHome | null, record: SessionTransition | null, id: SessionId, now: number,
  checkoutHold?: WorkspaceConfigHold): SessionStatus {
  const base: SessionStatus = {
    sessionId: id,
    machineId: home?.machineId ?? null,
    homeEpoch: home?.epoch ?? null,
    homeState: home?.state ?? null,
    status: null,
    reason: null,
    observedAt: null,
  };
  if (!home) return base;
  if (home.state === "moving") return { ...base, status: "moving" };
  const matching = record && sameManagedHome(home, record.committed) ? record : null;
  if (home.state === "running") {
    if (matching?.action !== "start") return base;
    return matching.observedAt === null
      ? { ...base, status: "starting", reason: matching.contactReason }
      : { ...base, status: "running", observedAt: matching.observedAt };
  }
  const hold = checkoutHold ?? (matching?.action === "relocate" ? matching.workspaceConfigHold : undefined);
  if (hold) base.workspaceConfigHold = hold;
  const pending: SessionStatus = { ...base, status: "stop-pending", reason: "Exit has not been confirmed." };
  if (!matching || matching.action === "start") return pending;

  const observations = new Map(matching.observations.filter(o => o.sessionId === id).map(o => [o.machineId, o]));
  const observation = observations.get(home.machineId);
  const observedAt = observation?.observedAt ?? null;
  const exact = (machine: string) => {
    const o = observations.get(machine);
    return o && sameManagedHome(o.home, home) ? o : undefined;
  };
  const local = exact(home.machineId);
  const homeConfirmed = confirmedExit(local);
  const unverified = matching.displaced.filter(machine => !confirmedExit(exact(machine)));
  if (homeConfirmed && unverified.length === 0) return { ...base, status: "stopped", observedAt };

  const reasons = new Set<string>();
  if (unverified.length > 0) {
    const displaced = `${unverified.join(", ")} may still be running.`;
    reasons.add(homeConfirmed ? `Stopped on ${home.machineId}. ${displaced}` : displaced);
  }
  for (const machine of [home.machineId, ...matching.displaced]) {
    const evidence = exact(machine)?.evidence;
    if (evidence?.kind !== "pending") continue;
    if (!evidence.blockers.length) reasons.add("Exit checks could not verify absence.");
    for (const blocker of evidence.blockers) reasons.add(describeBlocker(blocker, machine));
  }
  if (matching.contactReason !== null) reasons.add(matching.contactReason);
  if (observation && !local) reasons.add(observation.home === null ? "The stopped replica is missing." : "The replica does not match the stopped home.");
  if (reasons.size > 0) return { ...pending, reason: [...reasons].join(" "), observedAt };
  if (local?.evidence.kind === "checking" && observedAt !== null) {
    // Stopping assumes the box and Mac wall clocks agree within the 10-second
    // window. A future or stale timestamp stays pending. Confirmation does not expire.
    const age = now - observedAt;
    if (age >= 0 && age < 10_000) return { ...base, status: "stopping", observedAt };
    return { ...pending, reason: "The exit check is not current.", observedAt };
  }
  return { ...pending, observedAt };
}
