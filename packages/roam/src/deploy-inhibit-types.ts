import type { Stage, Artifact } from "./deploy-wire";

export type PinnedCoreRoute = {socket:string;coreId:string};
export type Location = Stage["manifest"]["from"];
export type InhibitionJournal = {artifact:Artifact;from:Location};
