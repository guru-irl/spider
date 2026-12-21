import type { MachineId } from "@spider/db-core/roam/types";
import type { Driver as MigrationDriver, Migration as MigrationPlugin, DbVerb } from "./deploy-migration";
import type { Ref } from "./deploy-site-ref";
import type { RestarterCheck } from "./deploy-inhibit";
import type { CensusResult } from "./deploy-roster";

export type Driver = MigrationDriver & {
  inputs(target: MachineId, verb: DbVerb | "pin:backup-a" | "pin:backup-b", doc: unknown): Promise<Ref>;
  cold(target: MachineId): Promise<{ census: CensusResult; restarters: RestarterCheck }>;
  hubAct(verb: "pin:backup-a" | "pin:backup-b", input: Ref): Promise<Ref>;
  observe(target: MachineId, ref: Ref, delivery?:import('./deploy-ledger-delivery').DeliveryProof): Promise<Ref>;
};
export type Migration = MigrationPlugin<Driver> & {
  completion?(phase:'convert'|'ready',parent:import('./fleet-record').Digest):Promise<import('./deploy-migration').Pin>;
};
// Physical legacy hooks belong to the authenticated site worker, not to
// the owner that schedules child requests across machines.
export type OwnerMigration = Omit<Migration,'preflight'|'fence'|'restoreShim'>;
