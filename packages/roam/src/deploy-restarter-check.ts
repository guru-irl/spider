import type { Artifact, Check } from "./deploy-wire";

export type RestorePhase = "services"|"deferred";
export type RestarterStrictness = "compatible"|"migration";
export type InhibitResult = {check:Check;journal:Artifact|null;strictness:RestarterStrictness};
export type RestarterCheck = Check & {strictness:RestarterStrictness;warnings?:readonly string[]};
export function requireMigrationRestarters(result:RestarterCheck|InhibitResult):void {
  if (result.strictness!=="migration" || ("check" in result ? result.check : result).ok!==true) throw Error("migration-restarters-required");
}
