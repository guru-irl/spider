import type { DeployRoute } from "./deploy-route-types";
import type { Site, Stage, VerifyStage } from "./deploy-wire";

export type LocalJobs = Pick<DeployRoute,"startJob"|"readReceipt">;
export type SettleContext = {site:Site; stage:Stage; verify:VerifyStage; local:LocalJobs|null};
