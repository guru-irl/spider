import {recoveryJournal} from './deploy-recovery-journal';
import {parseLaunchEvidence} from './deploy-health';
import {restoreSyncRevoked} from './deploy-worker-evidence';
import {restoreMacPointer} from './deploy-mac-pointer';
import type {LegacyMacTree} from './deploy-mac';
import {restorationPermit} from './deploy-ledger-pause';
import {managerTransition} from './deploy-manager-transition';
import {dirname,join} from 'node:path';
import {lstatSync} from 'node:fs';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {processStartIdentity} from '@spider/herdr/jobs/handoff';
import {artifactPath,canonicalJson,encodeReceipt,encodeRequest,parseReceipt,strictFleetJson,type Artifact,type Request,type Site} from './deploy-wire';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {readAdmission,revokePermits,setAdmission} from './deploy-admission';
import {holdReceipt,successReceipt} from './deploy-action';
import {readMigrationRoster} from './deploy-ledger-site-evidence';
import {recoveryBroker,recoveryGrant} from './deploy-recovery-grants';
import {recoveryRoster} from './deploy-recovery-roster';
import {stoppedCensus} from './deploy-recovery-census';
import type {TrialActorIO,RestoreOperation} from './deploy-ledger-restore';
import type {TrialWorkerIO} from './deploy-worker-types';
import {applyRestoreSettled,changedTrialSites,trialSettled,type MigrationState,type Pin} from './fleet-migration';
import type {ContinuationProof} from './deploy-continue';
import {parseRestartInputs} from './deploy-supervisor';
import {observeRestarters,type LedgerSources} from './deploy-ledger-managers';
import {createManagerJobs} from './maintenance-jobs';
import {sameJobs} from './maintenance-resume';
import {observeProcesses} from './deploy-processes';
import {requireMigrationRestarters,type RestarterInventory} from './deploy-inhibit';
import {checkLedgerInhibition,inhibitLedger} from './deploy-ledger-restarters';
import {localCheckpoint,readSiteArtifact,reserveObservation} from './deploy-site-fence';
import type {SiteBootstrap} from './deploy-bootstrap-types';
import type {RetainedSite} from './deploy-site-record';
import {installedBytes,requireSite,sha} from './deploy-site-physical';
import {captureLegacyShim,existingLegacyFence,saveLegacyFence,restoreHeldLegacy,inertTemplatePath,verifyInertTemplate,type ShimSnapshot} from './deploy-legacy-shim';
import {approvedWrapper} from './deploy-site-wrapper';
import {setTimeout as delay} from 'node:timers/promises';

