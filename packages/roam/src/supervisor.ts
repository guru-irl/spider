import { randomUUID } from "node:crypto";
import type { ExactLaunchAdmission } from "@spider/herdr/sessions/launcher";
import type { Home, MachineId, Probe, HubOperationReadiness, SessionState } from "@spider/db-core/roam/types";
import type { Clock, Diagnostic, HostIntent, Journal, Outcome } from "./contracts";
import type { IntentState, IntentStore, VersionedIntent } from "./intent";
import type { SyncHandshake } from "./revocation";
import { LEGACY_AUTOMATIC_READ_SUSPENSION } from "./intent";
import { HOSTING_WARNING_CODE, safeLaunchExit, type HostingCheck, type HostingWarning, type LaunchExit } from "./hosting-warning";
import { safeCauseCode } from "./cause-codes";
import { isMachineId } from "./machine-id";
import { isBoxRestartOffer, sameOwner, type BoxRestartOffer } from "./planned-restart";

export interface SupervisorReconnectPorts {
  machineId: MachineId;
  /** Stop and durably retire every local session before resolving. Failure remains retire-only. */
  stopSessions(): Promise<void>;
  sync(): Promise<void>;
}
export async function reconnectSupervisor(reply: SyncHandshake, ports: SupervisorReconnectPorts): Promise<boolean> {
  if (!reply || !isMachineId(reply.machineId) || reply.machineId !== ports.machineId || !(reply.kind === "accepted" && reply.reason === "ok" || reply.kind === "retire-only" && reply.reason === "machine-revoked"))
    throw new Error("Invalid sync handshake");
  if (reply.kind === "retire-only") { await ports.stopSessions(); return false; }
  await ports.sync();
  return true;
}

export interface SupervisorObservation {
  home: Home | null | "unknown" | "conflict";
  origin: MachineId | null;
  localMachine: MachineId;
  states: readonly SessionState[];
  unfinishedFreeze: boolean;
  intent: HostIntent;
  owner: Probe;
  diagnostics: readonly Diagnostic[];
}
export const RUNNING_INTENT_SOURCE_UNAVAILABLE = "running-intent-source-unavailable";

/** Task 3.4 owns the writer. It durably lists running and stopped sessions with exact epoch, file and mapped cwd.
 * The writer persists stop or user quit, preserves intent on reload, and permits resume only after doctor. It must
 * coordinate intent changes with launch admission. Missing or unreadable data never permits launch; notifications
 * are hints and may be missed, duplicated or reordered. */
export interface RunningIntentSource {
  list(): Promise<readonly string[]>;
  get(sessionId: string): Promise<HostIntent | null>;
  subscribe(listener: () => void): () => void;
}
export interface LaunchReservation { operationId: string }
export type SupervisorLaunchOutcome = Outcome<HubOperationReadiness> & { launchExit?: LaunchExit };
export interface LaunchInvocation {
  intent: HostIntent; mode: "initial" | "reconcile"; reservation: LaunchReservation;
  plannedRestart?: BoxRestartOffer;
  /** Called only after the exact handoff is durable, immediately before spawn. */
  beforeSpawn(): Promise<ExactLaunchAdmission>;
}
export type SupervisorLaunch = { intent: HostIntent; mode: "fresh" } |
  { intent: HostIntent; mode: "reconcile"; reservation: LaunchReservation };
