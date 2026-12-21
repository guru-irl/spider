import type { Stage } from "./deploy-wire";
import type { MachineId } from "@spider/db-core/roam/types";

export type Ref = Stage["manifest"];
export type Pin = {machine:MachineId;ref:Ref};
