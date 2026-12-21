import {join} from 'node:path';
import {privateBytes,publishEvidence} from './fleet-observe';
import {canonicalJson,artifactPath,strictFleetJson,trialAction,type Job,type Provider,type Request,type Site} from './deploy-wire';
import {readInputs} from './deploy-action';
import {requireConverted} from './deploy-migration-install';
import {readApplyRoster} from './deploy-ledger-site-evidence';
import {sources} from './deploy-ledger-managers';
import {managerTransition,type ReadyGrant,type RestrictedStart} from './deploy-manager-transition';
import {installedService} from './deploy-service-replacement';
import {captureLegacyShim} from './deploy-legacy-shim';
import type {RetainedSite} from './deploy-site-record';
import {sha} from './deploy-site-physical';
import {readAdmission,readServicePermit,revokePermits,grantService,setAdmission} from './deploy-admission';
import {readPause,endPause} from './maintenance';
import {readSavedPause,savePause} from './maintenance-cli';
import {createManagerJobs} from './maintenance-jobs';

const check:(ok:unknown)=>asserts ok=ok=>{if(!ok)throw Error('restricted-service-conflict');};
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);

function installedJob(record:RetainedSite,before:readonly Job[]):Job {
  const {site,snapshot}=record,prior=before[0],changed=installedService(record);
  check(before.length===1 && prior.active && same(before,snapshot.jobs) && snapshot.publication &&
    (site.role==='hub'?prior.definitionSha256===snapshot.publication.serviceSha256:
      changed && changed.label===prior.label && changed.prior===prior.definitionSha256 && changed.successor===snapshot.publication.serviceSha256));
  return {...prior,definitionSha256:snapshot.publication.serviceSha256,node:snapshot.staticInspection.node};
}

/** Only the still-open ready root may release admission to services. Resume
 * and fresh probes have no path to grant a permit, enable a unit or start it. */
export async function restrictedService(record:RetainedSite,site:Site,root:string,operation:'start'|'verify'):
    Promise<{start:RestrictedStart;job:Job}>{
  const {state,run}=record,{spec}=state,{machine}=site,generation=spec.generations[machine];
  const roots=state.roots.filter(r=>r.intent.step==='ready'),ready=roots[0];
  const history=state.targets.find(t=>t.target===machine)?.history;
  const installs=history?.filter(e=>e.intent.step==='install' && e.result?.kind==='success');
  check(same(site,record.site) && roots.length===1 && ready.intent.action===root && ready.intent.target===spec.hub &&
    !!ready.result===!!state.progress.ready && installs?.length===1 &&
    state.targets.every(t=>t.history.some(e=>e.intent.step==='verify' && e.result?.kind==='success')));
  const install=installs[0].intent.action;
  async function current(){
    const head=await record.current();requireConverted(head,machine);
    check(head.revision===state.revision && head.specSha256===state.specSha256 && !head.events.some(e=>e.kind==='revoke-permits') &&
      Date.now()>=spec.cut.window.start && Date.now()<spec.cut.window.end);
  }
  await current();
  const {pause,inputs,roster}=readApplyRoster(state,site),job=installedJob(record,roster.jobs);
  const saved=await readSavedPause(site.root,run);
  check(saved.record.run===run && saved.record.machine===machine && saved.record.action===pause.nonce &&
    saved.record.inhibitionSha256===inputs.external.artifact.sha256 && same(saved.jobs,roster.jobs));
  const grant:ReadyGrant={specSha256:state.specSha256,root,revision:ready.revision,install,definitionSha256:job.definitionSha256};
  const service=managerTransition(site,inputs.external,{run,action:pause.action,slot:'act'},generation);
  const permit={run,generation,label:job.label,mode:job.mode,definitionSha256:job.definitionSha256};
  if(operation==='start'){
    check(!ready.result && state.revision===ready.revision && state.targets.every(t=>t.history.at(-1)?.intent.step==='verify'));
    const action=trialAction(run,machine,'activate',sha(canonicalJson({head:record.head.digest,root})));
    const bytes=privateBytes(artifactPath(site,run,action,'act','loader-exclusion.json'),65536);
    const proof=strictFleetJson(bytes) as ReadyGrant & {version:number;action:string;machine:string;run:string;
      successorSha256:string;loaderExclusion:{admissionGeneration:number}};
    check(proof.version===1 && proof.run===run && proof.action===action && proof.root===root && proof.install===install &&
      proof.machine===machine && proof.specSha256===state.specSha256 && proof.revision===state.revision &&
      proof.loaderExclusion.admissionGeneration===generation && captureLegacyShim(join(site.agentDir,'extensions/spider.ts')).sha256===proof.successorSha256);
    const admission=await readAdmission(site.root);
    check(admission.state==='valid' && admission.run===run && admission.generation===generation &&
      (admission.mode==='closed' || admission.mode==='services') && (saved.phase==='fenced' || saved.phase==='resuming'));
    if(admission.mode==='closed'){
      await service.checkCold();await current();
      const marker=readPause(site.root);
      check(marker && 'run' in marker && marker.run===run || !marker && saved.phase==='resuming');
      if(saved.phase==='fenced'){
        await revokePermits(site.root,run);
        await savePause(site.root,{...saved,phase:'resuming'},'fenced');
      }
      check(await endPause(site.root,run)==='released');
      await setAdmission(site.root,run,'services');
    }else check(saved.phase==='resuming');
    await current();
    const prior=readServicePermit(site.root,job.label);
    if(prior)check(same(prior,permit));else await grantService(site.root,permit);
    await service.startRestricted(grant,async()=>{
      await current();
      const jobs=createManagerJobs(sources(site).manager);
      if(!(await jobs.restoreJobs(site.root,[job])).ok)throw Error('restricted-service-start-failed');
    });
  }else check(saved.phase==='resuming');
  await current();
  const start=await service.verifyRestricted(grant);
  await current();
  return {start,job:{...job,active:true,pid:start.pid,birth:start.birth}};
}