export interface PlannedRestartPorts {
  enabled(intent: HostIntent): Promise<boolean>;
  offer(intent: HostIntent, owner: Readonly<Extract<Probe, { kind: "live" }>["identity"]>): Promise<unknown>;
  /** Verify the exact target and local prerequisites. Only a definite invalidation cancels. */
  recheck(offer: BoxRestartOffer, intent: HostIntent): Promise<"current" | "cancelled" | "unknown">;
  /** Fence new work and flush without exiting. Pi must recheck authority after reading the durable acknowledgement. */
  prepareExit(offer: BoxRestartOffer): Promise<"flushed" | "defer" | "cancelled">;
  /** The old kernel birth must be gone; a missing session lock alone is not exit proof. */
  confirmExit(offer: BoxRestartOffer): Promise<boolean>;
  /** Return the exact launch lineage's next operation ID. Must be stable across an interrupted reservation. */
  operationId(offer: BoxRestartOffer, intent: HostIntent): Promise<string>;
  /** Prove target identity, per-store locks, broker reach and session placement for this successor. */
  readiness(offer: BoxRestartOffer, owner: Readonly<Extract<Probe, { kind: "live" }>["identity"]>, ready: HubOperationReadiness): Promise<boolean>;
}
export interface SupervisorPorts {
  clock: Clock;
  journal: Journal;
  intents: IntentStore;
  runningIntents: RunningIntentSource;
  events: { subscribe(listener: () => void): () => void };
  connection?: SupervisorReconnectPorts & { handshake(): Promise<SyncHandshake> };
  inspect(sessionId: string): Promise<SupervisorObservation>;
  launch(request: SupervisorLaunch): Promise<SupervisorLaunchOutcome>;
  plannedRestart?: PlannedRestartPorts;
  stop(sessionId: string): Promise<Probe>;
  cancelStop?(sessionId: string): void;
  restart?(intent: HostIntent, previous: IntentState["supervision"]): Promise<void>;
  notify(sessionId: string, reason: string): Promise<void>;
  hostingWarning?(sessionId: string, warning: HostingWarning | null): Promise<void>;
  readHostingWarning?(sessionId: string): Promise<HostingWarning | undefined>;
}

function sameIntent(a: HostIntent, b: HostIntent): boolean {
  return sameAuthority(a, b) && a.suspended === b.suspended;
}
function sameAuthority(a: HostIntent, b: HostIntent): boolean {
  return a.sessionId === b.sessionId && a.epoch === b.epoch && a.desired === b.desired &&
    a.file === b.file && a.cwd === b.cwd && a.moveId === b.moveId;
}
function clearPlan(state: IntentState): IntentState {
  const { plannedRestart: _plan, ...rest } = state;
  return rest;
}
const validOperationId = (id: string): boolean => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);

/** Reserve before any call; an invoking reservation can only enter the reconciliation path. */
export function createDurableLaunchPort(input: {
  intents: IntentStore;
  authorize(intent: HostIntent): Promise<boolean>;
  /** Independently recheck planned exit proof and the target under the exact launch fence. */
  authorizePlanned?(offer: BoxRestartOffer, intent: HostIntent): Promise<boolean>;
  invoke(request: LaunchInvocation): Promise<SupervisorLaunchOutcome>;
  operationId?: (intent: HostIntent) => string;
}): SupervisorPorts["launch"] {
  const completedInvocations = new Map<string, string>();
  const result = (intent: HostIntent, reason: string, operationId = ""): Outcome<HubOperationReadiness> =>
    ({ code: 2, reason, operationId, home: null, epoch: intent.epoch, repairCommand: null, value: null });
  return async request => {
    const { intent } = request;
    let row = await input.intents.get(intent.sessionId);
    if (!row) return result(intent, "launch-intent-unavailable");
    if (request.mode === "fresh") {
      if (row.value.supervision.kind === "launching") return result(intent, "launch-reservation-exists", row.value.supervision.operationId);
      if (row.value.plannedRestart || row.value.supervision.kind !== "idle" || !sameIntent(row.value.intent, intent) || intent.desired !== "running" || intent.suspended !== null) {
        return result(intent, "launch-intent-stale");
      }
      const operationId = input.operationId ? input.operationId(intent) : randomUUID();
      if (!validOperationId(operationId)) throw new Error("Invalid launch operation ID");
      const reserved: IntentState = { ...row.value, supervision: { kind: "launching", operationId, phase: "reserved" } };
      if ((await input.intents.update(intent.sessionId, row.version, reserved)).kind !== "updated") return result(intent, "launch-intent-stale", operationId);
      row = await input.intents.get(intent.sessionId);
      if (!row || row.value.supervision.kind !== "launching" || row.value.supervision.operationId !== operationId || row.value.supervision.phase !== "reserved") {
        return result(intent, "launch-intent-stale", operationId);
      }
    } else if (row.value.supervision.kind !== "launching" || row.value.supervision.operationId !== request.reservation.operationId) {
      return result(intent, "launch-reservation-mismatch", request.reservation.operationId);
    }
    const pending = row.value.supervision;
    if (pending.kind !== "launching" || !sameIntent(row.value.intent, intent) || intent.desired !== "running" || intent.suspended !== null) {
      return result(intent, "launch-intent-stale");
    }
    const offer = row.value.plannedRestart?.offer;
    if (offer && (!input.authorizePlanned || row.value.plannedRestart?.phase !== "acknowledged")) {
      return result(intent, "launch-intent-stale", pending.operationId);
    }
    const authorize = async () => await input.authorize(intent) && (!offer || await input.authorizePlanned?.(offer, intent) === true);
    let mode: LaunchInvocation["mode"] = "reconcile";
    if (pending.phase === "reserved") {
      if (await authorize()) {
        // A returned callback needs reconciliation even when spawn was not admitted.
        if (completedInvocations.get(intent.sessionId) !== pending.operationId) mode = "initial";
      } else if (request.mode === "fresh" || offer) return result(intent, "launch-pending", pending.operationId);
      // A live owner forbids another spawn, not recovery of the reserved operation.
      const current = await input.intents.get(intent.sessionId);
      if (!current || current.version !== row.version) return result(intent, "launch-intent-stale", pending.operationId);
    }
    const admitted = row;
    const outcome = await input.invoke({ intent, mode,
      reservation: { operationId: pending.operationId }, ...(offer ? { plannedRestart: offer } : {}), async beforeSpawn() {
        if (offer && mode === "reconcile") return "pending";
        if (!await authorize()) return "cancelled";
        const next: IntentState = { ...admitted.value, supervision: { ...pending, phase: "invoking" } };
        return (await input.intents.update(intent.sessionId, admitted.version, next)).kind === "updated" ? "admitted" : "pending";
      } });
    completedInvocations.set(intent.sessionId, pending.operationId);
    return outcome;
  };
}

