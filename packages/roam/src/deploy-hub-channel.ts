import {localJobs} from './deploy-action';
import {verifyLocalStage} from './deploy-stage';
import {childLaunch} from './deploy-hub-launch';
import {unchangedPause} from './fleet-migration';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {withProcessLock,writePrivateJson} from '@spider/herdr/sessions/registry';
import type {OwnerDeployment,ComposedSite} from './deploy-compose';
import type {MigrationLog,MigrationSpec,MigrationState,Pin} from './fleet-migration';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {recordIO} from './fleet-record';
import {beforeTrialJob,trialControl} from './deploy-route';
import {canonicalJson,strictFleetJson,trialLimit,deliveryLimit,type TrialInputs,type TrialOutputs,type TrialVerb,type Site,type Request} from './deploy-wire';
import type {TargetTrial} from './deploy-trial-worker';
import {retainedEvidence,revocations} from './deploy-hub-evidence';
import {sessionDigest} from './deploy-preflight';
import type {SnapshotFacts} from './deploy-snapshot';
import {enrollmentReader} from './deploy-hub-enrollment';

export type Machine=Site['machine'];
export type SiteDocuments={
  approved:{installedBuilds:readonly import('./deploy-sync-provision').InstalledBuild[];managers:SnapshotFacts['managerInventory'];roots:unknown;installed:unknown;readiness:unknown;staticInspection:unknown;shim:unknown};
  current:Readonly<Record<string,unknown>>;
};
export type EnrollmentReader=(site:Site,log:MigrationLog)=>Promise<SiteDocuments>;
export const encode=(v:unknown):Buffer=>Buffer.from(canonicalJson(v));
export const digest=(bytes:Buffer):string=>createHash('sha256').update(bytes).digest('hex');
export function requireHub(value:unknown,reason:string):asserts value {if (!value) throw Error(`trial-${reason}`);}
export const same=(a:unknown,b:unknown):boolean=>encode(a).equals(encode(b));
export const slot=(nonce:string):string=>`observe-${nonce.replaceAll('-','')}`;
type Control=typeof trialControl;

