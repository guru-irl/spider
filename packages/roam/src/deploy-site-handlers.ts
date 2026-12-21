import {publishedReadiness} from './deploy-published-readiness';
import {recoverFailedSiteManager,requireKeepRecoveryJoin} from './deploy-site-manager-recovery';
import {activateMigrationShim} from './deploy-migration-adoption';
import {loaderExclusion} from './deploy-loader-exclusion';
import {generatePinnedShim,readInstallStage} from './deploy-box';
import {readInputs} from './deploy-action';
import {parsePauseInputs} from './deploy-pause';
import {parseInstallActionInputs} from './deploy-install';
import {readPublishedRecord} from './deploy-publication-record';
import {join} from 'node:path';
import type {SiteReadiness} from './deploy-preflight';
import {observeConversion} from './deploy-ledger-observe';
import {sitePreparation} from './deploy-site-preparation';
import {noChangeHandler} from './deploy-site-no-change';
import {dirname} from 'node:path';
import {lstatSync} from 'node:fs';
import {ledgerSources} from './deploy-ledger-managers';
import {preStopScope} from './deploy-trial-authority';
import {journalWriterEnrollment,productionSiteFence,readApplyRoster,readTrialRoster,readMigrationRoster,revokeSitePermits} from './deploy-ledger-site-evidence';
import {verifyBackupSet} from './deploy-ledger-backup';
import {requireMigrationQuiet} from './deploy-roster';
import {requireMigrationRestarters} from './deploy-inhibit';
import {actionId,artifactPath,canonicalJson,parseRequest,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {withApplyRestoreWorker,withApplyStopWorker,withTrialWorker,type TrialGrant,type TrialWorkerIO,type WorkerTrial} from './deploy-trial-worker';
import type {MigrationPorts,MigrationState,Pin} from './fleet-migration';
import {retainedSite,type RetainedSite} from './deploy-site-record';
import {siteSources,type TriggerIO} from './deploy-site-managers';
import {siteBootstrap,type ProbeIO} from './deploy-site-bootstrap';
import {readSiteArtifact,reserveObservation,siteFence} from './deploy-site-fence';
import {publishSitePin,siteObservations} from './deploy-site-observe';
import {launchBindings,type LaunchIO} from './deploy-site-launch';
import {requireSite,sha} from './deploy-site-physical';
import type {SyncGrant} from './deploy-sync-provision';
import type {Artifact,TrialHandlers,TrialRequest,TrialInputs} from './deploy-wire';

type Preparation=Omit<TrialWorkerIO['preparation'],'approvedScope'|'cold'|'readInventory'|'settlement'|'retirementProof'|'syncAction'> & {
  syncAction(...args:[...Parameters<TrialWorkerIO['preparation']['syncAction']>,SyncGrant]):Promise<Artifact>;
};
export type SiteBindings={
  publishedReadiness?(record:RetainedSite,installAction:string):Promise<SiteReadiness>;
  apply?(record:RetainedSite):NonNullable<TrialWorkerIO['apply']>['phases'];
  ports(site:Site,run:string):MigrationPorts;
  triggers:TriggerIO;probe:ProbeIO;launch:LaunchIO;
  preparation(record:RetainedSite):{preparation:Preparation;pins:TrialWorkerIO['pins']};
  barrier(state:MigrationState):Promise<readonly Pin[]>;
};
const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
async function physicalGrant(local:Site,run:string,expectedHead:string,bindings:SiteBindings,mode:'trial'|'apply'):Promise<{grant:TrialGrant;record:RetainedSite;site:Site;legacy:ReturnType<typeof siteBootstrap>}>{
  const record=await retainedSite(local,run,{expectedHead,ports:bindings.ports(local,run)},'work',mode);
  const {state,current,discovery,approved,raw,ports,scope,sessions:enrolled,writers:authority}=record;
  const sources=siteSources(record,bindings.triggers),site={...local,[ledgerSources]:sources};
  const basis=await preStopScope(record);
  const legacy=siteBootstrap(record,site,sources,basis,bindings.probe);
  const fence=siteFence(site,record,{basis,legacy:legacy.hooks},()=>{
    const {pause,inputs}=(mode==='trial'?readTrialRoster:readApplyRoster)(state,site),parent=pause.action;
    requireSite(inputs.proof.from.action===inputs.stage.from.action && inputs.proof.from.slot==='act' &&
      inputs.proof.artifact.name==='legacy-capability.json','legacy-capability-origin');
    readSiteArtifact(site,inputs.proof);
    const action=actionId(parent,site.machine,'pause',state.specSha256,0),bytes=encode({capability:inputs.proof});
    const file=artifactPath(site,run,action,'inputs','inputs.json'),dir=dirname(dirname(file));
    if(!lstatSync(dir,{throwIfNoEntry:false})){
      const pending=state.targets.find(t=>t.target===site.machine)?.history.at(-1);
      requireSite(pending?.intent.action===parent && !pending.result,'legacy-input-missing');
      privateDirectory(dir,true);privateDirectory(dirname(file),true);
      privateDirectory(dirname(artifactPath(site,run,action,'act','legacy-shim.json')),true);
      publishEvidence(file,bytes);
    }
    requireSite(privateBytes(file,1048576).equals(bytes),'legacy-input-mismatch');
    return parseRequest(encode({...pause,action,parent,ordinal:0,inputsSha256:sha(bytes)}));
  },bindings.barrier,mode);
  const enrollment=journalWriterEnrollment(discovery.roots,authority,mode);
  const cold:TrialWorkerIO['preparation']['cold']=async (_,at)=>{
    await current();
    const proof=await productionSiteFence(state,site,sources.route,{...fence,enrollment},mode).cold(site,at);
    requireSite(proof?.census?.writers && proof.restarters,'cold-read-missing');
    requireMigrationQuiet(proof.census);requireMigrationRestarters(proof.restarters);
    await current();return proof;
  };
  const {preparation,pins}=bindings.preparation(record);
  const observations=siteObservations(record,site,basis,sources,legacy);
  const launch=launchBindings(record,site,sources,legacy,bindings.launch,observations);
  const apply=approved.cut.mode==='apply'?{phases:bindings.apply?.(record),document:record.document}:undefined;
  if (apply && !apply.phases) throw Error('apply-site-phases-missing');
  const grant:TrialGrant={approved,raw,ports,io:{apply:apply?.phases?{phases:apply.phases,document:record.document}:undefined,sources,scope,current,roots:discovery.roots,authority,fence,inspect:legacy.inspect,enrolled,
    completeStage:q=>legacy.hooks.preflight(site,legacy.release,{run,action:q.action,slot:'act'}),
    preparation:{...preparation,...sitePreparation(record,cold),cold,
      async syncAction(target,q,index){
        requireSite(q.verb==='db:sync' && q.run===run && q.target===site.machine && site.machine===approved.hub && target.machine===site.machine,'sync-target');
        return preparation.syncAction(target,q,index,await legacy.provision());
      },backupPorts:{...preparation.backupPorts,cold},approvedScope:async()=>{await current();return structuredClone({...discovery,disposablePrefixes:scope.retire?.[site.machine]?.disposablePrefixes ?? []});}},pins,
    ...launch,observe:observations.observe,readFresh:observations.readFresh}};
  return {grant,record,site,legacy};
}
export function physicalTrialGrant(local:Site,run:string,expectedHead:string,bindings:SiteBindings):ReturnType<typeof physicalGrant> {
  return physicalGrant(local,run,expectedHead,bindings,'trial');
}
export function physicalApplyGrant(local:Site,run:string,expectedHead:string,bindings:SiteBindings):ReturnType<typeof physicalGrant> {
  return physicalGrant(local,run,expectedHead,bindings,'apply');
}

function rootFor(state:MigrationState,site:Site,action:string){
  const root=state.roots.find(r=>r.intent.step==='restore' && r.intent.target===site.machine && r.intent.action===action);
  requireSite(root && !root.result,'root-missing');return root;
}
function ref(site:Site,from:Pin['ref']['from'],name:string):Pin {
  const bytes=privateBytes(artifactPath(site,from.run,from.action,from.slot,name),1048576);
  return {machine:site.machine,ref:{from,artifact:{name,bytes:bytes.length,sha256:sha(bytes)}}};
}
/** A successful publication replaces the v14 pointer the old probe authenticates. */
export async function readinessForHead(record:RetainedSite,legacy:()=>Promise<SiteReadiness>,
    published:SiteBindings['publishedReadiness']):Promise<SiteReadiness> {
  const {site:{machine},state}=record,{spec}=state;
  const install=state.targets.find(t=>t.target===machine)?.history.find(e=>e.intent.step==='install' && e.result?.kind==='success');
  if (!install) return legacy();
  requireSite(spec.cut.mode==='apply' && state.progress.converted && state.firstApply && state.applyIntent && published,'apply-readiness-missing');
  await record.current();
  const row=await published(record,install.intent.action);
  await record.current();
  requireSite(row.machine===machine && row.specSha256===state.specSha256 && row.revision===state.revision &&
    row.workerSha256===spec.workers[machine] && row.settingsSha256===spec.settings[machine] &&
    row.authoritySha256===spec.authoritySha256 && row.scopeSha256===spec.scopeSha256,'apply-readiness-mismatch');
  return row;
}
async function refresh(ctx:Awaited<ReturnType<typeof physicalTrialGrant>>,worker:Pick<WorkerTrial,'refresh'>|null,q:TrialRequest,input:TrialInputs['refresh'],bindings:SiteBindings):ReturnType<TrialHandlers['refresh']>{
  const {site,record,legacy,grant}=ctx,{state,approved,run}=record,machine=site.machine;
  if(input.kind==='permit'){requireSite(worker,'permit-missing');return {kind:'permit',pin:await worker.refresh(input.pin)};}
  const action=input.kind==='cold'?input.action:q.action;
  const at={run,action,slot:`observe-${input.nonce.replaceAll('-','')}`};
  const dir=dirname(artifactPath(site,run,action,at.slot,'read.json'));
  privateDirectory(dir,true);
  if(input.kind==='readiness')return {kind:'readiness',pin:publishSitePin(site,at,'readiness.json',encode(await readinessForHead({...record,site},legacy.readiness,bindings.publishedReadiness?.bind(bindings) ?? publishedReadiness)))};
  if(input.kind==='conversion') {
    const result=await observeConversion(record,grant.io.preparation,at,input.nonce);
    return {kind:'conversion',pin:publishSitePin(site,at,'conversion.json',encode(result))};
  }
  if(input.kind==='backup'){
    const pin=input.source;
    requireSite(pin.machine===machine && pin.ref.from.run===run && state.children.some(c=>c.target===machine && c.action===pin.ref.from.action &&
      (c.verb==='db:backup-a'||c.verb==='db:backup-b') && c.result?.outcome==='success'),'backup-origin');
    readSiteArtifact(site,pin.ref);
    const p=grant.io.preparation;
    await verifyBackupSet(site,pin.ref,record.document<string[]>('untouched'),p.backupPorts,at);
    return {kind:'backup',pin:publishSitePin(site,at,'backup-read.json',encode({run,machine,source:pin,nonce:input.nonce,at:Date.now()}))};
  }
  const target=state.targets.find(t=>t.target===machine),last=target?.history.at(-1);
  requireSite(last?.intent.action===action && last.result?.kind==='success' && (last.intent.step==='stop'||last.intent.step==='pause' && !record.sessions.length),'cold-origin');
  const first=await grant.io.preparation.cold(site,at),act={run,action,slot:'act'};
  const name='ledger-cold.json';
  if(!lstatSync(artifactPath(site,run,action,'act',name),{throwIfNoEntry:false})){
    requireSite(!record.sessions.length && last.intent.step==='pause','cold-pin-missing');
    const permit=state.proofs.find(p=>p.kind==='permit' && p.pin.machine===machine);
    requireSite(permit,'permit-missing');
    const {binding}=strictFleetJson(readSiteArtifact(site,permit.pin.ref)) as {binding:string};
    requireSite(/^[a-f0-9]{64}$/.test(binding),'permit-binding');
    publishSitePin(site,act,name,encode({kind:'cold',binding,...first}));
  }
  const pin=ref(site,act,name),saved=strictFleetJson(readSiteArtifact(site,pin.ref)) as typeof first & {kind:string};
  requireSite(saved.kind==='cold' && saved.census?.writers && saved.restarters,'cold-mismatch');
  requireMigrationQuiet(saved.census);requireMigrationRestarters(saved.restarters);
  await grant.io.preparation.cold(site,reserveObservation(site,act));
  const {census,restarters}=first;
  readSiteArtifact(site,{from:at,artifact:census.writers});
  const now=Date.now(),expiresAt=now+120000;
  const observation=publishSitePin(site,at,'cold-read.json',encode({pin,machine,census,restarters,
    specSha256:state.specSha256,generation:approved.generations[machine],role:'cold',at:now,expiresAt,slot:at.slot}));
  return {kind:'cold',pin,observation:observation.ref,expiresAt};
}
/** Delivery and the outer delivery lock belong to the pinned job entry. */
async function recoverManagerJob(bindings:SiteBindings,site:Site,q:TrialRequest,input:TrialInputs['recover-manager'],mode:'trial'|'apply'){
  const record=await retainedSite(site,q.run,{expectedHead:input.head,ports:bindings.ports(site,q.run)},'recovery',mode);
  const pause=record.state.targets.find(target=>target.target===site.machine)?.history.findLast(entry=>entry.intent.step==='pause');
  if(!pause || pause.result?.kind==='success')return {status:'none'} as const;
  const at={run:q.run,action:pause.intent.action,slot:'act'};
  if(lstatSync(artifactPath(site,q.run,at.action,'act','pause-hold.json'),{throwIfNoEntry:false})){
    try {
      const history=record.state.targets.find(target=>target.target===site.machine)!.history;
      const stage=history.find(entry=>entry.intent.step==='stage' && entry.result?.kind==='success');
      requireSite(stage && pause.inputsSha256,'manager-recovery-unproven');
      const request=parseRequest(privateBytes(artifactPath(site,q.run,at.action,'act','request.json'),65536));
      requireSite(request.run===q.run && request.action===at.action && request.target===site.machine && request.step==='pause' && request.verb==='pause' &&
        request.nonce===pause.nonce && request.revision===pause.revision && request.intentAt===pause.intentAt && request.ordinal===pause.ordinal &&
        request.specSha256===record.state.specSha256 && request.workerSha256===record.approved.workers[site.machine] && request.inputsSha256===pause.inputsSha256,
        'manager-recovery-unproven');
      const saved=readInputs(site,request,parsePauseInputs);
      requireSite(saved.pauseAction===at.action && [saved.roster,saved.writers,saved.external,saved.stage].every(ref=>
        ref.from.action===stage.intent.action && ref.from.slot==='act'),'manager-recovery-unproven');
      requireKeepRecoveryJoin(site,saved.external,at);
    } catch(error){return {status:'held',reason:error instanceof Error && error.message==='keep-recovery-unavailable' ? error.message : 'manager-recovery-unproven'} as const;}
    return {status:'none'} as const;
  }
  if(!lstatSync(artifactPath(site,q.run,at.action,'act','manager-intent.json'),{throwIfNoEntry:false}))return {status:'none'} as const;
  try {return await recoverFailedSiteManager(record,{...site,[ledgerSources]:siteSources(record,bindings.triggers)});}
  catch {return {status:'held',reason:'manager-recovery-unproven'} as const;}
}
export function siteHandlers(bindings:SiteBindings):Omit<TrialHandlers,'deliver'> & {confirmNoChange:ReturnType<typeof noChangeHandler>}{
  async function run<T>(site:Site,q:TrialRequest,head:string,work:(ctx:Awaited<ReturnType<typeof physicalTrialGrant>>,worker:WorkerTrial)=>Promise<T>){
    const ctx=await physicalTrialGrant(site,q.run,head,bindings);
    return withTrialWorker(site,ctx.grant,async worker=>{
      const output=await work(ctx,worker);await ctx.record.current();return output;
    });
  }
  const retained=(site:Site,q:TrialRequest,head:string)=>retainedSite(site,q.run,{expectedHead:head,ports:bindings.ports(site,q.run)});
  const confirmNoChange=noChangeHandler(bindings.ports);
  return {
    confirmNoChange,
    'recover-manager':(site,q,input)=>recoverManagerJob(bindings,site,q,input,'trial'),
    async activate(site,q,input){
      const record=await retainedSite(site,q.run,{expectedHead:input.head,ports:bindings.ports(site,q.run)},'work','apply');
      const target={...site,[ledgerSources]:siteSources(record,bindings.triggers)};
      const from={run:q.run,action:q.action,slot:q.slot};
      const artifact=await activateMigrationShim(record,q,input.root,async(publication,action)=>{
        const request=parseRequest(privateBytes(artifactPath(site,q.run,action,'act','request.json'),65536));
        const {verification}=readInputs(site,request,parseInstallActionInputs);
        requireSite(request.action===action && request.role==='act' && request.specSha256===record.state.specSha256 &&
          request.workerSha256===record.approved.workers[site.machine] && request.run===q.run,'activation-input');
        const stage=await readInstallStage(site,request,publication);
        return generatePinnedShim(site,stage,join(verification.installedRoot,'dist/extension.js'),publication.shimSha256);
      },publication=>loaderExclusion(record,target,from,publication));
      const current=await readPublishedRecord(site,{mode:'active'});
      requireSite(current.sha===record.approved.archiveSha256 && current.manifestSha256===record.approval.manifestSha256,'activation-publication');
      return {machine:site.machine,ref:{from,artifact}};
    },
    refresh:(site,q,input)=>run(site,q,input.head,(ctx,worker)=>refresh(ctx,worker,q,input,bindings)),
    async roster(site,q,input){const record=await retained(site,q,input.head);return {sessions:readTrialRoster(record.state,site).roster.sessions};},
    async revoke(site,q,input){
      if(input.unchanged)await confirmNoChange(site,q.run,{head:input.head,action:input.unchanged});
      else {
        const record=await retainedSite(site,q.run,{expectedHead:input.head,ports:bindings.ports(site,q.run)},'revoke');
        await preStopScope(record);
        await revokeSitePermits(record.state,site);await record.current();
      }
      return {revoked:true};
    },
    settle:(site,q,input)=>run(site,q,input.head,({record},worker)=>worker.settle(rootFor(record.state,site,input.root))),
    dispatch:(site,q,input)=>run(site,q,input.head,({record},worker)=>worker.dispatch(rootFor(record.state,site,input.root),input.operation)),
    attest:(site,q,input)=>run(site,q,input.head,async({record},worker)=>{
      requireSite(record.state.roots.some(r=>r.intent.step==='restore' && (!record.state.progress.plan || r.intent.target===record.approved.hub) &&
        r.intent.action===input.receipt.from.action),'attestation-origin');
      const proof=await worker.attest(rootFor(record.state,site,input.root),input.receipt,Buffer.from(input.data));
      requireSite(proof.role==='restored','attestation-role');
      return {...proof,role:proof.role};
    }),
  };
}
export function trialJobSource(bindings:SiteBindings,expectedHead:string):{handlers:ReturnType<typeof siteHandlers>;trial(site:Site,run:string):Promise<TrialGrant>}{
  return {handlers:siteHandlers(bindings),async trial(site:Site,run:string){return (await physicalTrialGrant(site,run,expectedHead,bindings)).grant;}};
}

/** Apply recovery requires an unlatched journal and a separate, revoked restore grant. */
export function applyJobSource(bindings:SiteBindings,expectedHead:string):ReturnType<typeof trialJobSource> {
  const confirmNoChange=noChangeHandler(bindings.ports,'apply');
  const handlers:ReturnType<typeof siteHandlers>={
    confirmNoChange,activate:siteHandlers(bindings).activate,
    'recover-manager':(site,q,input)=>recoverManagerJob(bindings,site,q,input,'apply'),
    async refresh(site,q,input){
      const ctx=await physicalApplyGrant(site,q.run,input.head,bindings);
      if(input.kind!=='permit') {
        const result=await refresh(ctx,null,q,input,bindings);
        await ctx.record.current();return result;
      }
      return withApplyStopWorker(site,ctx.grant,async worker=>{
        const result=await refresh(ctx,worker,q,input,bindings);await ctx.record.current();return result;
      });
    },
    async roster(site,q,input){
      const record=await retainedSite(site,q.run,{expectedHead:input.head,ports:bindings.ports(site,q.run)},'work','apply');
      return {sessions:readApplyRoster(record.state,site).roster.sessions};
    },
    async revoke(site,q,input){
      if(input.unchanged)await confirmNoChange(site,q.run,{head:input.head,action:input.unchanged});
      else {
        const record=await retainedSite(site,q.run,{expectedHead:input.head,ports:bindings.ports(site,q.run)},'revoke','apply');
        await preStopScope(record);await revokeSitePermits(record.state,site,'apply');await record.current();
      }
      return {revoked:true};
    },
    async settle(site,q,input){
      const ctx=await physicalApplyGrant(site,q.run,input.head,bindings);
      return withApplyRestoreWorker(site,ctx.grant,async worker=>{
        const result=await worker.settle(rootFor(ctx.record.state,site,input.root));await ctx.record.current();return result;
      });
    },
    async dispatch(site,q,input){
      const ctx=await physicalApplyGrant(site,q.run,input.head,bindings);
      return withApplyRestoreWorker(site,ctx.grant,async worker=>{
        const result=await worker.dispatch(rootFor(ctx.record.state,site,input.root),input.operation);await ctx.record.current();return result;
      });
    },
    async attest(site,q,input){
      const ctx=await physicalApplyGrant(site,q.run,input.head,bindings),{record}=ctx;
      requireSite(record.state.roots.some(r=>r.intent.step==='restore' && (!record.state.progress.plan || r.intent.target===record.approved.hub) &&
        r.intent.action===input.receipt.from.action),'attestation-origin');
      return withApplyRestoreWorker(site,ctx.grant,async worker=>{
        const proof=await worker.attest(rootFor(record.state,site,input.root),input.receipt,Buffer.from(input.data));
        requireSite(proof.role==='restored','attestation-role');await record.current();return {...proof,role:proof.role};
      });
    },
  };
  return {handlers,async trial(site,run){return (await physicalApplyGrant(site,run,expectedHead,bindings)).grant;}};
}
