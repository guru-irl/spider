import type { MachineId } from "@spider/db-core/roam/types";
import { actionId } from "./deploy-wire";
import { presenceBuild, eligible, type Digest, type FleetRun, type Home, type Step, type TargetState } from "./fleet-record";

export type HomeObservation = Home;
export type Action = {target:MachineId;session?:string;operationId:Digest;step:Step};

function ready(run:FleetRun,site:TargetState,home:Home,current:Home,step:Step):boolean {
  if (!home.owner) return false;
  const same = current.owner?.pid === home.owner.pid && current.owner.birth === home.owner.birth && current.build === home.build;
  if (["preflight","stage","pause","stop"].includes(step)) return same;
  if (site.abort && !site.abort.affected.includes(home.sessionId)) return same;
  const started = site.history.some(e => e.intent.step === "restart" && e.intent.session === home.sessionId && e.result?.kind === "success");
  if (!started) return current.owner === null;
  return current.owner !== null && current.owner.birth !== home.owner.birth &&
    current.build === (site.abort ? home.build : presenceBuild(run.spec.build));
}

export function nextActions(run:FleetRun,observed:readonly Home[],now:number):readonly Action[] {
  const spec = run.spec;
  if (spec.version !== 2) return [];
  return scheduledActions(run,observed,now,site => eligible(spec,run.targets,site));
}

export function scheduledActions(run:FleetRun,observed:readonly Home[],now:number,
  select:(site:TargetState)=>Pick<Action,"step"|"session">|undefined):readonly Action[] {
  if (!Number.isSafeInteger(now) || now < run.spec.readyAt || now < run.lastAt || run.deadline !== run.spec.readyAt+600000 ||
    (run.outcome !== "active" && run.outcome !== "blocked")) return [];
  const machines = new Set(run.spec.machines);
  if (machines.size !== run.spec.machines.length || run.targets.length !== machines.size || !machines.has(run.spec.hub) ||
    new Set(run.targets.map(t => t.target)).size !== machines.size || run.targets.some(t => !machines.has(t.target))) return [];
  const original = new Map(run.spec.homes.map(h => [h.sessionId,h]));
  if (original.size !== run.spec.homes.length || run.spec.homes.some(h => !machines.has(h.machine))) return [];
  const census = new Map<string,Home>(), owners = new Set<string>(), unsafe = new Set<MachineId>();
  for (const home of observed) {
    const saved = original.get(home.sessionId);
    if (!machines.has(home.machine)) return [];
    if (!saved || census.has(home.sessionId) || saved.machine !== home.machine || saved.epoch !== home.epoch || saved.role !== home.role) {
      unsafe.add(home.machine);
      if (saved) unsafe.add(saved.machine);
    }
    if (home.owner) {
      const key = `${home.machine}:${home.owner.pid}`;
      if (owners.has(key)) unsafe.add(home.machine);
      owners.add(key);
    }
    census.set(home.sessionId,home);
  }
  for (const h of original.values()) if (!census.has(h.sessionId)) unsafe.add(h.machine);
  if (unsafe.size && run.targets.some(t => !t.history.some(e => e.intent.step === "stage" && e.result?.kind === "success"))) return [];

  const actions:Action[] = [];
  for (const site of run.targets) {
    if (unsafe.has(site.target)) continue;
    const unit = select(site);
    if (!unit || run.spec.homes.some(h => {
      if (h.machine !== site.target) return false;
      const current = census.get(h.sessionId)!;
      if (run.spec.version === 3 && unit.step === "stop" && site.history.some(e =>
        e.intent.step === "stop" && e.intent.session === h.sessionId && e.result?.kind === "success")) return current.owner !== null;
      return !ready(run,site,h,current,unit.step);
    })) continue;
    const operationId = actionId(run.spec.run,site.target,unit.step,run.specSha256,site.history.length);
    actions.push({target:site.target,...unit,operationId});
  }
  return actions;
}
