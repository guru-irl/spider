import { backgroundWarning } from "../warnings/index.js";
import { recordMoveSetupFailure } from "@spider/roam/setup-diagnostics";
import { isIdLockCause, moveSetupFailure, moveSetupMessage, type IdLockCause, type MoveSetupFailure, type MoveSetupStage } from "@spider/roam/setup-failure";
import { rollbackMoveId } from "@spider/roam/move-recovery";
import { admitDeploy, deployAdmissionNotice, deployEnrolled, deployGeneration as readPauseGeneration, withDeployAdmission as withMaintenanceLock } from "@spider/roam/deploy-admission";
import { processStartTime } from "../../../subagents/src/process-identity";
import { prepareMaintenanceSync } from "@spider/roam/maintenance";
import type { ExtensionAPI, ExtensionContext, SessionHeader, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { Blocker, Home, MachineId, SessionState, StoreKey } from "@spider/db-core/roam/types";
import { getBinding, openDb, openDbReadOnlyAt, openGlobalReadOnly, openProjectReadOnly, paths, resolveProject, type Db } from "@spider/db-core";
import { readMachineIdentity } from "@spider/db-core/roam/machine";
import { readLocal } from "@spider/db-core/roam/local-state";
import { readLocalIdentity } from "@spider/roam/runtime";
import { enrolledPeerAlias } from "./machine-alias";
import { assertBoxEnrollment, createRunningIntentAuthority, participantCaptureInitialized, type ParticipantIntentOwner } from "@spider/roam/session-control";
import { validateRoamLayout } from "@spider/db-core/roam/layout";
import { openRoamStoreReadOnly } from "@spider/db-core/roam/reads";
import { readSessionState } from "@spider/db-core/roam/state";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";
import { isAbsolute, join, resolve } from "node:path";
import { lockParticipant, lockParticipantId, type ParticipantLockOptions } from "../herdr/participant-lock.js";
import { ordinaryWorkAllowed as isOrdinaryWorkAllowed } from "./activation.js";
import { AUTO_RELOAD_ARG } from "../auto-reload-arg.js";
import { productionParticipantAdmission, type ParticipantAdmissionHooks } from "./readiness.js";
import { lstatSync } from "node:fs";
import { participantCaptureReady } from "@spider/roam/production-supervisor";
import { isDeepStrictEqual } from "node:util";
import { isMachineId } from "@spider/roam/machine-id";
import { isRevoked } from "@spider/roam/revocation";
import type { HostIntent, RoamConfig } from "@spider/roam/contracts";
import type { RunningHome, SessionId } from "@spider/roam/relocate/types";
import type { OwnerGeneration } from "@spider/roam/relocate/session-stop-types";
import { consumeManagedLaunch, type ManagedLaunch } from "@spider/roam/relocate/launch-environment";
import { createV0Runtime } from "@spider/roam/relocate/runtime";
import { cutoverBeforePiResolution } from "@spider/roam/relocate/context-cutover";
import { createLocalSessionMachinePorts } from "@spider/roam/relocate/local";
import { HOME_LOOKUP_BUSY_TIMEOUT_MS, loadRelocateAdmission, prepareRelocateAdmission, RelocateLaunchRefused, type LocalHomeAdmission } from "./relocate-admission";
import { serveRelocateShutdown } from "./relocate-control";
import { inspectLiveOwner } from "./live-owner";
import { createStopIntent, type StopIntent } from "../shutdown-intent";

export interface Admission { kind: "pending" | "ordinary" | "control-only" | "blocked"; home: Home | null; blockers: readonly Blocker[]; setupFailure?: MoveSetupFailure }
export interface AdmissionGate {
  inspect(): Admission;
  sessionEnded?(): boolean;
  turnAdmitted?(): boolean;
  refreshInitialHome(): Promise<Admission>;
  whenSettled(): Promise<Admission>;
  close(): Promise<void>;
  freeze(moveId: string, epoch: number): Promise<void>;
  unfreeze(moveId: string, epoch: number): Promise<void>;
  readmit?(moveId: string, source: Home, restored: Home): Promise<void>;
}
export interface AdmissionPorts {
  expectedEpoch: number | null;
  /** Interactive startup owns this ID even if roaming setup does not run. */
  lockSessionId?(sessionId: string): Promise<() => Promise<void>>;
  /** Enabled legacy Mac controls also need the file lease and move socket. */
  lockUntracked?(): boolean;
  localMachine(): Promise<MachineId>;
  machineLabel?(machineId: MachineId): string | null;
  knownParticipant(sessionId: string): boolean;
  /** Null excludes discovery; unchanged revisions require no admission lookup. */
  captureVersion?(): string | null;
  warnOnce(sessionId: string, reason: string): void;
  setupDiagnostic?(sessionId: string, failure: MoveSetupFailure | null): void;
  load(sessionId: string): Promise<{ home: Home | null; states: readonly SessionState[]; origin: MachineId | null;
    participating: boolean; captureSafe: boolean; unfinishedFreeze: boolean; initialConflict: boolean;
    freezeRecovery?: { moveId: string; epoch: number } }>;
  lock(sessionId: string, file: string): Promise<() => Promise<void>>;
  activate?(sessionId: string, file: string): Promise<() => Promise<void>>;
  onOrdinary?(): void;
  setContext?(ctx: ExtensionContext | undefined): void;
  prepare?: ParticipantAdmissionHooks["prepare"];
  ready?(sessionId: string, file: string, epoch: number, home: Home | null): Promise<void>;
  stopped?(sessionId: string): Promise<void>;
  v0Lookup?(sessionId: SessionId): Promise<LocalHomeAdmission>;
  v0Owner?(sessionId: SessionId, file: string): Promise<OwnerGeneration | null>;
  v0Ready?(sessionId: SessionId, file: string, home: RunningHome,
    admittedOwner: () => Promise<OwnerGeneration | null>): Promise<{ close(): Promise<void> } | void>;
}

const VERIFY = "Cannot verify this session's home. Retry or run /spider roam doctor for details.";
const ID_LOCK = "Cannot lock this session on this machine. Close any other copy of this session, then reopen it. If none is open, run /spider roam doctor.";
const CHECKING = "Session admission is still being checked. Retry when startup finishes.";
const ADMISSION_WAIT_MS = 30_000;
const HOME_RETRY_MS = 500;
const FROZEN = "This session is frozen for a move. Run /spider roam doctor for details.";
class JournalUnavailableError extends Error {
  constructor() { super("Cannot read or validate roam/journal.db. Run /spider roam doctor for details."); }
}
const homeMessage = (machine: string) => `This session is at ${machine}. Run /spider roam doctor for details.`;
const admissionFailure = (error: unknown) => error instanceof Error && ["participant-config-unavailable", "participant-not-box", "participant-capture-uninitialized"].includes(error.message)
  ? `${error.message}. Run /spider roam doctor for details.` : VERIFY;

function initialAdmissionFailure(stage: string, error: unknown, sessionId: string): string {
  const cause = moveSetupFailure("ownership", error).causeCode;
  const code = cause === "setup-unavailable" ? null : cause;
  const resume = code && ["participant-stopped", "participant-hub-intent-required", "participant-launch-provenance-unavailable"].includes(code);
  return `admission-${stage}-failed. ${code ? `${code}. ` : ""}${resume
    ? "Close this copy. For legacy work, see docs/guide/roaming-upgrade.md#settle-old-work-only-after-approval." : admissionFailure(error)}`;
}

/** A blocked send must be distinguishable from a delivered message. */
export class AdmissionClosedError extends Error {
  readonly code = "SPIDER_ADMISSION_CLOSED";
  constructor(message: string) { super(message); this.name = "AdmissionClosedError"; }
}

// A rebuilt extension may load a fresh module instance in the same pi process.
const RELOAD_LAUNCH = Symbol.for("spider.roam.reload-launch.v1");
const RELOAD_ADMISSION = Symbol.for("spider.roam.reload-admission.v1");
const reloadState = globalThis as typeof globalThis & {
  [RELOAD_LAUNCH]?: ManagedLaunch;
  [RELOAD_ADMISSION]?: { root: string; pid: number; birth: string; id: string; file: string; home: Home | null };
};

export function registerAdmission(pi: ExtensionAPI, ports: AdmissionPorts, requestStop: StopIntent["request"] = createStopIntent().request, suppliedLaunchFile?: string | null): AdmissionGate {
  const staleLaunchFile = (suppliedLaunchFile === undefined ? process.env.SPIDER_DEPLOY_LAUNCH_FILE : suppliedLaunchFile) != null;
  delete process.env.SPIDER_DEPLOY_LAUNCH_FILE;
  let initialLaunch = consumeManagedLaunch();
  let reloadLaunch = reloadState[RELOAD_LAUNCH];
  delete reloadState[RELOAD_LAUNCH];
  let admittedLaunch: ManagedLaunch | undefined;
  let handoffRequired = process.env.SPIDER_HERDR_HANDOFF_FILE !== undefined;
  let ended = false;
  if (process.env.PI_SUBAGENT_CHILD === "1" && !handoffRequired && initialLaunch === undefined && !reloadLaunch && !staleLaunchFile) {
    pi.on('session_shutdown', () => { ended = true; });
    let admitted = false;
    try { if (deployEnrolled(paths.globalRoot)) prepareMaintenanceSync(paths.globalRoot); admitted = admitDeploy(paths.globalRoot, 'work'); } catch { /* Invalid state stays closed. */ }
    const child: Admission = admitted ? { kind: "ordinary", home: null, blockers: [] } : { kind: 'blocked', home: null, blockers: [{ kind: 'admission', id: '', detail: deployAdmissionNotice(paths.globalRoot) }] };
    let childActive = false, offered: number | undefined;
    const notice = (ctx: ExtensionContext) => {
      const message = deployAdmissionNotice(paths.globalRoot);
      try { if (ctx.hasUI) ctx.ui.notify(message, 'warning'); else process.stderr.write(message + '\n'); } catch { /* The pane may already be closing. */ }
    };
    if (!admitted) pi.on('session_start', (_event, ctx) => {
      notice(ctx);
      try { if (typeof ctx.shutdown === 'function') requestStop(ctx); } catch { /* The pane may already be closing. */ }
    });
    pi.on('input', (_event, ctx) => {
      const generation = readPauseGeneration(paths.globalRoot);
      if (!admitted || generation === null || !admitDeploy(paths.globalRoot, 'work')) { notice(ctx); return { action: 'handled' as const }; }
      offered = generation;
      return undefined;
    });
    pi.on('before_agent_start', (_event, ctx) => {
      const generation = readPauseGeneration(paths.globalRoot), expected = offered; offered = undefined;
      childActive = admitted && generation !== null && (expected === undefined || generation === expected) && admitDeploy(paths.globalRoot, 'work') && readPauseGeneration(paths.globalRoot) === generation;
      if (!childActive) { notice(ctx); try { ctx.abort(); } catch { /* The context may already be gone. */ } }
    });
    pi.on('agent_end', () => { childActive = false; });
    return { inspect: () => child, sessionEnded: () => ended, turnAdmitted: () => childActive, refreshInitialHome: async () => child, whenSettled: async () => child, close: async () => { ended = true; }, freeze: async () => { throw new Error(VERIFY); }, unfreeze: async () => { throw new Error(VERIFY); } };
  }
  let admission: Admission = { kind: initialLaunch === undefined && !reloadLaunch ? "ordinary" : "pending", home: null, blockers: [] };
  const ordinaryWorkAllowed = () => isOrdinaryWorkAllowed(admission);
  let sessionId = "", sessionFile = "", epoch: number | null = null, participating = false, generation = 0;
  let ownershipVerified = false, moveReady = false;
  let discoverable = false, captureVersion: string | null = null, preparationPending = false;
  let held: { sessionId: string; file: string; release: () => Promise<void>; valid: boolean } | undefined;
  let pinned: { sessionId: string; release: () => Promise<void>; valid: boolean } | undefined;
  let transition: Promise<void> = Promise.resolve();
  let freeze: { moveId: string; epoch: number } | undefined;
  let session: { id: string; file: string; interactive: boolean; header?: SessionHeader | null; shutdown?: ExtensionContext["shutdown"] } | undefined;
  const endSession = () => {
    ended = true;
    ++generation;
    if (!session) return;
    session = undefined;
    ports.setContext?.(undefined);
  };
  let signalled = false, watchingSignals = false, ending = false;
  const observed = new Set<string>();
  const observedV0 = new Set<string>();
  let v0Managed = false;
  let v0Control: { close(): Promise<void> } | void;
  async function closeV0Control(): Promise<void> {
    const previous = v0Control;
    v0Control = undefined;
    await previous?.close();
  }
  const noteSignal = () => { signalled = true; };
  const unwatchSignals = () => {
    if (!watchingSignals) return;
    watchingSignals = false;
    process.off("SIGTERM", noteSignal);
    if (process.platform !== "win32") process.off("SIGHUP", noteSignal);
  };
  const watchSignals = () => {
    if (watchingSignals || !ports.stopped) return;
    watchingSignals = true;
    process.on("SIGTERM", noteSignal);
    if (process.platform !== "win32") process.on("SIGHUP", noteSignal);
  };

  function publish(kind: Admission["kind"], home: Home | null, detail?: string, setupFailure?: MoveSetupFailure): void {
    const reopening = kind === "ordinary" && !ordinaryWorkAllowed();
    admission = { kind, home, blockers: detail ? [{ kind: "admission", id: sessionId, detail }] : [], ...(setupFailure ? { setupFailure } : {}) };
    if (reopening) ports.onOrdinary?.();
  }
  function displayMachine(machine: MachineId): string {
    try { return ports.machineLabel?.(machine)?.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256) || machine; }
    catch { return machine; }
  }
  function reason(): string {
    const detail = admission.blockers[0]?.detail;
    return detail ?? (admission.home ? homeMessage(displayMachine(admission.home.machineId)) : VERIFY);
  }
  // A later activation must not adopt a lock while an earlier release is still in flight.
  function sequence(work: () => Promise<void>): Promise<void> {
    const next = transition.then(work);
    transition = next.catch(() => {});
    return next;
  }
  async function release(): Promise<void> {
    const previous = held;
    if (!previous) return;
    previous.valid = false;
    moveReady = false;
    await previous.release();
    if (held === previous) held = undefined;
  }
  async function releasePinnedId(): Promise<void> {
    const previous = pinned;
    if (!previous) return;
    previous.valid = false;
    await previous.release();
    if (pinned === previous) pinned = undefined;
  }
  async function start(current: NonNullable<typeof session>, reopening = false, late = false): Promise<void> {
    // Nobody asked a new session to move. The next start warns if it can't.
    const registering = late && preparationPending;
    const { id, file, interactive, header } = current;
    if (initialLaunch === undefined && reloadLaunch?.sessionId === id) initialLaunch = reloadLaunch;
    reloadLaunch = undefined;
    const ticket = ++generation, launch = initialLaunch, admissionGeneration = readPauseGeneration(paths.globalRoot);
    const checkAdmission = () => {
      if (admissionGeneration === null || readPauseGeneration(paths.globalRoot) !== admissionGeneration || !admitDeploy(paths.globalRoot, 'session', id)) throw Error('maintenance-paused');
    };
    const guarded = <T>(work: () => Promise<T>): Promise<T> => withMaintenanceLock(paths.globalRoot, async () => {
      checkAdmission();
      return work();
    });
    let result: Admission | undefined, admitted = false, stage = "eligibility";
    let setupFailure: MoveSetupFailure | undefined;
    let unsafeParticipantStore = false;
    const warn = (detail: string) => {
      if (ticket !== generation || session !== current) return;
      try { ports.warnOnce(id, detail); } catch { /* A stale pane cannot report a warning. */ }
    };
    const recordDiagnostic = async (failure: MoveSetupFailure | null) => {
      if (!ports.setupDiagnostic) return;
      try { await guarded(async () => ports.setupDiagnostic!(id, failure)); } catch { /* Diagnostics cannot close ordinary admission. */ }
    };
    const setupFailed = async (stage: MoveSetupStage, error: unknown) => {
      setupFailure = moveSetupFailure(stage, error);
      await recordDiagnostic(setupFailure);
      return moveSetupMessage(setupFailure);
    };
    const acquire = async (enableMoves = true) => {
      const unlock = await guarded(() => ports.lock(id, file));
      let deactivate: (() => Promise<void>) | undefined;
      try {
        if (enableMoves && ports.activate) deactivate = await guarded(() => ports.activate!(id, file));
        moveReady = enableMoves;
      } catch (error) {
        const detail = await setupFailed("move-bindings", error);
        if (!late) warn(detail);
        moveReady = false;
      }
      held = { sessionId: id, file, valid: true, release: async () => {
        try { await deactivate?.(); } finally { await unlock(); }
      } };
    };
    const publishResult = (kind: Admission["kind"], home: Home | null, detail?: string) => {
      if (ticket !== generation) return;
      if (kind === 'ordinary' && (admissionGeneration === null || readPauseGeneration(paths.globalRoot) !== admissionGeneration || !admitDeploy(paths.globalRoot, 'session', id))) { kind = 'blocked'; detail = deployAdmissionNotice(paths.globalRoot); }
      if (late) result = { kind, home, blockers: detail ? [{ kind: "admission", id, detail }] : [], ...(setupFailure ? { setupFailure } : {}) };
      else publish(kind, home, detail, setupFailure);
    };
    if (!late) publish("pending", null);
    await sequence(async () => {
      try {
        if (ticket !== generation) return;
        try {
          if (v0Control) await closeV0Control();
          if (held && (!held.valid || held.sessionId !== id || held.file !== file)) await release();
          if (pinned && (!pinned.valid || pinned.sessionId !== id)) await releasePinnedId();
        }
        catch { if (ticket === generation) { sessionId = id; publishResult("blocked", null, VERIFY); } return; }
        if (ticket !== generation) return;
        sessionId = id; sessionFile = file; epoch = null; participating = false; ownershipVerified = false; discoverable = false; captureVersion = null;
        const pinId = !handoffRequired && interactive && process.env.PI_SUBAGENT_CHILD !== "1" ? ports.lockSessionId : undefined;
        if (launch === null || launch && launch.sessionId !== id) { publishResult("blocked", null, VERIFY); return; }
        if (!id) { publishResult(handoffRequired || pinId ? "blocked" : "ordinary", null, handoffRequired ? VERIFY : pinId ? ID_LOCK : undefined); return; }
        if (pinId && !pinned && !held) {
          // Leave room for the maintenance lock's final five-second acquisition.
          const retryUntil = performance.now() + ADMISSION_WAIT_MS - 5_000;
          for (;;) {
            let causeCode: IdLockCause = "admission-lock";
            let claimed: (() => Promise<void>) | undefined;
            try {
              const release = await withMaintenanceLock(paths.globalRoot, async () => {
                if (ticket !== generation) return undefined;
                causeCode = "admission-state";
                checkAdmission();
                causeCode = "session-id-claim";
                claimed = await pinId.call(ports, id);
                return claimed;
              });
              if (!release) return;
              pinned = { sessionId: id, release, valid: true };
              if (ticket !== generation) { await releasePinnedId(); return; }
              break;
            } catch (error) {
              // A failure releasing the maintenance lock can follow a successful ID claim.
              if (claimed) { try { await claimed(); } catch { /* Keep admission closed. */ } }
              if (ticket !== generation) return;
              const code = (error as { code?: unknown } | null)?.code;
              if (causeCode === "admission-lock" && (code === "lock-occupied" || code === "lock-owner-uncertain") && performance.now() < retryUntil) {
                await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, retryUntil - performance.now())));
                if (ticket !== generation) return;
                if (performance.now() < retryUntil) continue;
              }
              setupFailure = { stage: "ownership", causeCode };
              publishResult("blocked", null, ID_LOCK);
              return;
            }
          }
        }
        v0Managed = false;
        const lookupHome = () => ports.v0Lookup?.(id as SessionId);
        if (ports.v0Lookup || launch) {
          const deadline = Date.now() + ADMISSION_WAIT_MS;
          const probeHome = async (): Promise<LocalHomeAdmission> => {
            try { return await lookupHome() ?? { kind: "unavailable" }; }
            catch { return { kind: "unavailable" }; }
          };
          let lookup = await probeHome();
          // Retry a generic failure once. Only confirmed catalog contention warrants polling.
          if (ticket === generation && lookup.kind === "unavailable" && !lookup.awayMachine && !lookup.fenceUnreadable && !lookup.retryable) {
            lookup = await probeHome();
          }
          while (ticket === generation && lookup.kind === "unavailable" && lookup.retryable && Date.now() + HOME_RETRY_MS < deadline) {
            await new Promise<void>(resolve => setTimeout(resolve, HOME_RETRY_MS));
            if (ticket !== generation || Date.now() >= deadline) break;
            lookup = await probeHome();
          }
          if (ticket !== generation) return;
          const away = lookup.kind === "unavailable" && lookup.awayMachine;
          if (registering && lookup.kind === "unavailable" && !away && !lookup.fenceUnreadable) {
            // This session began here without a home. Keep it working and look again after its next answer.
            discoverable = true; publishResult("ordinary", null); return;
          }
          const arg = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(id) ? id : "<session>";
          if (lookup.kind === "legacy-record-unconverted") {
            v0Managed = true;
            observedV0.add(id);
            publishResult("blocked", null, `legacy-record-unconverted: Close this Pi session so its locks are released. On the hub, run spider roam start ${arg} to convert the saved records before launch. If Start refuses, run spider roam doctor.`);
            return;
          }
          const v0Message = away
            ? `The last recorded away home is ${away}. Restore spider.db or re-sync it from a peer if it is missing or stale. Then run spider roam set-home ${arg} mac --force on the Mac to recover the local copy.`
            : lookup.kind === "unavailable" && lookup.fenceUnreadable
              ? "Cannot read the away-home fence. Run /spider roam doctor for details."
              : "Cannot verify a local running home. Restore the local home before starting this session.";
          if (lookup.kind === "virgin-local" && !launch) {
            v0Managed = true;
            if (handoffRequired || ports.expectedEpoch !== null || !pinned?.valid || observedV0.has(id)) {
              publishResult("blocked", null, v0Message);
            } else {
              freeze = undefined;
              publishResult("ordinary", null);
            }
            return;
          }
          if (launch || lookup.kind !== "unmanaged" || observedV0.has(id)) {
            v0Managed = true;
            observedV0.add(id);
            const home = lookup.kind === "managed" ? lookup.home : null;
            const expectedEpoch = launch?.homeEpoch ?? ports.expectedEpoch;
            try {
              const machine = await ports.localMachine();
              if (ticket !== generation) return;
              if (!home || home.state !== "running" || home.sessionId !== id || home.machineId !== machine ||
                  launch && launch.machineId !== machine || expectedEpoch !== null && expectedEpoch !== home.epoch || !file || !isAbsolute(file)) {
                const stopped = home?.state === "stopped" && home.sessionId === id && home.machineId === machine;
                const detail = stopped ? `This session has a stopped home. Check spider roam status on the Mac; after Stop is confirmed, run spider roam start ${arg}.` : v0Message;
                await release(); publishResult("blocked", home, detail); return;
              }
              if (!held) await acquire();
              if (ticket !== generation) { await release(); return; }
              const current = await lookupHome();
              if (ticket !== generation) { await release(); return; }
              if (current?.kind !== "managed" || !isDeepStrictEqual(current.home, home)) {
                await release(); publishResult("blocked", home, v0Message); return;
              }
              const isAdmitted = () => ticket === generation && !!v0Control && held?.valid &&
                ordinaryWorkAllowed() && admission.home === home;
              v0Control = ports.v0Ready ? await guarded(() => ports.v0Ready!(id as SessionId, file, home, async () => {
                if (!isAdmitted()) return null;
                const owner = await ports.v0Owner?.(id as SessionId, file);
                return isAdmitted() ? owner ?? null : null;
              })) : undefined;
              if (ticket !== generation) { await closeV0Control(); await release(); return; }
              if (launch) {
                const readyHome = await lookupHome();
                if (ticket !== generation) { await closeV0Control(); await release(); return; }
                if (readyHome?.kind !== "managed" || !isDeepStrictEqual(readyHome.home, home)) {
                  await closeV0Control(); await release(); publishResult("blocked", home, v0Message); return;
                }
                admittedLaunch = launch;
                initialLaunch = undefined;
              }
              epoch = home.epoch; participating = true; ownershipVerified = true;
              handoffRequired = false; freeze = undefined; admitted = true;
              publishResult("ordinary", home, setupFailure && moveSetupMessage(setupFailure));
              if (!late) watchSignals();
            } catch (error) {
              await closeV0Control(); await release();
              publishResult("blocked", home, error instanceof RelocateLaunchRefused ? error.message : v0Message);
            }
            return;
          }
        }
        stage = "prepare";
        let preparationFailed = false, preparationFailure: unknown;
        preparationPending = false;
        try { preparationPending = ports.prepare ? await guarded(() => ports.prepare!(id, file, header)) === "pending-file" : false; }
        catch (error) { if (ticket !== generation) return; preparationFailed = true; preparationFailure = error; await setupFailed("preparation", error); }
        if (ticket !== generation) return;
        let state: Awaited<ReturnType<AdmissionPorts["load"]>>;
        stage = "load";
        try {
          state = await ports.load(id);
        } catch (error) {
          if (ticket !== generation) return;
          if (error instanceof JournalUnavailableError) publishResult("blocked", null, error.message);
          else if (handoffRequired || observed.has(id) || ports.knownParticipant(id)) publishResult("blocked", null, initialAdmissionFailure("load", error, id));
          else { if (!late) warn(VERIFY); publishResult("ordinary", null, late ? initialAdmissionFailure("load", error, id) : undefined); }
          return;
        }
        if (ticket !== generation) return;
        stage = "eligibility";
        participating = !late && state.participating;
        if (!state.participating) {
          if (handoffRequired || observed.has(id) || ports.knownParticipant(id)) {
            publishResult("blocked", null, VERIFY);
            return;
          }
          if (preparationFailed) {
            const detail = moveSetupMessage(setupFailure!);
            if (!late) warn(detail);
            freeze = undefined; publishResult("ordinary", null, detail); return;
          }
          try {
            if (!late && ports.lockUntracked?.() && interactive && file && isAbsolute(file) && process.env.PI_SUBAGENT_CHILD !== "1" && !held?.valid) {
              await acquire();
              if (ticket !== generation) { await release(); return; }
            }
          } catch (error) {
            if (ticket !== generation) return;
            warn(await setupFailed("ownership", error));
          }
          freeze = undefined; publishResult("ordinary", null, setupFailure ? moveSetupMessage(setupFailure) : undefined);
          if (!setupFailure) await recordDiagnostic(null);
          discoverable = state.captureSafe && Boolean(file);
          captureVersion = ports.captureVersion?.() ?? null;
          return;
        }
        if (!late) observed.add(id);
        const home = state.home;
        if (preparationPending) { publishResult("blocked", home, initialAdmissionFailure("prepare", preparationFailure, id)); return; }
        // If a held binding loses its store proof, restart Pi to retry move setup.
        if (preparationFailed) moveReady = false;
        epoch = home?.epoch ?? state.states[0]?.epoch ?? null;
        if (state.initialConflict) { publishResult("blocked", home, "This session has conflicting initial homes. Run /spider roam doctor for details."); return; }
        const frozenState = state.states.find(row => row.state === "frozen");
        const recovered = state.freezeRecovery ?? (frozenState?.moveId ? { moveId: frozenState.moveId, epoch: frozenState.epoch } : undefined);
        if (recovered && (!freeze || freeze.moveId === recovered.moveId && freeze.epoch === recovered.epoch)) freeze = recovered;
        else if (recovered) { publishResult("control-only", home, FROZEN); return; }
        if (!reopening && (freeze || state.unfinishedFreeze || frozenState)) {
          publishResult("control-only", home, FROZEN);
          // Control recovery is safe only while this activation owns the same locks
          // as ordinary work. Incomplete evidence leaves the gate closed.
          if (!freeze || !file || !state.captureSafe || !state.states.length || epoch === null || freeze.epoch !== epoch ||
              ports.expectedEpoch !== null && ports.expectedEpoch !== epoch || state.states.some(row => row.sessionId !== id || row.epoch !== epoch ||
                !(row.state === "active" || row.state === "frozen" && row.moveId === freeze!.moveId))) return;
          try {
            const machine = await ports.localMachine();
            if (ticket !== generation || !machine || (home ? home.sessionId !== id || home.machineId !== machine : state.origin !== machine || epoch !== 1)) return;
            if (!held) {
              await acquire(!preparationFailed);
              handoffRequired = false;
              if (ticket !== generation) { await release(); return; }
            }
            ownershipVerified = true;
            if (!late) watchSignals();
          } catch { /* Remain control-only; never recover without ownership. */ }
          return;
        }
        if (state.unfinishedFreeze || frozenState) { publishResult("control-only", home, FROZEN); return; }
        // These preparation failures come from a box participant without a home.
        // The private store isn't verified, and not every native fallback has a fence.
        if (setupFailure && ["participant-store-mapping-failed", "participant-stores-unavailable", "participant-seed-failed"].includes(setupFailure.causeCode)) {
          unsafeParticipantStore = true;
          publishResult("blocked", home, moveSetupMessage(setupFailure));
          return;
        }
        if (!state.captureSafe || !state.states.length || state.states.some(row => row.sessionId !== id || row.state !== "active" || row.epoch !== epoch) ||
          epoch === null || ports.expectedEpoch !== null && ports.expectedEpoch !== epoch) {
          publishResult("blocked", home, VERIFY); return;
        }
        stage = "ownership";
        try {
          const machine = await ports.localMachine();
          if (ticket !== generation) return;
          if (!machine || (home ? home.sessionId !== id || home.machineId !== machine : state.origin !== machine || epoch !== 1)) {
            publishResult("blocked", home, home?.machineId ? homeMessage(displayMachine(home.machineId)) : VERIFY); return;
          }
          if (!file) { publishResult("blocked", home, VERIFY); return; }
          if (!held) {
            stage = "lock";
            await acquire(!preparationFailed);
            handoffRequired = false;
            if (ticket !== generation) { await release(); return; }
          }
          ownershipVerified = true;
          stage = "readiness";
          if (registering) watchSignals();
          if (ports.ready) await guarded(() => ports.ready!(id, file, epoch!, home));
          if (ticket === generation) {
            if (reopening) freeze = undefined;
            admitted = true;
            if (preparationFailed && !late) warn(moveSetupMessage(setupFailure!));
            if (!setupFailure) await recordDiagnostic(null);
          }
          if (ticket !== generation) {
            // The user closed the session meanwhile. Its new record must not say that it still runs.
            if (registering && ending && !signalled) await ports.stopped?.(id);
            return;
          }
          publishResult("ordinary", home, setupFailure ? moveSetupMessage(setupFailure) : undefined);
          if (!late) watchSignals();
        } catch (error) {
          if (ticket === generation) {
            await setupFailed(stage === "readiness" ? "socket-publication" : "ownership", error);
            publishResult("blocked", home, initialAdmissionFailure(stage, error, id));
          }
        }
      } finally {
        if (launch !== undefined && !admitted && ticket === generation) {
          try { await release(); }
          finally { try { await releasePinnedId(); } finally { if (session === current && current.shutdown) requestStop({ shutdown: current.shutdown }); } }
        }
        if (late && ticket === generation) {
          if (admitted && result) {
            participating = true; observed.add(id);
            publish(result.kind, result.home, result.blockers[0]?.detail, result.setupFailure);
            if (result.setupFailure) warn(moveSetupMessage(result.setupFailure));
            watchSignals();
          } else if (unsafeParticipantStore && result && !registering) {
            observed.add(id);
            publish(result.kind, result.home, result.blockers[0]?.detail, result.setupFailure);
            if (result.blockers[0]) warn(result.blockers[0].detail);
          } else if (v0Managed && result) {
            participating = false; ownershipVerified = false; epoch = null; discoverable = false;
            publish(result.kind, result.home, result.blockers[0]?.detail);
          } else if (preparationPending && result?.kind === "ordinary" && !setupFailure) {
            publish("ordinary", null);
          } else {
            let detail = `late-admission-${stage}-failed. ${result?.blockers[0]?.detail ?? VERIFY}`;
            try { await release(); } catch { detail = `late-admission-lock-release-failed. ${detail}`; }
            if (ticket === generation) {
              participating = false; ownershipVerified = false; epoch = null; discoverable = false;
              publish("ordinary", null, detail); if (!registering) warn(detail);
            }
          }
        }
      }
    });
  }
  const notify = (ctx: ExtensionContext, message: string) => {
    try {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(message + "\n");
    } catch { /* The pane may be stale; warnings must not interrupt admission. */ }
  };

  pi.on("session_start", (event, ctx) => {
    ended = false;
    const manager = ctx?.sessionManager;
    const current = session = { id: manager?.getSessionId?.() ?? "", file: manager?.getSessionFile?.() ?? "",
      interactive: ctx?.mode === "tui" && ctx.hasUI, header: manager?.getHeader?.(), shutdown: ctx?.shutdown };
    if (ctx) ports.setContext?.(ctx);
    const deny = () => {
      ++generation; sessionId = current.id; publish('blocked', null, deployAdmissionNotice(paths.globalRoot));
      if (ctx) { notify(ctx, reason()); try { if (typeof ctx.shutdown === 'function') requestStop(ctx); } catch { /* The pane may already be closing. */ } }
    };
    const root = paths.globalRoot;
    const prior = reloadState[RELOAD_ADMISSION];
    delete reloadState[RELOAD_ADMISSION];
    const begin = () => {
      const starting = start(current), ticket = generation;
      return starting.then(() => {
        if (session !== current || ticket !== generation) return;
        if (!ordinaryWorkAllowed()) {
          const detail = reason(), cause = admission.setupFailure?.causeCode;
          // Deploy reads the finished pane. Keep the guidance and attach only a fixed code.
          if (ctx) notify(ctx, detail === ID_LOCK && isIdLockCause(cause) ? `${detail} [${cause}]` : detail);
          return;
        }
        const birth = processStartTime(process.pid);
        if (birth && current.id) reloadState[RELOAD_ADMISSION] = {
          root, pid: process.pid, birth, id: current.id, file: current.file, home: admission.home,
        };
      });
    };
    try {
      if (deployEnrolled(root)) prepareMaintenanceSync(root);
      if (staleLaunchFile) { deny(); return; }
      if (!admitDeploy(root, 'work')) {
        const birth = processStartTime(process.pid);
        if (event?.reason !== 'reload' || !prior || prior.root !== root || prior.pid !== process.pid ||
            prior.birth !== birth || prior.id !== current.id || prior.file !== current.file) { deny(); return; }
        // Reload retains the process locks. Do not reopen writers while admission is closed.
        sessionId = current.id; sessionFile = current.file;
        admittedLaunch = reloadLaunch; reloadLaunch = undefined;
        reloadState[RELOAD_ADMISSION] = prior;
        publish('ordinary', prior.home);
        return;
      }
      if (!admitDeploy(root, 'session', current.id)) { deny(); return; }
    } catch { deny(); return; }
    return begin();
  });
  pi.on("session_shutdown", async event => {
    if (event.reason !== "reload" || !ordinaryWorkAllowed()) delete reloadState[RELOAD_ADMISSION];
    if (event.reason === "reload" && admittedLaunch?.sessionId === sessionId) reloadState[RELOAD_LAUNCH] = admittedLaunch;
    // Revoke access before a pending admission or an incoming control request can resume.
    ending = event.reason !== "reload";
    endSession();
    // In-flight owner reads must see that this admission is no longer current.
    const control = v0Control;
    v0Control = undefined;
    // Pi starts shutdown from its prepended signal listener before other listeners run.
    await Promise.resolve();
    unwatchSignals();
    if (control) await control.close();
    if (!v0Managed && !signalled && event.reason !== "reload" && participating && ordinaryWorkAllowed()) await ports.stopped?.(sessionId);
  });
  async function awaitAdmission<T>(ctx: ExtensionContext, refuse: (sameSession: boolean) => T): Promise<T | undefined> {
    const current = session, ticket = generation;
    if (admission.kind === "pending") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => { for (;;) { const current = transition; await current; if (current === transition) return; } })(),
          new Promise<void>(resolve => { timer = setTimeout(resolve, ADMISSION_WAIT_MS); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    }
    if (session !== current) return refuse(false);
    if (ordinaryWorkAllowed()) return;
    if (ticket === generation) notify(ctx, admission.kind === "pending" ? CHECKING : reason());
    return refuse(true);
  }
  let workGeneration: number | undefined, turnActive = false;
  pi.on("input", async (_event, ctx) => {
    if (!admitDeploy(paths.globalRoot, 'work')) { notify(ctx, deployAdmissionNotice(paths.globalRoot)); return { action: 'handled' as const }; }
    const result = await awaitAdmission(ctx, () => ({ action: "handled" as const }));
    if (result) return result;
    if (!admitDeploy(paths.globalRoot, 'work')) { notify(ctx, deployAdmissionNotice(paths.globalRoot)); return { action: 'handled' as const }; }
    const generation = readPauseGeneration(paths.globalRoot);
    if (generation === null) { notify(ctx, deployAdmissionNotice(paths.globalRoot)); return { action: 'handled' as const }; }
    workGeneration = generation;
    return undefined;
  });
  const guardTurn = (ctx: ExtensionContext) => awaitAdmission(ctx, sameSession => {
    if (!sameSession) return;
    try { ctx.abort(); } catch { /* Pi may already have invalidated the context. */ }
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    const offered = workGeneration;
    workGeneration = undefined;
    await guardTurn(ctx);
    if (!ordinaryWorkAllowed()) { turnActive = false; return; }
    let allowed = false;
    try {
      const current = readPauseGeneration(paths.globalRoot);
      allowed = current !== null && (offered === undefined || current === offered) && admitDeploy(paths.globalRoot, 'work') && readPauseGeneration(paths.globalRoot) === current;
    } catch { /* An unverifiable fence remains closed. */ }
    if (!allowed) {
      notify(ctx, deployAdmissionNotice(paths.globalRoot));
      try { ctx.abort(); } catch { /* The context may already be gone. */ }
      turnActive = false;
      return;
    }
    turnActive = true;
  });
  pi.on("turn_start", async (_event, ctx) => {
    await guardTurn(ctx);
    if (!ordinaryWorkAllowed()) { turnActive = false; return; }
    if (!turnActive && !admitDeploy(paths.globalRoot, 'work')) {
      notify(ctx, deployAdmissionNotice(paths.globalRoot));
      try { ctx.abort(); } catch { /* The context may already be gone. */ }
      return;
    }
    turnActive = true;
  });
  pi.on('agent_end', () => {
    turnActive = false;
    // Pi has now written the transcript that a new session on a box needs to register for moves.
    if (preparationPending && session?.interactive) void gate.refreshInitialHome().catch(() => {});
  });
  pi.on("tool_call", () => ordinaryWorkAllowed() ? undefined : { block: true, reason: reason() });
  pi.on("user_bash", () => {
    if (hostWorkAllowed(gate)) return;
    // Pi appends even a refused result. An error stops dispatch without recording a command.
    if (ordinaryWorkAllowed() || !admitDeploy(paths.globalRoot, 'work')) throw new AdmissionClosedError(deployAdmissionNotice(paths.globalRoot));
    return { result: { output: reason(), exitCode: 1, cancelled: false, truncated: false } };
  });
  pi.on("cache_warming_decision", () => hostWorkAllowed(gate) ? undefined : { action: "stop" });
  pi.on("session_before_compact", () => hostTurnAllowed(gate) ? undefined : { cancel: true });
  pi.on("session_before_tree", () => hostWorkAllowed(gate) ? undefined : { cancel: true });
  pi.on("session_before_fork", () => hostWorkAllowed(gate) ? undefined : { cancel: true });

  const gate: AdmissionGate = {
    inspect: () => admission,
    sessionEnded: () => ended,
    turnAdmitted: () => turnActive,
    async refreshInitialHome() {
      const current = session;
      if (!current) return admission;
      if (discoverable && !participating && ordinaryWorkAllowed() && admission.home === null && !freeze) {
        const version = ports.captureVersion?.() ?? null;
        if (version === null || version === captureVersion) return admission;
        captureVersion = version;
        if (preparationPending) {
          await start(current, false, true);
          return admission;
        }
        const ticket = generation;
        let state: Awaited<ReturnType<AdmissionPorts["load"]>>;
        try { state = await ports.load(sessionId); }
        catch (error) {
          if (ticket === generation) {
            const detail = `late-${initialAdmissionFailure("load", error, sessionId)}`;
            discoverable = false; publish("ordinary", null, detail); ports.warnOnce(sessionId, detail);
          }
          return admission;
        }
        if (ticket !== generation || !discoverable || !ordinaryWorkAllowed() || freeze || !state.participating) return admission;
        // Late checks never withdraw ordinary admission from a running nonparticipant.
        // Publish participation only after the complete ownership/readiness path succeeds.
        await start(current, false, true);
        return admission;
      }
      const eligible = () => participating && held?.valid && ordinaryWorkAllowed() && admission.home === null && !freeze && epoch !== null;
      const ownedEpoch = epoch;
      if (!eligible() || ownedEpoch === null) return admission;
      const ticket = generation;
      await sequence(async () => {
        if (ticket !== generation || !eligible()) return;
        const state = await ports.load(sessionId), home = state.home;
        if (ticket !== generation || !home || home.sessionId !== sessionId || home.epoch !== ownedEpoch || home.moveId !== null || !state.participating || !state.captureSafe ||
            state.initialConflict || state.unfinishedFreeze || !state.states.length || state.states.some(row => row.sessionId !== sessionId || row.state !== "active" || row.epoch !== ownedEpoch)) return;
        const machine = await ports.localMachine();
        if (ticket !== generation || !eligible() || home.machineId !== machine || state.origin !== machine) return;
        // The process already holds this epoch and lock. Formalizing its origin
        // must pass the same readiness/ownership path, not advance its fence.
        await ports.ready?.(sessionId, sessionFile, ownedEpoch, home);
        if (ticket === generation && eligible()) publish("ordinary", home);
      });
      return admission;
    },
    async whenSettled() {
      for (;;) {
        const current = transition;
        await current;
        if (current === transition) return admission;
      }
    },
    async close() {
      unwatchSignals(); endSession(); publish("blocked", admission.home, VERIFY);
      await sequence(async () => { if (v0Control) await closeV0Control(); await release(); await releasePinnedId(); });
    },
    async freeze(moveId, expectedEpoch) {
      if (v0Managed) throw new Error("V0 sessions stop without a freeze fence.");
      const sameFreeze = freeze?.moveId === moveId && freeze.epoch === expectedEpoch && admission.kind === "control-only";
      if (!session || !participating || !ownershipVerified || !moveReady || !held?.valid || !moveId || epoch !== expectedEpoch || (!ordinaryWorkAllowed() && !sameFreeze) ||
          freeze && (freeze.moveId !== moveId || freeze.epoch !== expectedEpoch)) throw new Error(VERIFY);
      ++generation; freeze = { moveId, epoch: expectedEpoch }; publish("control-only", admission.home, FROZEN);
      await sequence(async () => {});
    },
    async readmit(moveId, source, restored) {
      if (v0Managed) throw new Error("V0 sessions do not use legacy readmission proofs.");
      const ticket = generation;
      await sequence(async () => {
        if (!session || ticket !== generation || !participating || !ownershipVerified || !held?.valid || !freeze || freeze.moveId !== moveId || freeze.epoch !== source.epoch ||
            epoch !== source.epoch || source.sessionId !== sessionId || restored.sessionId !== sessionId || restored.machineId !== source.machineId ||
            restored.epoch !== source.epoch + 2 || restored.moveId !== rollbackMoveId(moveId) || admission.kind !== "control-only") throw new Error(VERIFY);
        const state = await ports.load(sessionId), current = state.home;
        if (ticket !== generation || !held?.valid || !current || current.machineId !== restored.machineId || current.epoch !== restored.epoch || current.moveId !== restored.moveId ||
            current.updatedAt !== restored.updatedAt || !state.participating || !state.captureSafe || state.initialConflict || !state.states.length ||
            state.states.some(row => row.sessionId !== sessionId || row.state !== "active" || row.epoch !== restored.epoch || row.moveId !== restored.moveId) ||
            await ports.localMachine() !== restored.machineId || ticket !== generation) throw new Error(VERIFY);
        epoch = restored.epoch; freeze = undefined; publish("ordinary", restored);
      });
    },
    async unfreeze(moveId, expectedEpoch) {
      const current = session;
      if (!current || !freeze || freeze.moveId !== moveId || freeze.epoch !== expectedEpoch || !sessionId) throw new Error(VERIFY);
      await start(current, true);
      if (session !== current || !ordinaryWorkAllowed()) throw new Error(VERIFY);
    },
  };
  return gate;
}

