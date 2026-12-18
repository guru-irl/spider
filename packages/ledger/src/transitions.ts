import { createHash } from "node:crypto";
import type { Add, Disposition, Reference, Step, Transition, Work } from "./types";

export function required(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`Invalid ${field}`);
  return value;
}

function checkReference(ref: Reference): void {
  required(ref?.kind, "reference kind");
  required(ref.destination, "reference destination");
  required(ref.label, "reference label");
  if (ref.state !== undefined) required(ref.state, "reference state");
}

function checkFacts(command: Add | Transition): void {
  command.references?.forEach(checkReference);
  if (command.dependency) {
    required(command.dependency.owner, "dependency owner");
    required(command.dependency.outcome, "dependency outcome");
    checkReference(command.dependency.reference);
  }
}

// Positions only grow. A scope change keeps the old step and its assignments.
function newSteps(workId: string, offset: number, results: readonly string[] = []): Step[] {
  return results.map((result, index) => ({
    id: createHash("sha256").update(`${workId}:${offset + index}`).digest("hex"),
    requiredResult: required(result, "step result"), disposition: "pending", reason: null, result: null,
  }));
}

export function initialWork(id: string, command: Add): Work {
  checkFacts(command);
  return {
    id, revision: 1, displayNumber: 0, ownerRevision: 0, state: "next",
    goal: required(command.goal, "goal"), doneWhen: required(command.doneWhen, "completion condition"),
    next: required(command.next, "first action"), steps: newSteps(id, 0, command.steps),
    reason: null, waitingFor: null, resumeWhen: null, checkpoint: null, outcome: null, warning: null,
  };
}

function resolveSteps(steps: readonly Step[], changes: readonly Disposition[] = []): readonly Step[] {
  if (!changes.length) return steps;
  const byId = new Map(changes.map(change => [change.stepId, change]));
  if (byId.size !== changes.length) throw new Error("Repeated step");
  const resolved = steps.map((step): Step => {
    const change = byId.get(step.id);
    if (!change) return step;
    byId.delete(step.id);
    if (step.disposition !== "pending") throw new Error("Step already resolved");
    if (change.disposition === "completed") {
      return { ...step, disposition: "completed", result: required(change.result, "step result") };
    }
    if (change.disposition !== "removed") throw new Error("Invalid step disposition");
    return { ...step, disposition: "removed", reason: required(change.reason, "step removal reason") };
  });
  if (byId.size) throw new Error("Unknown step");
  return resolved;
}

/** Item revision advances here; the store allocates the owner revision at commit. */
export function applyTransition(current: Work, command: Transition): Work {
  checkFacts(command);
  const { state } = current;
  const ended = state === "delivered" || state === "abandoned";
  const work = { ...current, revision: current.revision + 1 };
  const cleared = { reason: null, waitingFor: null, resumeWhen: null, outcome: null };
  if (command.op !== "record" && command.op !== "deliver") required(command.reason, "reason");
  if (ended !== (command.op === "reopen")) throw new Error("Only ended work can be reopened");
  switch (command.op) {
    case "update": {
      const goal = command.goal === undefined ? work.goal : required(command.goal, "goal");
      const doneWhen = command.doneWhen === undefined ? work.doneWhen : required(command.doneWhen, "completion condition");
      const next = command.next === undefined ? work.next : required(command.next, "next action");
      const steps = resolveSteps(work.steps, command.dispositions);
      const added = newSteps(work.id, steps.length, command.addSteps);
      if (work.goal === goal && work.doneWhen === doneWhen && work.next === next && steps === work.steps &&
          !added.length && !command.references?.length && !command.dependency) throw new Error("No change to record");
      return { ...work, goal, doneWhen, next, steps: [...steps, ...added] };
    }
    case "record":
      if (state !== "next" && state !== "ongoing") throw new Error("Resume work before recording progress");
      return { ...work, state: "ongoing", checkpoint: required(command.checkpoint, "checkpoint"),
        next: command.next === undefined ? work.next : required(command.next, "next action"),
        steps: resolveSteps(work.steps, command.dispositions) };
    case "block":
      if (state !== "ongoing") throw new Error("Only ongoing work can be blocked");
      return { ...work, state: "blocked", reason: command.reason, waitingFor: required(command.waitingFor, "waiting for"),
        next: required(command.next, "next safe action") };
    case "pause":
      if (state === "paused") throw new Error("Already paused");
      return { ...work, ...cleared, state: "paused", reason: command.reason, resumeWhen: required(command.resumeWhen, "resume condition") };
    case "resume":
    case "reopen":
      if (!ended && state !== "paused" && state !== "blocked") throw new Error("Only blocked or paused work can resume");
      return { ...work, ...cleared, state: "ongoing", checkpoint: command.reason, next: required(command.next, "next action") };
    case "deliver": {
      if (state !== "ongoing") throw new Error("Only ongoing work can be delivered");
      checkReference(command.verification);
      const steps = resolveSteps(work.steps, command.dispositions);
      if (steps.some(step => step.disposition === "pending")) throw new Error("Resolve every required step before delivery");
      return { ...work, ...cleared, state: "delivered", next: null, outcome: required(command.outcome, "verified outcome"), steps };
    }
    case "abandon":
      if (command.replacement) checkReference(command.replacement);
      return { ...work, ...cleared, state: "abandoned", next: null, reason: command.reason };
    default:
      throw new Error("Unknown transition");
  }
}
