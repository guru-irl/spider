import { LedgerRefusal, moveRowKinds } from "./ledger-gate";
import { randomUUID } from "node:crypto";
import type { Clock } from "../contracts";
import type { StoreCut } from "../move-store-cuts";
import type { RelocateProgressObserver } from "./move-progress";
import { AwayHomeRecoveryRequired, MacSessionOccupied } from "./home-refusals";
import { projectSessionStatus } from "./session-stop-store";
import { installConfigChanges, type WorkspaceConfigHold } from "./project-config";
import type { SessionStatus } from "./session-stop-types";
import { arrivalState } from "./types";
import type {
  MoveCapture, HomeCasResult, InstalledSession, MovingHome, RelocateCheckpoint, RelocateHome, RelocateId, RelocateOutcome, RelocateSuccess,
  RelocatePlan, RelocatePorts, RelocateRequest, RelocateStep, RunningHome, SessionPlacement,
  SettledHome, StoppedHome, V0Refusal, V0RefusalCode, V0Result,
} from "./types";

class PortRefusal extends Error {
  constructor(readonly refusal: V0Refusal) { super(refusal.message); }
}
function value<T>(result: V0Result<T>): T {
  if (!result.ok) throw new PortRefusal(result.refusal);
  return result.value;
}
function movingHome(plan: RelocatePlan): MovingHome {
  return { ...plan.source, state: "moving", epoch: plan.source.epoch + 1,
    moveId: plan.moveId, destination: plan.destinationPlacement.machineId, updatedAt: plan.startedAt };
}
function committedHome(plan: RelocatePlan): SettledHome {
  return { ...plan.source, state: arrivalState(plan), machineId: plan.destinationPlacement.machineId,
    epoch: plan.source.epoch + 2, moveId: plan.moveId, destination: null, updatedAt: plan.startedAt };
}
function branchAdvice(home: RunningHome, installed: InstalledSession | null, captured: MoveCapture | null): Pick<RelocateSuccess, "branchRecovery"> {
  const workspace = captured && "workspace" in captured ? captured.workspace : null;
  if (installed?.branchDetached !== true || !workspace?.branch?.startsWith("refs/heads/") ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(workspace.head)) return {};
  const savedBranch = workspace.branch.slice("refs/heads/".length);
  const branch = `spider-relocated-${home.epoch}-${workspace.head.slice(0, 12)}`;
  return { branchRecovery: { savedBranch, command: `git switch -c ${branch} ${workspace.head}` } };
}
function restoredHome(plan: RelocatePlan): SettledHome {
  return { ...plan.source, epoch: plan.source.epoch + 2,
    moveId: plan.moveId, destination: null, updatedAt: plan.startedAt };
}
const steps: readonly RelocateStep[] = ["check", "mark-moving", "stop-source", "pull-source",
  "push-destination", "install-destination", "commit-home", "start-destination", "confirm"];
function sameHome(left: RelocateHome, right: RelocateHome): boolean {
  return left.sessionId === right.sessionId && left.machineId === right.machineId &&
    left.epoch === right.epoch && left.state === right.state && left.destination === right.destination &&
    left.moveId === right.moveId && left.updatedAt === right.updatedAt;
}
export function matchesRestored(checkpoint: RelocateCheckpoint | null, home: SettledHome): checkpoint is RelocateCheckpoint {
  try { return checkpoint?.result === null && sameHome(restoredHome(checkpoint.plan), home); }
  catch { return false; }
}
// The journal adapter parses storage. This boundary additionally checks recovery policy:
// a saved result may justify skipping an effect only for this exact moving home.
function matchesMoving(checkpoint: RelocateCheckpoint | null, home: MovingHome): checkpoint is RelocateCheckpoint {
  try {
    if (!checkpoint) return false;
    const { plan, completed, captured, installed } = checkpoint;
    return (plan.source.state === "running" || plan.source.state === "stopped") &&
      sameHome(movingHome(plan), home) && plan.sourcePlacement.sessionId === home.sessionId &&
      plan.sourcePlacement.machineId === home.machineId && plan.destinationPlacement.sessionId === home.sessionId &&
      Array.isArray(completed) && completed.length > 0 && completed.length <= 6 &&
      completed.every((step, index) => step === steps[index]) &&
      (captured !== null) === completed.includes("pull-source") &&
      (installed !== null) === completed.includes("install-destination") && checkpoint.result === null &&
      (!captured || (captured.session.sessionId === home.sessionId && ("sourceCuts" in captured ? plan.version === 1 : captured.workspace.moveId === home.moveId))) &&
      (!installed || (installed.placement.sessionId === home.sessionId && installed.placement.machineId === home.destination));
  } catch { return false; }
}
const failureCodes: Record<RelocateStep, V0RefusalCode> = {
  check: "home-unavailable", "mark-moving": "sync-failed", "stop-source": "stop-check-failed",
  "pull-source": "transfer-failed", "push-destination": "transfer-failed",
  "install-destination": "install-failed", "commit-home": "sync-failed",
  "start-destination": "start-pending", confirm: "start-pending",
};

