import {journalDelivery} from './deploy-trial-authority';
import {recoveryBroker} from './deploy-recovery-grants';
import {verifySpentReceipt} from './deploy-terminal-record';
import {restorationPermit} from './deploy-ledger-pause';
import {managerTransition} from './deploy-manager-transition';
import {lstatSync} from 'node:fs';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {readAdmission,findBoundLaunch,readCompletedLaunch} from './deploy-admission';
import {parseLaunchEvidence} from './deploy-health';
import {verifyRestartPin} from './deploy-supervisor';
import {stoppedTranscript} from './deploy-roster';
import {captureLegacyShim,existingLegacyFence,verifyHeldLegacyRecovery,type ShimSnapshot} from './deploy-legacy-shim';
import {approvedWrapper} from './deploy-site-wrapper';
import {observeLedgerWriters,writerIO} from './deploy-ledger-writers';
import {checkCoreEpoch} from './deploy-inhibit';
import {observeRestarters,type LedgerSources} from './deploy-ledger-managers';
import {journalWriterEnrollment,readMigrationRoster} from './deploy-ledger-site-evidence';
import {recoveryRoster} from './deploy-recovery-roster';
import {stoppedCensus} from './deploy-recovery-census';
import {readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {requireSite,sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,encodeRequest,parseRequest,parseSession,strictFleetJson,type Request,type Session,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import type {RetainedSite} from './deploy-site-record';
import type {PreStopScope} from './deploy-stop-types';
import {applyRestoreSettled,changedTrialSites,trialSettled,type MigrationState,type Pin} from './fleet-migration';
import type {RestoreOperation} from './deploy-ledger-restore';
import type {RestarterInventory} from './deploy-inhibit';
import type {SiteBootstrap} from './deploy-bootstrap-types';
import {createManagerJobs} from './maintenance-jobs';
import {sameJobs} from './maintenance-resume';
import {observeProcesses} from './deploy-processes';
import {readSelection,recoveryCensus,type CensusResult} from './deploy-roster';

const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
type Root=MigrationState['roots'][number];
// A18's live lookup intentionally stops at normal admission. Only return the
// identity needed for final readback, never a permit or a launch credential.
export async function completedBinding(root:string,run:string,generation:number,session:string,action:string):Promise<{pid:number;birth:string;permit:{action:string}}>{
  const admission=await readAdmission(root);
  requireSite(admission.state==='valid' && admission.mode==='normal' && admission.run===run && admission.generation===generation &&
    /^[a-f0-9]{64}$/.test(action),'binding-admission');
  const value=readCompletedLaunch(root,run,generation,session,action);
  requireSite(value,'binding-mismatch');
  return {pid:value.pid,birth:value.birth,permit:{action}};
}
export function publishSitePin(site:Site,from:Pin['ref']['from'],name:string,data:Buffer):Pin {
  requireSite(data.length>0 && data.length<=1048576,'observation-size');
  publishEvidence(artifactPath(site,from.run,from.action,from.slot,name),data);
  return {machine:site.machine,ref:{from,artifact:{name,bytes:data.length,sha256:sha(data)}}};
}
export function restoreParent(state:MigrationState):string {
  const targets=changedTrialSites(state);
  const machine=targets.includes(state.spec.hub)?state.spec.hub:targets[0];
  const parent=state.roots.find(r=>r.intent.step==='restore' && r.intent.target===machine);
  requireSite(parent,'arm-root');
  return parent.intent.action;
}
export function siteObservations(record:RetainedSite,site:Site,basis:PreStopScope,sources:LedgerSources,legacy:SiteBootstrap):{
  sample(root:Root,op:RestoreOperation,q:Request,replay?:{recovered:ReadonlyMap<string,Pin>;completed:Pin|null}):Promise<Pin>;
  migration(root:Root,q:Request,preparing?:boolean):Promise<{census:CensusResult;restarters:{ok:true;strictness:'migration'}}>;
  observe(root:Root,launches:readonly Pin[]):Promise<Pin>;
  readFresh(pin:Pin):Promise<Buffer|null>;
}{
  const {run,state,approved,snapshot,approval}=record,machine=site.machine,generation=approved.generations[machine];
  const read=(pin:Pin)=>{
    requireSite(pin.machine===machine && pin.ref.from.run===run && /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot),'observation-origin');
    return readSiteArtifact(site,pin.ref);
  };
  function transcript(row:Session,stopped=true,resumed=false){
    const session=row.home.sessionId,pin=stopped?stoppedCensus(state,site,row).pin:readMigrationRoster(state,site).owners.get(session);
    requireSite(pin,'transcript-missing');
    const {leaf,bytes,sha256}=pin;
    if(stopped){
      if(resumed)stoppedTranscript(row,{leaf,bytes,sha256});
      else verifyRestartPin(row,{session,leaf,bytes,sha256},{provider:row.provider,model:row.model,thinking:row.thinking});
    }
    return {leaf,bytes,sha256};
  }
  async function baseline(root:Root){
    await record.current();
    const {observed,boot}=await legacy.installed();
    const a=await readAdmission(site.root);
    requireSite(root.intent.target===machine && root.intent.step==='restore' && root.generation===generation &&
      a.state==='valid' && a.run===run && (a.mode==='roster'||a.mode==='normal') && a.generation===generation,'observation-admission');
    const prior=readMigrationRoster(state,site),scope=await recoveryRoster(state,site,prior.roster.sessions,observeProcesses);
    const settled=approved.cut.mode==='trial' ? trialSettled(state) && state.children.every(c=>c.result?.outcome==='success' ||
      !state.progress.plan && c.result?.outcome==='failed') : applyRestoreSettled(state);
    requireSite(settled && changedTrialSites(state).includes(machine) && !state.pendingInputs.length &&
      !state.progress.converted && state.events.some(e=>e.kind==='revoke-permits'),'restoration-unsettled');
    const pause=prior.recovery?{pauseHold:prior.recovery.ref}:{permit:restorationPermit(state,site,prior.pause)};
    const capability=prior.inputs.proof;
    const {journal}=strictFleetJson(readSiteArtifact(site,pause.permit??pause.pauseHold)) as {journal:Pin['ref']};
    const {shim,wrapper}=strictFleetJson(readSiteArtifact(site,capability)) as {shim:Omit<ShimSnapshot,'bytes'>;wrapper:string};
    const actual=captureLegacyShim(snapshot.loader);
    requireSite(shim.path===actual.path && shim.sha256===snapshot.loaderSha256,'shim-readback');
    let shimRecovery:Pin['ref']|null=null;
    if(prior.recovery){
      const from={run,action:prior.recovery.shimAction,slot:'act'},journal=existingLegacyFence(site,from,shim);
      requireSite(journal && actual.sha256===shim.sha256 && actual.mode===shim.mode,'shim-recovery-unproven');
      shimRecovery={from,artifact:verifyHeldLegacyRecovery(site,from,journal,shim,prior.recovery.ref)};
    } else requireSite(actual.sha256===wrapper && wrapper===approvedWrapper(record.stage,record.manifest,approval.manifestSha256).sha256,'wrapper-readback');
    const jobs=await createManagerJobs(sources.manager).observeJobs(site.root),view=sameJobs(prior.roster.jobs,jobs);
    requireSite(!view.drift && !view.pending.length && boot===await localBootId(),'service-drift');
    const services=prior.roster.jobs.map(({label,active,definitionSha256})=>({label,active,definitionSha256}));
    let delivery:string|null=null;
    const sync=state.children.find(c=>c.verb==='db:sync' && c.result?.outcome==='success');
    if(state.progress.plan || sync){
      requireSite(sync,'delivery-missing');
      const pin=journalDelivery(state,site,sync.parent);
      readSiteArtifact(site,pin.ref);
      delivery=pin.ref.artifact.sha256;
    }
    const base={run,machine,generation,cut:sha(encode(approved.cut)),build:observed.treeSha256,install:false,firstApply:null,
      syncRevoked:true,launchesRevoked:true,delivery,unknown:0};
    return {base,boot,prior,scope,capability,journal,pause,shimRecovery,shim:{mode:shim.mode,sha256:shim.sha256},services,jobs,actual,mode:a.mode};
  }
  async function observedOwner(row:Session,bound:Session["home"]["owner"]){
    const sample=await observeProcesses(site,[row]);
    const id=row.home.sessionId,matched=sample.rows.filter(r=>r.presence.sessionId===id),owner=matched[0];
    requireSite(matched.length===1 && bound && owner.process.kind==='live' && owner.process.pi && owner.process.pid===bound.pid && owner.process.birth===bound.birth &&
      owner.home && same({...owner.home,role:row.home.role},{...row.home,owner:{pid:bound.pid,birth:bound.birth}}) && sample.boot===row.boot &&
      owner.terminal && owner.terminal.core===row.core && owner.terminal.cwd===row.cwd && owner.presence.sessionFile===row.file && owner.presence.selection,'successor-drift');
    if(row.placement)requireSite(owner.terminal.placement && same(row.placement,owner.terminal.placement),'placement-drift');
    const selected=readSelection(row.file,owner.presence.selection as Parameters<typeof readSelection>[1]);
    requireSite(selected.model===row.model && selected.provider===row.provider && selected.thinking===row.thinking,'selection-drift');
    const observed=parseSession({...row,home:{...owner.home,role:row.home.role},terminal:owner.terminal.id,createdAt:owner.terminal.createdAt});
    return observed;
  }
  async function original(row:Session){
    const owner=await observedOwner(row,row.home.owner);
    requireSite(same(row,owner),'original-owner-drift');
    return owner;
  }
  async function live(row:Session,completedAction?:string){
    const id=row.home.sessionId;
    const bound=completedAction===undefined?findBoundLaunch(site.root,run,generation,id):await completedBinding(site.root,run,generation,id,completedAction);
    requireSite(bound,'successor-binding');
    return {bound,owner:await observedOwner(row,{pid:bound.pid,birth:bound.birth})};
  }
  async function sample(root:Root,op:RestoreOperation,q:Request,replay?:{recovered:ReadonlyMap<string,Pin>;completed:Pin|null}){
    const {base,boot,prior,scope,capability,journal,pause,shimRecovery,shim,services,actual,mode}=await baseline(root);
    const at=reserveObservation(site,{run,action:root.intent.action,slot:'act'});
    if(op.step==='resume'){
      requireSite(mode==='roster' || mode==='normal' && replay?.completed,'arm-mode');
      const parent=restoreParent(state);
      for(const row of scope.unchanged)await original(row);
      const loader=shimRecovery ? {shimRecovery} : {wrapper:{wrapper:publishSitePin(site,at,'wrapper.mjs',actual.bytes).ref,
        wrapperSha256:actual.sha256,originalShimSha256:shim.sha256}};
      const owners=prior.roster.sessions.map(saved=>{
        const stopped=scope.stopped.some(s=>s.home.sessionId===saved.home.sessionId);
        const recovered=replay?.recovered.get(saved.home.sessionId)??null;
        return {saved,transcript:transcript(saved,stopped,!!recovered),stopped,recovered};
      });
      return publishSitePin(site,at,'arm.json',encode({...base,approval,core:sources.route.coreId,at:{run,action:parent,slot:'act'},plan:state.progress.plan,
        shim,...loader,capability,journal,...pause,completed:replay?.completed??null,clean:!!state.progress.plan,armed:actual.sha256,
        services,admission:'roster',owners}));
    }
    if(op.step==='restart'){
      const row=op.row,index=scope.stopped.findIndex(s=>same(s,row)),id=row.home.sessionId;
      const {bound,owner}=await live(row,mode==='normal'?q.action:undefined),pin=transcript(row,true,true);
      requireSite((mode==='roster' || mode==='normal') && index>=0 && q.session===id && bound.permit.action===q.action,'restart-origin');
      const name=`launch-${index}.json`,from={run,action:q.action,slot:'act'};
      const bytes=privateBytes(artifactPath(site,run,q.action,'act',name),1048576),launch=parseLaunchEvidence(strictFleetJson(bytes));
      const {file,provider,model,thinking}=row;
      requireSite(launch.action===q.action && launch.session===id && launch.run===run && launch.bound.pid===bound.pid && launch.bound.birth===bound.birth &&
        launch.bound.boot===boot && launch.terminal.new===owner.terminal && launch.terminal.prior===row.terminal && launch.replay && launch.replay.created_ms===owner.createdAt &&
        launch.replay.launchSha256===stoppedCensus(state,site,row).pin.launchSha256,'launch-readback');
      verifySpentReceipt(site,run,q.action,id,row.terminal,owner.terminal,launch.replay);
      const common={run,session:id,pid:bound.pid,birth:bound.birth,boot,wrapperSha256:actual.sha256};
      const bindingBytes=encode({...common,generation,action:q.action}),bindingFile=artifactPath(site,run,q.action,'act','binding.json');
      if(!lstatSync(bindingFile,{throwIfNoEntry:false}))publishSitePin(site,from,'binding.json',bindingBytes);
      requireSite(privateBytes(bindingFile,1048576).equals(bindingBytes),'binding-replay-drift');
      const binding={from,artifact:{name:'binding.json',bytes:bindingBytes.length,sha256:sha(bindingBytes)}};
      const evidence={...common,generation,replay:launch.replay,launch:{from,artifact:{name,bytes:bytes.length,sha256:sha(bytes)}},binding};
      const data=encode({...base,owner,transcript:pin,beforeLoad:true,summary:'read-only',originalSha256:launch.replay.originalSha256,bound:evidence,
        selection:{...common,file,leaf:pin.leaf,provider,model,thinking,loadedBuild:owner.home.build}});
      const indexFile=artifactPath(site,run,q.action,'act','recovery-pin.json');
      if(lstatSync(indexFile,{throwIfNoEntry:false})){
        const existing=strictFleetJson(privateBytes(indexFile,4096)) as Pin;
        requireSite(existing.machine===machine && existing.ref.from.run===run && existing.ref.from.action===root.intent.action &&
          existing.ref.artifact.name==='successor.json' && read(existing).equals(data),'successor-replay-drift');
        return existing;
      }
      const result=publishSitePin(site,at,'successor.json',data);
      publishEvidence(indexFile,encode(result));
      return result;
    }
    requireSite(op.step==='finish' && mode==='normal','finish-mode');
    return publishSitePin(site,at,'finish.json',encode({...base,proof:op.proof,admission:mode}));
  }
  async function inspect({prior,scope,boot,jobs,mode,journal}:Pick<Awaited<ReturnType<typeof baseline>>,'prior'|'scope'|'boot'|'jobs'|'mode'|'journal'>,
      rows:Session[],adopted:Session[],pending:number,preparing?:{session:string;action:string}){
    const recovery=adopted.map(owner=>{
      requireSite(owner.home.owner,'owner-missing');
      return {session:owner.home.sessionId,...owner.home.owner};
    });
    const viewExternal=prior.inputs.external;
    const restoredServices=prior.roster.jobs.filter(job=>job.active).map(prior=>{
      const current=jobs.find(job=>job.mode===prior.mode && job.label===prior.label);
      requireSite(prior.pid && prior.birth && current?.pid && current.birth,'service-identity');
      managerTransition(site,viewExternal,journal.from,generation).verifyRestored(current.pid,current.birth);
      return {prior:{pid:prior.pid,birth:prior.birth},current:{pid:current.pid,birth:current.birth}};
    });
    const enrollment=journalWriterEnrollment(record.discovery.roots,record.writers,approved.cut.mode,{owners:recovery,services:restoredServices,
      ...(recovery.length?recoveryBroker(record):{brokerSha256:''})});
    const io=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:rows.flatMap(s=>s.kind==='resident'?
      [{session:s.home.sessionId,machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots,basis);
    const census=await observeLedgerWriters(site,rows,basis,io,{busyOwners:new Set(scope.unchanged.map(row=>row.home.sessionId)),preparing});
    requireSite(census.unknown===0 && census.rows.length===rows.length-pending && census.boot===boot,'writer-unknown');
    const terminals=Object.fromEntries(rows.filter(row=>census.rows.some(r=>r.presence.sessionId===row.home.sessionId)).map(s=>[prior.roster.sessions.find(o=>o.home.sessionId===s.home.sessionId)!.terminal,s.terminal]));
    const current=await observeRestarters(site,run,sources.route,sources.manager,terminals);
    const old=strictFleetJson(readSiteArtifact(site,prior.inputs.external)) as {inventory:RestarterInventory};
    checkCoreEpoch(old.inventory.core,current.inventory.core);
    const replayed=new Set(adopted.map(s=>s.home.sessionId));
    requireSite(!current.inventory.unknown.length && current.inventory.boot===boot && same(current.inventory.core,old.inventory.core) &&
      current.inventory.entries.length===old.inventory.entries.length && old.inventory.entries.every(r=>current.inventory.entries.some(t=>
      t.id===r.id && t.identity===r.identity && !t.queued && (r.kind!=='timer'||t.active===(mode==='normal' && r.active)) &&
      t.enabled===(mode==='normal'||r.kind==='service'?r.enabled:false))),'trigger-drift');
    return census;
  }
  async function migration(root:Root,q:Request,preparing=false){
    const view=await baseline(root),pending=new Set<string>(),adopted:Session[]=[],rows=[...view.scope.unchanged];
    requireSite(view.mode==='roster' && view.scope.stopped.some(row=>row.home.sessionId===q.session),'restart-roster');
    for(const saved of view.scope.stopped){
      const id=saved.home.sessionId,bound=findBoundLaunch(site.root,run,generation,id);
      if(!bound){pending.add(id);rows.push(saved);continue;}
      const owner=await observedOwner(saved,{pid:bound.pid,birth:bound.birth});
      adopted.push(owner);rows.push(owner);
    }
    requireSite(q.session && (!preparing || pending.has(q.session)),'restart-handoff');
    const snapshot=await inspect(view,rows,adopted,pending.size,preparing?{session:q.session,action:q.action}:undefined);
    await record.current();
    const census=recoveryCensus(site,{run,action:q.action,slot:'act'},rows,pending,snapshot);
    return {census,restarters:{ok:true as const,strictness:'migration' as const}};
  }
  async function verify(root:Root,launches:readonly Pin[]){
    const {base,boot,prior,scope,shim,services,jobs,mode,journal}=await baseline(root);
    requireSite(launches.length===scope.stopped.length,'launch-count');
    const owners=await Promise.all(launches.map(async pin=>{
      const data=strictFleetJson(read(pin)) as {owner:Session;transcript:unknown;bound:{launch:Pin['ref'];binding:Pin['ref']}};
      const saved=prior.roster.sessions.find(s=>s.home.sessionId===data.owner.home.sessionId);
      requireSite(saved && scope.stopped.some(s=>same(s,saved)) && pin.ref.from.action===root.intent.action,'owner-missing');
      const {owner,bound}=await live(saved,mode==='normal'?data.bound.launch.from.action:undefined),original=transcript(saved,true,true);
      requireSite(same(data.owner,owner) && same(data.transcript,original) && data.bound.launch.from.action===bound.permit.action,'owner-drift');
      readSiteArtifact(site,data.bound.launch);readSiteArtifact(site,data.bound.binding);
      return {owner,transcript:original};
    }));
    const ordered=prior.roster.sessions.slice().sort((a,b)=>Number(a.home.role==='controller')-Number(b.home.role==='controller'));
    const allOwners=ordered.map(saved=>owners.find(r=>r.owner.home.sessionId===saved.home.sessionId) ??
      (scope.unchanged.some(row=>row.home.sessionId===saved.home.sessionId)?{owner:saved,transcript:transcript(saved,false)}:null));
    requireSite(allOwners.every(row=>row!==null),'owner-missing');
    const verifiedOwners=allOwners.filter(row=>row!==null),rows=verifiedOwners.map(r=>r.owner);
    requireSite(new Set(rows.map(s=>s.home.sessionId)).size===rows.length,'owner-duplicate');
    const census=await inspect({prior,scope,boot,jobs,mode,journal},rows,owners.map(r=>r.owner),0);
    const brokers=census.brokers.map(b=>({...b,boot,build:base.build}));
    let admissionRecovery:{closed:Pin['ref'];receipt:Pin['ref']}|undefined;
    if(prior.recovery && mode==='normal'){
      try {
        const grants=record.document<{root:string;request:Request}[]>('launches');
        const request=(step:'resume'|'finish')=>{
          const matches=grants.filter(g=>g.root===root.intent.action && g.request.step===step && !g.request.session);
          requireSite(matches.length===1,'admission-recovery-unproven');
          const q=parseRequest(encode(matches[0].request));
          requireSite(q.run===run && q.target===machine && q.parent===run && q.step===step && q.verb===step &&
            q.role==='act' && q.specSha256===state.specSha256 && q.workerSha256===approved.workers[machine] &&
            privateBytes(artifactPath(site,run,q.action,'act','request.json'),65536).equals(encodeRequest(q)),'admission-recovery-unproven');
          return q;
        };
        const resume=request('resume'),finish=request('finish');
        const ref=(q:Request,name:string)=>{
          const from={run,action:q.action,slot:'act'},data=privateBytes(artifactPath(site,run,q.action,'act',name),1048576);
          return {data,ref:{from,artifact:{name,bytes:data.length,sha256:sha(data)}}};
        };
        const closed=ref(resume,'closed-pause.json'),receipt=ref(finish,'admission-restored.json');
        const document=strictFleetJson(closed.data) as {version:number;request:Request;pause:Request;observation:{run:string;generation:number;journal:Pin['ref']}};
        requireSite(closed.data.equals(encode(document)) && document.version===1 && same(document.request,resume) && same(document.pause,prior.pause) &&
          document.observation.run===run && document.observation.generation===generation && same(document.observation.journal,journal) &&
          receipt.data.equals(encode({version:1,run,machine,generation,mode:'normal',previous:closed.ref.artifact.sha256,journal:journal.artifact.sha256})),
          'admission-recovery-unproven');
        admissionRecovery={closed:closed.ref,receipt:receipt.ref};
      } catch {throw Error('admission-recovery-unproven');}
    }
    await record.current();
    return encode({...base,services,shim,launches,owners:verifiedOwners,brokers,admission:mode,triggersRestored:mode==='normal',
      ...(admissionRecovery?{admissionRecovery}:{})});
  }
  return {sample,migration,async observe(root:Root,launches:readonly Pin[]){
    const data=await verify(root,launches);
    return publishSitePin(site,reserveObservation(site,{run,action:root.intent.action,slot:'act'}),'verified.json',data);
  },async readFresh(pin:Pin){
    const bytes=read(pin),body=strictFleetJson(bytes) as {launches:Pin[]};
    const root=state.roots.find(r=>r.intent.action===pin.ref.from.action && r.intent.step==='restore');
    requireSite(root && pin.ref.artifact.name==='verified.json','final-origin');
    const fresh=await verify(root,body.launches);
    return fresh.equals(bytes)?fresh:null;
  }};
}
