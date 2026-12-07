import { randomUUID } from "node:crypto";
import { MOVE_ELAPSED_MS_LIMIT, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import type { Clock } from "../contracts";
import { completedMovePhases, moveMachineLabel, phaseForStep, unknownMachine, type RelocateProgressObserver } from "./move-progress";
import type { SettledRelocateOutcome } from "./relocate";
import type { SessionStatus } from "./session-stop-types";
import type { MovingHome, RelocateHome, RelocateRequest, SessionId, StoppedHome } from "./types";

export const MOVE_PROGRESS_ELAPSED_MS_LIMIT: number = MOVE_ELAPSED_MS_LIMIT;
const HEARTBEAT_MS = 2_000, RESULT_TTL_MS = 10 * 60_000, MAX_RECENT = 32;
const realClock: Clock = { now: Date.now, later(ms, fn) {
  const timer = setTimeout(fn, ms); timer.unref();
  return () => clearTimeout(timer);
} };
const pendingCodes = new Set(["start-pending", "stop-pending", "stop-timeout", "stop-check-failed"]);
interface ProgressOptions {
  clock?: Clock;
  monotonicNow?: () => number;
  machineLabels?: () => ReadonlyMap<string, string>;
  interrupted?: readonly MoveProgress[];
}

export interface MoveTurn {
  readonly source: RelocateHome | null;
  readonly moving: MovingHome | null;
  readonly result: Promise<RelocateHome | null>;
}

export interface SessionOperations {
  enqueue<T>(id: SessionId, run: () => Promise<T>): Promise<T>;
  relocate(request: RelocateRequest, run: (mark: (home: RelocateHome) => void, publish: RelocateProgressObserver) => Promise<SettledRelocateOutcome>,
    read: () => Promise<RelocateHome | null>): Promise<SettledRelocateOutcome>;
  activeMove(id: SessionId): MoveTurn | null;
  hasMoveForPeer(machineId: string, read: (sessionId: SessionId) => RelocateHome | null): boolean;
  moveProgress(): readonly MoveProgress[];
  observeStopped(home: StoppedHome, status: SessionStatus): void;
}

type PendingProgress = MoveProgress & { sessionId: SessionId };

/** In-memory hub admission order. Mutation bodies still take the session process lock. */
export function createSessionOperations({ clock = realClock, monotonicNow = () => performance.now(), machineLabels, interrupted = [] }: ProgressOptions = {}): SessionOperations {
  const tails = new Map<SessionId, Promise<void>>();
  const moves = new Map<SessionId, MoveTurn>();
  const pending = new Map<string, { progress: PendingProgress; destinationMachine: string }>();
  const recent = new Map<string, { progress: MoveProgress; expires: number; began: number | null }>();
  const recovered = new Map(interrupted.map(row => [row.sessionId, row]));

  function labels(): ReadonlyMap<string, string> | undefined {
    try { return machineLabels?.(); }
    catch { return undefined; } // Display metadata must not change the move outcome.
  }
  function stoppedProof(home: StoppedHome, status: SessionStatus | null) {
    return status?.status === "stopped" && status.observedAt !== null && status.sessionId === home.sessionId &&
      status.homeState === "stopped" && status.homeEpoch === home.epoch && status.machineId === home.machineId;
  }
  function prune() {
    const now = monotonicNow();
    for (const [id, entry] of recent) if (entry.expires <= now) recent.delete(id);
    while (recent.size > MAX_RECENT) recent.delete(recent.keys().next().value!);
  }

  function enqueue<T>(id: SessionId, run: () => Promise<T>): Promise<T> {
    const done = (tails.get(id) ?? Promise.resolve()).then(run).finally(() => {
      if (tails.get(id) === tail) tails.delete(id);
    });
    const tail = done.then(() => {}, () => {});
    tails.set(id, tail);
    return done;
  }

  return {
    enqueue,
    relocate({ sessionId: id, destinationMachine }, run, read) {
      const requestId = randomUUID();
      let progress: PendingProgress = {
        sessionId: id, requestId, moveId: null, state: "queued", revision: 1, updatedAt: clock.now(),
        sourceLabel: unknownMachine, destinationLabel: moveMachineLabel(labels()?.get(destinationMachine)), startedAt: null, phase: null,
        phaseStartedAt: null, completedPhases: [], elapsedMs: null, outcome: null, availability: { state: "unknown" },
      };
      pending.set(requestId, { progress, destinationMachine });
      return enqueue(id, async () => {
        let settle!: (home: RelocateHome | null) => void;
        const move = { source: null as RelocateHome | null, moving: null as MovingHome | null,
          result: new Promise<RelocateHome | null>(resolve => { settle = resolve; }) };
        moves.set(id, move);
        const startedAt = clock.now();
        let began: number | null = monotonicNow();
        const roster = labels();
        const destinationLabel = moveMachineLabel(roster?.get(destinationMachine));
        prune();
        const prior = recent.get(id);
        let sourceMachine: string | undefined;
        let cancelHeartbeat: (() => void) | undefined;
        const publish = (update: Partial<PendingProgress> = {}) => {
          progress = { ...progress, ...update, revision: progress.revision + 1, updatedAt: clock.now(),
            elapsedMs: began === null ? null : Math.min(MOVE_PROGRESS_ELAPSED_MS_LIMIT, Math.floor(Math.max(0, monotonicNow() - began))) };
          pending.set(requestId, { progress, destinationMachine });
        };
        const clearStep = () => {
          const { step: _step, stepStartedAt: _stepStartedAt, ...rest } = progress;
          progress = rest;
        };
        const heartbeat = () => { publish(); armHeartbeat(); };
        const armHeartbeat = () => { cancelHeartbeat = clock.later(HEARTBEAT_MS, heartbeat); };
        const observe: RelocateProgressObserver = event => {
          switch (event.kind) {
            case "source":
              if (sourceMachine === undefined) {
                sourceMachine = event.machineId;
                publish({ sourceLabel: moveMachineLabel(roster?.get(sourceMachine)) });
              }
              break;
            case "move": {
              if (event.resumed) {
                const original = prior?.progress.moveId === event.moveId ? prior : undefined;
                began = original?.began ?? null;
                publish({ moveId: event.moveId, startedAt: original?.progress.startedAt ?? null });
              } else publish({ moveId: event.moveId });
              break;
            }
            case "step": {
              const phase = phaseForStep[event.step];
              publish({ phase, phaseStartedAt: progress.phase === phase ? progress.phaseStartedAt : event.startedAt,
                step: event.step, stepStartedAt: event.startedAt });
              break;
            }
            case "checkpoint":
              clearStep();
              publish({ completedPhases: completedMovePhases(event.completed, event.stoppedResult) });
              break;
          }
        };
        const finish = (result?: SettledRelocateOutcome) => {
          cancelHeartbeat?.();
          clearStep();
          const finishedAt = clock.now();
          if (!result) publish({ state: "interrupted" });
          else if (!result.ok) {
            const code = result.refusal.code;
            const unresolved = pendingCodes.has(code) || (code === "journal-unavailable" && result.moveId !== null && result.home?.moveId === result.moveId);
            publish(unresolved ? { state: "interrupted", reasonCode: code } : { state: "settled", reasonCode: code, outcome: "failed", finishedAt });
          } else {
            const { home, disposition } = result.value;
            const machineLabel = home.machineId === destinationMachine ? destinationLabel : progress.sourceLabel;
            const stopped = "stop" in result.value ? result.value.stop : null;
            const availability = home.state === "running" || stoppedProof(home, stopped)
              ? { state: home.state, machineLabel, homeEpoch: home.epoch } as const : { state: "unknown" } as const;
            publish({ state: "settled", availability, ...(disposition !== "already-home" && {
              phase: "done", phaseStartedAt: finishedAt, outcome: disposition, finishedAt,
            }), ...(stopped?.workspaceConfigHold ? { reasonCode: "workspace-config-changed" } : disposition === "undone" ? { reasonCode: "undone" } : {}) });
          }
          recent.delete(id);
          recent.set(id, { progress, expires: monotonicNow() + RESULT_TTL_MS, began });
          prune();
        };
        let result: SettledRelocateOutcome | undefined;
        try {
          recent.delete(id);
          recovered.delete(id);
          publish({ state: "active", startedAt, destinationLabel });
          armHeartbeat();
          result = await run(home => {
            if (home.state === "moving") move.moving = home;
            else move.source ??= home;
          }, observe);
        } finally {
          try { finish(result); }
          catch { /* Display progress must not mask a move result or error. */ }
          // Read before releasing the turn. A later force must not become this move's result.
          try { settle(await read()); }
          catch { settle(null); } // No verified result means no permission to follow the move.
          finally { pending.delete(requestId); moves.delete(id); }
        }
        return result;
      });
    },
    activeMove: id => moves.get(id) ?? null,
    hasMoveForPeer(machineId, read) {
      const involves = (home: RelocateHome | null | undefined) => home?.machineId === machineId || home?.destination === machineId;
      for (const { progress: { sessionId }, destinationMachine } of pending.values()) {
        const active = moves.get(sessionId);
        if (destinationMachine === machineId || involves(active?.source) || involves(active?.moving) || involves(read(sessionId))) return true;
      }
      return false;
    },
    observeStopped(home, status) {
      prune();
      const entry = recent.get(home.sessionId), row = entry?.progress;
      if (!entry || !row || row.state !== "settled" || row.moveId !== home.moveId ||
          (row.outcome !== "relocated" && row.outcome !== "undone") || row.availability.state !== "unknown" || !stoppedProof(home, status)) return;
      entry.progress = { ...row, revision: row.revision + 1, updatedAt: clock.now(),
        availability: { state: "stopped", machineLabel: row.destinationLabel, homeEpoch: home.epoch } };
    },
    moveProgress() {
      prune();
      const snapshot = new Map<string, MoveProgress>();
      for (const { progress: row } of pending.values()) if (row.state === "active") snapshot.set(row.sessionId, row);
      for (const { progress: row } of pending.values()) if (!snapshot.has(row.sessionId)) snapshot.set(row.sessionId, row);
      for (const [id, entry] of [...recent].reverse()) if (!snapshot.has(id)) snapshot.set(id, entry.progress);
      for (const [id, row] of recovered) if (!snapshot.has(id)) snapshot.set(id, row);
      return [...snapshot.values()].slice(0, MOVE_PROGRESS_LIMIT);
    },
  };
}
