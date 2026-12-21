import {join} from 'node:path';
import {readAdmission,readCompletedLaunch,findBoundLaunch,readServicePermit} from './deploy-admission';
import {presenceBuild} from './fleet-record';
import {privateBytes} from './fleet-observe';
import {canonicalJson,strictFleetJson,parseSession,type Site,type Request,type Session} from './deploy-wire';
import {managerTransition} from './deploy-manager-transition';
import {observeRestarters,sources} from './deploy-ledger-managers';
import {readApplyRoster} from './deploy-ledger-site-evidence';
import {readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {publishedLaunch,publishedAction,type ServiceReceipt} from './deploy-published-action';
import type {StrictSnapshot} from './deploy-ledger-writers';
import {publishedWriters} from './deploy-published-writers';
import {requireConverted} from './deploy-migration-install';
import {ledgerTimer,readRestarterInventory,checkCoreEpoch} from './deploy-inhibit';
import {observeProcesses} from './deploy-processes';
import {recoveryCensus,type CensusResult} from './deploy-roster';
import {sha,installedBytes} from './deploy-site-physical';
import {successorSource,publicationPins} from './deploy-publication-pins';
import type {RetainedSite} from './deploy-site-record';
import type {PreStopScope} from './deploy-trial-authority';
import type {Pin} from './fleet-migration';

function check(ok:unknown):asserts ok {if(!ok)throw Error('published-census-unverified');}
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
export type PublishedView={snapshot:StrictSnapshot;census:CensusResult;restarters:{ok:true;strictness:'migration'};terminals:Record<string,string>;
  journal:Pin['ref'];external:Pin['ref'];receipt:ServiceReceipt};
export async function publishedCensus(record:RetainedSite,site:Site,basis:PreStopScope,q:Request,preparing=false,normal=false):Promise<PublishedView>{
  return samplePublished(record,site,basis,{kind:'action',q,preparing,normal});
}

/** Scheduling does not issue an action or grant a launch. It must see the
 * same restricted manager, restarters, permits and writers as the actor. */
export function publishedRoster(record:RetainedSite,basis:PreStopScope):Promise<PublishedView>{
  return samplePublished(record,record.site,basis,{kind:'schedule'});
}

type Purpose={kind:'schedule'}|{kind:'action';q:Request;preparing:boolean;normal:boolean};
async function samplePublished(record:RetainedSite,site:Site,basis:PreStopScope,purpose:Purpose):Promise<PublishedView>{
  const {q,preparing,normal}=purpose.kind==='action'?purpose:{q:undefined,preparing:false,normal:false};
  const {state,run}=record,{spec}=state,{machine}=site,generation=spec.generations[machine],source=sources(site);
  async function current(){
    const head=await record.current();requireConverted(head,machine);
    if(purpose.kind==='action')publishedAction(head,machine,purpose.q,Date.now());
    else check(head.progress.ready && !head.events.some(e=>e.kind==='revoke-permits') && Date.now()>=spec.cut.window.start &&
      Date.now()<spec.cut.window.end && spec.machines.every(m=>head.targets.find(t=>t.target===m)?.history.some(e=>
        e.intent.step==='health' && e.result?.kind==='success')));
    const fence=await readAdmission(site.root);
    check(head.revision===state.revision && head.specSha256===state.specSha256 && fence.state==='valid' && fence.run===run &&
      fence.mode===(normal?'normal':'roster') && fence.generation===generation && (!normal || q?.step==='finish'));
  }
  await current();
  const {inputs,roster,writers,pause}=readApplyRoster(state,site);
  const {external}=inputs,prior=readRestarterInventory(site,external.from,external.artifact);
  const permit=state.events.find(e=>e.kind==='permit' && e.pin.machine===machine);
  check(permit?.kind==='permit');
  const {journal}=strictFleetJson(readSiteArtifact(site,permit.pin.ref)) as {journal:Pin['ref']};
  check(journal.from.run===run && journal.from.slot==='act' && journal.from.action===pause.action && journal.artifact.name==='journal.json');
  readSiteArtifact(site,journal);
  const resume=state.targets.find(t=>t.target===machine)?.history.find(e=>e.intent.step==='resume' && e.result?.kind==='success');
  check(resume);
  const bytes=privateBytes(join(site.runDir,run,resume.intent.action,'inputs','inputs.json'),1048576);
  const receipt=strictFleetJson(bytes) as ServiceReceipt;
  check(sha(bytes)===resume.inputsSha256 && receipt.version===1 && receipt.machine===machine && receipt.run===run &&
    receipt.generation===generation && state.roots.some(r=>r.intent.step==='ready' && r.intent.action===receipt.root && r.result?.kind==='success'));
  const material=successorSource(record);
  const pins=publicationPins(site,material.stage,record.approval,record.manifest,material.platforms,record.snapshot,record.snapshot.publication!.piVersion);
  const {installed}=pins;
  for(const pin of [installed.shim,installed.launcher,installed.service,material.stage.node])check(sha(installedBytes(pin.path))===pin.sha256);
  const sample=await observeProcesses(site,roster.sessions),rows:Session[]=[],adopted:Session[]=[],pending=new Set<string>();
  // The strict writer pass below uses the live successor identities. Keep
  // the independent same-boot absence proof for every original owner.
  check(sample.boot===writers.boot && roster.sessions.every(({home:{owner}})=>owner &&
    sample.absent.some(p=>p.pid===owner.pid && p.birth===owner.birth)));
  const terminals:Record<string,string>=Object.create(null);
  for(const saved of roster.sessions){
    const id=saved.home.sessionId,action=state.targets.find(t=>t.target===machine)?.history.find(e=>e.intent.step==='restart' && e.intent.session===id &&
      (!e.result || e.result.kind==='observe' || e.result.kind==='success'))?.intent.action;
    const bound=normal && action?readCompletedLaunch(site.root,run,generation,id,action):findBoundLaunch(site.root,run,generation,id);
    const live=sample.rows.filter(row=>row.presence.sessionId===id);
    if(!bound){
      check(!live.length && q?.step!=='finish' && (!action || q && q.step==='restart' && q.session===id && q.action===action ||
        purpose.kind==='schedule' && state.targets.find(t=>t.target===machine)?.history.some(e=>e.intent.action===action && !e.result)));
      pending.add(id);rows.push(saved);continue;
    }
    const current=live[0],owner={pid:bound.pid,birth:bound.birth};
    check(action===publishedLaunch(state,machine,id) && bound.permit.action===action && live.length===1 && current.process.kind==='live' &&
      current.process.pid===owner.pid && current.process.birth===owner.birth && current.home && current.terminal && current.terminal.core===saved.core &&
      current.terminal.cwd===saved.cwd && current.presence.sessionFile===saved.file &&
      same({...current.home,role:saved.home.role},{...saved.home,owner,build:presenceBuild(spec.build)}));
    const updated=parseSession({...saved,home:{...current.home,role:saved.home.role},terminal:current.terminal.id,createdAt:current.terminal.createdAt});
    rows.push(updated);adopted.push(updated);terminals[saved.terminal]=updated.terminal;
  }
  check(new Set(Object.values(terminals)).size===adopted.length && (!preparing || q?.session && pending.has(q.session)));
  async function observed(){
    const {inventory,frame,job}=await observeRestarters(site,run,source.route,source.manager,terminals);
    checkCoreEpoch(prior.core,inventory.core);
    const {pid,birth}=receipt.start;
    check(job.active && job.enabled===source.serviceBaseline && job.sha===installed.service.sha256 && frame.service.pid===pid && frame.service.birth===birth &&
      inventory.boot===writers.boot && !inventory.unknown.length && same(prior.core,inventory.core) && prior.entries.length===inventory.entries.length);
    managerTransition(site,external,journal.from,generation).verifyRestored(pid,birth);
    if(!normal){
      const permit=readServicePermit(site.root,job.id);
      check(permit?.run===run && permit.generation===generation && permit.definitionSha256===job.sha && permit.mode===roster.jobs[0].mode);
    }
    for(const row of prior.entries){
      const live=inventory.entries.find(t=>t.id===row.id);
      const restored=normal || row.kind==='service' || row.kind==='terminal' && adopted.some(s=>s.home.sessionId===row.session);
      if(ledgerTimer(row) && (!live || live.identity!==row.identity || live.queued || live.active!==(restored && row.active) ||
        live.enabled!==(restored && row.enabled)))throw Error(`timer-drift:${row.label}`);
      check(live && live.kind===row.kind && live.identity===row.identity && !live.queued && live.enabled===(restored && row.enabled));
    }
    return {...roster.jobs[0],active:true as const,pid,birth,definitionSha256:job.sha};
  }
  const job=await observed();
  const snapshot=await publishedWriters(record,site,basis,rows,adopted,job,installed.installedRoot,pins.brokerSha256,
    preparing && q?{session:q.session!,action:q.action}:undefined);
  check(same(job,await observed()));await current();
  const at=reserveObservation(site,{run,action:q?.action??resume.intent.action,slot:'act'});
  const census=recoveryCensus(site,at,rows,pending,snapshot);
  check(!census.busy.length && !census.turns.some(t=>t.state==='busy'));
  check(snapshot.boot===sample.boot && snapshot.uid===sample.uid);
  return {snapshot:{...snapshot,absent:sample.absent},census,restarters:{ok:true,strictness:'migration'},terminals,external,journal,receipt};
}