const restricted=new WeakSet<Provider>();
export function isRestrictedResume(provider:Provider):boolean{return restricted.has(provider);}
export function restrictedResume(record:RetainedSite,site:Site):Provider {
  async function verify(target:Site,q:Request){
    const {state,run}=record,{machine}=site;
    const row=state.targets.find(t=>t.target===machine)?.history.at(-1),ready=state.roots.find(r=>r.intent.step==='ready');
    check(state.progress.ready && ready?.result && row && row.intent.action===q.action && row.intent.step==='resume' &&
      (!row.result || row.result.kind==='observe') && row.ordinal===q.ordinal && row.revision===q.revision && row.inputsSha256===q.inputsSha256 &&
      same(target,site) && q.run===run && q.parent===run && q.target===machine && q.step==='resume' && q.verb==='resume' && !q.session &&
      state.specSha256===q.specSha256 && q.workerSha256===state.spec.workers[machine]);
    const root=ready.intent.action,generation=state.spec.generations[machine];
    const {job,start}=await restrictedService(record,site,root,'verify');
    check(same(readInputs(site,q,v=>v),{version:1,run,machine,root,generation,start}));
    const settingsSha256=sha(privateBytes(join(site.agentDir,'settings.json'),1048576));
    check(settingsSha256===state.spec.settings[machine]);
    const facts={run,step:q.step,revision:q.revision,specSha256:q.specSha256,settingsSha256,generation,jobs:[job]};
    const bytes=Buffer.from(canonicalJson(facts)+'\n');return {facts,bytes,digest:sha(bytes)};
  }
  const provider:Provider={
    async act(target,q){
      check(q.role==='act');const {bytes,digest}=await verify(target,q);
      publishEvidence(artifactPath(site,q.run,q.action,'act','claim.json'),bytes);
      return {name:'claim.json',bytes:bytes.length,sha256:digest};
    },
    async observe(target,q,nonce){
      check(q.role==='observe' && q.nonce===nonce);const {facts,digest}=await verify(target,q);
      return {action:q.action,target:q.target,job:nonce,at:Date.now(),digest,facts};
    },
  };
  restricted.add(provider);return provider;
}
