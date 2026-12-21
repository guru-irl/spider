import type { MachineId } from "@spider/db-core/roam/types";
import type { Home } from "./fleet-record";
import type { PinnedCoreRoute } from "./deploy-inhibit";
import type { Roster, Site, Request, Artifact } from "./deploy-wire";
import type { PlatformIndex } from "./deploy-platform-types";

/** Private, freshly observed site facts. Stage times measure the probe, not delivery of its reply. */
export type SiteReadiness = {
  machine:MachineId;specSha256:string;workerSha256:string;settingsSha256:string;authoritySha256:string;scopeSha256:string;
  at:number;revision:number;stage:{at:number;expiresAt:number;digest:string}|null;homes:readonly Home[];busy:Roster["busy"];
  compatible:boolean;reason?:"node-unavailable";reserved:boolean;
} & ({loaderCapability:string} | {inhibited:boolean;routerHandoff:boolean;reloadDrain:boolean});
/** Inputs are pinned by the original grant. Never accept a remote package path or command. */
export type PreflightInputs = {
  activeCli:string; archivePath:string; activeSha256:string; pi:string; loader:string; loaderSha256:string;
  route:PinnedCoreRoute; peerCores:Record<MachineId,string>; policySha256:string; configSha256:string;
  roster:Record<MachineId,string>; compatibility:PlatformIndex["compatibility"]; successor:boolean;
};
export type TrialInspection = (site:Site,q:Request,inputs:PreflightInputs)=>Promise<Artifact[]>;
