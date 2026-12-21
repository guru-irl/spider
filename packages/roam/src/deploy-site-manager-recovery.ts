import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {processStartIdentity} from '@spider/herdr/jobs/handoff';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {grantService,readAdmission,readServicePermit,revokePermits,setAdmission} from './deploy-admission';
import {readInputs} from './deploy-action';
import {ledgerSources,type LedgerSources} from './deploy-ledger-managers';
import {readRestarterInventory} from './deploy-inhibit';
import {managers} from './deploy-inhibit-managers';
import {recoverJournaledManager,verifyCompletedManagerRecovery,type RecoveryAnchor} from './deploy-manager-recovery';
import {parsePauseInputs} from './deploy-pause';
import {sessionDigest} from './deploy-preflight';
import {requireApplyUnlatched,trialView,type MigrationLog} from './fleet-migration';
import {privateBytes,validJob} from './fleet-observe';
import {endPause,readPause,readPauseGeneration} from './maintenance';
import {readSavedPause,savePause} from './maintenance-cli';
import {createManagerJobs} from './maintenance-jobs';
import {artifactPath,canonicalJson,encodeRequest,strictFleetJson,type Request,type Site} from './deploy-wire';
import type {RetainedSite} from './deploy-site-record';

type Result={status:'none'|'pending'|'recovered'}|{status:'held';reason:'manager-recovery-after-latch'|'manager-recovery-unproven'|'keep-recovery-unavailable'};
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const hash=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(value:unknown):asserts value {if(!value)throw Error('manager-recovery-unproven');}
/** Only the closed-pause path may resume a terminal switch. The actor must
 * still reconcile the live core and each switch before restoring the shim. */
export function requireKeepRecoveryJoin(site:Site,prior:import('./deploy-inhibit').InhibitionJournal,at:import('./deploy-inhibit').InhibitionJournal['from']):void {
  const inventory=readRestarterInventory(site,prior.from,prior.artifact);
  const file=(name:string)=>artifactPath(site,at.run,at.action,at.slot,name);
  const exists=(name:string)=>!!lstatSync(file(name),{throwIfNoEntry:false});
  const intents=inventory.entries.flatMap((row,index)=>row.kind==='terminal' && exists(`inhibit-${index}.json`)?[{row,index}]:[]);
  if(!intents.length)return;
  try {
    check(at.slot==='act' && prior.from.run===at.run && inventory.core.epoch && !exists('ledger-permit.json') && !exists('claim.json'));
    const journal=privateBytes(file('journal.json'),1048576);
    const {generation}=strictFleetJson(journal) as {generation:number};
    check(Number.isSafeInteger(generation) && generation>=0 && journal.equals(encode({version:1,source:at,prior,generation})));
    const plan=privateBytes(file('pause-switches.json'),4096);
    const {version,request,binding,fence,shimAction}=strictFleetJson(plan) as {version:number;request:string;binding:string;fence:{generation:number;boot:string};shimAction:string};
    check(version===1 && fence.generation===generation && fence.boot===inventory.boot && [request,binding,shimAction].every(v=>/^[0-9a-f]{64}$/.test(v)) &&
      plan.equals(encode({version,request,binding,fence,shimAction})));
    const ref={from:at,artifact:{name:'journal.json',bytes:journal.length,sha256:hash(journal)}};
    check(privateBytes(file('pause-hold.json'),4096).equals(encode({version,request,binding,fence,shimAction,journal:ref})));
    for(const {row,index} of intents){
      check(row.enabled && row.owned && row.session && row.id.startsWith('keep:'));
      const intent={version,run:at.run,generation,id:row.id,definition:row.definition};
      check(privateBytes(file(`inhibit-${index}.json`),1048576).equals(encode(intent)));
      const name=`inhibited-${index}.json`;
      if(exists(name))check(privateBytes(file(name),4096).equals(encode({version,run:at.run,generation,id:row.id})));
      else check(index===intents.at(-1)?.index && !exists('inhibit.json') && !exists('manager-intent.json'));
    }
  } catch {throw Error('keep-recovery-unavailable');}
}

