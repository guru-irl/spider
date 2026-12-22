import type { MigrationState, Pin } from "./fleet-migration";
import type { LedgerSources } from "./deploy-ledger-managers";
import type { ScopeDocument } from "./deploy-cut-approval";
import type { Site, Request, Session, Provider, Verb } from "./deploy-wire";
import type { journalWriterEnrollment, SiteFenceIO } from "./deploy-ledger-site-evidence";
import type { TrialInspection } from "./deploy-inspection-types";
import type { PreparationJoinPorts } from "./deploy-ledger-prepare";
import type { TrialActorIO, TrialRestoreIO, RestoreOperation } from "./deploy-ledger-restore";
import type { execute } from "./deploy-action";

export type Root=MigrationState['roots'][number];
/** Installed locally by the enrolled route, never deserialized from a job request. */
export type TrialWorkerIO = {
  apply?:{phases:ReadonlyMap<Verb,Provider>;document<T>(name:string):T};
  sources:LedgerSources;
  scope:ScopeDocument;
  current(site:Site):Promise<MigrationState>;
  roots:readonly string[];
  authority:Parameters<typeof journalWriterEnrollment>[1];
  fence:Omit<SiteFenceIO,'enrollment'>;
  inspect:TrialInspection;
  completeStage(q:Request):Promise<Pin['ref']['artifact']>;
  enrolled:readonly Session[];
  preparation:Omit<PreparationJoinPorts,'settlement'> & {settlement:Pick<PreparationJoinPorts['settlement'],'deps'|'early'>};
  pins:Record<'pin:backup-a'|'pin:backup-b',Provider>;
  actor:TrialActorIO;
  settle:TrialRestoreIO['settle'];
  // The physical launcher must create the exclusive slot and started record before calling the actor.
  launch(root:Root,operation:Exclude<RestoreOperation,{step:'verify'}>,actor:(q:Request)=>ReturnType<typeof execute>):Promise<Pin>;
  observe(root:Root,launches:readonly Pin[]):Promise<Pin>;
  readFresh(pin:Pin):Promise<Buffer|null>;
};