function permitted(observation: SupervisorObservation, id: string): boolean {
  const { home, origin, localMachine, states, intent } = observation;
  if (intent.sessionId !== id || !states.length || states.some(state => state.sessionId !== id || state.state !== "active" || state.epoch !== intent.epoch)) return false;
  if (home === "unknown" || home === "conflict") return false;
  return home === null ? origin === localMachine && intent.epoch === 1
    : home.sessionId === id && home.machineId === localMachine && home.epoch === intent.epoch;
}

export function createSupervisor(ports: SupervisorPorts): { reconcile(): Promise<void>; start(): void; stop(): Promise<void> } {
  let working: Promise<void> | null = null, requested = false, started = false;
  let unsubscribe: (() => void) | undefined, unsubscribeIntent: (() => void) | undefined, cancelSweep: (() => void) | undefined;
  const failures = new Map<string, HostingWarning>();
  const unpublishedWarnings = new Map<string, HostingWarning>();
  const retries = new Map<string, { at: number; cancel(): void }>();
  const trigger = () => { if (started) void reconcile().catch(() => {}); };
  function cancelRetry(id: string): void { retries.get(id)?.cancel(); retries.delete(id); }
  function retryAt(id: string, at: number): void {
    if (!started || retries.get(id)?.at === at) return;
    cancelRetry(id);
    const cancel = ports.clock.later(Math.max(0, at - ports.clock.now()), () => { retries.delete(id); trigger(); });
    retries.set(id, { at, cancel });
  }
  async function save(id: string, current: VersionedIntent, value: IntentState): Promise<boolean> {
    return (await ports.intents.update(id, current.version, value)).kind === "updated";
  }
  async function suspend(id: string, current: VersionedIntent, reason: string): Promise<void> {
    if (current.value.intent.suspended !== null) return;
    if (await save(id, current, { ...current.value, intent: { ...current.value.intent, suspended: reason } })) {
      await ports.notify(id, reason);
    }
  }
  async function hostingFailure(id: string, check: HostingCheck, error: unknown, immediate = false): Promise<void> {
    const previous = failures.get(id) ?? await ports.readHostingWarning?.(id);
    if (check !== "launch" && previous?.check === "launch" &&
        (previous.count === 3 || previous.causeCode === "participant-exited-before-readiness")) {
      failures.set(id, previous);
      return;
    }
    const cause = error && typeof error === "object" && "code" in error ? safeCauseCode(error.code) : undefined;
    const causeCode = check === "inspection" ? cause ?? "inspection-unavailable" : check === "launch" ? cause ?? "launch-unavailable" : undefined;
    if (!previous) console.error(JSON.stringify({ event: HOSTING_WARNING_CODE, sessionId: id, code: HOSTING_WARNING_CODE, check,
      ...(causeCode === undefined ? {} : { causeCode }) }));
    const exit = error && typeof error === "object" && "launchExit" in error ? safeLaunchExit(error.launchExit) : undefined;
    const warning: HostingWarning = { code: HOSTING_WARNING_CODE, check, since: previous?.since ?? ports.clock.now(), count: Math.min(3, (previous?.count ?? 0) + 1),
      ...(causeCode === undefined ? {} : { causeCode }), ...(check === "launch" ? exit : {}) };
    // A confirmed early exit is actionable immediately. Other failures need three failed passes.
    failures.set(id, warning);
    if ((immediate || warning.count === 3) && JSON.stringify(previous) !== JSON.stringify(warning)) {
      unpublishedWarnings.set(id, warning);
      await ports.hostingWarning?.(id, warning);
      unpublishedWarnings.delete(id);
    }
  }
  async function retryWarning(id: string): Promise<void> {
    const warning = unpublishedWarnings.get(id);
    if (!warning) return;
    await ports.hostingWarning?.(id, warning);
    unpublishedWarnings.delete(id);
  }
  async function recordCrash(id: string, current: VersionedIntent, attempt: { check: HostingCheck }, stableSince?: number): Promise<boolean> {
    const state = clearPlan(current.value), now = ports.clock.now();
    if (stableSince !== undefined && now < stableSince || state.failures.some(at => at > now)) {
      await suspend(id, current, "Cannot verify the crash history clock"); return false;
    }
    const failures = [...state.failures.filter(at => now - at <= 600_000), now];
    if (failures.length >= 5) {
      const reason = "Repeated session crashes need review";
      const updated = await save(id, current, { ...state, failures, intent: { ...state.intent, suspended: reason },
        supervision: { kind: "idle", nextAttemptAt: null } });
      if (updated) await ports.notify(id, reason);
      return updated;
    }
    const delay = [5_000, 15_000, 60_000, 300_000][failures.length - 1];
    const nextAttemptAt = now + delay;
    attempt.check = "restart";
    await ports.restart?.(state.intent, state.supervision);
    attempt.check = "intent-view";
    const updated = await save(id, current, { ...state, failures, supervision: { kind: "idle", nextAttemptAt } });
    if (updated) retryAt(id, nextAttemptAt);
    return updated;
  }
  function plannedAuthority(observation: SupervisorObservation, intent: HostIntent): boolean {
    const { home } = observation;
    return !!home && typeof home === "object" && home.moveId === intent.moveId &&
      observation.states.every(state => state.moveId === intent.moveId) &&
      sameIntent(intent, observation.intent) && !observation.unfinishedFreeze &&
      !observation.diagnostics.some(row => row.severity === "block") && permitted(observation, intent.sessionId);
  }

  /** False means the planned path owns this pass. Never fall through from an acknowledged exit to crash recovery. */
  async function advancePlan(current: VersionedIntent, observed: SupervisorObservation): Promise<boolean> {
    const state = current.value, plan = state.plannedRestart, adapter = ports.plannedRestart;
    const { intent, supervision } = state, id = intent.sessionId;
    if (!plan) {
      if (!adapter || supervision.kind !== "live" || observed.owner.kind !== "live" ||
          !sameOwner(supervision.identity, observed.owner.identity) || !plannedAuthority(observed, intent) || !await adapter.enabled(intent)) return true;
      const offer = await adapter.offer(intent, observed.owner.identity);
      if (!isBoxRestartOffer(offer) || offer.sessionId !== id || offer.homeEpoch !== intent.epoch || !sameOwner(offer.owner, observed.owner.identity)) return true;
      await save(id, current, { ...state, plannedRestart: { phase: "offered", offer } });
      return false;
    }
    if (!adapter) return false;
    const { offer } = plan;
    // A spawn may already have happened. Reconcile it even if the setting or release changed since dispatch.
    if (supervision.kind === "launching" && supervision.phase === "invoking") return true;
    const oldLive = observed.owner.kind === "live" && sameOwner(observed.owner.identity, offer.owner);
    const cancel = async (countCrash = false): Promise<false> => {
      const next = clearPlan(state);
      if (plan.phase === "acknowledged") {
        // An exit may be committed. Never reinterpret it as a crash or launch the rolled-back target.
        next.intent = { ...intent, suspended: "Planned restart cancelled; check session ownership" };
        if (supervision.kind === "launching") next.supervision = { kind: "idle", nextAttemptAt: null };
      }
      if (await save(id, current, next)) {
        if (next.intent !== intent) await ports.notify(id, next.intent.suspended!);
        if (countCrash) requested = true;
      }
      return false;
    };
    if (!plannedAuthority(observed, intent) || !await adapter.enabled(intent)) return cancel();
    if (plan.phase === "offered" && !oldLive) return cancel(observed.owner.kind === "absent");
    const target = await adapter.recheck(offer, intent);
    if (target === "cancelled") return cancel();
    if (target !== "current") return false;
    if (plan.phase === "offered") {
      const prepared = await adapter.prepareExit(offer);
      if (prepared === "cancelled") return cancel();
      if (prepared !== "flushed") return false;
      const checked = await ports.inspect(id), authoritative = await ports.runningIntents.get(id);
      if (!authoritative || !sameIntent(authoritative, intent) || !plannedAuthority(checked, intent) ||
          checked.owner.kind !== "live" || !sameOwner(checked.owner.identity, offer.owner) || !await adapter.enabled(intent)) return cancel(checked.owner.kind === "absent");
      const targetAfterFlush = await adapter.recheck(offer, intent);
      if (targetAfterFlush === "cancelled") return cancel();
      if (targetAfterFlush === "current") await save(id, current, { ...state, plannedRestart: { phase: "acknowledged", offer } });
      return false;
    }
    if (observed.owner.kind === "live" && !oldLive) return cancel();
    if (observed.owner.kind !== "absent" || await adapter.confirmExit(offer) !== true) return false;
    if (supervision.kind === "launching") return true;
    const operationId = await adapter.operationId(offer, intent);
    if (!validOperationId(operationId)) return cancel();
    const latest = await ports.runningIntents.get(id);
    if (!latest) return false;
    if (!sameIntent(latest, intent)) { requested = true; return false; }
    if (await save(id, current, { ...state, supervision: { kind: "launching", operationId, phase: "reserved" } })) requested = true;
    return false;
  }

  async function visit(id: string, attempt: { check: HostingCheck; launchResolved: boolean; earlyExit?: LaunchExit }): Promise<void> {
    const authoritative = await ports.runningIntents.get(id);
    if (!authoritative || authoritative.sessionId !== id) return;
    attempt.check = "intent-view";
    let current = await ports.intents.get(id);
    if (!current) {
      const initial: IntentState = { intent: authoritative, failures: [], supervision: { kind: "idle", nextAttemptAt: null } };
      if ((await ports.intents.update(id, null, initial)).kind !== "updated") return;
      current = await ports.intents.get(id);
      if (!current) return;
    }
    if (!sameAuthority(current.value.intent, authoritative) || authoritative.suspended && !current.value.intent.suspended) {
      const previous = current.value.intent;
      if (current.value.supervision.kind === "launching" && (previous.epoch !== authoritative.epoch || previous.file !== authoritative.file ||
          previous.cwd !== authoritative.cwd || previous.moveId !== authoritative.moveId)) return;
      let next: IntentState;
      if (authoritative.epoch > previous.epoch) {
        attempt.check = "inspection";
        const observed = await ports.inspect(id);
        if (!sameIntent(observed.intent, authoritative) || observed.owner.kind !== "absent" || observed.unfinishedFreeze ||
            observed.diagnostics.some(row => row.severity === "block") || !permitted(observed, id)) return;
        next = { intent: authoritative, failures: [], supervision: { kind: "idle", nextAttemptAt: null } };
      } else {
        // Stop remains authoritative. A changed running contract cannot inherit a stale offer.
        const { plannedRestart: plan, supervision } = current.value;
        const keep = plan && supervision.kind === "launching" && supervision.phase === "invoking";
        next = { ...(keep ? current.value : clearPlan(current.value)),
          supervision: !keep && plan?.phase === "acknowledged" ? { kind: "idle", nextAttemptAt: null } : supervision,
          intent: { ...authoritative, suspended: previous.suspended ?? authoritative.suspended ??
            (plan?.phase === "acknowledged" && authoritative.desired === "running" ? "Planned restart authority changed" : null) } };
      }
      if (!await save(id, current, next)) return;
      current = await ports.intents.get(id);
      if (!current) return;
    }
    const state = current.value;
    attempt.check = "inspection";
    const observation = await ports.inspect(id);
    if (!sameAuthority(state.intent, observation.intent)) return;
    if (state.intent.desired === "stopped") {
      attempt.launchResolved = true;
      cancelRetry(id);
      if (observation.owner.kind === "live") await ports.stop(id);
      else if (observation.owner.kind === "absent") ports.cancelStop?.(id);
      return;
    }
    ports.cancelStop?.(id);
    if (state.intent.suspended !== null) {
      cancelRetry(id);
      // Older failed observations persisted this local fence. Clear only that fence after a good read;
      // keep the reservation and re-enter normal admission with fresh authoritative evidence.
      if (state.intent.suspended === LEGACY_AUTOMATIC_READ_SUSPENSION && authoritative.suspended === null && observation.intent.suspended === null &&
          await save(id, current, { ...state, intent: { ...state.intent, suspended: null } })) requested = true;
      return;
    }
    if (!await advancePlan(current, observation)) return;
    if (observation.unfinishedFreeze) { await suspend(id, current, "An unfinished freeze needs review"); return; }
    if (observation.owner.kind === "uncertain") { await suspend(id, current, "Cannot prove the session owner absent"); return; }
    if (observation.diagnostics.some(item => item.severity === "block")) { await suspend(id, current, "Hosting prerequisites need review"); return; }
    if (!permitted(observation, id)) return;
    if (observation.owner.kind === "live" && state.supervision.kind !== "launching") {
      attempt.launchResolved = true;
      cancelRetry(id);
      if (state.supervision.kind !== "live" || JSON.stringify(state.supervision.identity) !== JSON.stringify(observation.owner.identity)) {
        await save(id, current, { ...state, supervision: { kind: "live", identity: observation.owner.identity, stableSince: ports.clock.now() } });
      } else if (state.failures.length && ports.clock.now() - state.supervision.stableSince >= 600_000) {
        await save(id, current, { ...state, failures: [] });
      }
      return;
    }
    if (state.supervision.kind === "live") {
      await recordCrash(id, current, attempt, state.supervision.stableSince);
      return;
    }
    if (state.supervision.kind === "idle" && state.supervision.nextAttemptAt !== null && state.supervision.nextAttemptAt > ports.clock.now()) {
      retryAt(id, state.supervision.nextAttemptAt); return;
    }
    if (state.supervision.kind !== "idle" && state.supervision.kind !== "launching") return;
    cancelRetry(id);
    const request: SupervisorLaunch = state.supervision.kind === "launching"
      ? { intent: state.intent, mode: "reconcile", reservation: { operationId: state.supervision.operationId } }
      : { intent: state.intent, mode: "fresh" };
    attempt.check = "inspection";
    const check = await ports.inspect(id);
    attempt.check = "running-intent";
    const rechecked = await ports.runningIntents.get(id);
    if (!rechecked || rechecked.suspended !== null || check.intent.suspended !== null || !sameAuthority(state.intent, rechecked) || !sameAuthority(state.intent, check.intent) || check.owner.kind === "uncertain" || request.mode === "fresh" && check.owner.kind !== "absent" ||
        check.unfinishedFreeze || check.diagnostics.some(item => item.severity === "block") || !permitted(check, id)) return;
    attempt.check = "launch";
    const outcome = await ports.launch(request);
    attempt.check = "intent-view";
    const latest = await ports.intents.get(id);
    if (!latest || !sameIntent(latest.value.intent, state.intent) || latest.value.supervision.kind !== "launching") return;
    if (request.mode === "reconcile" && outcome.code === 1 && outcome.reason === "adopted-exited" &&
        outcome.operationId === latest.value.supervision.operationId) {
      attempt.check = "inspection";
      const after = await ports.inspect(id), authorityAfter = await ports.runningIntents.get(id);
      if (after.owner.kind === "absent" && authorityAfter && authorityAfter.suspended === null && after.intent.suspended === null &&
          sameAuthority(latest.value.intent, authorityAfter) && sameAuthority(latest.value.intent, after.intent)) {
        if (await recordCrash(id, latest, attempt) && outcome.launchExit !== undefined) attempt.earlyExit = outcome.launchExit;
      }
      return;
    }
    if (outcome.code === 1 && ["missing-auth", "session-file-invalid", "process-identity-unavailable", "session-may-be-live"].includes(outcome.reason)) {
      await suspend(id, latest, "Hosting prerequisites need review"); return;
    }
    if (outcome.code === 0 && outcome.value && outcome.operationId === latest.value.supervision.operationId &&
        outcome.value.opId === latest.value.supervision.operationId && outcome.value.sessionId === id && outcome.value.epoch === state.intent.epoch &&
        outcome.value.file === state.intent.file && outcome.value.cwd === state.intent.cwd) {
      attempt.check = "inspection";
      const after = await ports.inspect(id);
      const authorityAfter = await ports.runningIntents.get(id);
      if (authorityAfter && authorityAfter.suspended === null && after.intent.suspended === null && sameAuthority(latest.value.intent, authorityAfter) && after.owner.kind === "live" && sameAuthority(latest.value.intent, after.intent) && permitted(after, id) &&
          !after.unfinishedFreeze && !after.diagnostics.some(item => item.severity === "block")) {
        const plan = latest.value.plannedRestart;
        if (plan) {
          if (!ports.plannedRestart || sameOwner(after.owner.identity, plan.offer.owner) ||
              !plannedAuthority(after, state.intent) || await ports.plannedRestart.readiness(plan.offer, after.owner.identity, outcome.value) !== true) return;
          const final = await ports.inspect(id), finalIntent = await ports.runningIntents.get(id);
          if (!finalIntent || !sameIntent(finalIntent, state.intent) || !plannedAuthority(final, state.intent) ||
              final.owner.kind !== "live" || !sameOwner(final.owner.identity, after.owner.identity)) return;
        }
        if (await save(id, latest, { ...clearPlan(latest.value), supervision: { kind: "live", identity: after.owner.identity, stableSince: ports.clock.now() } })) attempt.launchResolved = true;
      }
    }
  }
  async function reconcile(): Promise<void> {
    requested = true;
    if (!working) {
      working = (async () => {
        while (requested) {
          requested = false;
          if (ports.connection && !await reconnectSupervisor(await ports.connection.handshake(), ports.connection)) continue;
          for (const id of await ports.runningIntents.list()) {
            const attempt: { check: HostingCheck; launchResolved: boolean; earlyExit?: LaunchExit } = { check: "running-intent", launchResolved: false };
            try { await visit(id, attempt); }
            catch (error) { await retryWarning(id); await hostingFailure(id, attempt.check, error); continue; }
            if (attempt.earlyExit !== undefined) {
              await hostingFailure(id, "launch", { code: "participant-exited-before-readiness", launchExit: attempt.earlyExit }, true);
              continue;
            }
            if (attempt.launchResolved) unpublishedWarnings.delete(id); else await retryWarning(id);
            try {
              const stored = await ports.readHostingWarning?.(id), previous = failures.get(id) ?? stored;
              if (!attempt.launchResolved && (previous?.check === "launch" || stored?.check === "launch")) {
                if (previous?.check === "launch") failures.set(id, previous); else failures.delete(id);
                continue;
              }
              await ports.hostingWarning?.(id, null);
              failures.delete(id);
            } catch (error) { await hostingFailure(id, attempt.check, error); }
          }
        }
      })();
      void working.finally(() => { working = null; }).catch(() => {});
    }
    return working;
  }
  function sweep(): void {
    cancelSweep = ports.clock.later(10_000, () => { cancelSweep = undefined; if (started) { sweep(); trigger(); } });
  }
  return {
    reconcile,
    start() {
      if (started) return;
      started = true;
      try {
        unsubscribe = ports.events.subscribe(trigger);
        unsubscribeIntent = ports.runningIntents.subscribe(trigger);
        sweep(); trigger();
      } catch (error) { started = false; unsubscribe?.(); unsubscribe = undefined; throw error; }
    },
    async stop() {
      started = false;
      unsubscribe?.(); unsubscribe = undefined;
      unsubscribeIntent?.(); unsubscribeIntent = undefined;
      cancelSweep?.(); cancelSweep = undefined;
      for (const id of retries.keys()) cancelRetry(id);
      if (working) await working;
    },
  };
}
