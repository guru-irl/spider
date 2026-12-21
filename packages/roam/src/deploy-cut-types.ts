import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest } from "./fleet-record";

export type Mode = "trial"|"apply";
export type Cut = {id:"ledger-v15";mode:Mode;attempt:string;approval:Digest;scope:Digest;release:Digest;old:Readonly<Record<MachineId,Digest>>;helper:Digest;policy:Digest;window:{start:number;end:number};environment:"isolated"|"live"};
