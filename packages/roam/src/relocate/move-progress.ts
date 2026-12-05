import { AsyncLocalStorage } from "node:async_hooks";
import type { MovePhase } from "../../../herdr/assets/shared/feed.js";
import type { RelocateId, RelocateStep } from "./types";
import { isMachineId } from "../machine-id";

export type MoveWait = "waiting-session" | "waiting-sync" | "waiting-peer-sync";
export type RelocateProgressEvent =
  | { kind: "source"; machineId: string }
  | { kind: "wait"; resource: MoveWait | null }
  | { kind: "move"; moveId: RelocateId }
  | { kind: "step"; step: RelocateStep; startedAt: number }
  | { kind: "checkpoint"; completed: readonly RelocateStep[]; stoppedResult: boolean };
export type RelocateProgressObserver = (event: RelocateProgressEvent) => void;

// The resource owner knows when it queued or admitted work, even through an
// adapter. Carry only the display callback, never move authority.
const moveProgress = new AsyncLocalStorage<RelocateProgressObserver | undefined>();
export const withinRelocateProgress = <T>(observer: RelocateProgressObserver | undefined, run: () => T): T => moveProgress.run(observer, run);
export const currentRelocateProgress = (): RelocateProgressObserver | undefined => moveProgress.getStore();

export const phaseForStep: Record<RelocateStep, MovePhase> = {
  check: "preparing", "mark-moving": "preparing", "stop-source": "stopping",
  "pull-source": "copying", "push-destination": "copying", "install-destination": "copying",
  "commit-home": "starting", "start-destination": "starting", confirm: "starting",
};

export function completedMovePhases(completed: readonly RelocateStep[], stoppedResult: boolean): MovePhase[] {
  const phases: MovePhase[] = [];
  if (completed.includes("mark-moving")) phases.push("preparing");
  if (completed.includes("stop-source")) phases.push("stopping");
  if (completed.includes("install-destination")) phases.push("copying");
  if (completed.includes("confirm") || stoppedResult && completed.includes("commit-home")) phases.push("starting");
  return phases;
}

export const unknownMachine = "Unknown machine";
export function moveMachineLabel(label: string | undefined): string {
  // Count code points before truncating so UTF-8 output cannot split a surrogate pair.
  const plain = (label ?? "").replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "").trim();
  return !plain || isMachineId(plain.toLowerCase()) ? unknownMachine : Array.from(plain).slice(0, 40).join("");
}
