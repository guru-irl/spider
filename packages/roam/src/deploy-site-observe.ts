import {join} from 'node:path';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {readAdmission,findBoundLaunch} from './deploy-admission';
import {parseLaunchEvidence} from './deploy-health';
import {verifyRestartPin} from './deploy-supervisor';
import {captureLegacyShim} from './deploy-legacy-shim';
import {approvedWrapper} from './deploy-site-wrapper';
import {observeLedgerWriters,writerIO} from './deploy-ledger-writers';
import {observeRestarters,type LedgerSources} from './deploy-ledger-managers';
import {journalWriterEnrollment,readTrialRoster} from './deploy-ledger-site-evidence';
import {readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {requireSite,sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,parseSession,strictFleetJson,type Request,type Session,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import type {RetainedSite} from './deploy-site-record';
import type {PreStopScope} from './deploy-trial-authority';
import {changedTrialSites,trialSettled,type MigrationState,type Pin} from './fleet-migration';
import type {RestoreOperation} from './deploy-ledger-restore';
import type {RestarterInventory} from './deploy-inhibit';
import type {SiteBootstrap} from './deploy-site-bootstrap';
import {createManagerJobs} from './maintenance-jobs';
import {sameJobs} from './maintenance-resume';
import {observeProcesses} from './deploy-processes';
import {readSelection} from './deploy-roster';

const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
type Root=MigrationState['roots'][number];
// A18's live lookup intentionally stops at normal admission. Only return the
// identity needed for final readback, never a permit or a launch credential.
export async function completedBinding(root:string,run:string,generation:number,session:string,action:string):Promise<{pid:number;birth:string;permit:{action:string}}>{
  const admission=await readAdmission(root);
  requireSite(admission.state==='valid' && admission.mode==='normal' && admission.run===run && admission.generation===generation &&
    /^[a-f0-9]{64}$/.test(action),'binding-admission');
  const value=strictFleetJson(privateBytes(join(root,'roam/deploy-admission/bound',`${action}.json`),4096)) as NonNullable<ReturnType<typeof findBoundLaunch>>;
  requireSite(value.session===session && same(value.permit,{run,generation,session,action}) && Number.isSafeInteger(value.pid) && value.pid>0 &&
    typeof value.birth==='string' && value.birth && /^[a-f0-9]{64}$/.test(value.tokenSha256) && !Object.hasOwn(value,'revoked'),'binding-mismatch');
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
  sample(root:Root,op:RestoreOperation,q:Request):Promise<Pin>;
  observe(root:Root,launches:readonly Pin[]):Promise<Pin>;
  readFresh(pin:Pin):Promise<Buffer|null>;
}{
  const {run,state,approved,snapshot,approval}=record,machine=site.machine,generation=approved.generations[machine];
  const enrollment=journalWriterEnrollment(record.discovery.roots,record.writers);
  const read=(pin:Pin)=>{
    requireSite(pin.machine===machine && pin.ref.from.run===run && /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot),'observation-origin');
    return readSiteArtifact(site,pin.ref);
  };
  function transcript(row:Session){
    const session=row.home.sessionId,pin=readTrialRoster(state,site).owners.get(session);
    requireSite(pin,'transcript-missing');
    const {leaf,bytes,sha256}=pin;
    verifyRestartPin(row,{session,leaf,bytes,sha256},{provider:row.provider,model:row.model,thinking:row.thinking});
    return {leaf,bytes,sha256};
  }
  async function baseline(root:Root){
    await record.current();
    const {observed,boot}=await legacy.installed();
    const a=await readAdmission(site.root);
    requireSite(root.intent.target===machine && root.intent.step==='restore' && root.generation===generation &&
      a.state==='valid' && a.run===run && (a.mode==='roster'||a.mode==='normal') && a.generation===generation,'observation-admission');
    const prior=readTrialRoster(state,site),proof=state.proofs.find(p=>p.pin.machine===machine && p.kind==='permit');
    requireSite(proof && trialSettled(state) && changedTrialSites(state).includes(machine) && !state.pendingInputs.length &&
      !state.progress.converted && state.events.some(e=>e.kind==='revoke-permits') &&
      state.children.every(c=>c.result?.outcome==='success' || !state.progress.plan && c.verb!=='db:sync' && c.result?.outcome==='failed'),'restoration-unsettled');
    const permit=proof.pin.ref,capability=prior.inputs.proof;
    const {journal}=strictFleetJson(readSiteArtifact(site,permit)) as {journal:Pin['ref']};
    const {shim,wrapper}=strictFleetJson(readSiteArtifact(site,capability)) as {shim:{mode:number;sha256:string;path:string};wrapper:string};
    const actual=captureLegacyShim(snapshot.loader);
    requireSite(shim.path===actual.path && shim.sha256===snapshot.loaderSha256 && actual.sha256===wrapper &&
      wrapper===approvedWrapper(record.stage,record.manifest,approval.manifestSha256).sha256,'wrapper-readback');
    const jobs=await createManagerJobs(sources.manager).observeJobs(site.root),view=sameJobs(prior.roster.jobs,jobs);
    requireSite(!view.drift && !view.pending.length && boot===await localBootId(),'service-drift');
    const services=prior.roster.jobs.map(({label,active,definitionSha256})=>({label,active,definitionSha256}));
    let delivery:string|null=null;
    if(state.progress.plan || state.planned.some(c=>c.verb==='db:sync')){
      const pin=record.document<Pin>('delivery');
      requireSite(pin.machine===machine && pin.ref.from.run===run && state.children.some(c=>c.verb==='db:sync' && c.result?.outcome==='success'),'delivery-missing');
      readSiteArtifact(site,pin.ref);
      delivery=pin.ref.artifact.sha256;
    }
    const base={run,machine,generation,cut:sha(encode(approved.cut)),build:observed.treeSha256,install:false,firstApply:null,
      syncRevoked:true,launchesRevoked:true,delivery,unknown:0};
    return {base,boot,prior,capability,journal,permit,shim:{mode:shim.mode,sha256:shim.sha256},services,actual,mode:a.mode};
  }
  async function observedOwner(row:Session,bound:Session["home"]["owner"]){
    const sample=await observeProcesses(site,[row]);
    const id=row.home.sessionId,matched=sample.rows.filter(r=>r.presence.sessionId===id),owner=matched[0];
    requireSite(matched.length===1 && bound && owner.process.kind==='live' && owner.process.pi && owner.process.pid===bound.pid && owner.process.birth===bound.birth &&
      owner.home && same({...owner.home,role:row.home.role},{...row.home,owner:{pid:bound.pid,birth:bound.birth}}) && sample.boot===row.boot &&
      owner.terminal && owner.terminal.core===row.core && owner.terminal.cwd===row.cwd && owner.presence.sessionFile===row.file && owner.presence.selection,'successor-drift');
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
  async function sample(root:Root,op:RestoreOperation,q:Request){
    const {base,boot,prior,capability,journal,permit,shim,services,actual,mode}=await baseline(root);
    const at=reserveObservation(site,{run,action:root.intent.action,slot:'act'});
    if(op.step==='resume'){
      requireSite(mode==='roster','arm-mode');
      const parent=restoreParent(state);
      const wrapper=publishSitePin(site,at,'wrapper.mjs',actual.bytes).ref;
      for(const row of prior.roster.sessions)if(!prior.stopped.includes(row.home.sessionId))await original(row);
      const owners=prior.roster.sessions.map(saved=>({saved,transcript:transcript(saved),stopped:prior.stopped.includes(saved.home.sessionId),recovered:null}));
      return publishSitePin(site,at,'arm.json',encode({...base,approval,core:sources.route.coreId,at:{run,action:parent,slot:'act'},plan:state.progress.plan,
        shim,wrapper:{wrapper,wrapperSha256:actual.sha256,originalShimSha256:shim.sha256},capability,journal,permit,completed:null,clean:state.progress.plan!==null,armed:actual.sha256,
        services,admission:mode,owners}));
    }
    if(op.step==='restart'){
      const row=op.row,index=prior.roster.sessions.filter(s=>prior.stopped.includes(s.home.sessionId)).findIndex(s=>same(s,row)),id=row.home.sessionId;
      const {bound,owner}=await live(row),pin=transcript(row);
      requireSite(mode==='roster' && index>=0 && q.session===id && bound.permit.action===q.action,'restart-origin');
      const name=`launch-${index}.json`,from={run,action:q.action,slot:'act'};
      const bytes=privateBytes(artifactPath(site,run,q.action,'act',name),1048576),launch=parseLaunchEvidence(strictFleetJson(bytes));
      const {file,provider,model,thinking}=row,argv=['--session',file,'--provider',provider,'--model',model,'--thinking',thinking];
      requireSite(launch.action===q.action && launch.session===id && launch.run===run && launch.bound.pid===bound.pid && launch.bound.birth===bound.birth &&
        launch.bound.boot===boot && launch.terminal.new===owner.terminal && launch.terminal.prior===row.terminal && same(launch.argv.slice(-argv.length),argv),'launch-readback');
      const common={run,session:id,pid:bound.pid,birth:bound.birth,boot,wrapperSha256:actual.sha256};
      const binding=publishSitePin(site,from,'binding.json',encode({...common,generation,action:q.action})).ref;
      const evidence={...common,generation,launch:{from,artifact:{name,bytes:bytes.length,sha256:sha(bytes)}},binding};
      return publishSitePin(site,at,'successor.json',encode({...base,owner,transcript:pin,beforeLoad:true,summary:'read-only',argv,bound:evidence,
        selection:{...common,file,leaf:pin.leaf,provider,model,thinking,loadedBuild:owner.home.build}}));
    }
    requireSite(op.step==='finish' && mode==='normal','finish-mode');
    return publishSitePin(site,at,'finish.json',encode({...base,proof:op.proof,admission:mode}));
  }
  async function verify(root:Root,launches:readonly Pin[]){
    const {base,boot,prior,shim,services,mode}=await baseline(root);
    requireSite(launches.length===prior.stopped.length,'launch-count');
    const replacements=await Promise.all(launches.map(async pin=>{
      const data=strictFleetJson(read(pin)) as {owner:Session;transcript:unknown;bound:{launch:Pin['ref'];binding:Pin['ref']}};
      const saved=prior.roster.sessions.find(s=>s.home.sessionId===data.owner.home.sessionId);
      requireSite(saved && prior.stopped.includes(saved.home.sessionId) && pin.ref.from.action===root.intent.action,'owner-missing');
      const {owner,bound}=await live(saved,mode==='normal'?data.bound.launch.from.action:undefined),original=transcript(saved);
      requireSite(same(data.owner,owner) && same(data.transcript,original) && data.bound.launch.from.action===bound.permit.action,'owner-drift');
      readSiteArtifact(site,data.bound.launch);readSiteArtifact(site,data.bound.binding);
      return {owner,transcript:original};
    }));
    const owners=await Promise.all(prior.roster.sessions.map(async saved=>{
      if(!prior.stopped.includes(saved.home.sessionId))return {owner:await original(saved),transcript:transcript(saved)};
      const replacement=replacements.find(r=>r.owner.home.sessionId===saved.home.sessionId);
      requireSite(replacement,'owner-missing');return replacement;
    }));
    const rows=owners.map(r=>r.owner);
    requireSite(new Set(rows.map(s=>s.home.sessionId)).size===rows.length,'owner-duplicate');
    const io=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:rows.flatMap(s=>s.kind==='resident'?
      [{session:s.home.sessionId,machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots,basis);
    const census=await observeLedgerWriters(site,rows,basis,io);
    requireSite(census.unknown===0 && census.rows.length===rows.length && census.boot===boot,'writer-unknown');
    const terminals=Object.fromEntries(rows.map(s=>[prior.roster.sessions.find(o=>o.home.sessionId===s.home.sessionId)!.terminal,s.terminal]));
    const current=await observeRestarters(site,run,sources.route,sources.manager,terminals);
    const old=strictFleetJson(readSiteArtifact(site,prior.inputs.external)) as {inventory:RestarterInventory};
    requireSite(current.inventory.entries.length===old.inventory.entries.length && old.inventory.entries.every(r=>current.inventory.entries.some(t=>
      t.id===r.id && t.identity===r.identity && !t.queued && t.enabled===(mode==='normal'||r.kind==='service'?r.enabled:false))),'trigger-drift');
    const brokers=census.brokers.map(b=>({...b,boot,build:base.build}));
    await record.current();
    return encode({...base,services,shim,launches,owners,brokers,admission:mode,triggersRestored:mode==='normal'});
  }
  return {sample,async observe(root:Root,launches:readonly Pin[]){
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
