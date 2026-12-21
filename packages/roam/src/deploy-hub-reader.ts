import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {readRetainedCut} from './deploy-cut-approval';
import {migrationJournal,validMigrationSpec,type MigrationSpec,type MigrationPorts} from './fleet-migration';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import {confirmedMarkers,retainedEvidence} from './deploy-hub-evidence';
import type {Approval} from './deploy-release';

export async function readMigrationRun(directory:string,spec:unknown):Promise<import('./fleet-migration').MigrationState> {
  if (!validMigrationSpec(spec)) throw Error('record-invalid');
  const runDir=dirname(directory),root=dirname(dirname(dirname(runDir)));
  if (directory!==join(root,'roam/deploy/runs',spec.run)) throw Error('record-invalid');
  const hub:Site={machine:spec.hub,role:'hub',root,runDir,agentDir:root};
  return migrationJournal(directory,spec,hubPorts(hub,spec)).read();
}
const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
const digest=(value:unknown)=>sha(canonicalJson(value));
const actionId:MigrationPorts['actionId']=(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal});
export function hubPorts(hub:Site,spec:MigrationSpec):MigrationPorts {
  const directory=join(hub.runDir,spec.run),root=hub.root,evidence=retainedEvidence(spec,hub);
  return {
    actionId,
    beforeIntent:async()=>false,verify:evidence.verify,
    confirmedRevocations:confirmedMarkers(spec,hub),
    retirement:{
      scope(){
        const {approval}=strictFleetJson(privateBytes(join(directory,'cut.json'),1048576)) as {approval:Approval};
        return readRetainedCut(root,approval,spec.cutPin,spec.run,spec.cut).scope;
      },
      read:(_,machine,ref)=>evidence.read({machine,ref}),
    },
  };
}
