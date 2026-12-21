import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {inspectIdLock,localBootId} from '@spider/herdr/sessions/id-lock';
import {join} from 'node:path';
import {readAdmission,withDeployAdmission,deployEnrolled} from './deploy-admission';
import {readPause} from './maintenance';
import {snapshotBirth} from './deploy-snapshot';
import {createDeployManagerPorts,createManagerJobs} from './maintenance-jobs';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {artifactPath,canonicalJson,type Site} from './deploy-wire';
import {captureLegacyShim} from './deploy-legacy-shim';
import {requireSite,sha} from './deploy-site-physical';
import {preStopScope} from './deploy-trial-authority';
import {retainedSite} from './deploy-site-record';
import type {MigrationPorts,Pin} from './fleet-migration';

export type PauseIntent={head:string;action:string};
export function noChangeHandler(ports:(site:Site,run:string,head:string)=>MigrationPorts,mode:'trial'|'apply'='trial'){
  return async function confirmNoChange(site:Site,run:string,pauseIntent:PauseIntent):Promise<Pin>{
    const {head,action}=pauseIntent;
    const record=await retainedSite(site,run,{expectedHead:head,ports:ports(site,run,head)},'no-change',mode);
    await preStopScope(record);
    const {snapshot,state,sessions}=record,machine=site.machine;
    const last=state.targets.find(t=>t.target===machine)?.history.at(-1),result=last?.result;
    requireSite(last?.intent.step==='pause' && last.intent.action===action && (result?.kind==='unpublished' ||
      (result?.kind==='failed' || result?.kind==='hold') && result.reason==='busy'),'no-change-intent');
    const generation=(snapshot as typeof snapshot & {priorGeneration?:number}).priorGeneration;
    requireSite(generation!==undefined && Number.isSafeInteger(generation) && generation>=0 && generation+2===state.spec.generations[machine],'no-change-generation');
    const name='no-change.json',file=artifactPath(site,run,action,'act',name);
    const marker=Buffer.from(canonicalJson({run,action,generation,machine,specSha256:state.specSha256}));
    async function admission(){
      const a=await readAdmission(site.root);
      requireSite(deployEnrolled(site.root) && a.state==='valid' && a.mode==='normal' && a.generation===generation,'no-change-admission');
      requireSite(readPause(site.root)===null,'no-change-maintenance');
      requireSite(!lstatSync(artifactPath(site,run,action,'act','stop-revoked.json'),{throwIfNoEntry:false}),'no-change-revoked');
    }
    async function owners(){
      const boot=await localBootId();
      requireSite(boot && sessions.length===snapshot.homes.length,'no-change-roster');
      for(const row of sessions){
        const {owner,sessionId}=row.home;
        const lock=await inspectIdLock(join(site.root,'herdr'),sessionId);
        requireSite(owner && row.boot===boot && lock && lock.identity.pid===owner.pid && lock.identity.startIdentity===owner.birth &&
          lock.bootId===boot && lock.pendingOperationId===null && lock.pendingFile===null && lock.pendingCoreId===null &&
          snapshot.homes.some(h=>canonicalJson(h)===canonicalJson(row.home)),'no-change-owner');
        try{requireSite(snapshotBirth(owner.pid)===owner.birth,'no-change-owner');}catch{throw Error('trial-no-change-owner');}
      }
    }
    return withDeployAdmission(site.root,async()=>{
      await admission();await owners();
      const jobs=await createManagerJobs(createDeployManagerPorts(site)).observeJobs(site.root);
      requireSite(jobs.length>0 && jobs.length===snapshot.jobs.length && snapshot.jobs.every(j=>
        jobs.filter(current=>(current.active || current.path==='') &&
          canonicalJson(current.active ? current : {...current,path:j.path})===canonicalJson(j)).length===1),'no-change-services');
      requireSite(captureLegacyShim(snapshot.loader).sha256===snapshot.loaderSha256,'no-change-loader');
      await record.current();await owners();await admission();
      privateDirectory(dirname(dirname(file)));privateDirectory(dirname(file));
      if(!lstatSync(file,{throwIfNoEntry:false}))publishEvidence(file,marker);
      requireSite(privateBytes(file,4096).equals(marker),'no-change-conflict');
      return {machine,ref:{from:{run,action,slot:'act'},artifact:{name,sha256:sha(marker),bytes:marker.length}}};
    });
  };
}
