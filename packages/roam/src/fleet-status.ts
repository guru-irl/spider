import { deployPhases, type IO } from "./deploy-wire";
import type { FleetRun, TargetState } from "./fleet-record";

type OpenRun = typeof import("./fleet-record").openRun;
type Next = TargetState["next"] | "pending";
const states:readonly Next[] = [...deployPhases,"pending","observe","hold","done","restored","cancelled"];

function downtime(target:TargetState,now:number):number {
  const paused = target.history.find(e => e.intent.step === "pause" && e.result?.kind !== "unpublished");
  if (!paused) return 0;
  const finished = target.history.find(e => e.intent.step === "finish" && e.result?.kind === "success");
  return Math.max(0,(finished?.resultAt ?? now)-paused.intentAt);
}

/** A snapshot only. A late run retains its original deadline and may still make progress. */
export async function fleetStatus(directory:string,io:IO,open?:OpenRun):Promise<number> {
  let run:FleetRun;
  try {
    const read = open ?? (await import("./fleet-record")).openRun;
    run = await read(directory);
  } catch (error) {
    const reason = error instanceof Error && error.message === "record-invalid" ? "record-invalid" : "unavailable";
    io.out(`${JSON.stringify({version:2,phase:"status",outcome:"blocked",reason,counts:{}})}\n`);
    return 1;
  }
  const terminal = run.outcome !== "active" && run.outcome !== "blocked";
  const now = terminal ? run.lastAt : Date.now();
  const outcome = now < run.lastAt ? "blocked" : run.outcome;
  const counts = Object.fromEntries(states.map(state => [state,0])) as Record<Next,number>;
  let held:string|undefined;
  const next = run.targets.map(t => {
    const last = t.history.at(-1)?.result;
    const state = t.next === "observe" && last === null ? "pending" : t.next;
    counts[state]++;
    const reason = t.next === "hold" ? (last && "reason" in last ? last.reason : "unavailable") : t.abort?.reason;
    if (t.next === "hold") held ??= reason;
    return {target:t.target,next:state,reason,downtimeMs:downtime(t,now)};
  });
  const stages = run.targets.flatMap(t => t.history.filter(e => e.intent.step === "stage"));
  const staged = stages.filter(e => e.result?.kind === "success");
  const end = staged.length === run.targets.length ? Math.max(...staged.map(e => e.resultAt!)) : now;
  const stagingMs = stages.length ? Math.max(0,end-Math.min(...stages.map(e => e.intentAt))) : 0;
  const reason = now < run.lastAt ? "clock-uncertain" : held ?? (counts.cancelled ? "busy" : counts.restored ? "explicit-failure" : counts.observe ? "unknown-effect" : counts.pending ? "pending":"none");
  const result = {
    version:2,run:run.spec.run,phase:"status",outcome,reason,deadline:run.deadline,overtime:now >= run.deadline,
    elapsedMs:Math.max(0,now-run.spec.readyAt),stagingMs,downtimeMs:Math.max(...next.map(t => t.downtimeMs)),
    sleepMs:run.sleepMs,unknownMs:run.unknownMs,
    recovery:terminal ? null : `spider roam deploy --resume ${run.spec.run}`,
    advisory:true,counts,next:next.slice(0,20),truncated:next.length>20,
  };
  while (result.next.length && Buffer.byteLength(JSON.stringify(result)) >= 4096) {
    result.next.pop(); result.truncated = true;
  }
  io.out(`${JSON.stringify(result)}\n`);
  return outcome === "completed" ? 0 : outcome === "active" ? 3 : 1;
}
