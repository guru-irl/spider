import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";
import type { FleetRun, Home, RunId, Step, TargetState } from "./fleet-record";

export type HomeObservation = Home;
export type Action = { target: MachineId; session?: string; operationId: RunId; step: Step };

const steps: readonly Step[] = ["preflight", "backup", "delivery", "pause", "stop", "install", "verify", "resume", "adoption"];

// Stable across replanning the same revision, but distinct across targets and sessions.
function operationId(run: FleetRun, target: MachineId, step: Step, session?: string): RunId {
  const bytes = createHash("sha256").update(JSON.stringify([run.spec.run, run.revision, target, step, session ?? null])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x40;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sameOwner(a: Home["owner"], b: Home["owner"]): boolean {
  return a === null ? b === null : b !== null && a.pid === b.pid && a.birth === b.birth;
}

// F normally supplies a validated history. Refuse an inconsistent snapshot rather
// than turning an unresolved or failed operation into another effect.
function completed(target: TargetState, homes: readonly Home[]): Set<string> | null {
  let phase = 0;
  const adopted = new Set<string>();
  for (const entry of target.history) {
    const { intent, result } = entry;
    if (intent.target !== target.target || intent.step !== steps[phase] || (result?.kind !== "success" && result?.kind !== "unpublished")) return null;
    if (intent.step === "adoption") {
      if (homes.length ? !intent.session || !homes.some(h => h.sessionId === intent.session) || adopted.has(intent.session) : intent.session !== undefined) return null;
      if (result.kind === "success" && intent.session) adopted.add(intent.session);
    } else {
      if (intent.session !== undefined) return null;
      if (result.kind === "success") phase++;
    }
  }
  return target.next === steps[phase] ? adopted : null;
}

export function nextActions(run: FleetRun, observed: readonly HomeObservation[], now: number): readonly Action[] {
  if (!Number.isSafeInteger(now) || now < run.spec.readyAt || now < run.lastAt ||
      run.deadline !== run.spec.readyAt + 600000 || now >= run.deadline) return [];
  const machines = new Set(run.spec.machines);
  if (machines.size !== run.spec.machines.length || run.targets.length !== machines.size ||
      new Set(run.targets.map(t => t.target)).size !== machines.size ||
      run.targets.some(t => !machines.has(t.target)) || observed.length !== run.spec.homes.length) return [];

  const original = new Map<string, Home>();
  for (const home of run.spec.homes) {
    if (!machines.has(home.machine) || original.has(home.sessionId)) return [];
    original.set(home.sessionId, home);
  }
  const census = new Map<string, HomeObservation>();
  const owners = new Set<string>();
  for (const home of observed) {
    const expected = original.get(home.sessionId);
    if (!expected || census.has(home.sessionId) || home.machine !== expected.machine ||
        home.epoch !== expected.epoch || home.role !== expected.role) return [];
    if (home.owner) {
      const key = JSON.stringify([home.machine, home.owner.pid, home.owner.birth]);
      if (owners.has(key)) return [];
      owners.add(key);
    }
    census.set(home.sessionId, home);
  }

  const actions: Action[] = [];
  for (const target of run.targets) {
    if (target.next === "done" || target.next === "hold" || target.next === "observe") continue;
    const ownHomes = run.spec.homes.filter(h => h.machine === target.target);
    const adopted = completed(target, ownHomes);
    if (!adopted) continue;
    const step = target.next;
    const phase = steps.indexOf(step);
    if (phase <= steps.indexOf("stop")) {
      if (ownHomes.some(h => {
        const current = census.get(h.sessionId)!;
        return !sameOwner(h.owner, current.owner) || h.build !== current.build;
      })) continue;
    } else if (phase < steps.indexOf("adoption")) {
      if (ownHomes.some(h => census.get(h.sessionId)!.owner !== null)) continue;
    }

    let session: string | undefined;
    if (step === "adoption") {
      if (ownHomes.some(h => {
        const current = census.get(h.sessionId)!;
        return !current.owner || current.build !== run.spec.build;
      })) continue;
      if (ownHomes.length) {
        const pending = ownHomes.filter(h => !adopted.has(h.sessionId));
        const chosen = pending.find(h => h.role !== "controller") ?? pending[0];
        if (!chosen || (chosen.role === "controller" &&
            (pending.length !== 1 || run.targets.some(t => t.target !== target.target && t.next !== "done")))) continue;
        session = chosen.sessionId;
      }
    }
    actions.push({ target: target.target, ...(session === undefined ? {} : { session }),
      operationId: operationId(run, target.target, step, session), step });
  }
  return actions;
}