/** Admission validates and closes synchronously before intake can close. */
export async function freezeAdmissionAndIntake<T>(gate: AdmissionGate, moveId: string, epoch: number, closeIntake: () => Promise<T>): Promise<T> {
  await gate.freeze(moveId, epoch);
  return closeIntake();
}

export function hostWorkAllowed(gate: AdmissionGate, root: string = paths.globalRoot): boolean {
  return isOrdinaryWorkAllowed(gate.inspect()) && admitDeploy(root, 'work');
}
export function hostTurnAllowed(gate: AdmissionGate, root: string = paths.globalRoot): boolean {
  return isOrdinaryWorkAllowed(gate.inspect()) && (gate.turnAdmitted?.() === true || admitDeploy(root, 'work'));
}

/** Intercom startup is one-shot. Other protected events must not be replayed. */
function retryIntercomStartup(pi: ExtensionAPI, gate: AdmissionGate, handler: (event: SessionStartEvent, ctx: ExtensionContext) => unknown) {
  let cancel: (() => void) | undefined;
  pi.on('session_shutdown', () => { cancel?.(); cancel = undefined; });
  return pi.on('session_start', async (event, ctx) => {
    cancel?.();
    const root = paths.globalRoot, manager = ctx?.sessionManager, id = manager?.getSessionId?.() ?? '';
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, backoffMs = 250;
    cancel = () => { stopped = true; clearTimeout(timer); };
    const current = () => !stopped && !gate.sessionEnded?.() && paths.globalRoot === root && gate.inspect().kind !== 'blocked';
    const attempt = async (): Promise<void> => {
      if (!current()) return;
      let began = false;
      try {
        await withMaintenanceLock(root, async () => {
          if (!current() || !isOrdinaryWorkAllowed(gate.inspect()) || !admitDeploy(root, 'session', id)) return;
          if (ctx?.sessionManager !== manager || (manager?.getSessionId?.() ?? '') !== id) { stopped = true; return; }
          began = true;
          await handler(event, ctx);
        });
      } catch (error) {
        // Retry temporary startup failures, not a partially initialized handler.
        if (began) throw error;
      }
      if (began || !current()) return;
      timer = setTimeout(() => {
        void attempt().catch(() => {
          if (!current()) return;
          try {
            const message = 'Intercom startup failed. Spider\'s other features still work.';
            if (ctx?.hasUI) ctx.ui.notify(message, 'error');
            else process.stderr.write(message + '\n');
          } catch { /* The context may have been retired. */ }
        });
      }, backoffMs);
      timer.unref();
      backoffMs = Math.min(5000, backoffMs * 2);
    };
    await attempt();
  });
}

