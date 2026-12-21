import type { Artifact, JobState, Request, Site, Stage, VerifyStage } from "./deploy-wire";
import type { Peer } from "./contracts";
import type { ExecResult } from "@spider/herdr/client/bytes";
import type { Digest } from "./fleet-record";
import type { ProbeFileRoute } from "./preflight-transfer";

export interface DeployRoute {
  runShort(peer:Peer,argv:readonly string[],stdin?:Buffer):Promise<ExecResult>;
  startJob(site:Site,q:Request,stage:Stage,verify:VerifyStage):Promise<JobState>;
  readReceipt(site:Site,q:Request,slot:string):Promise<JobState>;
  /** The spec and optional provider inputs each have an exclusive slot. */
  transfer(direction:"put"|"get",run:string,action:Digest,slot:string,ref:Artifact,file:string,limit:number):Promise<void>;
  probe():Promise<ProbeFileRoute>;
  confirmProbeAbsent(path:string):Promise<boolean>;
}