export interface PendingConfirmationPort {
  confirmPending(home: RunningHome, placement: SessionPlacement): Promise<V0Result<{terminal:string}>>;
}
interface Readiness { clock: Clock; timeoutMs: number; monotonicNow?: () => number }

export interface StoppedPlacementPorts {
  verifyStoppedSource(home: StoppedHome): Promise<V0Result<void>>;
  installDestination(plan: RelocatePlan, captured: MoveCapture, home: StoppedHome, cuts?: readonly StoreCut[]): Promise<V0Result<InstalledSession>>;
  commitStopped(expected: RelocateHome, home: StoppedHome, review?: { hold: WorkspaceConfigHold; placement: SessionPlacement }): Promise<HomeCasResult>;
}

export type StoppedRelocateSuccess = {
  home: StoppedHome;
  moveId: RelocateId | null;
  disposition: "already-home" | "relocated" | "undone";
  stop: SessionStatus;
  resumeNotice?: string;
};
export type SettledRelocateOutcome = RelocateOutcome | { ok: true; value: StoppedRelocateSuccess };

function waitForConfirmation<T>(attempt: () => Promise<V0Result<T>>, readiness: Readiness, pending: V0Refusal): Promise<V0Result<T>> {
  return new Promise((resolve, reject) => {
    let expired = false;
    let cancelPoll: (() => void) | undefined;
    const cancelDeadline = readiness.clock.later(readiness.timeoutMs, () => {
      expired = true;
      cancelPoll?.();
      resolve({ ok: false, refusal: pending });
    });
    const poll = async () => {
      try {
        const result = await attempt();
        if (expired) return;
        if (!result.ok && result.refusal.code === "start-pending") {
          cancelPoll = readiness.clock.later(250, () => { void poll(); });
        } else {
          cancelDeadline();
          resolve(result);
        }
      } catch (error) {
        cancelDeadline();
        reject(error);
      }
    };
    void poll();
  });
}