/** Pi dispatches extension commands before input hooks, so host-owned commands need the same gate. */
export function protectAdmissionApi<T extends ExtensionAPI>(pi: T, gate: AdmissionGate, surface: 'host' | 'intercom' | 'herdr' = 'host'): T {
  // Herdr may report process presence without deploy enrollment. It checks
  // admission separately before reserving the session file.
  const localOnly = () => surface === 'herdr' && !deployEnrolled(paths.globalRoot);
  const ordinaryWorkAllowed = () => isOrdinaryWorkAllowed(gate.inspect());
  return new Proxy(pi, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === 'on') return (name: string, handler: (...args: any[]) => unknown) => {
      if (name === 'session_start' && surface === 'intercom') return retryIntercomStartup(target, gate, handler);
      if (!['session_start', 'session_info_changed', 'model_select', 'thinking_level_select', 'session_tree', 'session_before_switch'].includes(name)) return value.call(target, name, handler);
      return value.call(target, name, async (...args: any[]) => {
        const ctx = args[1] as ExtensionContext | undefined;
        const id = ctx?.sessionManager?.getSessionId?.() ?? '';
        let executing = false;
        try {
          return await withMaintenanceLock(paths.globalRoot, async () => {
            const bookkeeping = name === 'session_start' && localOnly();
            if ((!bookkeeping && !ordinaryWorkAllowed()) || !admitDeploy(paths.globalRoot, 'session', id)) return name === 'session_before_switch' ? { cancel: true } : undefined;
            executing = true;
            return handler(...args);
          });
        } catch (error) {
          if (executing) throw error;
          return name === 'session_before_switch' ? { cancel: true } : undefined;
        }
      });
    };
    if (key === "registerCommand" || key === "registerShortcut") return (name: string, command: { handler: (...args: unknown[]) => unknown }) => value.call(target, name, {
      ...command, handler: (...args: unknown[]) => {
        const arg = typeof args[0] === "string" ? args[0].trim() : "";
        const readOnlyDoctor = key === "registerCommand" && (name === "doctor" && arg === "" || name === "spider" && arg === "roam doctor");
        // The automatic handler validates its token and rechecks admission itself.
        // It must see a refusal so it can clear the queued attempt without a toast.
        const queuedReload = key === "registerCommand" && name === "spider-reload" && arg.startsWith(AUTO_RELOAD_ARG);
        if (hostWorkAllowed(gate) || readOnlyDoctor || queuedReload) return command.handler(...args);
        const detail = ordinaryWorkAllowed() ? deployAdmissionNotice(paths.globalRoot) : gate.inspect().blockers[0]?.detail ?? VERIFY;
        const ctx = args[key === "registerCommand" ? 1 : 0] as ExtensionContext | undefined;
        if (ctx?.hasUI) ctx.ui.notify(detail, "warning"); else process.stderr.write(detail + "\n");
        return undefined;
      },
    });
    if (key === "exec") return (...args: unknown[]) => hostTurnAllowed(gate)
      ? value.apply(target, args) : Promise.reject(new Error(ordinaryWorkAllowed() ? deployAdmissionNotice(paths.globalRoot) : gate.inspect().blockers[0]?.detail ?? VERIFY));
    if (key === "sendMessage") return (...args: unknown[]) => {
      const opts = args[1] as { triggerTurn?: boolean } | undefined;
      if (!(opts?.triggerTurn ? hostWorkAllowed(gate) : hostTurnAllowed(gate))) throw new AdmissionClosedError(ordinaryWorkAllowed() ? deployAdmissionNotice(paths.globalRoot) : gate.inspect().blockers[0]?.detail ?? VERIFY);
      return value.apply(target, args);
    };
    if (key === "sendUserMessage") return (...args: unknown[]) => hostWorkAllowed(gate) ? value.apply(target, args) : undefined;
    if (key === "appendEntry") return (...args: unknown[]) => hostTurnAllowed(gate) ? value.apply(target, args) : undefined;
    return value.bind(target);
  } });
}

