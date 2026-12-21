import type { Artifact, Check } from "./deploy-wire";

export type RestorePhase = "services"|"deferred";
export type RestarterStrictness = "compatible"|"migration";
export type InhibitResult = {check:Check;journal:Artifact|null;strictness:RestarterStrictness};
export type RestarterCheck = Check & {strictness:RestarterStrictness;warnings?:readonly string[]};
export function namedRestarterHold(reason:string):boolean {
  return reason==='herdr-core-restarted' || reason==='terminal-drift';
}
export function requireMigrationRestarters(result:RestarterCheck|InhibitResult):void {
  const status="check" in result ? result.check : result;
  if(!status.ok && namedRestarterHold(status.reason))throw Error(status.reason);
  if (result.strictness!=="migration" || status.ok!==true) throw Error("migration-restarters-required");
}