export function hubChannel(owner:OwnerDeployment,spec:MigrationSpec,facts:Record<Machine,SnapshotFacts>,reader:EnrollmentReader,send:Control=trialControl):HubChannel {
  const documents=enrollmentReader(spec,reader);
  const hub=owner.sites.get(spec.hub)!.ctx.site,dir=join(hub.runDir,spec.run),sha=digest(encode(spec));
  const evidence=retainedEvidence(spec,hub),revoked=revocations(spec,owner.sites);
  const base=join(dir,'deliveries');privateDirectory(base);
  async function invoke<V extends TrialVerb>(machine:Machine,verb:V,input:TrialInputs[V]):Promise<TrialOutputs[V]> {
    const until=performance.now()+120000;
    for(let wait=100;;wait=Math.min(wait*2,2000)) {
      try {return await send(owner,machine,verb,input);}
      catch(error) {
        if (!(error instanceof Error) || error.message!=='trial-pending' || performance.now()>=until) throw error;
        await delay(wait);
      }
    }
  }
  async function log() {
    const data=strictFleetJson(await recordIO.readBounded(join(dir,'fleet.json'),8*trialLimit)) as MigrationLog;
    requireHub(data.specSha256===sha && same(data.spec,spec) && data.revision===data.journal.length && privateBytes(join(dir,'spec.json'),trialLimit).equals(encode(spec)),'head-invalid');
    return data;
  }
  async function deliver(machine:Machine,revision?:number) {
    const member=owner.sites.get(machine);
    requireHub(member && owner.retained,'delivery-site');
    const where=join(base,machine);privateDirectory(where);
    return withProcessLock(where,'delivery',async()=>{
      const raw=await log();
      requireHub(revision===undefined || raw.revision===revision,'head-stale');
      const cursor=join(where,'cursor.json');
      const previous=lstatSync(cursor,{throwIfNoEntry:false})?strictFleetJson(privateBytes(cursor,4096)) as {seq:number;head:string;revision:number;log:string}:null;
      const logSha=digest(encode(raw));
      if (previous) {
        requireHub(Number.isSafeInteger(previous.seq) && previous.seq>=0 && Number.isSafeInteger(previous.revision) && previous.revision>=0,'head-fork');
        const saved=strictFleetJson(privateBytes(join(where,`${previous.seq}.json`),deliveryLimit)) as TrialInputs['deliver'];
        const {digest:head,...body}=strictFleetJson(Buffer.from(saved.log)) as {digest:string;seq:number;approvedSha256:string;log:MigrationLog};
        requireHub(previous.seq===body.seq && saved.head.digest===head && previous.head===head && digest(encode(body))===head &&
          digest(Buffer.from(saved.approved))===body.approvedSha256 && previous.revision===body.log.revision && previous.log===digest(encode(body.log)) &&
          same(body.log.spec,spec) && same(body.log.journal,raw.journal.slice(0,previous.revision)),'head-fork');
        if (previous.revision===raw.revision) {
          requireHub(previous.log===logSha,'head-fork');return head;
        }
      }
      requireHub(!previous || previous.revision<raw.revision,'head-rollback');
      const seq=previous?previous.seq+1:0,prev=previous?.head??null;
      const file=join(where,`${seq}.json`);
      if (!lstatSync(file,{throwIfNoEntry:false})) {
        const supplied=await documents(member.ctx.site,structuredClone(raw));
        const {sessions}=facts[machine];
        requireHub(sessions && sessionDigest(sessions)===facts[machine].rosterSha256 && supplied.approved.managers.route.coreId===member.core,'delivery-identity');
        const manifest=privateBytes(`${owner.archive}.deploy.json`,4*trialLimit);
        requireHub(digest(manifest)===owner.approval.manifestSha256,'manifest-mismatch');
        const platforms=spec.cut.mode==='apply'?privateBytes(`${owner.archive}.deploy.platforms.json`,4*trialLimit):null;
        requireHub(!platforms || digest(platforms)===owner.approval.platformsSha256,'platforms-mismatch');
        const fixed={...supplied.approved,...(platforms?{apply:owner.apply,platforms:platforms.toString('utf8')}:{}),
          approval:owner.approval,scope:owner.retained!.scope,sessions,manifest:manifest.toString('utf8')};
        const approved=canonicalJson({spec,documents:fixed});
        requireHub(!Object.keys(supplied.current).some(key=>Object.hasOwn(fixed,key)),'delivery-conflict');
        const current={...supplied.current};
        if (spec.cut.mode==='apply') {
          requireHub(owner.apply && !Object.hasOwn(current,'applyPlan') && !Object.hasOwn(current,'applyDecision'),'apply-authority');
          for (const {event} of raw.journal) {
            if (event.kind==='child' && event.first) {
              const {answer}=event.first;
              const text=(name:string)=>privateBytes(join(dir,answer.from.action,'act',name),1048576).toString('utf8');
              current.applyDecision={request:text('cut-request.json'),answer:text('cut-answer.json'),used:text('cut-used.json')};
            }
          }
        }
        const body={seq,prev,approvedSha256:digest(Buffer.from(approved)),log:raw,documents:current};
        const head={seq,prev,digest:digest(encode(body))};
        publishEvidence(file,encode({approved,head,log:canonicalJson({...body,digest:head.digest})}));
      }
      const input=strictFleetJson(privateBytes(file,deliveryLimit)) as TrialInputs['deliver'];
      requireHub(input.head.seq===seq && input.head.prev===prev,'head-fork');
      const retained=strictFleetJson(Buffer.from(input.log)) as {log:MigrationLog};
      requireHub(retained.log.revision<=raw.revision && same(retained.log.journal,raw.journal.slice(0,retained.log.revision)) && same(retained.log.spec,spec),'head-fork');
      const ack=await invoke(machine,'deliver',input);
      requireHub(ack.head===input.head.digest,'delivery-conflict');
      await writePrivateJson(cursor,{seq,head:ack.head,revision:retained.log.revision,log:digest(encode(retained.log))});
      requireHub(retained.log.revision===raw.revision && same(retained.log,raw),'head-advanced');
      return ack.head;
    });
  }
  async function refresh(machine:Machine,request:RefreshRequest,revision?:number) {
    const head=await deliver(machine,revision);
    const response=await invoke(machine,'refresh',{...request,head});
    if(response.kind==='cold-hold')throw Error(response.reason);
    requireHub(response.kind===request.kind && response.pin.machine===machine && response.pin.ref.from.run===spec.run,'refresh-origin');
    if (request.kind!=='permit' && request.kind!=='cold') requireHub(response.pin.ref.from.slot===slot(request.nonce),'refresh-slot');
    return response;
  }
  const fresh=(pin:Pin)=>evidence.fresh(pin,owner.sites.get(pin.machine)!);
  async function target(state:MigrationState,member:ComposedSite):Promise<TargetTrial> {
    const m=member.ctx.site.machine;
    requireHub(state.specSha256===sha && owner.sites.has(m),'target');
    const head=await deliver(m,state.revision);
    return {
      async recoverManager(){
        const result=await invoke(m,'recover-manager',{head,nonce:randomUUID()});
        if(result.status==='held')throw Error(result.reason);
        return result.status;
      },
      async refresh(pin){
        const reply=await invoke(m,'refresh',{head,kind:'permit',pin});
        requireHub(reply.kind==='permit' && same(reply.pin,pin),'permit-mismatch');
        await fresh(pin);return reply.pin;
      },
      async revoke(){
        const unchanged=unchangedPause(state,m)?.intent.action;
        await invoke(m,'revoke',{head,...(unchanged?{unchanged}:{})});
        await revoked.readMarker(state,m);
      },
      async roster(){
        const {sessions}=await invoke(m,'roster',{head});
        requireHub(sessionDigest(sessions)===facts[m].rosterSha256,'roster-mismatch');return sessions;
      },
      settle:root=>invoke(m,'settle',{head,root:root.intent.action}),
      async dispatch(root,operation){
        const result=await invoke(m,'dispatch',{head,root:root.intent.action,operation});
        requireHub(result.machine===m && result.ref.from.run===spec.run,'restore-origin');
        await fresh(result);return result;
      },
      async attest(root,receipt,data){
        requireHub(digest(data)===receipt.artifact.sha256,'attestation-receipt');
        const proof=await invoke(m,'attest',{head,root:root.intent.action,receipt,data:data.toString('utf8')});
        requireHub(proof.pin.machine===m && proof.pin.ref.from.action===root.intent.action && proof.observation.from.action===root.intent.action,'attestation-origin');
        await fresh(proof.pin);await fresh({machine:m,ref:proof.observation});return proof;
      },
    };
  }
  function wrap(member:ComposedSite):ComposedSite {
    const {ctx,route}=member,jobs=route??ctx.local;
    requireHub(jobs,'jobs-missing');
    const before=async(...[site,q,stage]:Parameters<typeof jobs.startJob>)=>{
      requireHub(site.machine===ctx.site.machine && q.target===site.machine && q.specSha256===sha && same(stage,ctx.stage),'dispatch-conflict');
      await deliver(site.machine);

    };
    const startJob:typeof jobs.startJob=async(...args)=>{
      await before(...args);
      const [site,q]=args;
      if((q.step!=='prepare' && q.step!=='convert') || q.parent===q.run) return jobs.startJob(...args);
      // localJobs invokes verification only after it has exclusively published this exact request.
      const launch=childLaunch(hub.root,q);
      return localJobs(async(s,stage)=>{
        requireHub(s.machine===hub.machine && s.root===hub.root && site.root===hub.root,'launch-site');
        launch.arm();
        const checked=await verifyLocalStage(s,stage);
        if(checked.ok) launch.send();
        return checked;
      }).startJob(...args);
    };
    return route?{...member,route:beforeTrialJob(route,before)}:{...member,ctx:{...ctx,local:{...jobs,startJob}}};
  }
  const services:HubChannel['services']=async(machine,root,operation,revision)=>{
    const head=await deliver(machine,revision),nonce=randomUUID();
    const result=await invoke(machine,'services',{head,root,operation,nonce});
    requireHub(result.head===head && result.nonce===nonce && result.root===root && result.operation===operation &&
      result.machine===machine && result.run===spec.run && result.generation===spec.generations[machine],'restricted-service-conflict');
    return result.start;
  };
  async function contain(machine:Machine,root:string,revision:number){
    const head=await deliver(machine,revision),nonce=randomUUID();
    const row=await invoke(machine,'contain',{head,root,nonce});
    requireHub(row.machine===machine && row.run===spec.run && row.head===head && row.root===root && row.nonce===nonce,'containment-receipt');
    return row.generation;
  }
  async function activateLoaders(state:MigrationState){
    const root=state.roots.find(r=>r.intent.step==='ready' && !r.result);
    requireHub(root && state.spec.cut.mode==='apply' && state.progress.converted && !state.progress.ready && state.specSha256===sha,'activation-root');
    for(const machine of spec.machines){
      const head=await deliver(machine,state.revision),pin=await invoke(machine,'activate',{head,root:root.intent.action});
      requireHub(pin.machine===machine && pin.ref.from.run===spec.run && pin.ref.from.slot==='act' && pin.ref.artifact.name==='loader-exclusion.json','activation-receipt');
      const proof=strictFleetJson(await fresh(pin)) as {run:string;root:string;machine:string;action:string;revision:number;specSha256:string;
        loaderExclusion:import('./deploy-loader-exclusion').LoaderExclusion};
      const data=proof.loaderExclusion;
      requireHub(proof.machine===machine && proof.action===pin.ref.from.action && proof.run===spec.run && proof.root===root.intent.action &&
        proof.revision===state.revision && proof.specSha256===sha && data.admissionGeneration===spec.generations[machine] &&
        [data.stopReceiptsSha256,data.censusSha256,data.restartersSha256].every(h=>/^[a-f0-9]{64}$/.test(h)),'activation-proof');
    }
  }
  return {evidence,revoked,log,deliver,target,refresh,fresh,wrap,activateLoaders,contain,services};
}
type RefreshRequest=TrialInputs['refresh'] extends infer R?R extends {head:string}?Omit<R,'head'>:never:never;
export type HubChannel={
  services(machine:Machine,root:string,operation:'start'|'verify',revision:number):Promise<import('./deploy-manager-transition').RestrictedStart>;
  contain(machine:Machine,root:string,revision:number):Promise<number>;
  activateLoaders(state:MigrationState):Promise<void>;
  evidence:ReturnType<typeof retainedEvidence>;revoked:ReturnType<typeof revocations>;
  log():Promise<MigrationLog>;deliver(machine:Machine,revision?:number):Promise<string>;
  target(state:MigrationState,member:ComposedSite):Promise<TargetTrial>;
  refresh(machine:Machine,request:RefreshRequest,revision?:number):Promise<TrialOutputs['refresh']>;
  fresh(pin:Pin):Promise<Buffer>;wrap(member:ComposedSite):ComposedSite;
};
