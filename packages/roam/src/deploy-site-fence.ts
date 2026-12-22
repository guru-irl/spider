import {readRestarterInventory} from './deploy-inhibit';
import {terminalIdentity,terminalSource} from './deploy-terminal-source';
import {completedTrialLaunch,launchPin,readTerminalLaunch,saveTerminalLaunch} from './deploy-terminal-record';
import {lstatSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {readAdmission,setAdmission} from './deploy-admission';
import {beginPause,readPause} from './maintenance';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {artifactPath,canonicalJson,strictFleetJson,type Request,type Site,type Stage} from './deploy-wire';
import {allowApplyStop,replayMigration,trialView,type MigrationLog,type MigrationState,type Pin} from './fleet-migration';
import {replayTrial,trialBarrier} from './deploy-migration-record';
import {revokeSitePermits,type SiteFenceIO} from './deploy-ledger-site-evidence';
import type {RetainedSite} from './deploy-site-record';
import {readSavedPause,savePause} from './maintenance-cli';
import {readMigrationRoster,readApplyRoster,readTrialRoster} from './deploy-ledger-site-evidence';
import {requireSite,sha} from './deploy-site-physical';

type At=Stage['manifest']['from'];
export function reserveObservation(site:Site,origin:At):At {
  const at={...origin,slot:`observe-${randomUUID().replaceAll('-','')}`};
  const slot=dirname(artifactPath(site,at.run,at.action,at.slot,'read.json'));
  privateDirectory(dirname(slot));
  privateDirectory(slot,true);
  return at;
}
export function readSiteArtifact(site:Site,ref:Pin['ref'],limit=1048576):Buffer {
  const {from,artifact}=ref;
  const bytes=privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),limit);
  requireSite(bytes.length===artifact.bytes && sha(bytes)===artifact.sha256,'artifact-mismatch');
  return bytes;
}
type Checkpoint=()=>Promise<{startedAt:number;generation:number;boot:string}>;
export function localCheckpoint(site:Site,at:At,generation:number,boot:()=>Promise<string>=localBootId):{checkpoint:Checkpoint;close:Checkpoint}{
  const {run,action}=at;
  const file=artifactPath(site,run,action,'act','site-fence.json');
  const expected={run,action,machine:site.machine,generation};
  async function checkpoint(){
    let data:Buffer;
    try {data=privateBytes(file,4096);}catch{throw Error('trial-checkpoint-missing');}
    const {startedAt,boot:id}=strictFleetJson(data) as {startedAt:number;boot:string};
    const a=await readAdmission(site.root),marker=readPause(site.root);
    requireSite(Number.isSafeInteger(startedAt) && startedAt>0 && startedAt<=Date.now() && id && id===await boot() &&
      marker && 'run' in marker && marker.run===run && a.state==='valid' && a.mode==='closed' && a.run===run && a.generation===generation &&
      data.equals(Buffer.from(canonicalJson({...expected,startedAt,boot:id}))),'checkpoint-mismatch');
    return {startedAt,generation,boot:id};
  }
  return {checkpoint,async close(){
    const a=await readAdmission(site.root),id=await boot();
    requireSite(at.slot==='act' && id && a.state==='valid' && a.mode==='normal' && !readPause(site.root) && a.generation+2===generation,'fence-conflict');
    publishEvidence(file,Buffer.from(canonicalJson({...expected,startedAt:Date.now(),boot:id})));
    requireSite((await beginPause(site.root,run)).status==='paused','pause-unconfirmed');
    await setAdmission(site.root,run,'closed');
    return checkpoint();
  }};
}
export function siteFence(site:Site,record:RetainedSite,
  input:Pick<SiteFenceIO,'basis'|'legacy'|'readLegacyTree'>,legacy:()=>Request,barrier:(head:MigrationState)=>Promise<readonly Pin[]>,mode:'trial'|'apply'='trial'):Omit<SiteFenceIO,'enrollment'>{
  const {state,current}=record,{spec}=state,run=spec.run;
  function pause(){
    const row=state.targets.find(t=>t.target===site.machine)?.history.findLast(e=>e.intent.step==='pause');
    requireSite(row,'pause-missing');
    return {run,action:row.intent.action,slot:'act'};
  }
  function local(){return localCheckpoint(site,pause(),spec.generations[site.machine]);}
  return {...input,quiesce:record.snapshot.quiesce,get legacyRequest(){return legacy();},
    async captureLaunch(row){
      await current();
      const route=record.managers.route,identity=terminalIdentity(row);
      const prior=mode==='apply'?completedTrialLaunch(site,record.document<import('./deploy-compose').ApplyAuthority>('apply').trial,identity.session):undefined;
      const {inputs:{external}}=readMigrationRoster(state,site);
      const saved=readRestarterInventory(site,external.from,external.artifact);
      const panes=saved.entries.filter(t=>t.kind==='terminal' && t.session===identity.session);
      requireSite(saved.core.epoch && panes.length===1 && panes[0].label===identity.address && saved.core.id===route.coreId && saved.core.socket===route.socket,'terminal-drift');
      const {original}=strictFleetJson(Buffer.from(panes[0].definition)) as {original:{address:string;createdAt:number;pid:number;birth:string}};
      const launch=await readTerminalLaunch(site,route,identity,terminalSource(site,route),prior,{...original,epoch:saved.core.epoch,keep:panes[0].enabled});
      const approved=record.snapshot.launches?.filter(pin=>pin.session===identity.session);
      requireSite(approved?.length===1 && canonicalJson(approved[0])===canonicalJson(launchPin(launch)),'launch-stale');
      await current();
      return saveTerminalLaunch(site,run,launch,launch.sha256);
    },
    async close(){
      await current();
      const {roster,inputs,pause:q}=(mode==='trial'?readTrialRoster:readApplyRoster)(state,site);
      const interrupted=!!lstatSync(artifactPath(site,run,q.action,'act','manager-intent.json'),{throwIfNoEntry:false});
      const fence=interrupted?await local().checkpoint():await local().close();
      const proof=inputs.proof;
      const expected={jobs:roster.jobs,phase:'fenced',record:{version:1,run,machine:site.machine,action:q.nonce,
        releaseSha256:spec.releaseSha256,rosterSha256:spec.rosterSha256,authoritySha256:spec.authoritySha256,loadersSha256:record.snapshot.loaderSha256,
        inhibitionSha256:inputs.external.artifact.sha256,observedAt:fence.startedAt,expiresAt:fence.startedAt+spec.drainBudgetMs,
        preflight:artifactPath(site,run,proof.from.action,proof.from.slot,proof.artifact.name)}} as const;
      if(interrupted){
        const saved=await readSavedPause(site.root,run);
        requireSite(canonicalJson(saved)===canonicalJson(expected),'saved-fence-mismatch');
      }else await savePause(site.root,expected,null);
      return fence;
    },
    async checkpoint(){
      const head=await current(),permit=head.proofs.find(p=>p.kind==='permit' && p.pin.machine===site.machine);
      if(permit){
        const {journal}=strictFleetJson(readSiteArtifact(site,permit.pin.ref)) as {journal:Pin['ref']};
        let saved:Buffer;
        try {saved=privateBytes(artifactPath(site,run,pause().action,'act','site-inhibition.json'),4096);}
        catch {throw Error('trial-inhibition-missing');}
        requireSite(saved.equals(Buffer.from(canonicalJson(journal))) && canonicalJson(journal.from)===canonicalJson(pause()),'inhibition-mismatch');
        readSiteArtifact(site,journal);
      }
      return local().checkpoint();
    },
    async journal(ref){
      const at=pause();
      requireSite(canonicalJson(ref.from)===canonicalJson(at),'inhibition-origin');
      readSiteArtifact(site,ref);
      const path=artifactPath(site,run,at.action,'act','site-inhibition.json'),bytes=Buffer.from(canonicalJson(ref));
      if(!lstatSync(path,{throwIfNoEntry:false}))publishEvidence(path,bytes);
      requireSite(privateBytes(path,4096).equals(bytes),'inhibition-mismatch');
    },
    async readback(at){requireSite(at.run===run,'readback-run');return reserveObservation(site,at);},
    async cohort(){
      const head=await current(),pending=head.targets.find(t=>t.target===site.machine)?.history.at(-1);
      requireSite(pending?.intent.step==='stop' && !pending.result && pending.revision===head.revision,'stop-intent');
      const log=record.raw as MigrationLog;
      const prior=replayMigration({...log,journal:log.journal.slice(0,-1),revision:log.revision-1},spec,record.ports);
      const pins=await barrier(head),now=Date.now();
      if(mode==='trial') {
        const view=trialView(prior),trial=replayTrial(view.trial.cut,view.trial.events);
        requireSite(trialBarrier(trial,view,now)==='stop','barrier-mismatch');
      } else {
        requireSite(pending.intent.session,'stop-intent');
        allowApplyStop(prior,site.machine,pending.intent.session,now);
      }
      requireSite(pins.length===spec.machines.length && spec.machines.every(machine=>{
        const proof=head.proofs.find(p=>p.kind==='permit' && p.pin.machine===machine);
        return proof && proof.expiresAt>=now && pins.some(p=>canonicalJson(p)===canonicalJson(proof.pin));
      }),'barrier-mismatch');
      await current();
    },
    revoke:()=>revokeSitePermits(state,site,mode),
  };
}
