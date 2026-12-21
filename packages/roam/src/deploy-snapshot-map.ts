import type { MachineId } from "@spider/db-core/roam/types";
import { isArtifact, type Artifact } from "./deploy-wire";
import { isMachineId } from "./machine-id";

export const snapshotLimit:number = 1024*1024;
export type SnapshotRef = {artifact:Artifact;from:{run:string;action:"snapshot";slot:string}};
export type SnapshotMap = Record<MachineId,SnapshotRef>;
const keys=(v:unknown,names:string):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v) && Object.keys(v).sort().join()===names;
export function validSnapshots(value:unknown,run:string,machines:readonly MachineId[]):value is SnapshotMap {
  if (!isMachineId(run) || !Array.isArray(machines) || !machines.length || !machines.every(isMachineId) || new Set(machines).size!==machines.length ||
      !keys(value,[...machines].sort().join())) return false;
  const slots=new Set<string>();
  return machines.every(machine=>{
    const ref=value[machine];
    if (!keys(ref,"artifact,from") || !isArtifact(ref.artifact) || ref.artifact.name!=="snapshot.json" || ref.artifact.bytes<1 || ref.artifact.bytes>snapshotLimit ||
        !keys(ref.from,"action,run,slot") || ref.from.run!==run || ref.from.action!=="snapshot" || typeof ref.from.slot!=="string" ||
        !/^observe-[a-f0-9]{32}$/.test(ref.from.slot) || slots.has(ref.from.slot)) return false;
    slots.add(ref.from.slot);
    return true;
  });
}

export type StageRef = {artifact:Artifact;receipt:Artifact;from:{run:string;action:'stage';slot:string}};
export type StageMap = Record<MachineId,StageRef>;
export function validStages(value:unknown,run:string,machines:readonly MachineId[]):value is StageMap {
  if (!isMachineId(run) || !Array.isArray(machines) || !machines.length || !machines.every(isMachineId) ||
      new Set(machines).size!==machines.length || !keys(value,[...machines].sort().join())) return false;
  const slots=new Set<string>();
  return machines.every(machine=>{
    const ref=value[machine];
    if (!keys(ref,'artifact,from,receipt') || !isArtifact(ref.artifact) || ref.artifact.name!=='stage.json' ||
        !isArtifact(ref.receipt) || ref.receipt.name!=='receipt.json' || ref.receipt.bytes<1 || ref.receipt.bytes>65536 ||
        ref.artifact.bytes<1 || ref.artifact.bytes>snapshotLimit || !keys(ref.from,'action,run,slot') ||
        ref.from.run!==run || ref.from.action!=='stage' || typeof ref.from.slot!=='string' ||
        !/^observe-[a-f0-9]{32}$/.test(ref.from.slot) || slots.has(ref.from.slot)) return false;
    slots.add(ref.from.slot);
    return true;
  });
}
