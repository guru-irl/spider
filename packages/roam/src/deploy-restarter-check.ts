import type { Artifact, Check } from "./deploy-wire";

export type RestorePhase = "services"|"deferred";
export type RestarterStrictness = "compatible"|"migration";
export type InhibitResult = {check:Check;journal:Artifact|null;strictness:RestarterStrictness};
export type RestarterCheck = Check & {strictness:RestarterStrictness;warnings?:readonly string[]};
export type TimerHold=`timer-${'drift'|'definition-unsupported'}:${string}`;
export type RestarterHold='herdr-core-restarted'|'terminal-drift'|TimerHold;
export function timerHold(reason:unknown):reason is TimerHold {
  return typeof reason==='string' && /^timer-(?:drift|definition-unsupported):[A-Za-z0-9][A-Za-z0-9_.@:-]{0,248}\.timer$/.test(reason);
}
export function namedRestarterHold(reason:unknown):reason is RestarterHold {
  return reason==='herdr-core-restarted' || reason==='terminal-drift' || timerHold(reason);
}
export function requireMigrationRestarters(result:RestarterCheck|InhibitResult):void {
  const status="check" in result ? result.check : result;
  if(!status.ok && namedRestarterHold(status.reason))throw Error(status.reason);
  if (result.strictness!=="migration" || status.ok!==true) throw Error("migration-restarters-required");
}
