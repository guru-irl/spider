import type { TerminalAssociation } from "@spider/herdr/sessions/registry";
import type { SnapshotRef } from "./deploy-snapshot-map";
import type { FormerWriters } from "./deploy-writer-types";
import type { Session } from "./deploy-wire";

export type PreStopAuthority={rosterSha256:string;formerWritersSha256:string;snapshot:SnapshotRef};
export type PreStopScope={
  priorTerminals?:(former:FormerWriters,mappings:readonly TerminalAssociation[])=>Promise<Set<string>>;
  reobserve:()=>Promise<FormerWriters>;authority:PreStopAuthority;former:FormerWriters;roots:readonly string[];transcriptRoots:readonly string[];sessions:readonly Session[]};
