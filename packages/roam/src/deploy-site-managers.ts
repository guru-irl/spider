import {installedService} from './deploy-service-replacement';
import {managerTransition} from './deploy-manager-transition';
import {readMigrationRoster} from './deploy-ledger-site-evidence';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {createDeployManagerPorts,createManagerJobs,type ManagerCommandPorts} from './maintenance-jobs';
import {managers} from './deploy-inhibit-managers';
import {hasServicePermit,readAdmission} from './deploy-admission';
import {canonicalJson} from './deploy-wire';
import {ledgerSources,type LedgerObservation,type LedgerSources} from './deploy-ledger-managers';
import type {RetainedSite} from './deploy-site-record';
import {requireSite,serviceIO,verifyServiceProcess} from './deploy-site-physical';

/** The enrolled core owns its holder lock and the site-specific recovery switches. */
export type TriggerIO=Pick<LedgerSources,'setKeep'|'setTrigger'> & {
  sample(route:LedgerSources['route'],run:string):Promise<Pick<LedgerObservation,'core'|'epoch'|'triggers'|'coverage'|'owner'|'boot'|'expected'>>;
};
export function siteSources(record:RetainedSite,triggers:TriggerIO,manager:ManagerCommandPorts=createDeployManagerPorts(record.site)):LedgerSources {
  const {site,run,managers:enrolled,snapshot,approved}=record,route=enrolled.route;
  const platform=site.role==='box'?'linux':'darwin';
  requireSite(manager.platform===platform && enrolled.platform===platform && manager.uid===enrolled.uid && [triggers?.sample,triggers?.setKeep,triggers?.setTrigger].every(fn=>typeof fn==='function'),'managers-missing');
  const backend=managers(manager,null,site.root),jobs=createManagerJobs(manager);
  const unit=enrolled.units.find(row=>row.id===backend.targets[0].id);
  requireSite(unit && (unit.unitFileState==='disabled' || unit.unitFileState===(platform==='darwin'?'loaded':'enabled') && unit.active),'manager-baseline');
  const source:LedgerSources={manager,route,serviceBaseline:unit.unitFileState==='disabled'?'disabled':'enabled',
    async verifyStopped(){
      const changed=installedService(record);
      const expected=snapshot.jobs.map(job=>job.label===changed?.label?{...job,definitionSha256:changed.successor}:job);
      requireSite((await jobs.verifyDrained(site.root,expected)).ok,'manager-running');
    },async observe(target,id){
    requireSite(target.machine===site.machine && target.root===site.root && id===run,'manager-origin');
    await record.current();
    const frame=await triggers.sample(route,run),boot=await localBootId();
    requireSite(boot && frame.boot===boot && canonicalJson(frame.core)===canonicalJson(route) && (site.role==='hub'?frame.owner?.label===`com.spider.deploy.${run}`:frame.owner===null),'manager-route');
    const service=await backend.read(backend.targets[0]);
    const saved=snapshot.jobs.filter(j=>j.label===service.id);
    const changed=installedService(record);
    requireSite(saved.length===1 && (changed?changed.label===service.id && changed.successor===service.sha:
      saved[0].definitionSha256===service.sha),'manager-definition');
    const prior=saved[0],original=prior.active?{pid:prior.pid,birth:prior.birth}:null;
    const observed=(await jobs.observeJobs(site.root)).filter(j=>j.label===service.id);
    requireSite(observed.length===1 && observed[0].pid===service.pid && observed[0].definitionSha256===service.sha &&
      (observed[0].active?observed[0].path===prior.path:observed[0].path==='') && observed[0].node===prior.node,'manager-drift');
    const job=observed[0];
    if(job.active) await verifyServiceProcess(job,serviceIO(manager));
    const generation=approved.generations[site.machine];
    let authorized=job.active && await hasServicePermit(site.root,run,generation,job.label);
    if(job.active && original && !authorized && (job.pid!==original.pid || job.birth!==original.birth)){
      const a=await readAdmission(site.root);
      requireSite(a.state==='valid' && a.run===run && a.generation===generation && a.mode==='normal','manager-admission');
      const {pause,inputs}=readMigrationRoster(record.state,target);
      // Rechecks from setKeep/setTrigger receive the original, unbound site.
      const bound={...target,[ledgerSources]:source};
      managerTransition(bound,inputs.external,{run,action:pause.action,slot:'act'},generation).verifyRestored(job.pid,job.birth);
      authorized=true;
    }
    return {...frame,machine:site.machine,run,service:{definition:service.sha,...(changed?{priorDefinition:changed.prior}:{}),original,pid:job.pid,birth:job.birth,authorized}};
  },async setKeep(frame,pane,enabled){
    requireSite(canonicalJson(await source.observe(site,run))===canonicalJson(frame),'holder-drift');
    await triggers.setKeep(frame,pane,enabled);
  },async setTrigger(frame,trigger,enabled,active){
    requireSite(canonicalJson(await source.observe(site,run))===canonicalJson(frame),'trigger-drift');
    await triggers.setTrigger(frame,trigger,enabled,active);
  }};
  return source;
}
