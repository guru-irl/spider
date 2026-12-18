import { launchctlBinary, systemctlBinary } from "./service-manager";
import { resolveParticipantPi } from "./launcher";
import { causeCode, safeCauseCode, type CauseStep } from "./cause-codes";
import { agentFailureCode, AgentResponseError, peerPreflightIssue } from "./peer-errors";
import { setEnrolledPeerEnabled } from "./peer-enabled";
import { openJournal } from "./journal";
import { isRevoked, revokeMachine } from "./revocation";
import { readPendingMoves } from "./pending-moves";
import { inspectLegacyUpgrade, legacyUpgradeDiagnostic, type LegacyUpgradeInventory } from "./legacy-upgrade";
import { inspectLegacyPairServices } from "./legacy-pair-upgrade";
import { parseDoctorReport, remoteDoctor } from "./remote-observations";
import { INTERCOM_UNIQUENESS_DESCRIPTION } from "./intercom-readiness";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { waitReady } from "./hub-readiness";
import { assertTestConfigPath, openDb, openDbReadOnly } from "@spider/db-core";
import { storeScope } from "@spider/db-core/roam/codec";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import type { JsonObject, StoreKey } from "@spider/db-core/roam/types";
import { privateDirectory, readPrivateJson, syncStateDirectory, withProcessLock, writePrivateJson,
  type ProcessLockOptions } from "@spider/herdr/sessions/registry";
import { shellQuote } from "@spider/herdr/sessions/launch-environment";
import type { Diagnostic, Operation, Peer, RoamConfig, SessionRowFleetRound, SessionRowReleaseArgs, SessionRowReleaseCommit,
  SessionRowReleaseDigest, SessionRowReleaseHold, SessionRowReleaseHoldCode, SessionRowReleaseHome, SessionRowReleasePin,
  SessionRowReleaseResult, Transport } from "./contracts";
import { requestHubControl } from "./control-socket";
import { LEGACY_MOVE_UPGRADE_ADVICE, SessionRowFleetHeld, assertCompatibleConsumers, type SessionRowFleetProof } from "./diagnostics";
import { hubCoreSelection, hubServiceExists, hubServiceFile, installHubService, removeHubService, type LaunchdPorts } from "./launchd";
import { createLocalDiagnosticPorts, isPendingLaunchDiagnostic, localPendingLaunchDiagnostics } from "./local-diagnostics";
import { homeChangeInProgress, loadHerdrConfig } from "./production-hub";
import { compatibleConsumerPorts, type SessionRowFleetSource } from "./remote-observations";
import { recheckWorktree } from "./recheck";
import { openLocalCore, readLocalIdentity } from "./runtime";
import { listStoreKeys, parseUngathered } from "./store-inventory";
import { createStorePort } from "./stores";
import { createTransport, createProvisionTransport } from "./transport";
import { renderSupervisorUnit } from "./systemd";
import { installLocalV0Supervisor, localSupervisorInstallPorts, removeLocalSupervisor, type SupervisorInstallPorts } from "./relocate/service-install";
import { createHomeStore } from "./relocate/home";
import { withV0HomeLifecycle } from "./relocate/home-lifecycle";
import { localHerdrConnection } from "./relocate/local";
import { isMachineId } from "./machine-id";
import { isSessionRowReleaseBasis, isSessionRowReleaseCut, isSessionRowReleaseDigest, isSessionRowReleaseHome,
  isSessionRowReleasePin, parseSessionRowReleaseOperation, parseSessionRowReleaseResult, sameSessionRowReleaseStore,
  SESSION_ROW_RELEASE_MAX_STEPS, sessionRowReleaseCanonicalJson, sessionRowReleaseDigest } from "./session-row-activation";
import type { SyncAdapter } from "./sync";

function fleetBinding({ manifestDigest, members }: SessionRowFleetRound) {
  // The holder scan can change while the same proved processes remain loaded.
  return { manifestDigest, members: members.map(({ censusDigest: _, ...identity }) => identity) };
}

type SessionRowFleetBoundary = <T>(effect: (proof: SessionRowFleetProof) => T | Promise<T>) => Promise<T>;
export interface SessionRowFleetGate {
  enter(): Promise<SessionRowFleetBoundary>;
  transfer<T>(machineId: string, effect: (peer: Peer, assertCurrent: () => void) => T | Promise<T>): Promise<T>;
}

/** Release-only compatibility gate. It does not authorize a store, a home, or an effect. */
export function createSessionRowFleetGate(source: SessionRowFleetSource): SessionRowFleetGate {
  function prove() {
    let config: RoamConfig;
    try { config = source.readConfig(); }
    catch { throw new SessionRowFleetHeld("fleet-config-unavailable"); }
    return assertCompatibleConsumers(config, compatibleConsumerPorts(source));
  }
  return {
    /** Both restore and apply enter before any effects. Each slice uses the returned boundary. */
    async enter() {
      const admitted = fleetBinding((await prove()).round);
      return async <T>(effect: (proof: SessionRowFleetProof) => T | Promise<T>): Promise<T> => {
        const proof = await prove();
        if (!isDeepStrictEqual(fleetBinding(proof.round), admitted)) throw new SessionRowFleetHeld("fleet-binding-changed");
        proof.assertCurrent();
        return effect(proof);
      };
    },
    /** An earlier pass cannot admit a request or send after reconnect. Use the checked handle, not a new resolution. */
    async transfer<T>(machineId: string, effect: (peer: Peer, assertCurrent: () => void) => T | Promise<T>): Promise<T> {
      const proof = await prove();
      return effect(proof.peer(machineId), proof.assertCurrent);
    },
  };
}

type SeedAction = Extract<SessionRowReleaseArgs["request"], { action: "seed-store" }>;
type Basis = Extract<SessionRowReleaseArgs["request"], { action: "verify-backfill" }>["basis"];
type Digest = SessionRowReleaseDigest;
type StoreRef = SessionRowReleaseHold["target"];
type Scope = { target: SessionRowReleasePin; basis: Basis };
export interface SessionRowDecisionDivergence {
  hub: SessionRowReleasePin; owner: SessionRowReleasePin; home: SessionRowReleaseHome; rowKey: string; sourceCut: Basis["sourceCut"];
  displacedFingerprint: Digest; winnerFingerprint: Digest; deliveryDigest: Digest;
}
type ReleasePlan = { manifestDigest: string; scopes: readonly (Scope & { destinationProjectionDigest: Digest; workDigest: Digest })[];
  /** E commits these original decision facts to the scope's workDigest. */
  divergences: readonly SessionRowDecisionDivergence[] };
type ReleaseArchive = {
  store: SessionRowReleasePin; decision: SessionRowDecisionDivergence; planDigest: Digest; receiptDigest: Digest;
  /** Calculated from actual private archive values and the current pinned owner row, not from the receipt. */
  originalFingerprint: Digest; originalDeliveryDigest: Digest; currentWinnerFingerprint: Digest;
};
export type SessionRowApplyWork = { target: SessionRowReleasePin; workId: string } & (
  | { action: "prepare-store" }
  | { action: "seed-store"; home: SessionRowReleaseHome; seedCut: SeedAction["seedCut"]; ownerProofDigest: Digest });
type ReleaseHistory = {
  completedScopes: readonly (Scope & { receiptSetDigest: Digest; verificationDigest: Digest })[];
  divergences: readonly SessionRowDecisionDivergence[]; archives: readonly ReleaseArchive[];
  /** Original enrolled layout and owner roster for this activation. Keep its scope and work IDs across retries. */
  work: readonly SessionRowApplyWork[];
  assertCurrent(): void;
};
type ReleaseBinding = { releaseId: string; manifestDigest: Digest; planDigest: Digest };
type ReleaseEffect = { fleet: SessionRowFleetProof; assertCurrent(): void };
type ReadBack = { assertCurrent(): void };
type StepReadBack = ReadBack & { receipt: SessionRowReleaseCommit };
type DeactivationApproval = { releaseId: string; activationDigest: Digest };
type UnpreparedProof = {
  /** Prove this prepare never committed on the current pin. Reject partial groups and wrong indexes without DDL or repair. */
  readUnprepared(prepare: SessionRowReleaseArgs, effect: ReleaseEffect): Promise<ReadBack>;
};
type DeactivationPorts = UnpreparedProof & { approval: DeactivationApproval };
type LinkedPreparationPorts = UnpreparedProof & {
  /** Read-only proof of the exact enrolled link, not a legacy mapping or a newly created store. */
  readLinked(target: SessionRowReleasePin, effect: ReleaseEffect): Promise<ReadBack | null>;
};
export interface SessionRowActivationPorts {
  source: SessionRowFleetSource;
  /** Trusted local controller admission, not a CLI token or a peer claim. */
  approval: { releaseId: string; planDigest: Digest };
  lock?: ProcessLockOptions;
  /** Drain is not evidence of commit. assertSettled reconciles pending sync and home-change records. */
  sync: Pick<SyncAdapter, "drain"> & { assertSettled(): Promise<void> };
  /** Read a new dry run, or the retained original plan when resuming after effects. */
  readPlan(retained: Digest | null): Promise<ReleasePlan | null>;
  /** Each call rechecks the enrolled link, home, cut and previous read-back, then runs at most one E slice. */
  restoreStep(binding: ReleaseBinding, effect: ReleaseEffect): Promise<"progress" | "complete">;
  /** Return only complete E read-backs (keys, FTS, around, order, delivery and PR membership as applicable). */
  readHistory(binding: ReleaseBinding & { activationDigest: Digest | null }, fleet: SessionRowFleetProof): Promise<ReleaseHistory | null>;
  deactivation?: DeactivationPorts;
  preparation?: LinkedPreparationPorts;
  /** Read the exact step and current effect proof, including both index definitions for a layout. Null must prove absence. */
  readStep(args: SessionRowReleaseArgs, effect: ReleaseEffect): Promise<StepReadBack | null>;
  /** Pin the proved route and store. Pass assertCurrent into the synchronous catalog and owner guard. */
  execute(args: SessionRowReleaseArgs, effect: ReleaseEffect): Promise<SessionRowReleaseResult>;
}
export type SessionRowActivationCommand = { kind: "plan" } | { kind: "deactivate" } | { kind: "restore" | "apply"; digest: Digest };
type ActivationHold = SessionRowReleaseHoldCode | "mac-hub-required" | "plan-unapproved" | "activation-unapproved" | "deactivation-unapproved"
  | "history-unverified" | "release-hold" | "release-work-unsettled" | "session-row-activation-unbound" | "session-row-activation-reconcile";
export type SessionRowActivationResult = { code: 0; status: "planned"; planDigest: Digest }
  | { code: 0; status: "restored" | "applied" | "deactivated"; activationDigest: Digest }
  | { code: 1 | 3; status: "held"; reason: ActivationHold; pending: readonly StoreRef[] };