const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
type Root=MigrationState['roots'][number];
export function reserveLaunch(site:Site,q:Request,spec:Buffer,inputs:Buffer):void{
  const bytes=encodeRequest(q),birth=processStartIdentity(process.pid);
  requireSite(birth && q.role==='act' && ['resume','restart','finish'].includes(q.step) && q.target===site.machine && q.parent===q.run &&
    sha(spec)===q.specSha256 && q.input.name==='spec.json' && q.input.sha256===q.specSha256 && q.input.bytes===spec.length && sha(inputs)===q.inputsSha256,'launch-mismatch');
  const act=dirname(artifactPath(site,q.run,q.action,'act','request.json')),dir=dirname(act);
  try {privateDirectory(dir,true);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw Error('trial-launch-replayed');throw error;}
  for(const [slot,name,data] of [['in','spec.json',spec],['inputs','inputs.json',inputs],['act','request.json',bytes]] as const){
    privateDirectory(join(dir,slot),true);
    publishEvidence(artifactPath(site,q.run,q.action,slot,name),data);
  }
  publishEvidence(join(act,'started.json'),encode({pid:process.pid,birth}));
}
type RecoveryRestart=NonNullable<TrialActorIO['restart']>;
type Exact=RecoveryRestart['exact'];
export type LaunchIO={
  restart:Omit<RecoveryRestart,'expectedWorker'|'snapshot'|'clock'|'terminalRun'|'migration'|'exact'> & {
    exact(...args:Parameters<Exact>):Promise<Omit<Awaited<ReturnType<Exact>>,'journal'>>;
  };
  exited(pid:number,birth:string):Promise<boolean>;
};
export function launchBindings(record:RetainedSite,site:Site,source:LedgerSources,legacy:SiteBootstrap,io:LaunchIO,
  observations:Pick<ReturnType<typeof import('./deploy-site-observe').siteObservations>,'sample'|'readFresh'|'migration'>):Pick<TrialWorkerIO,'launch'|'actor'|'settle'>{
  const {run,approved,state,snapshot}=record,generation=approved.generations[site.machine];
  const jobs=()=>createManagerJobs(source.manager).observeJobs(site.root);
  function settledChildren(head:MigrationState){
    return (head.spec.cut.mode==='trial' ? trialSettled(head) &&
      head.children.every(c=>c.result?.outcome==='success' || !head.progress.plan && c.result?.outcome==='failed') :
      applyRestoreSettled(head)) && !head.progress.converted && !head.pendingInputs.length;
  }
  async function settled(root:Root){
    const head=await record.current();
    requireSite(head.firstApply===null && !head.applyIntent && !head.progress.converted,'restore-after-apply');
    requireSite(root.intent.step==='restore' && !root.result && root.intent.target===site.machine && root.generation===generation &&
      head.roots.some(r=>same(r,root)) && changedTrialSites(head).includes(site.machine) && head.events.some(e=>e.kind==='revoke-permits'),'settlement-missing');
    const saved=readMigrationRoster(head,site),scope=await recoveryRoster(head,site,saved.roster.sessions,observeProcesses);
    requireSite(settledChildren(head),'settlement-missing');
    const marker=privateBytes(artifactPath(site,run,saved.pause.action,'act','stop-revoked.json'),4096);
    requireSite(marker.equals(encode({run,machine:site.machine,generation,specSha256:head.specSha256})) && restoreSyncRevoked(record),'revocation-missing');
    return {...saved,scope};
  }
  function grant(root:Root,step:Request['step'],session?:string){
    return recoveryGrant(record,root,step,session);
  }
  function checkReply(q:Request,inputs:unknown){
    if(q.step!=='restart')return;
    const parsed=parseRestartInputs(inputs),index=parsed.sessions.findIndex(s=>s.home.sessionId===q.session);
    const rows=recoveryJournal(site,q,parsed).read(q.action);
    const launch=parseLaunchEvidence(strictFleetJson(privateBytes(artifactPath(site,q.run,q.action,'act',`launch-${index}.json`),1048576)));
    requireSite(launch.session===q.session && launch.action===q.action && rows.length===3 && rows[2].result.terminalId===launch.terminal.new,'launch-journal');
  }
  async function existing(q:Request,inputs:unknown):Promise<boolean>{
    const dir=dirname(dirname(artifactPath(site,run,q.action,'act','request.json')));
    if(!lstatSync(dir,{throwIfNoEntry:false}))return false;
    try {
      requireSite(privateBytes(artifactPath(site,run,q.action,'act','request.json'),65536).equals(encodeRequest(q)) &&
        privateBytes(artifactPath(site,run,q.action,'in','spec.json'),1048576).equals(encode(approved)) &&
        privateBytes(artifactPath(site,run,q.action,'inputs','inputs.json'),1048576).equals(encode(inputs)),'launch-mismatch');
      const started=strictFleetJson(privateBytes(artifactPath(site,run,q.action,'act','started.json'),4096)) as {pid:number;birth:string};
      requireSite(Number.isSafeInteger(started.pid) && started.pid>0 && typeof started.birth==='string' && started.birth &&
        await io.exited(started.pid,started.birth),'launch-unsettled');
      const receipt=parseReceipt(privateBytes(artifactPath(site,run,q.action,'act','receipt.json'),65536));
      const result=strictFleetJson(privateBytes(artifactPath(site,run,q.action,'act','result.json'),1048576)) as
        {primary:Artifact;artifacts:Artifact[];owner:{pid:number;birth:string};boot:string};
      requireSite(receipt.outcome==='success' && result.boot===await localBootId() && same(result.owner,started) &&
        same(successReceipt(site,q,{...result.primary,artifacts:result.artifacts},result.boot),receipt),'launch-unsettled');
      checkReply(q,inputs);
      return true;
    } catch {throw Error(`launch-unsettled:${q.session??q.step}`);}
  }
  function actorRef(q:Request,name:string){
    const from={run,action:q.action,slot:'act'};
    requireSite(privateBytes(artifactPath(site,run,q.action,'act','request.json'),65536).equals(encodeRequest(q)),'actor-mismatch');
    const bytes=privateBytes(artifactPath(site,run,q.action,'act',name),1048576);
    return {from,artifact:{name,sha256:sha(bytes),bytes:bytes.length}};
  }
  function permit(pause:Request){
    const ref=restorationPermit(state,site,pause);
    const value=strictFleetJson(readSiteArtifact(site,ref)) as {journal:Pin['ref'];shim:Pin['ref']};
    const actual=privateBytes(artifactPath(site,run,ref.from.action,'act','site-inhibition.json'),4096);
    requireSite(actual.equals(encode(value.journal)),'inhibition-mismatch');
    return value;
  }
  async function health(){
    const boot=await localBootId(),status=await legacy.health(),view=sameJobs(snapshot.jobs,await jobs());
    const peers=site.role==='hub'?approved.machines.filter(machine=>machine!==site.machine):[];
    requireSite(boot && status.machine===site.machine && status.backlog===0 && same([...status.connected].sort(),peers.sort()) &&
      !view.drift && !view.pending.length && (await legacy.installed()).boot===boot,'health-mismatch');
    return {ok:true as const};
  }
  const actor:TrialActorIO={
    async grant(root,q){
      const g=grant(root,q.step,q.session),saved=await settled(root),{journal}=saved.recovery??permit(saved.pause);
      requireSite(same(g.request,q),'launch-mismatch');
      if(q.step==='restart'){
        const row=saved.scope.stopped.find(s=>s.home.sessionId===q.session),inputs=parseRestartInputs(g.inputs);
        requireSite(row && same(inputs.sessions,saved.scope.stopped) && same(inputs.census,stoppedCensus(state,site,row).ref),'restart-census-mismatch');
      }
      const build=snapshot.activeBuild.split('\n');
      requireSite(build.length===2,'build-mismatch');
      const closed=q.step==='resume'?undefined:actorRef(grant(root,'resume').request,'closed-pause.json');
      const successors=q.step==='finish'?saved.scope.stopped.map((s,index)=>{
        const restart=grant(root,'restart',s.home.sessionId),inputs=parseRestartInputs(restart.inputs);
        requireSite(same(inputs.sessions,saved.scope.stopped) && same(inputs.census,stoppedCensus(state,site,s).ref),'restart-census-mismatch');
        return {run,generation,pi:inputs.pi.path,launch:actorRef(restart.request,`launch-${index}.json`),
          previousBrokers:saved.writers.brokers.map(({pid,birth})=>({pid,birth})),...recoveryBroker(record)};
      }):[];
      return {request:g.request,pin:{build:[build[0],build[1]],treeSha256:approved.cut.old[site.machine]},plan:{generation,route:source.route,
        pause:saved.pause,external:saved.inputs.external,journal,sessions:saved.roster.sessions,successors,...(closed?{closed}:{})}};
    },installed:()=>legacy.installed(),health,
    async settle(){
      const head=await record.current();
      requireSite(settledChildren(head) && head.events.some(e=>e.kind==='revoke-permits') && restoreSyncRevoked(record),'settlement-missing');
      return {ok:true};
    },
    restart:{...io.restart,async exact(target,inputs,q){
      requireSite(same(target,site),'launch-mismatch');
      return {...await io.restart.exact(site,inputs,q),journal:recoveryJournal(site,q,inputs)};
    },async migration(target,q,preparing){
      const root=state.roots.find(row=>row.intent.step==='restore' && row.intent.target===site.machine && !row.result);
      requireSite(root && same(target,site) && same(grant(root,'restart',q.session).request,q),'restart-grant');
      await settled(root);
      return observations.migration(root,q,preparing);
    },expectedWorker:()=>approved.workers[site.machine],snapshot:observeProcesses,clock:{now:Date.now,wait:async ms=>{await delay(ms);}}},
    continuation:{async recoverOutcome(_,q,prior){
      const proof=record.document<ContinuationProof>('continuation');
      requireSite(same(proof.request,q) && same(proof.prior,prior) && proof.writer==='settled' && proof.outcome==='partial','continuation-mismatch');
      const owner=strictFleetJson(privateBytes(artifactPath(site,run,prior.journal.from.action,'act','started.json'),4096)) as {pid:number;birth:string};
      requireSite(Number.isSafeInteger(owner.pid) && owner.pid>0 && owner.birth && await io.exited(owner.pid,owner.birth),'continuation-writer');
      const live=await jobs();
      requireSite(same(live,proof.jobs) && proof.boot===await localBootId(),'continuation-drift');
      return {...proof,jobs:live,checkedAt:Date.now()};
    }},
    async inspectExternal(_,q,plan,terminals){
      const {inventory:prior}=strictFleetJson(readSiteArtifact(site,plan.external)) as {inventory:RestarterInventory};
      const {inventory,frame,job}=await observeRestarters(site,run,source.route,source.manager,
        q.step==='finish'?terminals:undefined,q.step==='resume'?'restore':undefined);
      if(job?.active){
        requireSite(job.enabled===source.serviceBaseline && frame.service.pid && frame.service.birth,'manager-restore');
        managerTransition(site,plan.external,plan.journal.from,plan.generation).verifyRestored(frame.service.pid,frame.service.birth);
      }
      if(inventory.unknown.length || inventory.entries.length!==prior.entries.length || inventory.boot!==prior.boot || !same(inventory.core,prior.core)) return 'unknown';
      let pending=false;
      for(const row of prior.entries){
        const live=inventory.entries.find(r=>r.id===row.id);
        if(!live || live.kind!==row.kind || live.identity!==row.identity || live.queued || !row.enabled && live.enabled ||
          row.kind==='timer' && !row.active && live.active)return 'unknown';
        // A21 starts services through the manager. B08r keeps every deferred trigger off until finish.
        if(q.step==='resume'){
          if(row.kind!=='service' && (live.enabled || row.kind==='timer' && live.active))return 'unknown';
        }else if(row.enabled!==live.enabled || row.kind==='timer' && row.active!==live.active) pending=true;
      }
      return pending?'before':'after';
    },
  };
  return {actor,async settle(_,root){
    const {scope}=await settled(root);
    const steps:Pick<Request,'step'|'session'>[]=[{step:'resume'},...scope.stopped.map(row=>({step:'restart' as const,session:row.home.sessionId})),{step:'finish'}];
    for(const {step,session} of steps){
      const g=grant(root,step,session);
      await existing(g.request,g.inputs);
    }
    const a=await readAdmission(site.root);
    requireSite(a.state==='valid' && a.run===run && ['closed','services','roster','normal'].includes(a.mode) && a.generation===generation,'settlement-admission');
    await revokePermits(site.root,run);
    requireSite(await revokePermits(site.root,run)===0,'launches-outstanding');
    return {pending:0,syncRevoked:true,launchesRevoked:true};
  },async launch(root,op,execute){
    const {request:q,inputs}=grant(root,op.step,op.step==='restart'?op.row.home.sessionId:undefined);
    if(op.step==='restart')requireSite(record.sessions.some(s=>same(s,op.row)),'operation-mismatch');
    const saved=await settled(root),boot=await localBootId();
    requireSite(boot,'boot-missing');
    if(op.step==='restart')requireSite(saved.scope.stopped.some(row=>same(row,op.row)),'operation-mismatch');
    const replay=await existing(q,inputs);
    if(op.step==='finish'){
      requireSite(op.proof.machine===site.machine && op.proof.ref.from.run===run && op.proof.ref.from.action===root.intent.action,'finish-proof');
      if(replay)requireSite(same(strictFleetJson(privateBytes(artifactPath(site,run,q.action,'act','finish-proof.json'),4096)),op.proof),'finish-proof');
      else requireSite(await observations.readFresh(op.proof),'finish-proof');
    }
    if(replay){
      if(op.step!=='resume')return observations.sample(root,op,q);
      const recovered=new Map<string,Pin>();
      for(const row of saved.scope.stopped){
        const restart=grant(root,'restart',row.home.sessionId);
        if(await existing(restart.request,restart.inputs)) recovered.set(row.home.sessionId,await observations.sample(root,{step:'restart',row},restart.request));
      }
      const finish=grant(root,'finish'),complete=await existing(finish.request,finish.inputs);
      const completed=complete ? strictFleetJson(privateBytes(artifactPath(site,run,finish.request.action,'act','finish-proof.json'),4096)) as Pin : null;
      if(completed)requireSite(completed.machine===site.machine && completed.ref.from.run===run && completed.ref.from.action===root.intent.action,'finish-proof');
      return observations.sample(root,op,q,{recovered,completed});
    }
    reserveLaunch(site,q,encode(approved),encode(inputs));
    if(op.step==='finish')publishEvidence(artifactPath(site,run,q.action,'act','finish-proof.json'),encode(op.proof));
    const receipt=artifactPath(site,run,q.action,'act','receipt.json');
    try {
      if(q.step==='resume' && !Object.hasOwn(inputs as object,'prior')){
        const {recovery,inputs:{proof,external}}=saved;
        if(site.role==='hub' && snapshot.installed?.legacy){
          const stage=saved.inputs.stage.from;
          const tree=strictFleetJson(privateBytes(artifactPath(site,run,stage.action,'act','prior-tree.json'),1048576)) as LegacyMacTree;
          await restoreMacPointer(record,tree);
        }
        async function authorize(){
          requireSite(same(grant(root,q.step,q.session).request,q),'launch-mismatch');
          const current=await settled(root);
          await legacy.installed();
          if (!recovery) return;
          requireSite(current.recovery && same(current.recovery,recovery) && !current.scope.stopped.length,'pause-hold-drift');
          const {from}=recovery.journal;
          const checkpoint=localCheckpoint(site,from,generation);
          requireSite(same(await checkpoint.checkpoint(),recovery.fence),'pause-hold-fence');
          verifyInertTemplate(run,record.manifest,record.approval.manifestSha256,installedBytes(join(record.stage,inertTemplatePath)));
          if(!lstatSync(artifactPath(site,run,from.action,from.slot,'inhibit.json'),{throwIfNoEntry:false})){
            // A failed pause has no stop grant. Finish only its journaled prefix
            // under this verified pre-latch restore before touching the shim.
            const resumed=await inhibitLedger(site,external,source.route,from);
            requireMigrationRestarters(resumed.check);
            requireSite(same(resumed.journal,recovery.journal),'pause-hold-journal');
          }
          requireMigrationRestarters(await checkLedgerInhibition(site,external,recovery.journal,source.route,reserveObservation(site,from)));
          requireSite(same(await checkpoint.checkpoint(),recovery.fence),'pause-hold-fence');
        }
        if (recovery) {
          const from={run,action:recovery.shimAction,slot:'act'};
          const prior=strictFleetJson(readSiteArtifact(site,proof)) as {run:string;machine:string;cut:string;shim:Omit<ShimSnapshot,'bytes'>};
          requireSite(prior.run===run && prior.machine===site.machine && prior.cut===sha(encode(approved.cut)) &&
            prior.shim.path===snapshot.loader && prior.shim.sha256===snapshot.loaderSha256,'pause-hold-shim');
          let journal=existingLegacyFence(site,from,prior.shim);
          if(!journal){
            const original=captureLegacyShim(prior.shim.path);
            requireSite(original.dev===prior.shim.dev && original.ino===prior.shim.ino && original.mode===prior.shim.mode && original.sha256===prior.shim.sha256,'pause-hold-shim');
            journal=saveLegacyFence(site,from,original);
          }
          await restoreHeldLegacy(site,from,journal,prior.shim,recovery.ref,authorize);
        } else await legacy.arm(q,{capability:proof,journal:permit(saved.pause).shim,authorize});
      }
      const loader=captureLegacyShim(snapshot.loader);
      if(saved.recovery)requireSite(loader.sha256===snapshot.loaderSha256,'pause-hold-shim');
      else requireSite(loader.sha256===approvedWrapper(record.stage,record.manifest,record.approval.manifestSha256).sha256,'wrapper-mismatch');
      const result=await execute(q);
      checkReply(q,inputs);
      if(q.step==='resume'){
        await health();
        const a=await readAdmission(site.root);
        requireSite(a.state==='valid' && a.mode==='services' && a.run===run && a.generation===generation,'services-mismatch');
        await setAdmission(site.root,run,'roster');
      }
      publishEvidence(receipt,encodeReceipt(successReceipt(site,q,result,boot)));
    } catch(error){
      try{publishEvidence(receipt,encodeReceipt(holdReceipt(site,q,boot)));}catch{/* An existing result is never overwritten. */}
      throw error;
    }
    await record.current();
    return observations.sample(root,op,q);
  }};
}
