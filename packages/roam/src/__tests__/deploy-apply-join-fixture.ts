import { piSessionId } from "./deploy-session-fixture";
import {DatabaseSync} from 'node:sqlite';
import {readConvertedStores} from '../deploy-ledger-observe';
import {spawnSync} from 'node:child_process';
import {syncClaim} from '../deploy-sync-process';
import {spentApproval} from '../deploy-spent';
import {helperPins} from './deploy-helper-fixture';
import * as steps from '../fleet-step';
import {createHash} from 'node:crypto';
import fs,{mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import * as legacyInput from '@spider/db-core/roam/upgrade-input';
import {basename,dirname,join} from 'node:path';
import {expect,onTestFinished,vi} from 'vitest';
import type {Sha} from '@spider/db-core/roam/upgrade-contracts';
import {canonicalJson,encodeReceipt,encodeRequest,deployPhases,type DbVerb,type Site} from '../deploy-wire';
import {runDeploy} from '../deploy-cli';
import {launchDeploy,readRoute} from '../deploy-owner';
import {decisionFiles,waitingForPlan} from '../deploy-apply-decision';
import {encodePlanAnswer,parseCutRequest} from '../deploy-cut-decision';
import {describeCutScope} from '../deploy-cut-approval';
import type {HubJoin} from '../deploy-hub-install';
import {planScopeSha256,type LedgerPlan} from '../deploy-ledger-plan';
import type {ReadyPorts} from '../deploy-ledger';
import * as records from '../fleet-record';
import * as migration from '../fleet-migration';
import * as drivers from '../fleet-driver-journal';
import * as compose from '../deploy-compose';
import * as enrollment from '../deploy-hub-enrollment';
import * as channels from '../deploy-hub-channel';
import * as physical from '../deploy-hub-bindings';
import * as approvals from '../deploy-approve';
import * as releaseIO from '../deploy-release';
import {withConversionDisks,type ConversionDisks,type ScanFault} from './deploy-conversion-join-fixture';
import type {Unit} from '../deploy-ledger-order';
import * as preflight from '../deploy-preflight';
import * as siteIO from '../deploy-site';
import * as actions from '../deploy-action';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {deployFakes,fixtureBuild} from './deploy-fakes';
import type {MigrationJournal,MigrationPorts,MigrationSpec,MigrationState,Pin,ChildVerb} from '../fleet-migration';

const bytes=(value:unknown)=>Buffer.from(canonicalJson(value));
const hash=(value:unknown)=>createHash('sha256').update(bytes(value)).digest('hex');
const unused=():never=>{throw Error('unexpected physical operation');};
const slot=(action:string)=>`observe-${hash(action).slice(0,32)}`;
type Setup={root:string;dir:string;base:string;run:string;hub:string;controller:string;machines:string[];sha:Sha;policySha256:string;
  peers:{uuid:string;core:string}[];window:{start:number;end:number};put(path:string,value:unknown):void;
  os:{inputs:Map<string,Buffer>;start:()=>Promise<void>;running:boolean};start(join:HubJoin):Promise<void>};

/** The synthetic store replays the actual migration format on every revision. */
function store(directory:string,s:ReturnType<typeof trialJournal>,ports:MigrationPorts,extra:Pin[],prepare:()=>Promise<void>):MigrationJournal {
  const {spec,specSha256}=s.log;
  // Immutable fixture rows keep the same object identity between replays.
  const checked=new WeakSet<object>();
  const ids=new Map<string,string>();
  const replayPorts:MigrationPorts={...ports,actionId(...args){
    const key=JSON.stringify(args);
    const known=ids.get(key);if(known)return known;
    const id=ports.actionId(...args);ids.set(key,id);return id;
  },verify(saved,row,source,boundary){
    if(row.event.kind!=='finish' && checked.has(row.event))return true;
    if(!ports.verify(saved,row,source,boundary))return false;
    checked.add(row.event);return true;
  }};
  let head:MigrationState;
  const snapshots=new WeakMap<records.FleetSpec,MigrationState>();
  function asFleet(state:MigrationState):records.FleetRun {
    if(state.outcome!=='active' && state.outcome!=='completed')throw Error('unexpected outcome');
    snapshots.set(state.spec,state);return {...state,outcome:state.outcome};
  }
  const append:MigrationJournal['append']=async(rev,event)=>{
    if(rev!==head.revision)throw Error('stale append');
    if(event.kind==='begin'||event.kind==='intent'||event.kind==='child') {
      if(!await ports.beforeIntent(head,event,1001+rev))throw Error('admission refused');
    }
    s.add(event);
    head=migration.replayMigration(s.log,spec,replayPorts,directory);
    return head;
  };
  return {retirement:ports.retirement,async open(){
      await prepare();head=migration.replayMigration(s.log,spec,replayPorts,directory);return head;
    },read:async()=>head,append,revoke:unused,trial:unused,
    progress:()=>head.progress,firstApply:async()=>head.firstApply,stopped:()=>head.events.filter(e=>e.kind==='permit').length===8,
    applyState(run){const saved=snapshots.get(run.spec);if(saved?.revision!==run.revision)throw Error('stale projection');return saved;},
    producers:()=>[...head.producers,...extra],pending(parent,target){return head.pendingInputs.find(p=>p.parent===parent && p.pin.machine===target)??null;},
    async begin(_,step,target=spec.hub){
      const existing=head.roots.find(r=>r.intent.step===step && r.intent.target===target);
      if(existing)return existing.intent.action;
      const count=head.targets.find(t=>t.target===target)!.history.length+head.roots.filter(r=>r.intent.target===target).length;
      const action=ports.actionId(spec.run,target,step,specSha256,count);
      await append(head.revision,{kind:'begin',step,target,action});return action;
    },
    async finish(action,_,pin){await append(head.revision,{kind:'finish',action,pin:pin??null});},
    async close(_,outcome){if(outcome!=='completed')unused();await append(head.revision,{kind:'close',outcome:'completed'});},
    async intent(child,latch){
      const {parent,target,verb,sample,step}=child,ordinal=migration.migrationOrdinal(step,verb,sample);
      const action=ports.actionId(parent,target,verb,specSha256,ordinal);
      const reservation={...child,kind:'reserve' as const,ordinal,action};
      const existing=head.planned.find(r=>r.action===action);
      if(existing){expect(reservation).toEqual(existing);return {action,ordinal,fresh:false};}
      if(verb==='db:apply')await append(latch?.revision??head.revision,{kind:'child',action,reservation,...(latch?{first:latch.first}:{})});
      else {await append(head.revision,reservation);await append(head.revision,{kind:'child',action});}
      return {action,ordinal,fresh:true};
    },
    fleet:{openRun:async()=>asFleet(head),transition:async(_,rev,event)=>asFleet(await append(rev,event)),
      nextActions(selected,homes,at){
        const saved=snapshots.get(selected.spec);
        if(!saved || saved.revision!==selected.revision)throw Error('invalid projection');
        return migration.migrationActions(saved,homes,at);
      }},
  };
}

export function preparedJournal(spec:MigrationSpec,ports:MigrationPorts,scope:import('../deploy-cut-approval').ScopeDocument,
  pin:(machine:string,action:string,name:string,value:unknown,location?:string)=>Pin):{seed:ReturnType<typeof trialJournal>;plan:LedgerPlan}{
  const {hub,run,machines,releaseSha256:sha}=spec;
  const map=<T>(f:(m:string)=>T)=>Object.fromEntries(machines.map(m=>[m,f(m)]));
  let plan:LedgerPlan;
  const s=trialJournal(spec,ports);s.stop();const parent=s.begin('prepare');
  function child(machine:string,verb:ChildVerb,sample=0,doc?:object){
    const input=doc && pin(machine,hash([machine,verb,sample]),'inputs.json',doc,'inputs');
    if(input)s.add({kind:'inputs',parent,verb,pin:input});
    const action=s.child(parent,machine,verb,sample);
    const reserve=s.log.journal.at(-3)!.event,result=s.log.journal.at(-1)!.event;
    if(reserve.kind!=='reserve'||result.kind!=='result'||!result.pin)throw Error('missing result');
    if(input){reserve.input=input;reserve.inputsSha256=input.ref.artifact.sha256;}
    const value=verb==='db:plan'?plan:verb==='db:sync'?machines.filter(m=>m!==hub).map(machine=>({machine,code:0})):{machine,verb,sample};
    const name=verb==='catalog:retire'?'retirement.json':verb==='db:plan'?'summary.json':'result.json';
    result.pin=pin(machine,action,verb==='db:sync'?'sync.json':verb==='pin:backup-a'?'backup-index.json':name,value);
    if(verb==='db:distribute')result.pin.ref.artifact=plan.plan;
    if(verb==='db:plan' && spec.cut.mode==='apply')Object.assign(result,{summary:plan});
    return result.pin;
  }
  for(const m of machines)child(m,'db:settle',0,{version:1,verb:'db:settle',scope:'global'});
  const lists=map(m=>child(m,'db:list',0,{version:1,verb:'db:list'}).ref);
  for(const m of machines)child(m,'db:settle',1,{version:1,verb:'db:settle',scope:'stores',input:lists[m]});
  for(const m of machines)child(m,'catalog:retire',0,{version:1,verb:'catalog:retire',mode:'skip'});
  const all=(v:ChildVerb,n=0)=>map(m=>child(m,v,n).ref);
  all('db:inventory');const a=all('db:backup-a'),index=child(hub,'pin:backup-a');child(hub,'db:sync');
  const sync=s.log.journal.at(-3)!.event;
  if(sync.kind!=='reserve')throw Error('missing sync reservation');
  sync.input=index;sync.inputsSha256=index.ref.artifact.sha256;
  all('db:streams');all('db:streams',1);all('db:inventory',1);const b=all('db:backup-b');child(hub,'pin:backup-b');
  const parts=all('db:collect');
  plan={cohort:`ledger-${run}`,manifest:pin(hub,sha,'manifest.json','manifest').ref.artifact,plan:pin(hub,sha,'plan.json','plan').ref.artifact,
    confirm:sha,release:sha,limit:2000,parts:machines.map(m=>parts[m].artifact),backups:map(m=>({a:a[m].artifact.sha256,b:b[m].artifact.sha256})),
    scopeSha256:planScopeSha256({cohort:machines,limits:scope.limits,backups:map(m=>({a:a[m],b:b[m]}))})};
  const summary=child(hub,'db:plan');if(spec.cut.mode==='apply')all('db:distribute');
  const proof=s.proof('plan',hub,summary.ref.from.action);proof.ref=summary.ref;
  s.add({kind:'finish',action:parent,pin:summary});
  for(const {event} of s.log.journal)if(event.kind==='proof')event.expiresAt=120000;
  return {seed:s,plan};
}

// The successful join scans eight sites 19 times. Read each database again,
// but don't rebuild a private SQLite snapshot for byte-identical fixture data.
// Changes to the file, its identity, its sidecars or the inspection arguments
// always go through the original reader. Nothing is shared across tests.
function fixtureInventories(dir:string){
  const inspect=legacyInput.inspectLegacyFile;
  const prior=new Map<string,{key:string;data:Buffer;result:ReturnType<typeof inspect>}>();
  return vi.spyOn(legacyInput,'inspectLegacyFile').mockImplementation((file,scope,options)=>{
    if(!file.startsWith(`${dir}/`) || !fs.existsSync(file) || fs.realpathSync(file)!==file ||
      fs.readdirSync(dirname(file)).some(name=>name.startsWith(`${basename(file)}-`)))return inspect(file,scope,options);
    const st=fs.lstatSync(file,{bigint:true});
    if(!st.isFile() || st.nlink!==1n)return inspect(file,scope,options);
    const key=JSON.stringify([scope,options,String(st.dev),String(st.ino),String(st.ctimeNs),String(st.birthtimeNs)]);
    const data=readFileSync(file),saved=prior.get(file);
    if(saved?.key===key && data.equals(saved.data))return structuredClone(saved.result);
    const result=inspect(file,scope,options);
    if(result.kind==='present' && result.inventory.file.sha256===createHash('sha256').update(data).digest('hex'))prior.set(file,{key,data,result:structuredClone(result)});
    return result;
  });
}

export async function exerciseApplyJoin(setup:Setup,fault?:ScanFault):Promise<void>{
  const {root,machines,hub}=setup;
  return withConversionDisks(root,machines,hub,async disk=>{
    await exercisePrepared(setup,disk,fault);
  });
}

async function exercisePrepared(setup:Setup,disk:ConversionDisks,fault?:ScanFault){
  const {hub,run,controller,root,dir,base,peers,machines,os,put}=setup;
  const sha=disk.release;
  const window={start:500,end:setup.window.end};
  const map=<T>(f:(m:string)=>T)=>Object.fromEntries(machines.map(m=>[m,f(m)]));
  // The manager never executes Node. Pin a small executable fixture instead of rereading the host binary.
  const actor=spawnSync(process.execPath,['-e',''],{env:{}});expect(actor.status).toBe(0);
  const executable=Object.getOwnPropertyDescriptor(process,'execPath')!;
  const node=join(root,'node');
  writeFileSync(node,'fixture',{mode:0o700,flag:'wx'});
  onTestFinished(()=>{Object.defineProperty(process,'execPath',executable);});
  Object.defineProperty(process,'execPath',{...executable,value:node});
  // The transport double writes whole request files. Use the real scheduler,
  // phase gates, admission checks and journal replay, not a scripted step list.
  vi.spyOn(steps,'advance').mockImplementation(async(initial,_,deps)=>{
    if(!deps?.nextActions || !deps.transition || !deps.inputsSha256)throw Error('missing scheduling ports');
    const proof=await deps.preconditions(initial,Date.now());
    let state=initial;
    const outbox=join(dir,'outbox');mkdirSync(outbox,{recursive:true,mode:0o700});
    for(const action of deps.nextActions(initial,proof.census.homes,Date.now())){
      const {target,step,session,operationId}=action;
      if(step==='health' && target===machines.find(m=>m!==hub)){
        // Read at the serial intent boundary, before concurrent settlements
        // can advance the head. Hub-only acks cannot prove box health.
        const head=await record.read(),site=disk.sites[target];
        await expect(readConvertedStores({site,state:head,scope,current:()=>record.read()},'published')).rejects.toThrow('ledger-ack-unverified');
        expect((await record.read()).revision).toBe(head.revision);
        events.push(`missing-ack:${target}`);
      }
      const inputsSha256=await deps.inputsSha256(state,action);
      state=await deps.transition(dir,state.revision,{kind:'intent',target,step,action:operationId,...(session?{session}:{}),...(inputsSha256?{inputsSha256}:{})});
      writeFileSync(join(outbox,`${operationId}.json`),encodeRequest(steps.pinnedRequest(state,action)),{mode:0o600,flag:'wx'});
    }
    return state;
  });
  const fake=deployFakes(),pins=records.workerPins(run,map(hash)),order=[...machines.slice(1),hub];
  const approval={version:1 as const,attempt:run,archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,controller,peers};
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:sha,readyAt:1,schema:15};
  const policy={controller,router:piSessionId(2),command:sha,successor:null,policy:setup.policySha256,helper:helperPins(machines,sha,'/fixture/node'),helperManifestSha256:sha,release:sha,environment:'isolated' as const,
    machines:[{uuid:hub,core:'local'},...peers].map(({uuid:id,core})=>({id,core,build:hash(id)})),limits:map(()=>disk.limits)};
  const {scope,context,scopeSha256,contextSha256}=describeCutScope(policy,window);
  const cut={id:'ledger-v15' as const,mode:'apply' as const,attempt:run,approval:hash(approval),release:sha,scope:scopeSha256,policy:policy.policy,
    old:map(hash),helper:policy.helper,helperManifestSha256:sha,environment:policy.environment,window};
  const retained={scope,context,cut,archive:sha};
  const spent=spentApproval(approval,retained,hash(machines),hash(null));
  const document={version:1,approval,cut,scope,context};
  const cutPin={attempt:run,sha256:hash(document),bytes:bytes(document).length};
  const used=join(base,'approval-attempts',`${run}.json`);
  put(used,spent);put(join(dir,'cut.json'),document);put(join(dir,'cut-pin.json'),{pin:cutPin,cut});
  function pin(machine:string,action:string,name:string,value:unknown,location='act'):Pin {
    const data=bytes(value);os.inputs.set(hash(value),data);
    return {machine,ref:{from:{run,action,slot:location},artifact:{name,sha256:hash(value),bytes:data.length}}};
  }
  const receipt=pin(hub,hash('trial'),'trial.json',{mode:'trial'}).ref;
  const previous='00000000-0000-4000-8000-000000000099';
  const oldScope={...scope,window:{start:0,end:499}};
  const trial={...retained,scope:oldScope,receipt:{...receipt,from:{...receipt.from,run:previous}},cut:{...cut,
    approval:hash({...approval,attempt:previous}),scope:hash(oldScope),window:oldScope.window,mode:'trial' as const,attempt:previous}};
  const owner:compose.OwnerDeployment={approval,release,retained,archive:join(root,'archive'),pins,platforms:new Map(),index:{compatibility:{}} as compose.OwnerDeployment['index'],
    apply:{trial,operation:'migration',migration:{mode:'apply',environment:policy.environment,window,scopeSha256,contextSha256},marker:spent},
    sites:new Map(machines.map(machine=>{
      const local=machine===hub,site:Site={root,agentDir:root,runDir:join(base,'runs'),machine,role:local?'hub':'box'};
      const member={core:policy.machines.find(m=>m.id===machine)!.core,peer:null,route:local?null:fake.route,
        ctx:{site,stage:{node:{path:'/node',sha256:sha},workerSha256:pins.workers[machine],archiveSha256:sha,
          manifest:{from:pins.bootstrap[machine],artifact:receipt.artifact}},verify:unused,local:local?fake.route:null}};
      return [machine,member as unknown as compose.ComposedSite];
    }))};
  let units:readonly Unit[],answered=false;
  const replies:string[]=[];
  const writes:string[]=[],events:string[]=[],extra:Pin[]=[];
  let record:MigrationJournal,seed:ReturnType<typeof trialJournal>,plan:LedgerPlan;
  const read=(p:Pin)=>os.inputs.get(p.ref.artifact.sha256)??unused();
  vi.spyOn(compose,'openDeployment').mockResolvedValue(owner);
  vi.spyOn(approvals,'applyTrial').mockResolvedValue(trial);
  vi.spyOn(releaseIO,'readApproval');
  vi.spyOn(records,'readFleetRecordAny').mockImplementation(async()=>({v:3,run:await record.read()}));
  vi.spyOn(enrollment,'snapshotDocuments').mockImplementation((_,__,header)=>{
    expect(header.spec.quiesceFirst).toEqual([]);
    for(const facts of Object.values(header.facts!))Object.assign(facts,{priorGeneration:0});
    return async site=>({approved:{installedBuilds:[],managers:{platform:site.machine===hub?'darwin':'linux',uid:501,listed:[],units:[],route:site.machine===hub?await readRoute(root,run):
      {coreId:owner.sites.get(site.machine)!.core,socket:'/fixture'}},roots:{},installed:{},readiness:{},staticInspection:{},shim:{}},current:{}});
  });
  vi.spyOn(channels,'hubChannel').mockImplementation((_,spec)=>{
    const refresh:channels.HubChannel['refresh']=async(machine,request,revision)=>{
      if(request.kind==='ledger'){
        const state=await record.read();
        expect(state.revision).toBe(revision);expect(writes).toEqual(order);
        const site=disk.sites[machine];
        const result=await readConvertedStores({site,state,scope,current:()=>record.read()});
        const unit=units.find(u=>u.machine===machine)!;
        expect(result.files).toEqual([{id:unit.id.slice(5),schema:15,generation:result.generation}]);
        expect(result.localUpgradeHolds).toBe(0);
        if(machine===machines.find(m=>m!==hub)){
          const db=new DatabaseSync(join(site.root,'spider.db'));
          const key='["store"]';
          try{
            const {v}=db.prepare('SELECT proof AS v FROM roam_ledger_upgrade WHERE k=?').get(key) as {v:string};
            const changed=JSON.parse(v);changed.binding.hubCut.digest=hash('different hub prefix');
            const update=db.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?');
            update.run(canonicalJson(changed),key);
            try{await expect(readConvertedStores({site,state,scope,current:()=>record.read()})).rejects.toThrow('ledger-readback-unverified');}
            finally{update.run(v,key);}
          }finally{db.close();}
        }
        events.push(`readback:${machine}`);
        const row={version:1,run,specSha256:state.specSha256,revision,nonce:request.nonce,plan:plan.confirm,readback:{...result,doctor:[]}};
        return {kind:'ledger',pin:pin(machine,hash(request),'ledger.json',row,channels.slot(request.nonce))};
      }
      if(request.kind==='cold'){
        const state=await record.read(),location=channels.slot(request.nonce),at=Date.now(),expiresAt=at+120000;
        expect(state.firstApply).toBeNull();expect(state.revision).toBe(revision);
        const writers=pin(machine,request.action,'writers.json',{machine,revision},location),sample=quiet(state,machine,writers.ref.artifact);
        const original=pin(machine,request.action,'ledger-cold.json',{kind:'cold',...sample});
        const observation=pin(machine,request.action,'cold-read.json',{...sample,role:'cold',slot:location,at,expiresAt,
          pin:original,machine,specSha256:state.specSha256,generation:spec.generations[machine]},location);
        events.push(`${state.pendingInputs.some(row=>row.verb==='db:apply')?'latch':'sealed'}:${machine}`);
        return {kind:'cold',pin:original,observation:observation.ref,expiresAt};
      }
      if(request.kind!=='conversion')throw Error('unexpected refresh');
      const state=await record.read();
      expect(state.revision).toBe(revision);
      const row=await disk.scan(state,scope,machine,request.nonce,()=>record.read(),
        async()=>quiet(state,machine,receipt.artifact),machine===hub && answered?fault:undefined);
      if(answered)replies.push(machine);
      return {kind:'conversion',pin:pin(machine,hash(request),'conversion.json',row)};
    };
    const contain:channels.HubChannel['contain']=async()=>{events.push('contain');throw Error('unexpected containment');};
    const services:channels.HubChannel['services']=async(machine,root,operation,revision)=>{
      const state=await record.read();
      expect(state.roots.some(r=>r.intent.step==='ready' && r.intent.action===root && !r.result)).toBe(true);
      expect(events).toContain('activation');expect(revision).toBe(state.revision);
      events.push(operation==='start'?`start:${machine}`:`verify:service:${machine}`);
      return {version:1,grantSha256:hash([machine,root]),pid:401+machines.indexOf(machine),birth:`service:${machine}`};
    };
    return {refresh,contain,services,async activateLoaders(state:MigrationState){expect(state.progress.converted).toBe(true);events.push('activation');},log:async()=>seed.log,fresh:async(p:Pin)=>read(p)} as channels.HubChannel;
  });
  vi.spyOn(physical,'physicalBindings').mockReturnValue({
    verify:(_,row,source,boundary)=>{
      if(row.event.kind==='finish' && source && 'intent' in source && ['convert','ready'].includes(source.intent.step)){
        const data=JSON.parse(readFileSync(join(dir,row.event.action,'act',`${source.intent.step}.json`),'utf8'));
        return data.plan===boundary?.applyIntent?.plan && data.evidence.length===machines.length;
      }
      return true;
    },confirmedRevocations:()=>[],stopProof:unused,target:unused,check:async()=>{},cold:unused,observe:unused,plan:unused,
  });
  vi.spyOn(migration,'migrationJournal').mockImplementation((directory,spec,ports)=>{
    const authority={...ports,retirement:{scope:()=>scope,read:(_:unknown,__:string,ref:Pin['ref'])=>read({machine:hub,ref})}};
    const first=!seed;
    if(first)({seed,plan}=preparedJournal(spec,authority,scope,(m,a,name,value,slot)=>
      pin(m,a,name,(value as {verb?:string}).verb==='db:inventory'?disk.inventory[m]:value,slot)));
    expect(seed.log.spec).toEqual(spec);
    record=store(directory,seed,authority,extra,async()=>{
      if(!first)return;
      ({plan,units}=await disk.prepare(seed.log,scope,os.inputs));
      order.splice(0,order.length,...units.map(u=>u.machine));
    });
    if(first){
      const state=migration.replayMigration(seed.log,spec,authority,directory),child=state.children.find(c=>c.verb==='db:sync')!;
      if(child.result?.outcome!=='success')throw Error('fixture sync');
      const {action,parent,nonce}=child,sync=child.result.pin,at=(name:string)=>join(dir,action,'act',name);
      const claim=syncClaim(owner.sites.get(hub)!.ctx.site,state,parent,action,child.input.ref);
      const receipt=encodeReceipt({role:'act',version:1,run,nonce,machine:hub,workerSha256:spec.workers[hub],boot:'boot',action,
        outcome:'success',effectSha256:sha,artifacts:[sync.ref.artifact]});
      const rows=JSON.parse(read(sync).toString()),digest=channels.digest;
      put(claim.file,JSON.parse(claim.bytes.toString()));put(at('started.json'),{pid:actor.pid,birth:'fixture'});
      writeFileSync(at('receipt.json'),receipt,{flag:'wx',mode:0o600});put(at('exit.json'),{pid:actor.pid,exit:0,digest:digest(receipt)});
      put(at('sync.json'),rows);put(at('sync-result.json'),rows);
      put(at('sync-closed.json'),{run,action,parent,claim:digest(claim.bytes),receipt:digest(receipt),drained:hash(rows),sync});
    }
    return record;
  });
  const quiet=(state:MigrationState,machine:string,writers:Pin['ref']['artifact'])=>{
    const saved=state.spec.homes.filter(h=>h.machine===machine);
    return {census:{homes:saved.map(h=>({...h,owner:null})),turns:saved.map(h=>({session:h.sessionId,owner:h.owner!,state:'stopped',observedAt:1500,boot:run,ageMs:null,seq:null,since:null,renewedAt:null})),
      writers,unknown:0,busy:[],valid:true,strictness:'migration'},restarters:{strictness:'migration',ok:true}} as Awaited<ReturnType<ReadyPorts['cold']>>;
  };
  const realJournal=drivers.driverJournal;
  vi.spyOn(drivers,'driverJournal').mockImplementation((saved,effects)=>{
    const journal=realJournal(saved,{...effects,read:async p=>read(p),
      async copy(source,to,parent){return {machine:to,ref:{...source.ref,from:{run,action:hash([source,to,parent]),slot:'in'}}};},
      async inputs(parent,machine,verb,data){return pin(machine,hash([parent,machine,verb,data.toString()]),'inputs.json',JSON.parse(data.toString()),'inputs');},
      async dispatch(child){
        if(child.verb==='db:apply'){
          const state=await saved.read();expect(state.applyIntent?.unit).toBe(units[0].id);
          expect(writes).toEqual(order.slice(0,writes.length));writes.push(child.target);
          if(fault)throw Error('unexpected-conversion-dispatch');
          await disk.apply(child.target,plan);
        }
        events.push(`${child.verb}:${child.target}`);
      },
      async settle(c){
        const {action,target:m,verb}=c;
        const unit=units.find(u=>u.machine===m)!;
        let value:unknown={machine:m,verb};
        if(verb==='db:inventory')value=disk.inventory[m];
        if(verb==='db:repeat' && c.sample===1){value=plan;disk.copyPlan(plan,action);}
        if(verb==='db:preflight')value={machine:m,partDigest:disk.parts[m].sha256,planDigest:plan.confirm,releaseDigest:sha};
        if(verb==='db:committed')value={version:1,machine:m,unit:unit.id,plan:plan.confirm,files:unit.files.map(path=>({path,status:'committed'}))};
        const result=pin(m,action,'result.json',value);
        if(verb==='db:repeat' && c.sample===0)result.ref.artifact=disk.parts[m];
        if(verb==='db:inventory'){
          disk.directory(m,result.ref.from);
          writeFileSync(disk.path(m,result.ref),bytes(value),{mode:0o600,flag:'wx'});
        }
        return {kind:'result',action,outcome:'success',pin:result,observation:pin(m,action,'observation.json',value,slot(action)).ref};
      }});
    // This transport has no restore actors. Surface the original scan refusal
    // rather than replacing it with an unsupported recovery operation.
    delete journal.recoverApply;
    journal.cold=async(parent,member,nonce)=>{
      const machine=member.ctx.site.machine;
      const p=pin(machine,parent,'writers.json',{machine},`observe-${nonce.replaceAll('-','')}`);extra.splice(0,extra.length,p);
      return {...quiet(await saved.read(),machine,p.ref.artifact),writers:p.ref};
    };
    return journal;
  });
  vi.spyOn(preflight,'parsePreflightInputs').mockImplementation(v=>v as ReturnType<typeof preflight.parsePreflightInputs>);
  vi.spyOn(preflight,'refreshingPreconditions').mockReturnValue(async(state,at)=>{
    const ok={ok:true} as const;
    const homes=state.spec.homes.map(h=>{
      const started=state.targets.find(t=>t.target===h.machine)!.history.some(e=>e.intent.step==='restart' && e.result?.kind==='success');
      return started?{...h,owner:{pid:2,birth:'new'},build:records.presenceBuild(state.spec.build)}:{...h,owner:null};
    });
    return {census:{homes},reservation:ok,authority:ok,compatibility:ok,
      sites:new Map(machines.map(m=>[m,{at,inhibition:ok,routerHandoff:ok,reloadDrain:ok}]))};
  });
  vi.spyOn(siteIO,'deploySite').mockImplementation((_,member,pins,ports)=>({ctx:member.ctx,route:member.route,cut:ports.cut,
    async inputsSha256(){return pins.brokerSha256;},async upload(){},async capture(){}}));
  vi.spyOn(actions,'settle').mockImplementation(async(_,q)=>{
    if(q.step==='restart'||q.step==='adoption'){
      const saved=(await record.read()).spec.homes.find(h=>h.machine===q.target);
      expect(saved).toBeDefined();expect(q.session).toBe(saved!.sessionId);
      if(q.step==='restart' && q.session===controller)expect(events.filter(e=>e.startsWith('adoption:'))).toHaveLength(7);
    }
    events.push(`${q.step}:${q.target}`);
    return {kind:'success',action:q.action,target:q.target,step:q.step,...(q.session?{session:q.session}:{}),digest:sha} as records.FleetEvent;
  });
  const ready:Omit<ReadyPorts,'readSite'|'confirmed'|'requireCommitted'|'activateLoaders'|'activated'|'resumeServices'|'verifyRestrictedServices'>={
    async installed(){return machines.map(m=>({machine:m,ref:receipt}));},
    async verifyCohortInstall(){events.push('publication');},
    async cold(_,machine){return quiet(await record.read(),machine,receipt.artifact);},
    async health(){events.push('healthy');},async awaitSync(){events.push('sync');},
    async withHub(_,expected,verify){
      expect(expected.manifest).toBe(plan.confirm);
      expect(expected.plan.holders.map(h=>h.machine).sort()).toEqual([...machines].sort());
      expect(events.filter(e=>e.startsWith('readback:'))).toHaveLength(8);
      verify({snapshot:fn=>fn(),upgradePlan:()=>expected.plan,generation:()=>expected.generation,assertReleased:unused,
      readAck:(storeKey,machineId)=>{
        const {instance,stream}=expected.plan.holders.find(h=>h.machine===machineId && h.key===storeKey)!;
        return {receiver:{kind:'present',instance,store:{machineId,storeKey,stream}},manifest:expected.manifest,generation:expected.generation,entries:[],cuts:[]};
      }});},
    async verifyDelivery(){events.push('delivery');},
  };
  const providers=(verbs:DbVerb[])=>new Map(verbs.map(v=>[v,fake.provider]));
  const injected:HubJoin={site:unused,ready:async()=>{},currentDocuments:unused,
    async plugin(){return {providers:providers(['db:settle','db:list','db:inventory','db:backup-a','db:sync','db:streams','db:backup-b','db:collect','db:plan','catalog:retire']),
      legacy:{},preparation:{inputDocument:unused},adapters:()=>({}),phases:new Map(deployPhases.map(v=>[v,fake.provider]))} as unknown as Awaited<ReturnType<HubJoin['plugin']>>;},
    apply:{
      async pins(_,m){events.push(`pins:${m}`);return {brokerSha256:sha} as unknown as import('../deploy-publication-pins').PublicationPins;},
      async conversion(){return {ready,
        providers:providers(['db:distribute','db:repeat','db:preflight','db:apply','db:export','db:proof','db:committed'])};}},
  };
  os.start=async()=>{
    await setup.start(injected);
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:2147483600,birth:'synthetic'});os.running=true;
  };
  await expect(launchDeploy(root,{approval,release},hash(spent))).rejects.toThrow('waiting-for-plan-decision');
  const state=await record!.read(),location=decisionFiles(state);
  const decision=parseCutRequest(readFileSync(location.request));
  expect(decision.binding.scopeDocument.helperManifestSha256).toBe(state.spec.cut.helperManifestSha256);
  expect(decision.binding.scopeDocument.helper).toEqual(state.spec.cut.helper);
  expect(waitingForPlan(state)).toBe(plan!.confirm);expect(writes).toEqual([]);
  const request=readFileSync(location.request),argv=process.argv;
  const approve=(digest:string)=>runDeploy(root,['--approve-plan',run,'--plan-sha256',digest],{out(){},err(){}});
  try {
    if(!fault)expect(await approve(plan!.confirm)).toBe(1); // Not the saved CLI.
    process.argv=[process.execPath,join(dir,'operator/dist/roam/cli.mjs')];
    if(!fault){
      expect(await approve(hash('wrong plan'))).toBe(1);
      const clock=vi.spyOn(Date,'now').mockReturnValue(window.end);
      try {expect(await approve(plan!.confirm)).toBe(1);} finally {clock.mockRestore();}
      const stale={...decision,binding:{...decision.binding,revision:state.revision-1}};
      put(`${location.request}.stale`,stale);
      fs.renameSync(`${location.request}.stale`,location.request);
      expect(await approve(plan!.confirm)).toBe(1);
      put(`${location.request}.fresh`,decision);
      fs.renameSync(`${location.request}.fresh`,location.request);
      expect(fs.existsSync(location.answer)).toBe(false);
    }
    expect(await approve(plan!.confirm)).toBe(0);
    expect(readFileSync(location.answer)).toEqual(encodePlanAnswer(request,'approve'));
    expect(waitingForPlan(state)).toBeUndefined();
    if(!fault)expect(await approve(plan!.confirm)).toBe(1);
  } finally {process.argv=argv;}
  answered=true;
  if(fault){
    const before=disk.storeDigests();
    const reasons:Record<ScanFault,string>={
      'replaced backup B':'backup-held',
      'owner before read':'migration-quiet-required',
      'owner after read':'migration-quiet-required',
      'restarter before read':'terminal-drift',
      'restarter after read':'terminal-drift',
      'store WAL':'backup-held',
      'journal changed during read':'Journal changed before writing',
      'changed distributed plan':'evidence-mismatch',
      'wrong local plan member':'apply-scan-unverified',
      'foreign backup reply':'apply-scan-unverified',
    };
    await expect(launchDeploy(root,{resume:run})).rejects.toThrow(reasons[fault]);
    const held=await record!.read();
    // A later scan may catch persistent drift too. The affected site must
    // refuse this observation, not send an unsafe success to the hub first.
    expect(replies).toEqual(fault==='foreign backup reply'?[hub]:[]);
    expect(held.firstApply).toBeNull();
    expect(held.children.some(c=>c.verb==='db:apply')).toBe(false);
    expect(writes).toEqual([]);
    expect(disk.storeDigests()).toEqual(before);
    return;
  }
  const inventories=fixtureInventories(dirname(root));
  try{await launchDeploy(root,{resume:run});}
  finally{inventories.mockRestore();}
  expect((await record!.read()).outcome).toBe('completed');
  expect(writes).toEqual(order);expect(events).not.toContain('contain');
  // Initial read, both sides of every write, the latch and the final check.
  expect(replies).toEqual(Array.from({length:3+2*order.length},()=>machines).flat());
  expect(events).toContain(`missing-ack:${machines.find(m=>m!==hub)}`);
  expect(events.filter(e=>e.startsWith('pins:'))).toHaveLength(16);
  expect(events.filter(e=>e.startsWith('sealed:'))).toHaveLength(16);
  expect(releaseIO.readApproval).not.toHaveBeenCalled();
  expect(readFileSync(used)).toEqual(bytes(spent));
  expect(events.filter(e=>e.startsWith('latch:')).sort()).toEqual(machines.map(m=>`latch:${m}`).sort());
  expect(events.filter(e=>!e.includes(':'))).toEqual(['publication','activation','healthy','sync','delivery']);
  expect(events.filter(e=>e.startsWith('start:')).sort()).toEqual(machines.map(m=>`start:${m}`).sort());
  expect(events.filter(e=>e.startsWith('verify:service:'))).toHaveLength(8);
  expect(events.filter(e=>e.startsWith('adoption:'))).toEqual([...machines.slice(1),hub].map(m=>`adoption:${m}`));
}