type ReleaseAdmission = { ok: false; reason: "release-hold" } | { ok: true; finish(): void };
type LinkedPreparationResult = { status: "prepared"; receiptDigest: Digest } | { status: "held"; reason: ActivationHold };
export interface SessionRowActivationControl {
  command(input: SessionRowActivationCommand): Promise<SessionRowActivationResult>;
  /** One resident background slice. Never call this from a move or ordinary store open. */
  prepareLinkedWorktree(target: SessionRowReleasePin): Promise<LinkedPreparationResult>;
  /** Call synchronously before admitting Move, force-home, conflicting Start/Stop or affected sync. */
  beginAffected(): ReleaseAdmission;
  /** Admit new optional seeds, including first-home seeds, only while active. Keep the admission until receipt or settlement. */
  beginSeed(): ReleaseAdmission;
  /** Acquire this before any per-peer provisioning lock. */
  withConflictingProvision<T>(effect: () => Promise<T>): Promise<T>;
  transfer<T>(machineId: string, effect: (peer: Peer, assertCurrent: () => void) => T | Promise<T>): Promise<T>;
}

const RELEASE_LOCK = "release-session-rows";
const MAX_RELEASE_WORK = 4096, MAX_STATE_BYTES = 8 * 1024 * 1024;
class ActivationHeld extends Error {
  constructor(readonly reason: ActivationHold) { super(reason); }
}
function requireRelease(condition: unknown, reason: ActivationHold): asserts condition {
  if (!condition) throw new ActivationHeld(reason);
}
const objectRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value: unknown, names: readonly string[]): value is Record<string, unknown> => objectRecord(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const bounded = (value: unknown): value is readonly unknown[] => Array.isArray(value) && value.length <= MAX_RELEASE_WORK;
const canon = sessionRowReleaseCanonicalJson;
const layoutKey = ({ machineId, storeKey }: StoreRef) => canon([machineId, storeKey]);
function sortedSet<T>(entries: readonly T[], reason: ActivationHold): T[] {
  requireRelease(bounded(entries), "limit-exceeded");
  const byKey = new Map(entries.map(value => [canon(value), value]));
  requireRelease(byKey.size === entries.length, reason);
  return [...byKey.keys()].sort().map(key => byKey.get(key)!);
}
function storeRef({ machineId, storeKey, streamId }: StoreRef): StoreRef { return { machineId, storeKey, streamId }; }
function validWork(value: unknown): value is SessionRowApplyWork {
  if (!objectRecord(value) || !isMachineId(value.workId) || !isSessionRowReleasePin(value.target) || storeScope(value.target.storeKey) !== "worktree") return false;
  if (value.action === "prepare-store") return fields(value, ["action", "target", "workId"]);
  if (value.action !== "seed-store" || !fields(value, ["action", "target", "workId", "home", "seedCut", "ownerProofDigest"]) ||
      !isSessionRowReleaseHome(value.home) || !isSessionRowReleaseCut(value.seedCut) || !isSessionRowReleaseDigest(value.ownerProofDigest)) return false;
  const work = value as SessionRowApplyWork & { action: "seed-store" };
  return work.home.machineId === work.target.machineId && sameSessionRowReleaseStore(work.target, work.seedCut.source);
}
function applyWork(work: readonly SessionRowApplyWork[], fleet: SessionRowFleetProof): SessionRowApplyWork[] {
  requireRelease(bounded(work) && work.every(validWork), "store-changed");
  const enrolled = new Set(fleet.round.members.map(member => member.machineId));
  const prepared = new Set<string>(), workIds = new Set<string>(), seeds = new Set<string>();
  const layouts = new Set<string>();
  const homes = new Map<string, SessionRowReleaseHome>();
  const ordered = [...work].sort((a, b) => a.action === b.action
    ? a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0 : a.action === "prepare-store" ? -1 : 1);
  for (const item of ordered) {
    requireRelease(enrolled.has(item.target.machineId) && !workIds.has(item.workId), "store-changed");
    workIds.add(item.workId);
    const pin = canon(item.target);
    if (item.action === "prepare-store") {
      const key = layoutKey(item.target);
      requireRelease(!layouts.has(key), "store-changed");
      layouts.add(key);
      prepared.add(pin);
    } else {
      requireRelease(prepared.has(pin), "not-prepared");
      const previous = homes.get(item.home.sessionId);
      requireRelease(!previous || isDeepStrictEqual(previous, item.home), "home-changed");
      homes.set(item.home.sessionId, item.home);
      const seed = canon([item.target, item.home.sessionId, item.home.homeEpoch]);
      requireRelease(!seeds.has(seed), "step-conflict");
      seeds.add(seed);
    }
  }
  return ordered;
}

function historyProjection(plan: ReleasePlan, history: ReleaseHistory, binding: ReleaseBinding, hubMachineId: string) {
  const scopeKey = ({ target, basis }: Scope) => canon({ target, basis });
  const expectedScopes = new Set(plan.scopes.map(scopeKey));
  const completedScopes = sortedSet(history.completedScopes, "history-unverified");
  requireRelease(completedScopes.length === expectedScopes.size && completedScopes.every(row =>
    fields(row, ["target", "basis", "receiptSetDigest", "verificationDigest"]) &&
    isSessionRowReleaseDigest(row.receiptSetDigest) && isSessionRowReleaseDigest(row.verificationDigest) && expectedScopes.delete(scopeKey(row))), "history-unverified");

  // Match even a newly found divergence to a real hub archive, not a receipt from the destination.
  requireRelease(bounded(history.divergences) && bounded(history.archives), "limit-exceeded");
  const expected = new Map([...plan.divergences, ...history.divergences].map(row => [canon(row), row]));
  requireRelease(expected.size <= MAX_RELEASE_WORK, "limit-exceeded");
  const ownerCuts = new Set(plan.scopes.flatMap(({ target, basis }) => basis.scope.kind === "session"
    ? [canon({ owner: target, home: basis.scope.home, sourceCut: basis.sourceCut })] : []));
  const archives = new Map<string, ReleaseArchive>();
  for (const archive of history.archives) {
    const key = canon(archive.decision);
    requireRelease(expected.has(key) && !archives.has(key), "archive-mismatch");
    archives.set(key, archive);
  }
  const receiptDigests: Digest[] = [];
  for (const [key, divergence] of expected) {
    const { hub, owner, home, rowKey, sourceCut, displacedFingerprint, winnerFingerprint, deliveryDigest } = divergence;
    const number = Number(rowKey.slice(home.sessionId.length + 1));
    const archive = archives.get(key);
    requireRelease(isSessionRowReleasePin(hub) && hub.machineId === hubMachineId && hub.machineId !== owner.machineId &&
      isDeepStrictEqual(hub, sourceCut.source) && rowKey === `${home.sessionId}/${number}` && Number.isSafeInteger(number) && number > 0 &&
      ownerCuts.has(canon({ owner, home, sourceCut })) && displacedFingerprint !== winnerFingerprint &&
      isSessionRowReleaseDigest(displacedFingerprint) && isSessionRowReleaseDigest(winnerFingerprint) && isSessionRowReleaseDigest(deliveryDigest) &&
      archive && isDeepStrictEqual(archive.store, hub) && archive.planDigest === binding.planDigest &&
      isSessionRowReleaseDigest(archive.receiptDigest) && archive.originalFingerprint === displacedFingerprint &&
      archive.originalDeliveryDigest === deliveryDigest && archive.currentWinnerFingerprint === winnerFingerprint, "archive-mismatch");
    receiptDigests.push(archive.receiptDigest);
  }
  return { completedScopes, archiveReceiptDigests: sortedSet(receiptDigests, "archive-mismatch") };
}

type StepTip = Pick<SessionRowReleaseCommit, "index" | "previousReceiptDigest" | "receiptDigest" | "status">;
const stepTip = ({ index, previousReceiptDigest, receiptDigest, status }: SessionRowReleaseCommit): StepTip =>
  ({ index, previousReceiptDigest, receiptDigest, status });
type SavedWork = { expected: SessionRowApplyWork; tip: StepTip | null };
type SavedPreparation = { target: SessionRowReleasePin; workId: string; receiptDigest: Digest | null };
type LayoutWork = SavedPreparation & { phase: "apply" | "admit" };
type CampaignBase = ReleaseBinding & { version: 1; fenceGeneration: number; work: readonly SavedWork[];
  activationDigest: Digest | null; archiveReceiptDigests: readonly Digest[];
  /** Future links join the removal roster, not the approved history and apply set. */
  linkedPreparations?: readonly SavedPreparation[] };
type RemovalWork = { workId: string } & ({ kind: "never-prepared" } | {
  kind: "remove"; prepareReceiptDigest: Digest; inactiveLayoutDigest: Digest; receiptDigest: Digest | null;
});
type RemoveLayout = Extract<RemovalWork, { kind: "remove" }>;
type DeactivationState = CampaignBase & { phase: "deactivating" | "deactivated"; activationDigest: Digest;
  deactivation: { releaseId: string; work: readonly RemovalWork[] | null } };
type ActivationState = CampaignBase & { phase: "restoring" | "restored" | "applying" | "verified"; deactivation?: never };
type CampaignState = ActivationState | DeactivationState;
function layoutsOf(state: CampaignBase): LayoutWork[] {
  return [
    ...state.work.flatMap(({ expected, tip }): LayoutWork[] => expected.action !== "prepare-store" ? [] :
      [{ target: expected.target, workId: expected.workId, phase: "apply", receiptDigest: tip?.receiptDigest ?? null }]),
    ...(state.linkedPreparations ?? []).map(row => ({ ...row, phase: "admit" as const })),
  ];
}
function pendingRemovals(state: CampaignState, layouts = layoutsOf(state)) {
  const recorded = state.deactivation?.work;
  const pending = new Map<string, StoreRef>();
  for (const [i, { target, workId }] of layouts.entries()) {
    const item = recorded?.[i];
    if (!item || item.kind === "remove" && item.receiptDigest === null) pending.set(workId, storeRef(target));
  }
  return pending;
}
const stateError = "session-row-activation-reconcile";
function validTip(value: unknown): boolean {
  if (!fields(value, ["index", "previousReceiptDigest", "receiptDigest", "status"])) return false;
  const { index, previousReceiptDigest, receiptDigest, status } = value;
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < SESSION_ROW_RELEASE_MAX_STEPS &&
    (index === 0 ? previousReceiptDigest === null : isSessionRowReleaseDigest(previousReceiptDigest)) &&
    isSessionRowReleaseDigest(receiptDigest) && (status === "progress" || status === "complete");
}
function parseCampaignState(value: unknown): CampaignState {
  const removing = objectRecord(value) && (value.phase === "deactivating" || value.phase === "deactivated");
  const keys = ["version", "phase", "fenceGeneration", "releaseId", "manifestDigest", "planDigest", "activationDigest", "archiveReceiptDigests", "work"];
  const linked = objectRecord(value) && Object.hasOwn(value, "linkedPreparations");
  requireRelease(fields(value, [...keys, ...(removing ? ["deactivation"] : []), ...(linked ? ["linkedPreparations"] : [])]) &&
    value.version === 1 && Number.isSafeInteger(value.fenceGeneration) && Number(value.fenceGeneration) > 0 &&
    isMachineId(value.releaseId) && isSessionRowReleaseDigest(value.manifestDigest) && isSessionRowReleaseDigest(value.planDigest) &&
    bounded(value.work) && bounded(value.archiveReceiptDigests) && value.archiveReceiptDigests.every(isSessionRowReleaseDigest) &&
    value.work.every(row => fields(row, ["expected", "tip"]) && validWork(row.expected) && (row.tip === null || validTip(row.tip))), stateError);
  const state = value as CampaignState;
  if (linked) {
    const rows = state.linkedPreparations;
    requireRelease(state.phase !== "restoring" && state.phase !== "restored" && bounded(rows) &&
      rows.length + state.work.length <= MAX_RELEASE_WORK && rows.every(row => fields(row, ["target", "workId", "receiptDigest"]) &&
        isSessionRowReleasePin(row.target) && storeScope(row.target.storeKey) === "worktree" && isMachineId(row.workId) &&
        (row.receiptDigest === null || isSessionRowReleaseDigest(row.receiptDigest))) &&
      rows.filter(row => row.receiptDigest === null).length <= 1, stateError);
    const layouts = layoutsOf(state);
    requireRelease(new Set(layouts.map(row => layoutKey(row.target))).size === layouts.length &&
      new Set([...state.work.map(row => row.expected.workId), ...rows.map(row => row.workId)]).size === state.work.length + rows.length, stateError);
  }
  if (!removing) {
    requireRelease(state.phase === "restoring" ? state.activationDigest === null && !state.work.length && !state.archiveReceiptDigests.length
      : ["restored", "applying", "verified"].includes(state.phase) && isSessionRowReleaseDigest(state.activationDigest), stateError);
    return state;
  }

  const removal = value.deactivation;
  requireRelease(isSessionRowReleaseDigest(state.activationDigest) && fields(removal, ["releaseId", "work"]) &&
    isMachineId(removal.releaseId) && removal.releaseId !== state.releaseId, stateError);
  const layouts = layoutsOf(state);
  requireRelease(removal.work === null ? state.phase === "deactivating" : bounded(removal.work) && removal.work.length === layouts.length &&
    removal.work.every((row, i) => {
      const { workId, receiptDigest } = layouts[i]!;
      if (!objectRecord(row) || row.workId !== workId) return false;
      if (row.kind === "never-prepared") return fields(row, ["kind", "workId"]) && receiptDigest === null;
      return row.kind === "remove" && fields(row, ["kind", "workId", "prepareReceiptDigest", "inactiveLayoutDigest", "receiptDigest"]) &&
        isSessionRowReleaseDigest(row.prepareReceiptDigest) && isSessionRowReleaseDigest(row.inactiveLayoutDigest) &&
        (receiptDigest === null || receiptDigest === row.prepareReceiptDigest) &&
        (isSessionRowReleaseDigest(row.receiptDigest) || row.receiptDigest === null && state.phase === "deactivating");
    }), stateError);
  return state;
}

function prepareRequest(state: CampaignState, hub: string, { target, workId, phase }: LayoutWork) {
  return releaseRequest(state, hub, target, state.releaseId, { action: "prepare-store", phase,
    activationDigest: state.activationDigest, step: { workId, index: 0, previousReceiptDigest: null } });
}
function applyRequest(state: CampaignState, work: SessionRowApplyWork, hubMachineId: string, index: number, previousReceiptDigest: Digest | null): SessionRowReleaseArgs {
  const { target, workId, action } = work;
  const common = { phase: "apply", activationDigest: state.activationDigest, step: { workId, index, previousReceiptDigest } };
  let request: unknown = { action, ...common };
  if (work.action === "seed-store") {
    const prepared = state.work.find(row => row.expected.action === "prepare-store" && sameSessionRowReleaseStore(target, row.expected.target));
    requireRelease(prepared?.tip?.status === "complete", "not-prepared");
    const { home, seedCut, ownerProofDigest } = work;
    request = { action, ...common, home, seedCut, ownerProofDigest, prepareReceiptDigest: prepared.tip.receiptDigest };
  }
  return releaseRequest(state, hubMachineId, target, state.releaseId, request);
}
function releaseRequest(state: CampaignState, hubMachineId: string, target: SessionRowReleasePin, releaseId: string, request: unknown) {
  const binding = { version: 1, hubMachineId, manifestDigest: state.manifestDigest, releaseId, target, request };
  const requestDigest = sessionRowReleaseDigest("request", binding);
  const operation = parseSessionRowReleaseOperation({ id: `p-${requestDigest}`, machineId: target.machineId, expectedEpoch: null,
    kind: "session-row-release", args: { ...binding, requestDigest } });
  requireRelease(operation, "step-conflict");
  return operation.args;
}
function verifiedCommit(args: SessionRowReleaseArgs, value: unknown): SessionRowReleaseCommit {
  const result = parseSessionRowReleaseResult(value, args);
  if (result?.status === "held") throw new ActivationHeld(result.code);
  requireRelease(result && "receiptDigest" in result, "session-row-activation-reconcile");
  return result;
}
function readPrepared(args: SessionRowReleaseArgs, observed: StepReadBack, expected: Digest | null) {
  const receipt = verifiedCommit(args, observed.receipt);
  requireRelease(receipt.action === "prepare-store" && (expected === null || receipt.receiptDigest === expected), "step-conflict");
  const { layoutDigest, ...layout } = receipt.proof;
  requireRelease(sessionRowReleaseDigest("layout", layout) === layoutDigest &&
    layout.legacyStartupIndexDigest !== layout.sessionRowsStartupIndexDigest, "layout-drift");
  return { prepareReceiptDigest: receipt.receiptDigest, inactiveLayoutDigest: sessionRowReleaseDigest("layout", { ...layout, optionalGroupDigest: null }) };
}
function activationHold(error: unknown): ActivationHold {
  return error instanceof ActivationHeld ? error.reason : error instanceof SessionRowFleetHeld ? error.code : stateError;
}

/** Resident, hub-owned campaign. The CLI and the receiver have no production binding yet. */
export async function createSessionRowActivation(root: string, ports: SessionRowActivationPorts): Promise<SessionRowActivationControl> {
  const roaming = join(root, "roam"), directory = join(roaming, "release-p"), file = join(directory, "state.json");
  assertTestConfigPath(file);
  const fleet = createSessionRowFleetGate(ports.source);
  const owner = (stat: { uid: number }) => typeof process.getuid !== "function" || stat.uid === process.getuid();
  async function stateDirectory(): Promise<boolean> {
    try {
      const parent = await lstat(roaming);
      requireRelease(parent.isDirectory() && owner(parent), "session-row-activation-reconcile");
      const stat = await lstat(directory);
      requireRelease(stat.isDirectory() && owner(stat) && (stat.mode & 0o7777) === 0o700, "session-row-activation-reconcile");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async function readState(): Promise<CampaignState | null> {
    if (!await stateDirectory()) return null;
    const value = await readPrivateJson(file, async handle => {
      const stat = await handle.stat();
      requireRelease(owner(stat) && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600, "session-row-activation-reconcile");
    }, MAX_STATE_BYTES);
    // An existing directory without a complete record can be an interrupted publication.
    return parseCampaignState(value);
  }
  async function saveState<T extends CampaignState>(next: T): Promise<T> {
    if (!await stateDirectory()) await privateDirectory(directory);
    await writePrivateJson(file, next, undefined, MAX_STATE_BYTES);
    await syncStateDirectory(roaming);
    requireRelease(isDeepStrictEqual(await readState(), next), stateError);
    return next;
  }
  let admission: "inactive" | "held" | { mode: "active"; manifestDigest: Digest; maxLinkedPreparations: number }
    | { mode: "p-inactive"; manifestDigest: Digest } = "held";
  try { if (await readState() === null) admission = "inactive"; }
  catch { /* A malformed or unreadable record is not an inactive proof. */ }
  let affected = 0;
  const beginAffected = (): ReleaseAdmission => {
    if (admission === "held") return { ok: false, reason: "release-hold" };
    affected++;
    let open = true;
    return { ok: true, finish() { if (open) { open = false; affected--; } } };
  };
  const releaseLock = <T>(effect: () => Promise<T>) => withProcessLock(roaming, RELEASE_LOCK, effect, ports.lock);
  async function drain() {
    await ports.sync.drain();
    requireRelease(affected === 0, "release-work-unsettled");
    await ports.sync.assertSettled();
  }

  async function observeStep(args: SessionRowReleaseArgs, effect: ReleaseEffect) {
    effect.assertCurrent();
    const observed = await ports.readStep(structuredClone(args), effect);
    effect.assertCurrent();
    observed?.assertCurrent();
    return observed;
  }

  async function prepareLinkedWorktree(target: SessionRowReleasePin): Promise<LinkedPreparationResult> {
    try {
      requireRelease(admission === "held" || typeof admission !== "string" && admission.mode === "active", "release-hold");
      requireRelease(isSessionRowReleasePin(target) && storeScope(target.storeKey) === "worktree", "store-changed");
      const pin = structuredClone(target), preparation = ports.preparation;
      requireRelease(preparation, "session-row-activation-unbound");
      return await releaseLock<LinkedPreparationResult>(async () => {
        const open = admission;
        const saved = await readState().catch(error => { admission = "held"; throw error; });
        requireRelease(saved?.phase === "verified", "release-hold");
        const rows = saved.linkedPreparations ?? [], pending = rows.find(row => row.receiptDigest === null);
        const prior = layoutsOf(saved).find(row => layoutKey(row.target) === layoutKey(pin));
        requireRelease(!prior || sameSessionRowReleaseStore(pin, prior.target), "store-changed");
        requireRelease(prior?.phase !== "apply" || prior.receiptDigest !== null, "not-prepared");
        requireRelease(!pending || prior?.workId === pending.workId, "release-work-unsettled");
        const active = typeof open !== "string" && open.mode === "active" && open.manifestDigest === saved.manifestDigest;
        // After an interrupted slice, only its already-recorded work may be reconciled while held.
        requireRelease(active || open === "held" && pending, "release-hold");
        requireRelease(prior || active && rows.length < open.maxLinkedPreparations, "limit-exceeded");
        const layout: LayoutWork = prior ?? { target: pin, workId: randomUUID(), phase: "admit", receiptDigest: null };
        const config = ports.source.readConfig(), hub = config.machineId;
        requireRelease(config.enabled && config.role === "hub" && hub === config.hubMachineId, "mac-hub-required");
        const args = prepareRequest(saved, hub, layout);
        const atEffect = await fleet.enter();
        return atEffect<LinkedPreparationResult>(async proof => {
          requireRelease(proof.round.members.some(member => member.machineId === pin.machineId), "store-changed");
          const assertAuthority = () => {
            proof.assertCurrent();
            requireRelease(proof.round.manifestDigest === saved.manifestDigest && ports.source.approvedManifestDigest === saved.manifestDigest &&
              ports.approval.releaseId === saved.releaseId && ports.approval.planDigest === saved.planDigest &&
              ports.preparation === preparation, "authority-stale");
          };
          assertAuthority();
          const linked = await preparation.readLinked(structuredClone(pin), { fleet: proof, assertCurrent: assertAuthority });
          requireRelease(linked, "store-changed");
          const effect = { fleet: proof, assertCurrent() { assertAuthority(); linked.assertCurrent(); } };
          if (layout.receiptDigest !== null) {
            const observed = await observeStep(args, effect);
            requireRelease(observed, "not-prepared");
            return { status: "prepared", receiptDigest: readPrepared(args, observed, layout.receiptDigest).prepareReceiptDigest };
          }

          // Fence affected traffic for the possible layout effect. Persist the
          // work ID before dispatch so deactivation also sees an unknown commit.
          admission = "held";
          let unsettled = pending !== undefined;
          try {
            await drain();
            effect.assertCurrent();
            const { phase: _phase, ...intent } = layout;
            const planned = pending ? rows : [...rows, intent];
            let observed = pending ? await observeStep(args, effect) : null;
            if (!observed) {
              unsettled = true;
              if (!pending) await saveState({ ...saved, linkedPreparations: planned });
              effect.assertCurrent();
              const reply = parseSessionRowReleaseResult(await ports.execute(structuredClone(args), effect), args);
              requireRelease(reply, stateError);
              if (reply.status === "held") {
                const absent = await preparation.readUnprepared(structuredClone(args), effect);
                effect.assertCurrent();
                absent.assertCurrent();
                const { linkedPreparations: _, ...campaign } = saved;
                const remaining = rows.filter(row => row.workId !== layout.workId);
                await saveState(remaining.length ? { ...campaign, linkedPreparations: remaining } : campaign);
                effect.assertCurrent();
                absent.assertCurrent();
                unsettled = false;
                return { status: "held", reason: reply.code };
              }
              requireRelease(reply.action === "prepare-store" && reply.status === "complete", stateError);
              observed = await observeStep(args, effect);
              requireRelease(observed && observed.receipt.receiptDigest === reply.receiptDigest, stateError);
            }
            const { prepareReceiptDigest: receiptDigest } = readPrepared(args, observed, null);
            await saveState({ ...saved, linkedPreparations: planned.map(row => row.workId === layout.workId ? { ...row, receiptDigest } : row) });
            effect.assertCurrent();
            observed.assertCurrent();
            unsettled = false;
            return { status: "prepared", receiptDigest };
          } finally {
            if (!unsettled) admission = open;
          }
        });
      });
    } catch (error) {
      return { status: "held", reason: activationHold(error) };
    }
  }

  type Progress = { state?: CampaignState; planned?: readonly Scope[]; pendingRemoval?: Map<string, StoreRef> };
  // Run only under the release lock. The old E cut does not describe writes made after activation.
  async function deactivate(saved: CampaignState | null, hub: string, progress: Progress,
    persist: (next: DeactivationState) => Promise<DeactivationState>): Promise<SessionRowActivationResult> {
    const activationDigest = saved?.activationDigest;
    const port = ports.deactivation;
    requireRelease(saved && (saved.deactivation || saved.phase === "verified" || saved.phase === "applying") && activationDigest && port, "deactivation-unapproved");
    const { releaseId, activationDigest: approvedDigest } = port.approval;
    requireRelease(approvedDigest === activationDigest && isMachineId(releaseId) && releaseId !== saved.releaseId &&
      (!saved.deactivation || saved.deactivation.releaseId === releaseId), "deactivation-unapproved");
    const layouts = layoutsOf(saved);
    const pending = pendingRemovals(saved, layouts);
    progress.pendingRemoval = pending;
    admission = "held";
    requireRelease(saved.deactivation || Number.isSafeInteger(saved.fenceGeneration + 1), stateError);
    let state: DeactivationState = saved.deactivation ? saved : await persist({ ...saved, phase: "deactivating", activationDigest,
      fenceGeneration: saved.fenceGeneration + 1, deactivation: { releaseId, work: null } });
    await drain();
    const atEffect = await fleet.enter();
    const atStore = <T>(run: (effect: ReleaseEffect) => Promise<T>) => atEffect(proof => {
      const effect = { fleet: proof, assertCurrent() {
        proof.assertCurrent();
        requireRelease(proof.round.manifestDigest === saved.manifestDigest && ports.deactivation === port &&
          port.approval.releaseId === releaseId && port.approval.activationDigest === activationDigest, "authority-stale");
      } };
      effect.assertCurrent();
      return run(effect);
    });
    const prepareArgs = (row: LayoutWork) => prepareRequest(saved, hub, row);
    const removalArgs = (row: LayoutWork, item: RemoveLayout) =>
      releaseRequest(saved, hub, row.target, releaseId, { action: "deactivate-store",
        activationDigest, prepareReceiptDigest: item.prepareReceiptDigest, step: { workId: item.workId, index: 0, previousReceiptDigest: null } });
    async function neverPrepared(row: LayoutWork, effect: ReleaseEffect) {
      effect.assertCurrent();
      const proof = await port!.readUnprepared(prepareArgs(row), effect);
      effect.assertCurrent();
      proof.assertCurrent();
      return proof;
    }
    function readRemoved(args: SessionRowReleaseArgs, value: unknown, item: RemoveLayout) {
      const receipt = verifiedCommit(args, value);
      requireRelease(receipt.action === "deactivate-store" && (item.receiptDigest === null || receipt.receiptDigest === item.receiptDigest), "step-conflict");
      const { layoutDigest, ...layout } = receipt.proof;
      requireRelease(layoutDigest === item.inactiveLayoutDigest && sessionRowReleaseDigest("layout", layout) === layoutDigest, "layout-drift");
      return receipt.receiptDigest;
    }

    // Freeze both the original and the background prepare roster. A lost
    // prepare reply may hide a commit, even when no hub receipt is recorded.
    const originalWork = saved.work.map(row => row.expected);
    const recorded = state.deactivation.work;
    const work = await atStore(async effect => {
      const enrolled = new Set(effect.fleet.round.members.map(member => member.machineId));
      requireRelease(isDeepStrictEqual(applyWork(originalWork, effect.fleet), originalWork) &&
        layouts.every(row => enrolled.has(row.target.machineId)), "store-changed");
      if (recorded !== null) return [...recorded];
      const work: RemovalWork[] = [];
      for (const row of layouts) {
        const args = prepareArgs(row), { workId, receiptDigest } = row;
        const observed = await observeStep(args, effect);
        if (observed) work.push({ kind: "remove", workId, ...readPrepared(args, observed, receiptDigest), receiptDigest: null });
        else {
          requireRelease(receiptDigest === null, "not-prepared");
          await neverPrepared(row, effect);
          work.push({ kind: "never-prepared", workId });
        }
      }
      return work;
    });
    if (recorded === null) state = await persist({ ...state, deactivation: { releaseId, work: [...work] } });

    async function record(index: number, item: RemoveLayout, receiptDigest: Digest) {
      work[index] = { ...item, receiptDigest };
      state = await persist({ ...state, deactivation: { releaseId, work: [...work] } });
    }
    // Reconcile the whole roster without effects on resume. In particular do
    // not mistake an absent group with a missing receipt for an inactive store.
    if (recorded !== null) for (const [i, item] of work.entries()) {
      const row = layouts[i]!;
      pending.set(item.workId, storeRef(row.target));
      const receiptDigest = await atStore(async effect => {
        if (item.kind === "never-prepared") { await neverPrepared(row, effect); return null; }
        const args = removalArgs(row, item);
        const removed = await observeStep(args, effect);
        if (removed) return readRemoved(args, removed.receipt, item);
        requireRelease(item.receiptDigest === null, stateError);
        const prepare = prepareArgs(row), observed = await observeStep(prepare, effect);
        requireRelease(observed, "not-prepared");
        requireRelease(readPrepared(prepare, observed, item.prepareReceiptDigest).inactiveLayoutDigest === item.inactiveLayoutDigest, "layout-drift");
        return null;
      });
      if (item.kind === "remove" && receiptDigest !== null && item.receiptDigest === null) await record(i, item, receiptDigest);
      if (item.kind === "never-prepared" || receiptDigest !== null) pending.delete(item.workId);
    }
    for (const [i, item] of work.entries()) {
      if (item.kind === "never-prepared" || item.receiptDigest !== null) { pending.delete(item.workId); continue; }
      const args = removalArgs(layouts[i]!, item);
      const receiptDigest = await atStore(async effect => {
        const observed = await observeStep(args, effect);
        return readRemoved(args, observed?.receipt ?? await ports.execute(structuredClone(args), effect), item);
      });
      await record(i, item, receiptDigest);
      pending.delete(item.workId);
    }

    await atStore(async effect => {
      const checks: (() => void)[] = [];
      for (const [i, item] of work.entries()) {
        const row = layouts[i]!, target = storeRef(row.target);
        pending.set(item.workId, target);
        let proof: ReadBack;
        if (item.kind === "never-prepared") proof = await neverPrepared(row, effect);
        else {
          requireRelease(item.receiptDigest !== null, stateError);
          const args = removalArgs(row, item), observed = await observeStep(args, effect);
          requireRelease(observed, stateError);
          readRemoved(args, observed.receipt, item);
          proof = observed;
        }
        pending.delete(item.workId);
        checks.push(() => {
          pending.set(item.workId, target);
          proof.assertCurrent();
          pending.delete(item.workId);
        });
      }
      const assertAll = () => { for (const check of checks) check(); effect.assertCurrent(); };
      assertAll();
      if (state.phase !== "deactivated") await persist({ ...state, phase: "deactivated" });
      assertAll();
      admission = { mode: "p-inactive", manifestDigest: saved.manifestDigest };
    });
    return { code: 0, status: "deactivated", activationDigest };
  }

  async function command(input: SessionRowActivationCommand): Promise<SessionRowActivationResult> {
    const progress: Progress = {};
    try {
      const config = ports.source.readConfig();
      const hubMachineId = config.machineId, manifestDigest = ports.source.approvedManifestDigest;
      requireRelease(config.role === "hub" && config.enabled && hubMachineId === config.hubMachineId, "mac-hub-required");
      requireRelease(isSessionRowReleaseDigest(manifestDigest), "unsupported-consumer");
      async function readPlan(retained: Digest | null) {
        const plan = await ports.readPlan(retained);
        requireRelease(plan?.manifestDigest === manifestDigest && bounded(plan.scopes) && bounded(plan.divergences) &&
          plan.scopes.every(scope => isSessionRowReleasePin(scope.target) && isSessionRowReleaseBasis(scope.basis) &&
            isSessionRowReleaseDigest(scope.destinationProjectionDigest) && isSessionRowReleaseDigest(scope.workDigest)), "history-unverified");
        const scopes = sortedSet(plan.scopes, "history-unverified");
        requireRelease(new Set(scopes.map(({ target, basis }) => canon({ target, basis }))).size === scopes.length, "history-unverified");
        return { plan: structuredClone({ ...plan, scopes }), planDigest: sessionRowReleaseDigest("plan", { manifestDigest, scopes }) };
      }
      if (input.kind === "plan") return { code: 0, status: "planned", planDigest: (await readPlan(null)).planDigest };

      return await releaseLock(async (): Promise<SessionRowActivationResult> => {
        let state = await readState().catch(error => { admission = "held"; throw error; });
        if (state) progress.state = state;
        const { releaseId, planDigest } = ports.approval;
        requireRelease(isMachineId(releaseId) && isSessionRowReleaseDigest(planDigest) &&
          (!state || state.releaseId === releaseId && state.manifestDigest === manifestDigest && state.planDigest === planDigest), "plan-unapproved");
        async function persist<T extends CampaignState>(next: T): Promise<T> {
          progress.state = await saveState(next);
          return next;
        }
        if (input.kind === "deactivate") return deactivate(state, hubMachineId, progress, persist);
        const restoring = input.kind === "restore";
        if (restoring) requireRelease(input.digest === planDigest && (!state || state.phase === "restoring" || state.phase === "restored"), "plan-unapproved");
        else requireRelease(state && !state.deactivation && state.phase !== "restoring" && state.activationDigest === input.digest, "activation-unapproved");
        if (state) admission = "held";
        requireRelease(!state?.linkedPreparations?.some(row => row.receiptDigest === null), "release-work-unsettled");
        const { plan, planDigest: recomputed } = await readPlan(state?.planDigest ?? null);
        requireRelease(recomputed === planDigest, "history-unverified");
        progress.planned = plan.scopes;
        const binding: ReleaseBinding = Object.freeze({ releaseId, manifestDigest, planDigest });
        const atEffect = await fleet.enter();
        // Close synchronously. A lock alone cannot keep a move or explicit sync from entering.
        admission = "held";
        state ??= await persist({ ...binding, version: 1, phase: "restoring", fenceGeneration: 1, activationDigest: null, archiveReceiptDigests: [], work: [] });
        await drain();

        async function ready(proof: SessionRowFleetProof, saved: CampaignState) {
          const history = await ports.readHistory({ ...binding, activationDigest: restoring ? null : saved.activationDigest }, proof);
          requireRelease(history, "history-unverified");
          const work = applyWork(history.work, proof);
          requireRelease(work.length + plan.scopes.length + (saved.linkedPreparations?.length ?? 0) <= MAX_RELEASE_WORK, "limit-exceeded");
          const layoutPins = sortedSet(work.filter(row => row.action === "prepare-store").map(row => row.target), "store-changed");
          const projection = historyProjection(plan, history, binding, hubMachineId);
          const activationDigest = sessionRowReleaseDigest("activation", { manifestDigest, planDigest, layoutPins, ...projection });
          if (saved.activationDigest !== null) {
            requireRelease(isDeepStrictEqual(saved.archiveReceiptDigests, projection.archiveReceiptDigests), "archive-mismatch");
            requireRelease(isDeepStrictEqual(saved.work.map(row => row.expected), work), "store-changed");
            requireRelease(saved.activationDigest === activationDigest, "history-unverified");
          }
          const effect: ReleaseEffect = { fleet: proof, assertCurrent() { proof.assertCurrent(); history.assertCurrent(); } };
          effect.assertCurrent();
          return { activationDigest, archiveReceiptDigests: projection.archiveReceiptDigests, work: structuredClone(work), effect };
        }
        if (restoring) {
          if (state.phase === "restoring") {
            for (let slices = 0; ; slices++) {
              requireRelease(slices < SESSION_ROW_RELEASE_MAX_STEPS, "limit-exceeded");
              const result = await atEffect(proof => ports.restoreStep(binding, { fleet: proof, assertCurrent: proof.assertCurrent }));
              if (result === "complete") break;
              requireRelease(result === "progress", "session-row-activation-reconcile");
            }
          }
          const checked = await atEffect(proof => ready(proof, state!));
          if (state.phase === "restoring") await persist({ ...state, phase: "restored", activationDigest: checked.activationDigest,
            archiveReceiptDigests: checked.archiveReceiptDigests, work: checked.work.map(expected => ({ expected, tip: null })) });
          checked.effect.assertCurrent();
          return { code: 0, status: "restored", activationDigest: checked.activationDigest };
        }

        const activationDigest = input.digest;
        await atEffect(proof => ready(proof, state!));
        state = await persist({ ...state as ActivationState, phase: "applying" });
        for (let i = 0; i < state.work.length; i++) {
          const { expected, tip } = state.work[i]!;
          let previous: SessionRowReleaseCommit | null = tip === null ? null : await atEffect(async proof => {
            const { effect } = await ready(proof, state!);
            return (await verifyTip(state!, expected, tip, effect)).receipt;
          });
          while (previous?.status !== "complete") {
            const prior: SessionRowReleaseCommit | null = previous;
            const index = prior === null ? 0 : prior.index + 1;
            requireRelease(index < SESSION_ROW_RELEASE_MAX_STEPS, "limit-exceeded");
            const args = applyRequest(state, expected, hubMachineId, index, prior?.receiptDigest ?? null);
            const receipt: SessionRowReleaseCommit = await atEffect(async proof => {
              const { effect } = await ready(proof, state!);
              const observed = await ports.readStep(structuredClone(args), effect);
              effect.assertCurrent();
              observed?.assertCurrent();
              const receipt = verifiedCommit(args, observed?.receipt ?? await ports.execute(structuredClone(args), effect));
              if (prior && "boundary" in prior && prior.boundary && "boundary" in receipt && receipt.boundary?.committedRows === 0) {
                requireRelease(receipt.boundary.family === prior.boundary.family && receipt.boundary.through === prior.boundary.through, "step-conflict");
              }
              return receipt;
            });
            const work: SavedWork[] = [...state.work];
            work[i] = { expected, tip: stepTip(receipt) };
            state = await persist({ ...state, work });
            previous = receipt;
          }
        }

        await atEffect(async proof => {
          const { effect } = await ready(proof, state!);
          const checks = [effect.assertCurrent];
          for (const { expected, tip } of state!.work) {
            requireRelease(tip?.status === "complete", "session-row-activation-reconcile");
            const observed = await verifyTip(state!, expected, tip, effect);
            checks.push(() => observed.assertCurrent());
          }
          for (const row of state!.linkedPreparations ?? []) {
            const args = prepareRequest(state!, hubMachineId, { ...row, phase: "admit" });
            const observed = await observeStep(args, effect);
            requireRelease(row.receiptDigest && observed, "not-prepared");
            readPrepared(args, observed, row.receiptDigest);
            checks.push(() => observed.assertCurrent());
          }
          for (const check of checks) check();
          await persist({ ...state as ActivationState, phase: "verified" });
          for (const check of checks) check();
          admission = { mode: "active", manifestDigest, maxLinkedPreparations: MAX_RELEASE_WORK - plan.scopes.length - state!.work.length };
        });
        return { code: 0, status: "applied", activationDigest };

        async function verifyTip(saved: CampaignState, work: SessionRowApplyWork, tip: StepTip, effect: ReleaseEffect) {
          const args = applyRequest(saved, work, hubMachineId, tip.index, tip.previousReceiptDigest);
          effect.assertCurrent();
          const observed = await ports.readStep(structuredClone(args), effect);
          requireRelease(observed, "session-row-activation-reconcile");
          const receipt = verifiedCommit(args, observed.receipt);
          requireRelease(isDeepStrictEqual(stepTip(receipt), tip), "step-conflict");
          effect.assertCurrent();
          observed.assertCurrent();
          return { receipt, assertCurrent: observed.assertCurrent };
        }
      });
    } catch (error) {
      const reason = activationHold(error);
      const state = progress.state;
      const work = state?.work.filter(item => item.tip?.status !== "complete");
      const stores = state?.work.length ? (work?.length ? work : state.work).map(row => row.expected.target) : (progress.planned ?? []).map(row => row.target);
      const removals = progress.pendingRemoval ?? (state?.deactivation ? pendingRemovals(state) : null);
      const pending = [...(removals ?? new Map(stores.map(pin => [canon(storeRef(pin)), storeRef(pin)]))).values()];
      const refused = reason === "deactivation-unapproved" || reason === "activation-unapproved" && state?.deactivation;
      const code = !refused && (reason === stateError || progress.pendingRemoval || state?.phase === "applying" || state?.phase === "verified") ? 3 : 1;
      return { code, status: "held", reason, pending };
    }
  }
  return {
    command, beginAffected, prepareLinkedWorktree,
    beginSeed() {
      return typeof admission !== "string" && admission.mode === "active" ? beginAffected() : { ok: false, reason: "release-hold" };
    },
    async withConflictingProvision(effect) {
      requireRelease(admission === "inactive", "release-hold");
      return releaseLock(async () => {
        requireRelease(admission === "inactive" && !await readState(), "release-hold");
        return effect();
      });
    },
    async transfer(machineId, effect) {
      const open = admission;
      requireRelease(typeof open !== "string", "release-hold");
      requireRelease(ports.source.approvedManifestDigest === open.manifestDigest, "unsupported-consumer");
      const admitted = beginAffected();
      requireRelease(admitted.ok, "release-hold");
      try {
        return await fleet.transfer(machineId, (peer, current) => {
          requireRelease(admission === open, "release-hold");
          const assertCurrent = () => {
            current();
            requireRelease(ports.source.approvedManifestDigest === open.manifestDigest, "unsupported-consumer");
          };
          assertCurrent();
          return effect(peer, assertCurrent);
        });
      } finally { admitted.finish(); }
    },
  };
}

export interface ControlResult { code: 0 | 1 | 2 | 3; reason: string; message: string; causeCode?: string; operationId?: string; repairCommand?: string; nextStep?: string; issues?: readonly { reason: string; repairCommand: string; detail?: string; causeCode?: string; severity?: "warning" }[];
  information?: readonly { machine: string; reason: string }[] }
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 1000);
function preflightCheck(reason: string): string {
  const detail = reason.replace(/^local machine:\s*/i, "");
  const named = /^([a-z][a-z0-9-]{0,79})(?::|$)/.exec(detail)?.[1];
  if (named) return named;
  if (/^PID [0-9]+ loaded build /.test(detail)) return "consumer-incompatible";
  if (detail === "Cannot read the process presence inventory. Run spider roam doctor.") return "consumer-inventory-unavailable";
  if (/^Bundled SQLite\b/i.test(detail)) return "sqlite-bundled";
  if (/^sqlite3 CLI\b/i.test(detail)) return "sqlite-cli";
  return detail.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "doctor-check-unidentified";
}
function preflightDetail(reason: string): string | undefined {
  const detail = reason.replace(/^local machine:\s*/i, "");
  const pair = /^(intercom-fence-mismatch|intercom-revocation-unconfirmed): Pair ([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?=[:\s])/.exec(detail);
  if (pair) return pair[1] === "intercom-fence-mismatch" ? `Pair ${pair[2]} does not match the current fence.` : `Pair ${pair[2]} has an unconfirmed revocation.`;
  const process = /^PID ([0-9]+) loaded build .+ without the required release or roaming schema [0-9]+\. Reload it\.$/.exec(detail);
  if (process) return `PID ${process[1]} loaded build incompatible with this release. Reload it.`;
  if (detail === "Cannot read the process presence inventory. Run spider roam doctor.") return detail;
  return undefined;
}
function servicePorts(): LaunchdPorts {
  type ServiceFailure = Error & { code: string; notLoaded: boolean };
  const invoke = (argv: readonly string[]) => new Promise<void>((done, reject) => execFile(launchctlBinary(), [...argv], { timeout: 15_000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
    if (!error) { done(); return; }
    const output = `${stdout}\n${stderr}`;
    const notLoaded = argv[0] === "print" && argv.length === 2 && !error.killed && !error.signal && error.code === 113 &&
      (!output.trim() || /could not find (?:the |specified )?service\b|\bnot loaded\b|\bno such process\b/i.test(output));
    const code = error.killed ? "service-timeout" : safeCauseCode(error.code) ?? "service-failed";
    reject(Object.assign(new Error("Service manager request failed"), { code, notLoaded } satisfies Pick<ServiceFailure, "code" | "notLoaded">));
  }));
  return { plistDir: join(homedir(), "Library", "LaunchAgents"), async launchctl(argv) {
    try { await invoke(argv); }
    catch (error) {
      if (argv[0] === "bootout" && argv.length === 3 && argv[2].endsWith(".plist")) {
        try { await invoke(["print", `${argv[1]}/${basename(argv[2], ".plist")}`]); }
        catch (probe) {
          if ((probe as ServiceFailure).notLoaded) throw Object.assign(new Error("Service is not loaded"), { code: "service-not-loaded" });
        }
      }
      throw error;
    }
  } };
}
async function writeEnabled(root: string, previous: RoamConfig, enabled: boolean): Promise<void> {
  const current = readLocalIdentity(root);
  if (JSON.stringify(current) !== JSON.stringify(previous)) throw new Error("Roaming configuration changed during the operation");
  const file = join(root, "roam", "config.json"), raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid roaming configuration");
  await writePrivateJson(file, { ...raw, enabled });
  if (readLocalIdentity(root).enabled !== enabled) throw new Error("Cannot verify roaming configuration");
}
async function locked<T>(root: string, config: RoamConfig, work: () => Promise<T>, key = "roam-configuration", timeoutMs = 5000): Promise<T> {
  const ports = createLocalDiagnosticPorts(root, []), local = { machineId: config.machineId, label: "local machine", peer: null };
  const probe = (pid: number) => ports.probeProcess(local, pid), self = await probe(process.pid);
  if (self.kind !== "live") throw new Error("Cannot verify the control process identity");
  return withProcessLock(join(root, "roam"), key, work,
    { identity: { pid: process.pid, startIdentity: self.startIdentity }, probe, timeoutMs });
}
export interface V0ServiceOptions {
  resolveCli(): string;
  bundleUrl?: URL;
  launchd?: LaunchdPorts;
  systemd?: SupervisorInstallPorts;
  inspectLegacyPairServices?(): Promise<LegacyUpgradeInventory["status"]>;
}

function v0EnablePeers(root: string, config: RoamConfig): readonly Peer[] {
  if (config.role !== "hub" || !config.peers.length) return [];
  const file = join(root, "roam", "journal.db");
  const db = openDbReadOnly(file);
  try {
    if (!db && existsSync(file)) throw new Error("Cannot verify peer revocations. Run spider roam doctor.");
    return db ? config.peers.filter(peer => !isRevoked(db, peer.machineId)) : config.peers;
  } finally { db?.close(); }
}

async function pendingLegacyLaunchWarnings(root: string, config: RoamConfig, transport: Transport | null): Promise<NonNullable<ControlResult["issues"]>> {
  const warning = (reason: string, detail: string, repairCommand: string) => ({ severity: "warning" as const, reason, detail: clean(detail), repairCommand });
  const pending = (machine: string, label: string, doctor: string, rows: readonly Diagnostic[]) => rows.filter(isPendingLaunchDiagnostic)
    .map(row => {
      const session = /^Session ([A-Za-z0-9._-]{1,96}): exact launch /.exec(row.reason)?.[1];
      const reason = `exact-launch:${machine}${session ? `:${session}` : ""}`;
      return warning(reason, `${label}: ${row.reason}`, doctor);
    });
  const issues = pending(config.machineId, "Local machine", "spider roam doctor", await localPendingLaunchDiagnostics({ root, machineId: config.machineId }));
  try {
    if (!transport) return issues;
    const peers = config.peers;
    for (let offset = 0; offset < peers.length; offset += config.limits.peerConcurrency) {
      const batch = await Promise.all(peers.slice(offset, offset + config.limits.peerConcurrency).map(async peer => {
        const doctor = `spider roam doctor ${peer.machineId}`;
        try { return pending(peer.machineId, peer.alias, doctor, (await remoteDoctor(transport, peer, config)).diagnostics); }
        catch { return [warning(`legacy-launch-check-unavailable:${peer.machineId}`, `Could not check ${peer.alias} for pending legacy launches.`, doctor)]; }
      }));
      issues.push(...batch.flat());
    }
    return issues;
  } catch {
    return [...issues, warning("legacy-launch-check-unavailable", "Could not check peers for pending legacy launches.", "spider roam doctor")];
  }
}

async function v0DisableBlocker(root: string, config: RoamConfig): Promise<ControlResult | null> {
  const file = join(root, "spider.db");
  try { statSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !config.enabled) return null; throw error; }
  const db = openDbReadOnly(file);
  if (!db) throw new Error("Could not read local session homes. Run spider roam doctor.");
  try {
    const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id?: unknown } | undefined;
    if (meta?.machine_id !== config.machineId) throw new Error("Could not verify the local home database. Run spider roam doctor.");
    const homes = await createHomeStore({ db, localMachineId: config.machineId, hubMachineId: config.hubMachineId }).list();
    const moving = homes.find(home => home.state === "moving" &&
      (home.machineId === config.machineId || home.destination === config.machineId));
    if (!moving || moving.state !== "moving") return null;
    const id = /^[A-Za-z0-9._-]+$/.test(moving.sessionId) && !moving.sessionId.startsWith("-") ? moving.sessionId : shellQuote(moving.sessionId);
    const nextStep = `On the Mac, run spider roam relocate ${id} ${moving.destination} to finish, or spider roam relocate ${id} ${moving.machineId} to undo. If neither works and you have a verified backup, run spider roam set-home ${id} ${moving.machineId} --force.`;
    return { code: 1, reason: "v0-move-in-progress", operationId: moving.moveId, message: `Session ${moving.sessionId} is still moving. Roaming was not disabled.\n${nextStep}`, nextStep };
  } finally { db.close(); }
}

function upgradeRefusal(inventory: LegacyUpgradeInventory): ControlResult {
  return { code: 1, reason: inventory.status, repairCommand: "spider roam doctor",
    message: `${legacyUpgradeDiagnostic(inventory).reason} Roaming was not enabled.` };
}

/** Public lifecycle: v0 is selected by role, never by the previous service or a stored mode. */
export async function configureV0Service(root: string, enabled: boolean, options: V0ServiceOptions): Promise<ControlResult> {
  const action = enabled ? "enable" : "disable", repairCommand = `spider roam ${action}`;
  const removed: string[] = [];
  let issues: ControlResult["issues"], changed = false;
  const warnings = () => (issues ?? []).map(issue => `Warning: ${issue.detail ?? issue.reason} (${issue.repairCommand})`);
  const information = () => removed.map(reason => ({ machine: "local", reason }));
  try {
    let initial: RoamConfig;
    try { initial = readLocalIdentity(root); }
    catch (error) {
      if (enabled) {
        const inventory = await inspectLegacyUpgrade(root);
        if (inventory.status !== "legacy-upgrade-ready") return upgradeRefusal(inventory);
      }
      throw error;
    }
    return await locked(root, initial, async () => {
      let config = readLocalIdentity(root);
      if (config.machineId !== initial.machineId || config.role !== initial.role) throw new Error("Roaming configuration changed during the operation.");
      if (enabled) {
        const inventory = await inspectLegacyUpgrade(root);
        if (inventory.status !== "legacy-upgrade-ready") return upgradeRefusal(inventory);
      }
      const setEnabled = async (next: boolean) => {
        if (config.enabled === next) return;
        changed = true;
        await writeEnabled(root, config, next);
        config = readLocalIdentity(root);
      };
      // Check every install input before removing a legacy service.
      const cli = enabled ? realpathSync(options.resolveCli()) : null;
      const pi = enabled ? resolveParticipantPi() : null;
      if (enabled && !pi) return { code: 1, reason: "participant-pi-unavailable",
        message: "participant-pi-unavailable: Install pi or set SPIDER_ROAM_PI, then rerun spider roam enable." };
      if (enabled && (!cli || !statSync(cli).isFile())) throw new Error("Install the Spider CLI first, then retry spider roam enable.");
      if (enabled && config.role === "box") {
        let state: LegacyUpgradeInventory["status"];
        try { state = options.inspectLegacyPairServices ? await options.inspectLegacyPairServices() : inspectLegacyPairServices(args =>
          spawnSync(systemctlBinary(), args, { encoding: "utf8", timeout: 5000, maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"] })); }
        catch { state = "legacy-upgrade-unverified"; }
        if (state !== "legacy-upgrade-ready") return upgradeRefusal({ status: state === "legacy-upgrade-blocked" ? state : "legacy-upgrade-unverified",
          findings: [state === "legacy-upgrade-blocked" ? "legacy intercom pair unit" : "legacy intercom pair units unavailable"] });
      }
      const connection = enabled ? localHerdrConnection(root) : undefined;
      const hc = connection && isAbsolute(connection.binary) ? connection.binary : undefined;
      if (hc) {
        if (!statSync(hc).isFile()) throw new Error("The configured Herdr executable is not a file.");
        accessSync(hc, constants.X_OK);
      }
      if (connection) {
        const peers = v0EnablePeers(root, config);
        const preflight = { ...config, peers };
        const env = { ...process.env, HC_SESSION: connection.env.HC_SESSION, HC_SOCKET: connection.env.HC_SOCKET };
        const transport = peers.length ? createTransport({ binary: connection.binary, env, enrolled: peers }) : null;
        const hubPlistDir = config.role === "hub" ? options.launchd?.plistDir : null;
        await assertCompatibleConsumers(preflight, transport
          ? compatibleConsumerPorts(root, preflight, transport, options.bundleUrl, hubPlistDir)
          : createLocalDiagnosticPorts(root, [], options.bundleUrl, hubPlistDir));
        issues = await pendingLegacyLaunchWarnings(root, preflight, transport);
      } else if (config.role === "hub") {
        const pending = readPendingMoves(join(root, "roam", "journal.db"));
        issues = pending?.map(({ operationId }) => ({ severity: "warning", reason: `legacy-move-pending:${operationId}`,
          detail: `Legacy move ${operationId} is still recorded as pending. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: "spider roam doctor" })) ?? [
          { severity: "warning", reason: "legacy-move-check-unavailable", detail: `Could not check for pending legacy moves. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: "spider roam doctor" },
        ];
      }
      if (!enabled) {
        const blocker = await withV0HomeLifecycle(root, config.limits.controlMs, async () => {
          const refusal = await v0DisableBlocker(root, config);
          if (refusal) return refusal;
          await setEnabled(false);
          return null;
        });
        if (blocker) return blocker;
      }
      if (config.role === "hub") {
        if (enabled) hubCoreSelection(process.env);
        const ports = options.launchd ?? servicePorts();
        if (enabled && cli && pi) {
          prepareV0MemoryCapture(root);
          if (hubServiceExists(root, ports.plistDir)) {
            changed = true;
            await removeHubService({ globalRoot: root }, ports);
            removed.push("Removed the legacy roaming hub launchd service.");
          }
          changed = true;
          await installHubService({ node: process.execPath, cli, globalRoot: root, pi, hc, mode: "v0" }, ports);
          await setEnabled(true);
        } else {
          changed = true;
          await removeHubService({ globalRoot: root, mode: "v0", async verifyStopped() {
            try { await locked(root, config, async () => {}, "roam-hub", 1000); }
            catch { throw new Error("Could not verify the roaming hub stopped. Stop the running hub or run spider roam doctor before retrying."); }
          } }, ports);
        }
      } else {
        const ports = options.systemd ?? localSupervisorInstallPorts();
        const supervisor = cli === null ? "/supervisor.mjs" : realpathSync(join(dirname(cli), "supervisor.mjs"));
        if (enabled && !statSync(supervisor).isFile()) throw new Error("Install the Spider supervisor first.");
        const herdr = connection && hc ? { binary: hc, ...hubCoreSelection(connection.env) } : undefined;
        const unit = renderSupervisorUnit({ node: process.execPath, supervisor, coreUnit: config.coreUnit, globalRoot: root,
          agentDir: connection?.env.PI_CODING_AGENT_DIR, pi: pi ?? undefined, mode: "v0", herdr,
          loginPath: enabled ? process.env.PATH : undefined });
        const rootLine = unit.split("\n").find(line => line.startsWith('Environment="SPIDER_GLOBAL_ROOT='))!;
        if (enabled) {
          prepareV0MemoryCapture(root);
          changed = true;
          const legacy = await removeLocalSupervisor(ports, rootLine, false);
          if (legacy) removed.push(`Removed the legacy roaming supervisor ${legacy}.`);
          await installLocalV0Supervisor(ports, rootLine, unit);
          await setEnabled(true);
        } else {
          changed = true;
          if (await removeLocalSupervisor(ports, rootLine, true)) await ports.run(["--user", "daemon-reload"]);
        }
      }
      const service = config.role === "hub" ? "hub" : "supervisor";
      return { code: 0, reason: enabled ? "roaming-enabled" : "roaming-disabled", information: information(), issues,
        message: [...removed, `Roaming v0 ${service} ${enabled ? "enabled" : "disabled"}.`, ...warnings()].join("\n") };
    });
  } catch (error) {
    return { code: changed ? 3 : 1, reason: `${action}-${changed ? "pending" : "unavailable"}`, repairCommand,
      information: information(), issues, message: [...removed, ...warnings(), clean(error instanceof Error ? error.message : "Cannot change the roaming service."), `Resolve the error, then retry ${repairCommand}.`].join("\n") };
  }
}

export async function forgetV0Peer(root: string, machineId: string): Promise<ControlResult> {
  try {
    const initial = readLocalIdentity(root);
    if (initial.role !== "hub") return { code: 1, reason: "mac-hub-required", message: "Run spider roam forget on the Mac." };
    return await locked(root, initial, async () => {
      const config = readLocalIdentity(root);
      if (config.role !== "hub" || config.machineId !== initial.machineId) throw new Error("Roaming configuration changed.");
      const peer = config.peers.find(peer => peer.machineId === machineId);
      if (!peer) return { code: 1, reason: "machine-not-enrolled", message: "Choose an enrolled box and retry spider roam forget." };
      const file = join(root, "roam", "journal.db");
      openJournal(file);
      const db = openDb(file, { fileMustExist: true, checkpointOnClose: false });
      try { revokeMachine(db, machineId); } finally { db.close(); }
      return { code: 0, reason: "machine-forgotten", message: `Recorded revocation for ${clean(peer.alias)}. Forget did not change homes or restore files.` };
    });
  } catch {
    return { code: 3, reason: "forget-pending", message: "Could not confirm the box was forgotten. Check spider roam doctor and retry forget." };
  }
}

function prepareV0MemoryCapture(root: string): void {
  const core = openLocalCore(root);
  try {
    const stores = createStorePort(core.config, core.db, { allowUnassignedGlobal: true });
    try {
      for (const key of listStoreKeys(core.db)) if (storeScope(key) !== "worktree") enableMemoryCapture(stores.openStore(key).db, key);
    } finally { stores.close(); }
  } finally { core.close(); }
}

async function agent(transport: Transport, peer: Peer, config: RoamConfig, kind: Extract<CauseStep, "stores" | "recheck-store" | "enable-capture">, args: JsonObject): Promise<JsonObject> {
  const operation: Operation = { id: randomUUID(), machineId: peer.machineId, expectedEpoch: null, kind, args };
  const handle = await transport.resolve(peer);
  const bytes = await transport.exec(handle, ["roam", "agent", JSON.stringify(operation)],
    { timeoutMs: config.limits.controlMs, maxBytes: config.limits.replyBytes });
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid peer response");
  const result = value as { code?: unknown; reason?: unknown; operationId?: unknown; value?: unknown; causeCode?: unknown };
  if (result.operationId !== operation.id || ![0, 1, 2, 3].includes(result.code as number)) throw new AgentResponseError("peer-response-invalid");
  if (result.code !== 0) {
    const check = agentFailureCode(result.reason) ?? "agent-operation-failed";
    throw new AgentResponseError(check, check === "agent-operation-failed" ? safeCauseCode(result.causeCode) ?? causeCode(null, kind) : undefined);
  }
  if (!result.value || typeof result.value !== "object" || Array.isArray(result.value)) throw new AgentResponseError("peer-response-invalid");
  return result.value as JsonObject;
}
async function startPeerBroker(transport: Transport, peer: Peer, config: RoamConfig): Promise<Awaited<ReturnType<typeof remoteDoctor>>> {
  const handle = await transport.resolve(peer);
  const bytes = await transport.exec(handle, ["roam", "intercom", "start-broker"], { timeoutMs: config.limits.controlMs, maxBytes: config.limits.replyBytes });
  const invalid = () => Object.assign(new Error("Invalid broker startup response"), { code: "invalid-reply" });
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const result = value as Record<string, unknown>;
  if (result.version !== 1 || result.kind !== "intercom-broker-start") throw invalid();
  if (result.ok === false && Object.keys(result).length === 4) {
    const cause = safeCauseCode(result.causeCode);
    if (!cause) throw invalid();
    throw Object.assign(new Error("Broker startup failed"), { causeCode: cause });
  }
  if (Object.keys(result).length !== 5 || result.ok !== true || result.machineId !== peer.machineId) throw invalid();
  try { return parseDoctorReport(result.doctor); } catch { throw invalid(); }
}
export async function enableRoaming(root: string, resolveCli: () => string, bundleUrl?: URL): Promise<ControlResult> {
  let changed = false, step: CauseStep = "enable";
  try {
    const initial = readLocalIdentity(root);
    if (initial.role !== "hub") return { code: 1, reason: "mac-hub-required", message: "Run this command on the Mac hub." };
    const cli = resolveCli();
    const sourceEnv = { ...process.env }, selection = hubCoreSelection(sourceEnv);
    const env = Object.freeze({ ...sourceEnv, HC_SESSION: selection.session, HC_SOCKET: selection.socket });
    return await locked(root, initial, async () => {
      const config = readLocalIdentity(root), herdr = loadHerdrConfig(root);
      if (config.machineId !== initial.machineId || config.role !== "hub") throw new Error("Roaming configuration changed during the operation");
      const transport = createTransport({ binary: herdr.core.binary, env, enrolled: config.peers });
      const inventories: Array<{ peer: Peer; keys: StoreKey[] }> = [], failures: Array<{ reason: string; repairCommand: string; detail?: string; causeCode?: string }> = [];
      const information: Array<{ machine: string; reason: string }> = [];
      for (const peer of config.peers) {
        const name = clean(peer.alias), argument = /^[A-Za-z0-9_]/.test(peer.alias) ? name : peer.machineId;
        let discovery: JsonObject;
        try { discovery = await agent(transport, peer, config, "stores", {}); }
        catch (error) { failures.push(peerPreflightIssue(error, name, argument)); continue; }
        try {
          if (discovery.protocol !== 1 || discovery.schema !== 14 || discovery.machineId !== peer.machineId || !Array.isArray(discovery.stores)) throw new Error();
          const keys = [...new Set(discovery.stores.map(key => { storeScope(key); return key as StoreKey; }))];
          if (!keys.includes("global")) throw new Error();
          for (const store of parseUngathered(discovery.ungathered)) information.push({ machine: name, reason: `${store.code}:${store.key ?? store.scope}: ${clean(store.path).slice(0, 512)}` });
          inventories.push({ peer, keys });
        } catch { failures.push({ reason: `preflight-failed:${name}:store-inventory`, repairCommand: `spider roam upgrade ${argument}` }); }
        const brokerFailure = () => {
          const reason = `preflight-failed:${name}:intercom-broker`;
          if (!failures.some(item => item.reason === reason)) failures.push({ reason, repairCommand: `spider roam doctor ${argument}` });
        };
        try {
          const report = await remoteDoctor(transport, peer, config);
          for (const row of report.diagnostics.filter(item => item.severity === "warning")) {
            if (row.reason.startsWith("store-") || row.reason === INTERCOM_UNIQUENESS_DESCRIPTION || /^intercom-other-extension: [A-Za-z0-9@._/-]{1,128} \(not classified for intercom\)\.$/.test(row.reason))
              information.push({ machine: name, reason: row.reason });
          }
          for (const row of report.diagnostics.filter(item => item.severity === "block")) {
            if (row.reason === "intercom-federation: intercom-broker-unavailable." || row.reason.startsWith("intercom-legacy-drained: legacy-drained-offline ")) continue;
            if (/^(?:intercom-legacy-drained|intercom-federation): (?:intercom-broker-unavailable|intercom-broker-not-spider|intercom-agent-unsafe|intercom-directory-unsafe|intercom-socket-unsafe|federation-feature-missing)/.test(row.reason) ||
                row.reason.startsWith("intercom-readiness-unavailable:")) brokerFailure();
            const check = preflightCheck(row.reason), detail = preflightDetail(row.reason);
            failures.push({ reason: `preflight-failed:${name}:${check}`, repairCommand: isPendingLaunchDiagnostic(row) ? row.repairCommand ?? `spider roam doctor ${argument}` : row.reason.startsWith("intercom-pair-unit-") ? "See docs/guide/roaming-upgrade.md" : row.reason.startsWith("store-") ? `spider roam doctor ${argument}` : `spider roam upgrade ${argument}`, ...(detail ? { detail } : {}) });
          }
        } catch (error) { failures.push(peerPreflightIssue(error, name, argument)); }
      }
      const infoText = () => information.map(item => `${item.machine}: ${item.reason}`).join("\n");
      if (failures.length) return { code: 1 as const, reason: failures[0].reason, issues: failures, information,
        message: [failures.map(item => `${item.reason}${item.detail ? `: ${item.detail}` : ""} (${item.repairCommand})`).join("; "), infoText()].filter(Boolean).join("\n") };
      const inventory = openLocalCore(root);
      try {
        listStoreKeys(inventory.db, { onUngathered: store => information.push({ machine: "local", reason: `${store.code}:${store.key ?? store.scope}: ${clean(store.path).slice(0, 512)}` }) });
      } finally { inventory.close(); }
      await assertCompatibleConsumers(config, compatibleConsumerPorts(root, config, transport, bundleUrl));
      const pi = resolveParticipantPi();
      if (!pi) return { code: 1 as const, reason: "participant-pi-unavailable", message: "participant-pi-unavailable: Install pi or set SPIDER_ROAM_PI, then rerun spider roam enable." };
      const ports = servicePorts();
      // All boxes and the hub have passed read-only preflight. Persistent services
      // start only after this proceed decision; failures from here are pending.
      for (const { peer } of inventories) {
        changed = true;
        const name = clean(peer.alias), repairCommand = `spider roam doctor ${/^[A-Za-z0-9_]/.test(peer.alias) ? name : peer.machineId}`;
        try {
          // Startup resolves settings before starting the broker and returns its
          // final health observation. Another doctor pass could outlive idle shutdown.
          const report = await startPeerBroker(transport, peer, config);
          const issues = report.diagnostics.filter(row => row.severity === "block").map(row => {
            const evidence = /^(?:intercom-legacy-drained|intercom-federation|intercom-settings-unique): ([a-z][a-z0-9-]+)/.exec(row.reason)?.[1];
            return { reason: `preflight-failed:${name}:${preflightCheck(row.reason)}`, repairCommand,
              causeCode: safeCauseCode(evidence) ?? "broker-readiness-unconfirmed" };
          });
          if (issues.length) return { code: 3 as const, reason: issues[0].reason, causeCode: issues[0].causeCode, issues, information,
            message: issues.map(issue => `${issue.reason}: Broker startup readiness failed (${issue.causeCode}); enable needs reconciliation (${repairCommand}).`).join("; ") };
        } catch (error) {
          const reason = `preflight-failed:${name}:intercom-broker`, cause = causeCode(error, "enable-broker");
          return { code: 3 as const, reason, causeCode: cause, issues: [{ reason, repairCommand, causeCode: cause }], information,
            message: `${reason}: Broker startup failed (${cause}); enable needs reconciliation (${repairCommand}).` };
        }
      }
      for (const { peer, keys } of inventories) {
        for (const key of keys.filter(key => storeScope(key) === "worktree")) {
          step = "enable-peer-capture"; changed = true; await agent(transport, peer, config, "recheck-store", { storeKey: key });
        }
        for (const key of keys.filter(key => storeScope(key) !== "worktree")) {
          step = "enable-peer-capture"; changed = true; await agent(transport, peer, config, "enable-capture", { storeKey: key });
        }
      }
      step = "enable-local-capture";
      const local = openLocalCore(root);
      try {
        const keys = listStoreKeys(local.db);
        const stores = createStorePort(config, local.db, { allowUnassignedGlobal: true });
        try {
          for (const key of keys.filter(key => storeScope(key) === "worktree")) {
            changed = true; recheckWorktree(stores.openStore(key).db);
          }
          for (const key of keys.filter(key => storeScope(key) !== "worktree")) {
            changed = true; enableMemoryCapture(stores.openStore(key).db, key);
          }
        } finally { stores.close(); }
      } finally { local.close(); }
      if (config.peers.length) {
        const journal = openJournal(join(root, "roam", "journal.db"));
        const provisioning = createProvisionTransport({ binary: herdr.core.binary, env, enrolled: config.peers }, journal);
        step = "enable-peer-flag";
        for (const peer of config.peers) { changed = true; await setEnrolledPeerEnabled({ config, peer, enabled: true, journal, transport: provisioning }); }
      }
      step = "enable-config";
      if (!config.enabled) { changed = true; await writeEnabled(root, config, true); }
      step = "enable-service";
      await installHubService({ node: process.execPath, cli, globalRoot: root, pi, env }, ports);
      if (!await waitReady(join(root, "roam", "hub.sock"))) return { code: 3, reason: "hub-startup-pending", information, message: ["Hub service startup is pending. Run spider roam doctor.", infoText()].filter(Boolean).join("\n") };
      return { code: 0, reason: "roaming-enabled", information, message: ["Roaming hub enabled. Reload open pi sessions (/reload) to pick up /move.", infoText()].filter(Boolean).join("\n") };
    });
  } catch (error) {
    const cause = causeCode(error, step);
    return { code: changed ? 3 : 1, reason: changed ? "enable-pending" : "enable-unavailable",
      ...(changed ? { causeCode: cause } : {}),
      message: changed ? `Roaming enable needs reconciliation (${cause}). Resolve the cause, then retry spider roam enable.` : clean(error instanceof Error ? error.message : "Cannot enable roaming.") };
  }
}

function pendingPeerDisable(file: string, peer: Peer): string | undefined {
  const db = openDbReadOnly(file);
  if (!db) throw new Error("peer-enabled-unconfirmed");
  try {
    const row = db.prepare(`SELECT o.operation_id, o.result_json, a.result_json AS consent
      FROM roam_operations o JOIN roam_operation_actions a ON a.operation_id=o.operation_id
      WHERE o.kind='explicit-participant-control' AND o.machine_id=? AND a.action='provision-consent'
      ORDER BY a.seq DESC LIMIT 1`).get(peer.machineId) as { operation_id: string; result_json: string | null; consent: string } | undefined;
    if (!row || row.result_json !== null) return undefined;
    const consent = JSON.parse(row.consent) as JsonObject;
    return consent.approved === true && consent.scope === "roaming-enabled" && consent.target === peer.alias &&
      consent.machineId === peer.machineId && consent.enabled === false && consent.restoreAutostart !== true ? row.operation_id : undefined;
  } finally { db.close(); }
}

export async function disableRoaming(root: string): Promise<ControlResult> {
  let changed = false, step: CauseStep = "disable";
  try {
    const initial = readLocalIdentity(root);
    if (initial.role !== "hub") return { code: 1, reason: "mac-hub-required", message: "Run this command on the Mac hub." };
    return await locked(root, initial, async () => {
      const config = readLocalIdentity(root), socket = join(root, "roam", "hub.sock"), journalFile = join(root, "roam", "journal.db");
      const pendingMove = readPendingMoves(journalFile)?.[0];
      if (pendingMove) return { code: 1, reason: `move-in-progress:${pendingMove.operationId}`, operationId: pendingMove.operationId,
        repairCommand: `spider roam cancel ${pendingMove.operationId}`, message: `Move ${pendingMove.operationId} is pending at ${pendingMove.step}. Run spider roam cancel ${pendingMove.operationId} before disabling roaming.` };
      const plistDir = join(homedir(), "Library", "LaunchAgents"), plist = hubServiceFile(root, plistDir);
      assertTestConfigPath(plist);
      const servicePresent = () => hubServiceExists(root, plistDir);
      const finish = async (): Promise<ControlResult> => {
        // Unload KeepAlive before publishing the disabled flag, so a failed unload can be retried.
        if (servicePresent()) { step = "disable-service"; changed = true; await removeHubService({ globalRoot: root }, servicePorts()); }
        if (config.enabled) { step = "disable-config"; changed = true; await writeEnabled(root, config, false); }
        const unconfirmed: string[] = [];
        if (config.peers.length) {
          try {
            const herdr = loadHerdrConfig(root), journal = openJournal(journalFile);
            const provisioning = createProvisionTransport({ binary: herdr.core.binary, env: process.env, enrolled: config.peers }, journal);
            for (const peer of config.peers) {
              try { await setEnrolledPeerEnabled({ config, peer, enabled: false, operationId: pendingPeerDisable(journalFile, peer), journal, transport: provisioning }); }
              catch { unconfirmed.push(peer.alias); }
            }
          } catch { unconfirmed.push(...config.peers.map(peer => peer.alias)); }
        }
        if (unconfirmed.length) return { code: 3, reason: "roaming-disabled-partial",
          message: `Mac roaming is disabled. Box flags unconfirmed: ${unconfirmed.map(clean).join(", ")}. Captures and homes were retained. Retry spider roam disable. Reload open pi sessions (/reload) to pick up /move.`,
          issues: unconfirmed.map(name => ({ reason: `peer-enabled-unconfirmed:${clean(name)}`, repairCommand: "spider roam disable" })) };
        return { code: 0, reason: "roaming-disabled", message: "Roaming hub disabled. Captures and homes were retained. Reload open pi sessions (/reload) to pick up /move.", issues: [] };
      };
      let reply;
      try { reply = await requestHubControl(socket, { op: "disable" }); }
      catch {
        // A missing journal proves a no-op only for a disabled hub with no service.
        return locked(root, config, async () => {
          const hasJournal = existsSync(journalFile), moving = hasJournal ? homeChangeInProgress(journalFile) : null;
          if (moving === true) return { code: 1 as const, reason: 'home-change-in-progress', repairCommand: 'spider roam doctor', message: 'A home change is pending. Finish its session action before disabling roaming. Run spider roam doctor.' };
          if (hasJournal ? moving !== false : config.enabled || servicePresent())
            return { code: 3 as const, reason: "disable-safety-unverified", repairCommand: "spider roam doctor", message: "Cannot verify the hub is safe to disable. Run spider roam doctor." };
          return finish();
        }, "roam-hub", 1000);
      }
      if (reply.code !== 0) return { code: reply.code, reason: /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/.test(reply.reason) ? reply.reason : "disable-refused",
        operationId: reply.operationId, repairCommand: reply.repairCommand ?? "spider roam doctor",
        message: clean(reply.reason) || "The hub refused disable. Run spider roam doctor." };
      return finish();
    });
  } catch (error) {
    const cause = causeCode(error, step);
    return { code: 3, reason: changed ? "disable-pending" : "disable-safety-unverified", repairCommand: changed ? "spider roam disable" : "spider roam doctor", ...(changed ? { causeCode: cause } : {}),
      message: changed ? `Hub disable needs reconciliation (${cause}). Resolve the cause, then retry spider roam disable.` : "Cannot verify the hub is safe to disable. Run spider roam doctor." };
  }
}