interface ParticipantCache { known: Set<string>; warned: Set<string> }
const CACHE = Symbol.for("spider.roam.admission-cache.v1");
const host = globalThis as typeof globalThis & { [CACHE]?: Map<string, ParticipantCache> };
const caches = host[CACHE] ??= new Map<string, ParticipantCache>();
function participantCache(root: string): ParticipantCache {
  const key = resolve(root);
  let cache = caches.get(key);
  if (!cache) { cache = { known: new Set(), warned: new Set() }; caches.set(key, cache); }
  return cache;
}
function hasTable(db: Db, name: string): boolean {
  return Boolean(db.withRetry(() => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)));
}

function assertIntentOwner(global: Db, home: Home | null, intent: HostIntent, owner: ParticipantIntentOwner, config: RoamConfig): void {
  const refuse = () => { throw new Error("participant-owner-unproved"); };
  if (!home || home.sessionId !== intent.sessionId || home.epoch !== intent.epoch || home.moveId !== intent.moveId ||
      home.machineId !== owner.machineId || owner.machineId !== config.machineId) return refuse();
  switch (owner.kind) {
    case "box-participant":
      assertBoxEnrollment(config);
      if (owner.hubMachineId !== config.hubMachineId) return refuse();
      return;
    case "hub-return":
    case "hub-restoration": {
      if (config.role !== "hub" || owner.machineId !== config.hubMachineId || !home.moveId) return refuse();
      const privateDb = openDbReadOnlyAt(join(paths.globalRoot, "roam", "journal.db"));
      if (!privateDb) return refuse();
      try {
        const operation = privateDb.prepare("SELECT kind,machine_id,expected_epoch FROM roam_operations WHERE operation_id=?").get(owner.moveId) as
          { kind: string; machine_id: string; expected_epoch: number | null } | undefined;
        const committed = global.prepare("SELECT committed_home_json FROM roam_home_actions WHERE move_id=?").get(home.moveId) as { committed_home_json: string | null } | undefined;
        if (!operation || operation.machine_id !== owner.machineId || !committed?.committed_home_json ||
            !isDeepStrictEqual(JSON.parse(committed.committed_home_json), home)) return refuse();
        if (owner.kind === "hub-restoration") {
          const record = privateDb.prepare("SELECT result_json FROM roam_operation_actions WHERE operation_id=? AND action='forget-home'").get(owner.moveId) as { result_json: string } | undefined;
          const proof = record ? JSON.parse(record.result_json) as { source: Home; home: Home } : null;
          if (operation.kind !== "restore-destroyed-home" || operation.expected_epoch !== home.epoch || owner.moveId !== home.moveId ||
              !proof?.source || proof.source.sessionId !== home.sessionId || proof.source.machineId !== owner.revokedMachineId ||
              proof.source.epoch + 1 !== home.epoch || !isDeepStrictEqual(proof.home, home) || !isRevoked(privateDb, owner.revokedMachineId)) return refuse();
        } else {
          if (operation.kind !== "move") return refuse();
          const records = privateDb.prepare("SELECT result_json FROM roam_operation_actions WHERE operation_id=? AND action='move-action-complete'").all(owner.moveId) as { result_json: string }[];
          const check = records.map(row => JSON.parse(row.result_json) as { action: string; value?: { source?: Home } }).find(row => row.action === "check");
          const source = check?.value?.source, rollback = home.moveId === rollbackMoveId(owner.moveId);
          if (!source || !isMachineId(source.machineId) || source.sessionId !== home.sessionId || source.epoch + (rollback ? 2 : 1) !== home.epoch ||
              (rollback ? source.machineId !== owner.machineId : home.moveId !== owner.moveId)) return refuse();
        }
      } finally { privateDb.close(); }
      return;
    }
    default: {
      const unknown: never = owner;
      throw new Error(`Unknown participant intent owner: ${String(unknown)}`);
    }
  }
}