/** Hub-only orchestration. All durable state and exclusion belong to the ports. */
export async function relocate(request: RelocateRequest, ports: RelocatePorts & Partial<PendingConfirmationPort & {
  stoppedStatus: (home: StoppedHome) => SessionStatus;
  stoppedPlacements: StoppedPlacementPorts;
  requireWorkspaceConfigCheck: true;
  contextOnlyMove: true;
  initializeMoveHome: RelocatePorts["homes"]["initialize"];
  queueSourceSync(machineId: string): void;
}>, readiness?: Readiness, observer?: RelocateProgressObserver): Promise<SettledRelocateOutcome> {
  const progress: RelocateProgressObserver | undefined = observer && (event => {
    try { observer(event); }
    catch { /* Display progress is not part of relocation. */ }
  });
  let home: RelocateHome | null = null;
  let moveId: RelocateId | null = null;
  let unstartedMove: RelocateId | null = null;
  let firstHomeFencePending = false;
  let step: RelocateStep = "check";
  let entered = false;
  const refusalForError = (error: unknown): V0Refusal => {
    if (error instanceof PortRefusal || error instanceof LedgerRefusal) return error.refusal;
    if (error instanceof AwayHomeRecoveryRequired) return error.refusal(request.sessionId);
    if (error instanceof MacSessionOccupied) return error.refusal(`spider roam relocate ${request.sessionId} ${request.destinationMachine}`);
    return { code: failureCodes[step], message: `Relocation could not finish ${step}.`,
      nextStep: `Retry spider roam relocate ${request.sessionId} ${request.destinationMachine}.` };
  };
  function refuse(code: V0RefusalCode, message: string, nextStep =
    `Retry spider roam relocate ${request.sessionId} ${request.destinationMachine}.`): never {
    throw new PortRefusal({ code, message, nextStep });
  }
  function finishUndoStep(home: SettledHome): string {
    const source = ports.relocateMachineTarget?.(home.machineId) ?? home.machineId;
    return `Run spider roam relocate ${home.sessionId} ${source} to finish undoing this move, then retry.`;
  }
  async function loadCheckpoint(home: RelocateHome): Promise<RelocateCheckpoint | null> {
    if (!home.moveId) return null;
    try { return await ports.journal.load(home.moveId); } catch { return null; }
  }
  async function finalizeArrival(home: SettledHome, placement: SessionPlacement): Promise<void> {
    if (placement.version !== 1 || home.moveId === null) return;
    value(await ports.verifyLedger(request, home, "resume"));
    if (!ports.finalizeArrival) refuse("install-failed", "This destination cannot prove its committed arrival note.");
    value(await ports.finalizeArrival(home, placement));
  }
  function requireStoppedPlacements(): StoppedPlacementPorts {
    return ports.stoppedPlacements ?? refuse("home-unavailable", "This hub does not support relocating stopped homes.");
  }
  function stoppedReply(home: StoppedHome, disposition: StoppedRelocateSuccess["disposition"]): { ok: true; value: StoppedRelocateSuccess } {
    const stop = ports.stoppedStatus?.(home) ?? projectSessionStatus(home, null, home.sessionId, 0);
    return { ok: true, value: { home, moveId: home.moveId, disposition, stop } };
  }
  const cas = async (expected: RelocateHome, next: RelocateHome, review?: { hold: WorkspaceConfigHold; placement: SessionPlacement }) => {
    // A failed publication can roll back only to the exact source, not to the
    // destination named by the original request.
    const target = next.destination ?? next.machineId;
    value(await ports.verifyLedger({ ...request, destinationMachine: target }, expected, next.state === "moving" ? "mark" : "commit"));
    const firstMark = next.state === "moving" && next.moveId === unstartedMove;
    const result = await (next.state === "stopped" ? requireStoppedPlacements().commitStopped(expected, next, review)
      : ports.homes.compareAndSwap(expected, next)).catch(async error => {
      // A lost reply may hide an applied CAS. Never report the cached prior home.
      try { home = await ports.homes.read(request.sessionId); } catch { home = null; }
      if (firstMark && (!home || !sameHome(home, expected))) unstartedMove = null;
      throw error;
    });
    home = result.home;
    if (firstMark && (result.kind !== "conflict" || home?.moveId === next.moveId)) unstartedMove = null;
    if (result.kind === "conflict") refuse("home-conflict", "The session home changed during relocation.");
  };
  const wallNow = () => readiness?.clock.now() ?? Date.now();
  const monotonicNow = () => readiness?.monotonicNow?.() ?? performance.now();
  const entering = (step: RelocateStep) => { if (progress) progress({ kind: "step", step, startedAt: wallNow() }); };
  const beginTiming = (step: RelocateStep) => {
    const timing = { step, startedAt: wallNow(), monotonicStart: monotonicNow() };
    progress?.({ kind: "step", step, startedAt: timing.startedAt });
    return timing;
  };
  const reportCheckpoint = (checkpoint: RelocateCheckpoint) => progress?.({ kind: "checkpoint",
    completed: checkpoint.completed, stoppedResult: checkpoint.result?.home.state === "stopped" });
  const reportMoveId = (id: RelocateId, resumed?: true) => { moveId = id; progress?.({ kind: "move", moveId: id, resumed }); };
  const reportSource = (machineId: string) => progress?.({ kind: "source", machineId });
  type StartedTiming = ReturnType<typeof beginTiming>;
  const save = async (checkpoint: RelocateCheckpoint, started?: StartedTiming) => {
    const timing = started && { step: started.step, startedAt: started.startedAt, endedAt: wallNow(), elapsedMs: monotonicNow() - started.monotonicStart };
    try { await ports.journal.save(checkpoint, timing); }
    catch { refuse("journal-unavailable", "The relocation checkpoint could not be saved."); }
    reportCheckpoint(checkpoint);
  };
  const confirm = async (home: RunningHome, placement: SessionPlacement, startPending?: V0Refusal) => {
    const exact = ports.confirmPending?.bind(ports);
    if (startPending && !exact) throw new PortRefusal(startPending);
    const attempt = startPending && exact ? () => exact(home, placement) : () => ports.confirm(home, placement);
    const pending = startPending ?? {
      code: "start-pending" as const,
      message: `The home is committed to ${home.machineId}, but pi has not confirmed startup.`,
      nextStep: `Retry spider roam relocate ${request.sessionId} ${request.destinationMachine} to check startup.`,
    };
    const result = await (readiness ? waitForConfirmation(attempt, readiness, pending) : attempt());
    if (startPending && !readiness && !result.ok && result.refusal.code === "start-pending") throw new PortRefusal(startPending);
    return value(result);
  };
  const activate = async (home: RunningHome, placement: SessionPlacement) => {
    value(await ports.verifyLedger(request, home, "resume"));
    value(await ports.activate(home, placement));
  };
  const start = async (home: RunningHome, placement: SessionPlacement) => {
    value(await ports.verifyLedger(request, home, "resume"));
    const result = await ports.start(home, placement);
    if (result.ok) return { terminal: result.value.terminal, confirmed: null };
    if (result.refusal.code !== "start-pending") throw new PortRefusal(result.refusal);
    const confirmed = await confirm(home, placement, result.refusal);
    return { terminal: confirmed.terminal, confirmed };
  };
  const check = async (source: SettledHome): Promise<RelocateCheckpoint> => {
    const verifyStopped = source.state === "stopped" ? requireStoppedPlacements().verifyStoppedSource : undefined;
    if (verifyStopped && !ports.contextOnlyMove) value(await verifyStopped(source as StoppedHome));
    const allocated = ports.newMoveId();
    if (!ports.contextOnlyMove || !verifyStopped) reportMoveId(allocated);
    const plan = value(await ports.check(request, source, allocated, verifyStopped));
    unstartedMove = plan.moveId;
    if (ports.contextOnlyMove && verifyStopped) reportMoveId(allocated);
    return { ...(plan.version === 1 && { version: 1 as const, destinationCuts: [] }), plan,
      completed: ["check"], captured: null, installed: null, terminal: null, result: null };
  };
  try {
    const run = async (): Promise<SettledRelocateOutcome> => {
      const checkTiming = beginTiming("check");
      entered = true;
      home = await ports.homes.read(request.sessionId);
      if (ports.prepareFirstMove) value(await ports.prepareFirstMove(request, home));
      value(await ports.verifyLedger(request, home, "enter"));
      if (home?.moveId) value(await ports.verifyLedger(request, home, "resume"));
      let checkedFirst: RelocateCheckpoint | undefined;
      let firstMarkTiming: StartedTiming | undefined;
      let initialPlacement: SessionPlacement | undefined;
      let firstHomeAssigned = false;
      if (!home) {
        const machineId = value(await ports.initialSource(request.sessionId));
        reportSource(machineId);
        const candidate: RunningHome = { sessionId: request.sessionId, machineId,
          epoch: ports.initialEpoch?.(request.sessionId) ?? 1, state: "running", destination: null, moveId: null, updatedAt: 0 };
        if (machineId === request.destinationMachine) {
          initialPlacement = value(await ports.locate(machineId, request.sessionId));
        } else {
          checkedFirst = await check(candidate);
          await save(checkedFirst, checkTiming);
          firstMarkTiming = beginTiming("mark-moving");
        }
        const id = request.sessionId;
        const existing = await ports.readExactHome(id);
        if (existing.kind === "present" && existing.home) refuse("home-conflict", "The initial session home changed during check.");
        value(await ports.verifyLedger(request, candidate, "initialize"));
        // Replacing a prior attempt's token never reopens resident admission.
        const fenceId = randomUUID();
        try {
          firstHomeFencePending = true;
          value(await ports.fenceResident(machineId, id, fenceId));
          value(await ports.verifyLedger(request, candidate, "initialize"));
          const initialize = ports.initializeMoveHome ?? ports.homes.initialize;
          home = await initialize(id, machineId);
          // The session is homed now, and its home governs admission.
          firstHomeFencePending = false;
        } catch (error) {
          // Either acknowledgement could be lost after the write committed.
          // An unreadable or legacy row is not evidence of raw absence.
          try {
            if ((await ports.readExactHome(id)).kind === "absent" && (await ports.unfenceResident(machineId, id, fenceId)).ok)
              firstHomeFencePending = false;
          } catch { /* Leave the token in place for a fenced retry. */ }
          throw error;
        }
        if (!sameHome({ ...home, updatedAt: candidate.updatedAt }, candidate)) {
          refuse("home-conflict", "The initial session home changed during check.");
        }
        firstHomeAssigned = true;
      }
      if (home.state === "running" && home.machineId === request.destinationMachine && home.moveId) {
        const pending = await loadCheckpoint(home);
        let recovery: { placement: SessionPlacement; disposition: "relocated" | "undone" } | null = null;
        try {
          if (pending && pending.result === null) {
            if (pending.installed && sameHome(committedHome(pending.plan), home)) {
              recovery = { placement: pending.installed.placement, disposition: "relocated" };
            } else if (matchesRestored(pending, home)) {
              // A mark-moving rollback restores the home but leaves its move open,
              // because the source placement is not reactivated yet. Relocating to
              // the source finishes that undo.
              recovery = { placement: pending.plan.sourcePlacement, disposition: "undone" };
            }
          }
        } catch { /* An authoritative settled home can resume without a journal. */ }
        if (pending && recovery) {
          reportSource(pending.plan.source.machineId);
          reportMoveId(home.moveId, true);
          reportCheckpoint(pending);
          const { placement, disposition } = recovery;
          step = "commit-home";
          entering(step);
          if (disposition === "relocated" && ports.contextOnlyMove && pending.plan.version !== 1)
            refuse("legacy-record-unconverted", "The committed legacy move needs conversion before it can finish.");
          if (disposition === "relocated" && ports.requireWorkspaceConfigCheck && installConfigChanges(pending.installed!)?.length !== 0)
            refuse("install-failed", "This move did not verify unchanged project config.",
              `Run spider roam stop ${request.sessionId}, review the destination's project config, then run spider roam start ${request.sessionId}.`);
          if (disposition === "relocated") ports.queueSourceSync?.(pending.plan.source.machineId);
          value(await ports.publishHome(home, home.machineId));
          if (disposition === "relocated") await finalizeArrival(home, placement);
          await activate(home, placement);
          step = "start-destination";
          entering(step);
          const started = await start(home, placement);
          step = "confirm";
          const timing = started.confirmed ? undefined : beginTiming(step);
          const confirmed = started.confirmed ?? await confirm(home, placement);
          const result = { moveId: home.moveId, home, placement, terminal: confirmed.terminal, disposition,
            ...(disposition === "relocated" ? branchAdvice(home, pending.installed, pending.captured) : {}) };
          await save({ ...pending, completed: disposition === "relocated" ? steps : pending.completed,
            terminal: confirmed.terminal, result }, timing);
          return { ok: true, value: result };
        }
      }
      reportSource(home.machineId);
      if (home.state !== "moving" && home.machineId === request.destinationMachine) {
        moveId = home.moveId;
        if (home.state === "stopped") {
          const pending = await loadCheckpoint(home);
          if (pending?.plan.version === 1 && pending.installed && !pending.result && sameHome(committedHome(pending.plan), home)) {
            reportSource(pending.plan.source.machineId);
            reportMoveId(home.moveId!, true);
            reportCheckpoint(pending);
            step = "commit-home";
            const timing = beginTiming(step);
            ports.queueSourceSync?.(pending.plan.source.machineId);
            value(await ports.publishHome(home, home.machineId));
            await finalizeArrival(home, pending.installed.placement);
            await save({ ...pending, completed: pending.completed.includes(step) ? pending.completed : [...pending.completed, step],
              result: { moveId: pending.plan.moveId, home, disposition: "relocated" } }, timing);
            return stoppedReply(home, "relocated");
          }
          if (matchesRestored(pending, home)) {
            await save({ ...pending, result: { moveId: pending.plan.moveId, home, disposition: "undone" } });
          }
          return stoppedReply(home, "already-home");
        }
        const placement = initialPlacement ?? value(await ports.locate(home.machineId, request.sessionId));
        step = "commit-home";
        entering(step);
        value(await ports.publishHome(home, home.machineId));
        await finalizeArrival(home, placement);
        await activate(home, placement);
        const localPid = await ports.unlabelledLocalRunner?.(home);
        if (localPid) return { ok: true, value: { moveId, home, placement,
          terminal: `pid:${localPid}`, localPid, disposition: "already-home", ...(firstHomeAssigned && { firstHomeAssigned: true as const }) } };
        step = "start-destination";
        entering(step);
        const started = await start(home, placement);
        step = "confirm";
        if (!started.confirmed) entering(step);
        const confirmed = started.confirmed ?? await confirm(home, placement);
        return { ok: true, value: { moveId, home, placement, terminal: confirmed.terminal, disposition: "already-home",
          ...(firstHomeAssigned && { firstHomeAssigned: true as const }) } };
      }
      let checkpoint: RelocateCheckpoint;
      if (home.state === "moving") {
        reportMoveId(home.moveId, true);
        if (request.destinationMachine !== home.machineId && request.destinationMachine !== home.destination) {
          refuse("move-in-progress", "The session is already moving to another destination.",
            `Finish spider roam relocate ${request.sessionId} ${home.destination}, or undo with spider roam relocate ${request.sessionId} ${home.machineId}.`);
        }
        step = "mark-moving";
        const pending = await loadCheckpoint(home);
        if (!matchesMoving(pending, home)) {
          refuse("journal-unavailable", "The relocation checkpoint is missing or unreadable.",
            `Use spider roam set-home ${request.sessionId} ${home.machineId} --force only with a local backup; unsynced work can be lost.`);
        }
        if (ports.contextOnlyMove && pending.plan.version !== 1)
          refuse("legacy-record-unconverted", "The pending move uses the old workspace protocol.",
            "Finish or undo this move with the old release before upgrading.");
        checkpoint = pending;
        reportCheckpoint(pending);
      } else if (checkedFirst) {
        checkpoint = checkedFirst;
      } else {
        if (matchesRestored(await loadCheckpoint(home), home)) {
          refuse("move-in-progress", "The previous move was rolled back but the undo is not complete.", finishUndoStep(home));
        }
        checkpoint = await check(home);
        await save(checkpoint, checkTiming);
      }
      const plan = checkpoint.plan;
      if (plan.source.state === "stopped") requireStoppedPlacements();
      const done = (name: RelocateStep) => checkpoint.completed.includes(name);
      const complete = async (done: RelocateStep, started: StartedTiming | undefined, update: Partial<RelocateCheckpoint> = {}) => {
        checkpoint = { ...checkpoint, ...update, completed: [...checkpoint.completed, done] };
        await save(checkpoint, started);
      };
      const moving = movingHome(plan);
      const committed = committedHome(plan);
      if (home.state === "moving" && request.destinationMachine === plan.source.machineId) {
        if (!done("mark-moving")) {
          step = "mark-moving";
          const timing = beginTiming(step);
          value(await ports.publishHome(moving, moving.machineId));
          await complete(step, timing);
        }
        step = "stop-source";
        entering(step);
        value(await ports.verifyLedger(request, moving, "mark"));
        value(await ports.stopSource(plan, moving, true));
        const restored: SettledHome = { ...home, state: plan.source.state, destination: null,
          epoch: home.epoch + 1, updatedAt: plan.startedAt };
        step = "commit-home";
        entering(step);
        if (restored.state === "stopped") {
          await cas(home, restored);
          await save({ ...checkpoint, result: { moveId: plan.moveId, home: restored, disposition: "undone" } });
          return stoppedReply(restored, "undone");
        }
        await cas(home, restored);
        value(await ports.publishHome(restored, restored.machineId));
        await activate(restored, plan.sourcePlacement);
        step = "start-destination";
        entering(step);
        const started = await start(restored, plan.sourcePlacement);
        step = "confirm";
        const timing = started.confirmed ? undefined : beginTiming(step);
        const confirmed = started.confirmed ?? await confirm(restored, plan.sourcePlacement);
        const result = { moveId: plan.moveId, home: restored, placement: plan.sourcePlacement,
          terminal: confirmed.terminal, disposition: "undone" as const };
        await save({ ...checkpoint, terminal: confirmed.terminal, result }, timing);
        return { ok: true, value: result };
      }
      step = "mark-moving";
      const markTiming = !done(step) ? firstMarkTiming ?? beginTiming(step) : undefined;
      if (home.state !== "moving") await cas(checkedFirst ? home : plan.source, moving);
      if (!done(step)) {
        try { value(await ports.publishHome(moving, moving.machineId)); }
        catch (error) {
          // The one safe rollback boundary: no destination work has begun.
          const restored: SettledHome = { ...moving, state: plan.source.state, destination: null, epoch: moving.epoch + 1 };
          await cas(moving, restored);
          // Stopped commits reconcile after the operation lock is released.
          if (restored.state === "running") {
            // The source stays inactive at the restored epoch until relocating to the source finishes the undo.
            try { value(await ports.publishHome(restored, restored.machineId)); } catch { /* keep the original refusal */ }
            const { code, message } = refusalForError(error);
            refuse(code, message, finishUndoStep(restored));
          }
          throw error;
        }
        await complete(step, markTiming);
      }
      step = "stop-source";
      if (!done(step)) {
        const timing = beginTiming(step);
        value(await ports.verifyLedger(request, moving, "mark"));
        value(await ports.stopSource(plan, moving));
        await complete(step, timing);
      }
      step = "pull-source";
      const pullTiming = !done(step) ? beginTiming(step) : undefined;
      const captured = checkpoint.captured ?? value(await ports.pullSource(plan));
      if (!done(step)) await complete(step, pullTiming, { captured });
      if (plan.version === 1 && !checkpoint.destinationCuts?.length) {
        if (!("sourceCuts" in captured)) refuse("transfer-failed", "The frozen source cuts are missing.");
        // Outbound cuts belong to the hub; for a return these same source cuts
        // were just pulled into the hub. Either way, pin them before delivery.
        checkpoint = { ...checkpoint, destinationCuts: captured.sourceCuts };
        await save(checkpoint);
      }
      const cuts = checkpoint.destinationCuts;
      step = "push-destination";
      if (!done(step)) {
        const timing = beginTiming(step);
        value(await ports.pushDestination(plan, captured, cuts));
        await complete(step, timing);
      }
      step = "install-destination";
      let installed = checkpoint.installed;
      let installTiming: StartedTiming | undefined;
      // A retry of an uncommitted move must read the real receiving stores
      // again. The old receipt cannot grant a home to changed files.
      if (plan.version === 1 || !installed || ports.requireWorkspaceConfigCheck && installConfigChanges(installed) === undefined) {
        installTiming = beginTiming(step);
        installed = value(await (committed.state === "stopped"
          ? requireStoppedPlacements().installDestination(plan, captured, committed, cuts)
          : ports.installDestination(plan, captured, committed, cuts)));
      }
      if (plan.version === 1 && (!installed.proof || !installed.arrival)) refuse("install-failed", "The receiving-store or arrival note proof is missing.");
      if (plan.version === 1 && plan.compareRows) {
        if (!("sourceCuts" in captured) || !captured.rows || !installed.proof?.rows) refuse("install-failed", "The owner row comparison is missing.");
        for (const kind of moveRowKinds) if (captured.rows[kind].count !== installed.proof.rows[kind].count ||
            captured.rows[kind].digest !== installed.proof.rows[kind].digest)
          refuse("install-failed", `The ${kind} rows differ between the source and destination.`);
      }
      const changes = installConfigChanges(installed);
      if (ports.requireWorkspaceConfigCheck && changes === undefined)
        refuse("install-failed", "The destination did not report its project config check.");
      if (!done(step)) await complete(step, installTiming, { installed });
      else if (installed !== checkpoint.installed) {
        checkpoint = { ...checkpoint, installed };
        await save(checkpoint, installTiming);
      }
      const hold: WorkspaceConfigHold | undefined = changes?.length ? { reason: "workspace-config-changed", paths: changes } : undefined;
      step = "commit-home";
      const commitTiming = beginTiming(step);
      if (committed.state === "stopped" || hold) {
        const stopped: StoppedHome = { ...committed, state: "stopped" };
        const result = { moveId: plan.moveId, home: stopped, disposition: "relocated" as const };
        try { await cas(moving, stopped, hold && { hold, placement: installed.placement }); }
        catch (error) {
          // The CAS read-back can prove commit even when its reply is lost.
          if (plan.version !== 1 && home && sameHome(home, stopped)) {
            try { await complete(step, commitTiming, { result }); } catch { /* Keep the original refusal. */ }
          }
          throw error;
        }
        if (plan.version === 1) {
          ports.queueSourceSync?.(moving.machineId);
          value(await ports.publishHome(stopped, stopped.machineId));
          await finalizeArrival(stopped, installed.placement);
        }
        await complete(step, commitTiming, { result });
        return stoppedReply(stopped, "relocated");
      }
      await cas(moving, committed);
      // The former source is already stopped. Refresh its replica without
      // making the destination launch depend on another trip to the source.
      ports.queueSourceSync?.(moving.machineId);
      value(await ports.publishHome(committed, committed.machineId));
      await finalizeArrival(committed, installed.placement);
      await complete(step, commitTiming);
      step = "start-destination";
      const startTiming = beginTiming(step);
      await activate(committed, installed.placement);
      const started = await start(committed, installed.placement);
      await complete(step, startTiming, { terminal: started.terminal });
      step = "confirm";
      const confirmTiming = started.confirmed ? undefined : beginTiming(step);
      const confirmed = started.confirmed ?? await confirm(committed, installed.placement);
      const result = { moveId, home: committed, placement: installed.placement,
        terminal: confirmed.terminal, disposition: "relocated" as const, ...branchAdvice(committed, installed, captured) };
      await complete(step, confirmTiming, { terminal: confirmed.terminal, result });
      return { ok: true, value: result };
    };
    return await ports.withSession(request.sessionId, async () => {
      try { return await run(); }
      catch (error) {
        let refusal = refusalForError(error);
        const failedStep = step, original = request;
        if (home?.state === "moving" && request.destinationMachine !== home.machineId &&
            ["stop-source", "pull-source", "push-destination", "install-destination", "commit-home"].includes(step)) {
          const pending = await loadCheckpoint(home);
          if (pending?.plan.version === 1 && pending.plan.compareRows) {
            const source = ports.relocateMachineTarget?.(home.machineId) ?? home.machineId;
            request = { ...request, destinationMachine: home.machineId };
            try { await run(); } catch {
              refusal = { ...refusal, nextStep: `Run spider roam relocate ${request.sessionId} ${source} to finish restoring the source.` };
            }
            request = original; step = failedStep;
          }
        }
        if (unstartedMove && !firstHomeFencePending) {
          try { await ports.journal.finishRefusal(unstartedMove, refusal); }
          catch { /* Preserve the original refusal if the journal write fails. */ }
        }
        return { ok: false, step, home, moveId, refusal };
      }
    });
  } catch (error) {
    if (!entered && error instanceof Error && error.name === "HerdrError" && "code" in error && error.code === "lock-occupied") {
      return { ok: false, step, home, moveId, refusal: {
        code: "session-busy", message: "Another operation on this session is still in progress.",
        nextStep: "Wait for that operation to finish, then retry relocation.",
      } };
    }
    return { ok: false, step, home, moveId, refusal: refusalForError(error) };
  }
}
