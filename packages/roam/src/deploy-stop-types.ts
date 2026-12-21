import type { SnapshotRef } from "./deploy-snapshot-map";
import type { FormerWriters } from "./deploy-writer-types";
import type { Session } from "./deploy-wire";

export type PreStopAuthority={rosterSha256:string;formerWritersSha256:string;snapshot:SnapshotRef};
export type PreStopScope={reobserve:()=>Promise<FormerWriters>;authority:PreStopAuthority;former:FormerWriters;roots:readonly string[];transcriptRoots:readonly string[];sessions:readonly Session[]};