/** A failed pause is recovered separately; the normal restore prerequisites stay unchanged. */
export async function recoverFailedSiteManager(record:RetainedSite,site:Site & {[ledgerSources]?:LedgerSources}):Promise<Result> {
  const {state,run}=record,machine=site.machine;
  try {
    check(record.site.machine===machine && record.site.root===site.root && record.site.runDir===site.runDir && run===state.spec.run);
    const history=state.targets.find(target=>target.target===machine)?.history;
    const pause=history?.findLast(entry=>entry.intent.step==='pause');
    if(!pause || pause.result?.kind==='success')return {status:'none'};
    const at={run,action:pause.intent.action,slot:'act'},file=(name:string)=>artifactPath(site,run,at.action,at.slot,name);
    if(!lstatSync(file('manager-intent.json'),{throwIfNoEntry:false}))return {status:'none'};
    if(!lstatSync(file('manager-recovery.json'),{throwIfNoEntry:false})){
      if(state.spec.cut.mode==='apply'){
        try {requireApplyUnlatched(state);}catch{throw Error('manager-recovery-after-latch');}
      } else {trialView(state);if(state.firstApply)throw Error('manager-recovery-after-latch');}
    }
    const stage=history?.find(entry=>entry.intent.step==='stage' && entry.result?.kind==='success');
    check(stage && pause.inputsSha256 && !state.targets.some(target=>target.history.some(entry=>entry.intent.step==='stop')) &&
      (!state.events.some(event=>event.kind==='permit') || state.events.some(event=>event.kind==='revoke-permits')));
    const {spec}=state;
    const q:Request={version:1,role:'act',run,parent:run,target:machine,step:'pause',verb:'pause',action:at.action,
      specSha256:state.specSha256,workerSha256:spec.workers[machine],revision:pause.revision,ordinal:pause.ordinal,nonce:pause.nonce,
      intentAt:pause.intentAt,inputsSha256:pause.inputsSha256,input:{name:'spec.json',sha256:state.specSha256,bytes:encode(spec).length}};
    check(privateBytes(file('request.json'),65536).equals(encodeRequest(q)));
    const startedBytes=privateBytes(file('started.json'),4096),started=strictFleetJson(startedBytes) as {pid:number;birth:string};
    check(startedBytes.equals(encode(started)) && Object.keys(started).sort().join(',')==='birth,pid' && Number.isSafeInteger(started.pid) &&
      started.pid>0 && typeof started.birth==='string' && !!started.birth);
    if(processStartIdentity(started.pid)===started.birth)return {status:'pending'};
    const preparedBytes=privateBytes(file('prepared.json'),131072),prepared=strictFleetJson(preparedBytes) as
      {request:Request;owner:typeof started;boot:string;admission:{state:string;mode:string;generation:number}};
    check(preparedBytes.equals(encode(prepared)) && Object.keys(prepared).sort().join(',')==='admission,boot,owner,request' &&
      same(prepared.request,q) && same(prepared.owner,started) && prepared.boot===await localBootId() && prepared.admission?.state==='valid' &&
      prepared.admission.mode==='normal' && prepared.admission.generation+2===state.spec.generations[machine]);
    const inputs=readInputs(site,q,parsePauseInputs);
    requireKeepRecoveryJoin(site,inputs.external,at);
    check(inputs.pauseAction===q.action && inputs.roster.artifact.name==='roster.json' && inputs.external.artifact.name==='external.json' &&
      [inputs.roster,inputs.writers,inputs.external,inputs.stage].every(ref=>ref.from.action===stage.intent.action && ref.from.slot==='act'));
    const roster=strictFleetJson(privateBytes(artifactPath(site,run,inputs.roster.from.action,'act',inputs.roster.artifact.name),1048576)) as
      {strictness:string;jobs:import('./maintenance-jobs').Job[];sessions:typeof record.sessions;external:unknown};
    check(roster.strictness==='migration' && Array.isArray(roster.jobs) && roster.jobs.every(validJob) && Array.isArray(roster.sessions) &&
      same(roster.sessions,record.sessions) && sessionDigest(roster.sessions)===record.snapshot.rosterSha256 && same(roster.external,inputs.external.artifact));
    const manager=site[ledgerSources]?.manager;check(manager);
    const label=managers(manager,null,site.root).targets[0].id;
    const jobs=roster.jobs.filter(job=>job.label===label);
    check(jobs.length===1 && same(roster.jobs,record.snapshot.jobs));
    const job=jobs[0],generation=spec.generations[machine],inventory=readRestarterInventory(site,inputs.external.from,inputs.external.artifact);
    const entry=inventory.entries.at(-1),definition=entry && strictFleetJson(Buffer.from(entry.definition)) as {sha?:string;original?:{pid:number;birth:string}};
    check(job.active && job.pid && job.birth && generation>=0 && inventory.boot===prepared.boot && entry?.kind==='service' &&
      entry.label===job.label && definition?.sha===job.definitionSha256 && same(definition.original,{pid:job.pid,birth:job.birth}));
    const raw=record.raw as MigrationLog,anchor:RecoveryAnchor={head:record.head.digest,revision:state.revision,
      logSha256:hash(encode(raw)),preparedSha256:hash(preparedBytes)};
    const authorize=async()=>{
      const current=await record.current();
      if(current.spec.cut.mode==='apply') {
        try {requireApplyUnlatched(current);}catch{throw Error('manager-recovery-after-latch');}
      } else {trialView(current);if(current.firstApply)throw Error('manager-recovery-after-latch');}
      check((current.outcome==='active' || current.outcome==='blocked') && current.revision===state.revision && current.specSha256===state.specSha256 &&
        !current.targets.some(target=>target.history.some(entry=>entry.intent.step==='stop')) &&
        (!current.events.some(event=>event.kind==='permit') || current.events.some(event=>event.kind==='revoke-permits')));
    };
    const verifyAnchor=async(saved:RecoveryAnchor)=>{
      const current=await record.current(),log=record.raw as MigrationLog;
      check(saved.revision>=pause.revision && saved.revision<=current.revision && saved.preparedSha256===hash(preparedBytes) &&
        hash(encode({...log,revision:saved.revision,journal:log.journal.slice(0,saved.revision)}))===saved.logSha256 &&
        (saved.revision!==current.revision || saved.head===record.head.digest));
    };
    if(await verifyCompletedManagerRecovery(site,inputs.external,at,generation,verifyAnchor))return {status:'recovered'};
    const admissionFile=join(site.root,'roam','deploy-admission.json');
    const savedState=async()=>{
      const saved=await readSavedPause(site.root,run),rawAdmission=strictFleetJson(privateBytes(admissionFile,4096)),marker=readPause(site.root);
      const closed=same(rawAdmission,{version:1,run,generation,mode:'closed'}),services=same(rawAdmission,{version:1,run,generation,mode:'services'});
      check(saved.record.machine===machine && saved.record.run===run && saved.record.action===pause.nonce &&
        saved.record.inhibitionSha256===inputs.external.artifact.sha256 && same(saved.jobs,roster.jobs) && readPauseGeneration(site.root)===generation &&
        (saved.phase==='fenced' || saved.phase==='resuming') && (closed || services) &&
        (marker===null || 'run' in marker && marker.run===run) && (!closed || marker && 'run' in marker && marker.run===run) &&
        (saved.phase!=='fenced' || closed));
      return {saved,rawAdmission,marker};
    };
    await authorize();await savedState();
    const prepare=async()=>{
      await authorize();
      const {saved}=await savedState();
      if(saved.phase==='fenced'){
        await authorize();await revokePermits(site.root,run);await authorize();
        await savePause(site.root,{...saved,phase:'resuming'},'fenced');
      }
      await authorize();
      let {rawAdmission,marker}=await savedState();
      if(same(rawAdmission,{version:1,run,generation,mode:'closed'})){
        check(marker && 'run' in marker && marker.run===run);await authorize();await setAdmission(site.root,run,'services');
        rawAdmission=strictFleetJson(privateBytes(admissionFile,4096));
        check(same(rawAdmission,{version:1,run,generation,mode:'services'}));
      }
      const markerAfter=readPause(site.root);
      if(markerAfter){check('run' in markerAfter && markerAfter.run===run);await authorize();check(await endPause(site.root,run)==='released');}
      const current=await readAdmission(site.root);
      check(current.state==='valid' && current.run===run && current.generation===generation && current.mode==='services');
      await authorize();await grantService(site.root,{run,generation,label:job.label,mode:job.mode,definitionSha256:job.definitionSha256});
      const permit=readServicePermit(site.root,job.label);
      check(permit && same(permit,{run,generation,label:job.label,mode:job.mode,definitionSha256:job.definitionSha256}));
    };
    const guarded={...manager,async run(argv:readonly string[]){
      const start=manager.platform==='darwin'?argv[1]==='bootstrap':argv[1]==='--user' && argv[2]==='start';
      if(start){await authorize();check(manager.platform==='darwin'?argv[2]===`gui/${manager.uid}` && argv[3]===join(manager.directory,`${job.label}.plist`):argv[3]===job.label);}
      return manager.run(argv);
    }};
    const receipt=await recoverJournaledManager(site,inputs.external,at,generation,{anchor,verifyAnchor,authorize,prepare,
      birth:async pid=>processStartIdentity(pid),async verifyActive(pid,birth){
        const actual=(await createManagerJobs(manager).observeJobs(site.root)).filter(row=>row.label===job.label);
        check(actual.length===1 && actual[0].active && actual[0].pid===pid && actual[0].birth===birth &&
          actual[0].mode===job.mode && actual[0].definitionSha256===job.definitionSha256 && actual[0].node===job.node && actual[0].path===job.path);
      },async start(){
        await authorize();check((await createManagerJobs(guarded).restoreJobs(site.root,roster.jobs)).ok);
      }});
    check(receipt);await authorize();return {status:'recovered'};
  } catch(error) {
    return {status:'held',reason:error instanceof Error && (error.message==='manager-recovery-after-latch' || error.message==='keep-recovery-unavailable') ? error.message : 'manager-recovery-unproven'};
  }
}