/** Production ports perform read-only discovery before resolving identity or claiming locks. */
export function createAdmissionPorts(options: ParticipantLockOptions = {}, requestStop: StopIntent["request"] = createStopIntent().request): AdmissionPorts & { setContext(ctx: ExtensionContext | undefined): void } {
  let context: (Pick<ExtensionContext, "cwd" | "mode" | "hasUI"> & { file: string | null; stop: Pick<ExtensionContext, "shutdown">;
    sessionManager?: ExtensionContext["sessionManager"]; ui?: ExtensionContext["ui"] }) | undefined;
  let pinnedId: { root: string; sessionId: string; lock: Awaited<ReturnType<typeof lockParticipantId>> } | undefined;
  let machineIds: string[] = [];
  let discoveryAllowed = false, discoveryFiles: string[] = [];
  let configVersion: string | undefined, config: RoamConfig | null = null;
  let participantVersion: string | undefined, participantReady = false;
  const fileVersion = (file: string): string => {
    try {
      const stat = lstatSync(file, { bigint: true });
      return `${file}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch { return `${file}:unavailable`; }
  };
  const dbVersion = (file: string) => `${fileVersion(file)}|${fileVersion(`${file}-wal`)}`;
  const cache = () => participantCache(paths.globalRoot);
  return {
    ...productionParticipantAdmission(() => context?.cwd),
    async v0Lookup(id) {
      if (!cutoverBeforePiResolution(paths.globalRoot, id, HOME_LOOKUP_BUSY_TIMEOUT_MS)) return { kind: "legacy-record-unconverted" };
      const cwd = context?.cwd;
      const result = await loadRelocateAdmission(id, paths.globalRoot);
      if (result.kind === "unavailable" && !result.retryable && cwd) {
        // Global failure must not erase accessible legacy participation evidence.
        // This is discovery only: the unavailable v0 result still blocks admission.
        let worktree: Db | undefined;
        try {
          worktree = openProjectReadOnly(resolveProject(cwd, { sessionId: id, explicitCwd: false, mode: "read-only" }));
          if (worktree && hasTable(worktree, "roam_sessions") && readSessionState(worktree, id)) cache().known.add(id);
        } catch { /* Unknown provenance cannot make an unavailable home runnable. */ }
        finally { worktree?.close(); }
      }
      return result;
    },
    async v0Owner(id, file) {
      const { pid, startTime, bootId } = await inspectLiveOwner(join(paths.globalRoot, "herdr"), id, file, options.bootId);
      return { pid, startIdentity: startTime, bootId };
    },
    async v0Ready(id, file, home, admittedOwner) {
      if (!context) throw new Error("Session context unavailable");
      const { cwd, stop } = context;
      const runtime = createV0Runtime(paths.globalRoot);
      try {
        await prepareRelocateAdmission(home, file, createLocalSessionMachinePorts(runtime.options), cwd);
        if (context?.stop !== stop) throw new Error("Session context unavailable");
        const control = await serveRelocateShutdown({ sessionId: id, runtimeRoot: join(paths.globalRoot, "roam", "s"),
          machineId: runtime.options.config.machineId, home: () => runtime.homes.read(id), admittedEpoch: home.epoch, admittedOwner,
          async shutdown() {
            if (context?.stop !== stop) throw new Error("Session context unavailable");
            requestStop(stop);
          } });
        return { async close() { try { await control.close(); } finally { await runtime.close(); } } };
      } catch (error) { await runtime.close(); throw error; }
    },
    expectedEpoch: null,
    lockUntracked() { try { const current = readLocalIdentity(paths.globalRoot); return current.enabled && current.role === "hub"; } catch { return false; } },
    setContext(ctx) {
      const manager = ctx?.sessionManager;
      const hasUI = ctx?.hasUI ?? false;
      context = ctx && { cwd: ctx.cwd, mode: ctx.mode, hasUI, sessionManager: manager,
        ui: hasUI ? ctx.ui : undefined, stop: { shutdown: ctx.shutdown }, file: manager?.getSessionFile?.() ?? null };
    },
    knownParticipant(id) { return cache().known.has(id); },
    captureVersion() {
      if (!discoveryAllowed || !context) return null;
      const root = paths.globalRoot;
      const observed = `${fileVersion(join(root, 'roam', 'config.json'))}|${fileVersion(join(root, 'roam', 'machine.json'))}`;
      if (configVersion !== observed) {
        configVersion = observed;
        try { config = readLocalIdentity(root); } catch { config = null; }
      }
      if (!config || config.role === 'hub' && !config.enabled) return null;
      // A box's enabled flag controls the hub scheduler, not participation.
      // Its configured global capture is the existing participation boundary.
      if (config.role === 'box') {
        const version = dbVersion(join(root, 'spider.db'));
        if (participantVersion !== version) {
          participantVersion = version;
          participantReady = participantCaptureReady(root, config.machineId);
        }
        if (!participantReady) return null;
      }
      const { file } = context;
      return `${observed}|${file ? fileVersion(file) : 'no-session-file'}|${discoveryFiles.map(dbVersion).join('|')}`;
    },
    setupDiagnostic(id, failure) {
      const db = openDb(join(paths.globalRoot, "spider.db"), { fileMustExist: true, checkpointOnClose: false });
      try { recordMoveSetupFailure(db, id, failure); } finally { db.close(); }
    },
    warnOnce(id, reason) {
      if (cache().warned.has(id)) return;
      cache().warned.add(id);
      if (context?.hasUI) backgroundWarning(context, reason, "roam");
      else process.stderr.write(reason + "\n");
    },
    machineLabel(machineId) {
      const current = readLocalIdentity(paths.globalRoot);
      return machineId === current.hubMachineId ? "Mac" : enrolledPeerAlias(current, machineId) ?? null;
    },
    async localMachine() {
      const machine = readMachineIdentity(paths.globalRoot);
      if (machineIds.some(id => id !== machine)) throw new Error("Recorded machine identity does not match local stores");
      return machine;
    },
    async lockSessionId(sessionId) {
      const root = join(paths.globalRoot, "herdr");
      const pin = { root, sessionId, lock: await lockParticipantId(root, sessionId, options) };
      pinnedId = pin;
      return async () => { await pin.lock.release(); if (pinnedId === pin) pinnedId = undefined; };
    },
    async lock(id, file) {
      const root = join(paths.globalRoot, "herdr");
      const pin = pinnedId?.root === root && pinnedId.sessionId === id ? pinnedId.lock : undefined;
      return lockParticipant(root, id, file, options, pin);
    },
    async load(id) {
      discoveryAllowed = false;
      let failed = false, failure: unknown;
      const attempt = <T>(read: () => T): T | undefined => {
        try { return read(); } catch (error) { if (!failed) failure = error; failed = true; return undefined; }
      };
      const global = attempt(() => openGlobalReadOnly());
      const opened = new Map<string, Db>();
      const projectFiles = new Set<string>();
      const states: SessionState[] = [];
      const origins = new Set<string>();
      let missing = 0;
      const addStore = (db: Db | undefined) => {
        if (!db) { missing++; return; }
        const name = resolve(db.raw.name);
        if (opened.has(name)) { db.close(); return; }
        opened.set(name, db);
        if (!hasTable(db, "roam_sessions")) return;
        const state = readSessionState(db, id);
        if (state) { states.push(state); cache().known.add(id); }
        if (hasTable(db, "sessions")) {
          const row = db.withRetry(() => db.prepare("SELECT origin_machine FROM sessions WHERE id = ?").get(id)) as { origin_machine: string } | undefined;
          if (row?.origin_machine) origins.add(row.origin_machine);
        }
      };
      const addProject = (cwd: string, sessionId?: string) => {
        const project = resolveProject(cwd, { sessionId, explicitCwd: sessionId ? false : undefined, mode: "read-only" });
        projectFiles.add(project.dbPath);
        addStore(openProjectReadOnly(project));
      };
      try {
        const placement = global ? attempt(() => readLocalStorePlacement(global, id)) : undefined;
        // Independent reads still run after one failure, so an accessible participant row is not hidden.
        attempt(() => {
          if (!context?.cwd) throw new Error("Session working directory is unavailable");
          addProject(context.cwd, id);
        });
        // Legacy sessions can have participation evidence in both cwd and the
        // binding. A linked placement instead selects one exact worktree.
        const nativeCwd = context?.cwd;
        if (placement?.kind !== "linked" && nativeCwd) attempt(() => addProject(nativeCwd));
        type HomeRow = { session_id: string; machine_id: string; epoch: number; move_id: string | null; updated_at: number };
        const homeRow = global ? attempt(() => {
          const row = hasTable(global, "session_homes")
            ? global.withRetry(() => global.prepare("SELECT session_id, machine_id, epoch, move_id, updated_at FROM session_homes WHERE session_id = ?").get(id)) as HomeRow | undefined
            : undefined;
          if (row) cache().known.add(id);
          if (row && (row.session_id !== id || typeof row.machine_id !== "string" || !Number.isSafeInteger(row.epoch) || row.epoch < 1 ||
            !(row.move_id === null || typeof row.move_id === "string") || !Number.isSafeInteger(row.updated_at))) throw new Error("Invalid session home");
          return row;
        }) : undefined;
        if (global) {
          const binding = attempt(() => hasTable(global, "session_bindings") ? global.withRetry(() => getBinding(global, id)) : undefined);
          if (binding && placement?.kind !== "linked") attempt(() => addProject(binding));
          const keys = attempt(() => {
            const location = hasTable(global, "roam_locations")
              ? global.withRetry(() => global.prepare("SELECT stores_json FROM roam_locations WHERE session_id = ?").get(id)) as { stores_json: string } | undefined
              : undefined;
            if (!location) return [];
            const value: unknown = JSON.parse(location.stores_json);
            if (!Array.isArray(value) || value.some(key => typeof key !== "string")) throw new Error("Invalid session store roster");
            return [...new Set(value.filter((key): key is StoreKey => typeof key === "string" && key.startsWith("worktree:")))];
          });
          for (const key of keys ?? []) attempt(() => addStore(global.withRetry(() => openRoamStoreReadOnly(global, key))));
        }
        let unfinishedFreeze = false;
        let freezeRecovery: { moveId: string; epoch: number } | undefined;
        // A freeze may be the only surviving evidence after the global store is lost.
        // Inspect it independently so another failed read cannot hide a known participant.
        let journalFailed = false;
        attempt(() => {
          try {
            const file = join(paths.globalRoot, "roam", "journal.db");
            const journal = openDbReadOnlyAt(file);
            if (!journal) {
              try { lstatSync(file); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
                throw error;
              }
              throw new Error("Journal cannot be opened");
            }
            try {
              const entry = journal.withRetry(() => journal.prepare("SELECT type FROM sqlite_master WHERE name = ? COLLATE NOCASE").get("freeze_journal")) as { type: string } | undefined;
              if (entry) {
                if (entry.type !== "table") throw new Error("Invalid freeze journal");
                const columns = journal.withRetry(() => journal.prepare("PRAGMA table_info(freeze_journal)").all()) as { name: string; type: string }[];
                if (!["session_id", "state"].every(name => columns.some(column => column.name.toLowerCase() === name && column.type.trim().toUpperCase() === "TEXT"))) {
                  throw new Error("Invalid freeze journal");
                }
                unfinishedFreeze = Boolean(journal.withRetry(() => journal.prepare(
                  "SELECT 1 FROM freeze_journal WHERE session_id COLLATE BINARY = ? AND (state IS NULL OR state COLLATE BINARY NOT IN ('complete', 'aborted')) LIMIT 1",
                ).get(id)));
                if (unfinishedFreeze) cache().known.add(id);
                if (unfinishedFreeze && ["move_id", "epoch"].every(name => columns.some(column => column.name.toLowerCase() === name))) {
                  const rows = journal.withRetry(() => journal.prepare(
                    "SELECT move_id,epoch,state FROM freeze_journal WHERE session_id COLLATE BINARY = ? AND (state IS NULL OR state COLLATE BINARY NOT IN ('complete', 'aborted')) LIMIT 2",
                  ).all(id)) as { move_id: unknown; epoch: unknown; state: unknown }[];
                  const row = rows[0];
                  if (rows.length === 1 && typeof row.move_id === "string" && row.move_id.length > 0 &&
                      Number.isSafeInteger(row.epoch) && (row.epoch as number) > 0 && ["freezing", "frozen", "aborting"].includes(String(row.state)))
                    freezeRecovery = { moveId: row.move_id, epoch: row.epoch as number };
                }
              }
            } finally { journal.close(); }
          } catch (error) { journalFailed = true; throw error; }
        });
        // Report journal damage even if another independent read failed first.
        if (journalFailed) throw new JournalUnavailableError();
        if (failed) throw failure ?? new Error("Session ownership read failed");
        const home: Home | null = homeRow?.machine_id ? { sessionId: id, machineId: homeRow.machine_id, epoch: homeRow.epoch, moveId: homeRow.move_id, updatedAt: homeRow.updated_at } : null;
        const participating = Boolean(homeRow || states.length || unfinishedFreeze);
        if (!participating) {
          discoveryAllowed = [...opened.values()].every(db => {
            if (!hasTable(db, 'roam_meta')) return false;
            const meta = db.withRetry(() => db.prepare('SELECT roamable,problem FROM roam_meta WHERE id=1').get()) as { roamable: number; problem: string | null } | undefined;
            return meta?.roamable === 1 && meta.problem === null;
          });
          discoveryFiles = [...new Set([join(paths.globalRoot, 'spider.db'),
            ...projectFiles, ...opened.keys()])];
        }
        let captureSafe = true;
        machineIds = [];
        if (participating) {
          if (global && hasTable(global, "roam_cursors") && global.withRetry(() =>
            readLocal(global, "participant-origin", id) !== undefined || readLocal(global, "participant-intent", id) !== undefined)) {
            let config;
            try { config = readLocalIdentity(paths.globalRoot); } catch { throw new Error("participant-config-unavailable"); }
            const authority = createRunningIntentAuthority(global), owned = authority.owned(id);
            if (owned) assertIntentOwner(global, home, owned.intent, owned.owner, config);
            else assertBoxEnrollment(config);
            if (!participantCaptureInitialized(global, config.machineId, "global")) throw new Error("participant-capture-uninitialized");
          }
          captureSafe = Boolean(global) && missing === 0 && states.length === opened.size;
          for (const db of opened.values()) {
            const meta = db.withRetry(() => db.prepare("SELECT machine_id, store_key, capture_enabled, importing, roamable, problem FROM roam_meta WHERE id = 1").get()) as
              { machine_id: string; store_key: string | null; capture_enabled: number; importing: number; roamable: number; problem: string | null } | undefined;
            if (!meta || !meta.machine_id || !meta.store_key || meta.capture_enabled !== 1 || meta.importing !== 0 || meta.roamable !== 1 || meta.problem !== null ||
              !db.withRetry(() => validateRoamLayout(db, "worktree")).captureSafe) captureSafe = false;
            if (meta?.machine_id) machineIds.push(meta.machine_id);
          }
          if (global) {
            const meta = hasTable(global, "roam_meta")
              ? global.withRetry(() => global.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get()) as { machine_id: string } | undefined
              : undefined;
            if (meta?.machine_id) machineIds.push(meta.machine_id); else captureSafe = false;
          }
        }
        return { home, states, origin: origins.size === 1 ? [...origins][0] : null, participating, captureSafe, unfinishedFreeze,
          ...(freezeRecovery ? { freezeRecovery } : {}), initialConflict: Boolean(homeRow && !homeRow.machine_id) || origins.size > 1 };
      } finally {
        for (const db of opened.values()) db.close();
        global?.close();
      }
    },
  };
}
