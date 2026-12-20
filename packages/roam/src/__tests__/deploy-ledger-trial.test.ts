import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { workerPins } from '../fleet-record';
import { canonicalJson, type Artifact, type Session } from '../deploy-wire';
import { readTrialEvidence, requireTrial, restoreTrial, type RestorePorts } from '../deploy-ledger-trial';
import { trialJournal } from './deploy-ledger-journal-fixture';
import type { TrialPolicyIO } from '../deploy-ledger-policy';
import { productionJournalBindings } from '../deploy-ledger-production';
import { replayMigration, type MigrationSpec, type MigrationPorts } from '../fleet-migration';
import { attestTrialRoot } from '../deploy-ledger-restore';
import { bindTrialRestore } from '../deploy-ledger-journal-bindings';
import type { Approval } from '../deploy-release';
import type { Context, ScopeDocument } from '../deploy-cut-approval';

type Driver = Parameters<typeof restoreTrial>[0];
type Pin = Awaited<ReturnType<RestorePorts['restart']>>;
const id = (i:number) => `00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const hash = (s:string | Buffer) => createHash('sha256').update(s).digest('hex');
const bytes = (v:unknown) => Buffer.from(canonicalJson(v));
const digest = (v:unknown) => hash(bytes(v));

function fixture(environment:'live'|'isolated'='live', count=8) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'trial-'));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const run = id(50), sites = Array.from({length:count},(_,i)=>id(i)), hub = sites[0];
  const directory = join(root,'roam/deploy/runs',run);
  mkdirSync(directory,{recursive:true,mode:0o700});
  const fakes = sites.map((machine,i) => {
    const fake = deployFakes();
    fake.site.machine = machine;
    fake.site.root = i ? join(root,machine) : root;
    if (i) mkdirSync(fake.site.root,{mode:0o700});
    return fake;
  });
  const old = Object.fromEntries(sites.map(machine=>[machine,hash(machine)]));
  const roster:Session[] = sites.map((machine,i)=>({
    home:{machine,sessionId:id(i+20),epoch:3,role:i?'ordinary':'controller',owner:{pid:71,birth:'old'},build:`abc1234@2025-05-01T00:00:00.000Z v1.2.${i}`},
    kind:'managed',launcher:'herdr-pane',uid:1,createdAt:100,boot:'boot-1',core:`core${i}`,terminal:`old${i}`,
    cwd:'/work',file:`/private/${i}.jsonl`,provider:'p',model:'m',thinking:'high',
  }));
  const approval:Approval = {version:1,attempt:id(51),archiveSha256:hash('tgz'),manifestSha256:hash('manifest'),
    platformsSha256:hash('platforms'),hub,controller:roster[0].home.sessionId,peers:sites.slice(1).map((uuid,i)=>({uuid,core:roster[i+1].core}))};
  const scope:ScopeDocument = {cohort:sites.map((id,i)=>({id,core:roster[i].core})),
    limits:Object.fromEntries(sites.map(id=>[id,{partBytes:1048576,planBytes:1048576}])),release:hash('candidate'),old,
    helper:hash('helper'),policy:hash('policy'),window:{start:1,end:2000}};
  const context:Context = {controller:approval.controller,router:roster[0].home.sessionId,command:hash('cli'),successor:null};
  const requestedContext = {...context};
  const cut:Driver['cut'] = {id:'ledger-v15',mode:'trial',attempt:approval.attempt,approval:digest(approval),old,
    scope:digest(scope),release:hash('candidate'),helper:hash('helper'),policy:hash('policy'),environment,window:{start:1,end:2000}};
  const next = {...approval,attempt:id(52)};
  const requested = {...scope,window:{start:3000,end:4000}};
  const apply:Driver['cut'] = {...cut,mode:'apply',attempt:next.attempt,approval:digest(next),window:requested.window,scope:digest(requested)};
  const at = {run,action:hash('terminal'),slot:'act'};
  const file = join(directory,at.action,at.slot,'trial.json');
  function select(ref:Pin['ref']) {
    const dir = join(root,'roam/deploy/cuts');
    mkdirSync(dir,{recursive:true,mode:0o700});
    writeFileSync(join(dir,`${next.attempt}.trial.json`),bytes({ref,scope,requested}),{mode:0o600});
  }
  const effects:string[] = ['plan'];
  const delivered = new Set(['edit']);
  const launched = new Map<number,Pin>();
  const normal = new Set<number>();
  const finished = new Map<number,Pin>();
  const stopped = new Set(sites.map((_,i)=>i));
  const fault = {after:'',drift:''};
  function once(effect:string) {
    if (effects.includes(effect)) return;
    effects.push(effect);
    if (effect===fault.after) throw Error('lost reply');
  }
  const records = new Map<string,Buffer>();
  function pin(i:number,kind:string,value:unknown):Pin {
    const data = bytes(value), sha256 = hash(data), machine = sites[i];
    const result = {machine,ref:{artifact:{name:`${kind}.json`,bytes:data.length,sha256},from:{run,action:hash(kind+machine),slot:`observe-${sha256.slice(0,32)}`}}};
    records.set(canonicalJson(result),data);
    return result;
  }
  const plan = pin(0,'plan',{holds:[],release:cut.release,edit:'edit'});
  const driver:Driver = {
    cut,sites,run:{directory,specSha256:hash('spec'),revision:1,deadline:2000,lastAt:1000,sleepMs:0,unknownMs:0,outcome:'active',next:[],
      spec:{version:2,run,hub,readyAt:1,archiveSha256:approval.archiveSha256,releaseSha256:cut.release,schema:15,build:fixtureBuild,runtime:'node',...workerPins(run,Object.fromEntries(sites.map(machine=>[machine,hash('node')]))),
        drainBudgetMs:120000,machines:sites,homes:roster.map(r=>r.home),rosterSha256:digest(roster),scopeSha256:cut.scope,authoritySha256:cut.approval,settings:old},
      targets:sites.map(target=>({target,next:'restart',history:[]}))},
    async effect(){throw Error('extra work');},async transfer(){throw Error('distribution');},async check(){},
    async read(machine,ref){const data=records.get(canonicalJson({machine,ref})); if (!data) throw Error('unrecorded'); return data;},
  };
  const shim = {mode:0o600,sha256:hash('shim')};
  const services = [{label:'hub',active:true,definitionSha256:hash('unit')},{label:'timer',active:false,definitionSha256:hash('timer')}];
  const transcript = {leaf:'leaf',bytes:42,sha256:hash('file')};
  const wrapper = hash('wrapper');
  function evidence(i:number,name:string) {
    return {artifact:{name,sha256:name==='wrapper.js'?wrapper:hash(name+i),bytes:123},from:{run,action:hash(name+i),slot:'act'}};
  }
  const base = (i:number) => ({run,machine:sites[i],generation:2,cut:digest(cut),build:old[sites[i]],install:false,firstApply:fault.drift==='intent'?hash('apply'):null,
    syncRevoked:true,launchesRevoked:true,delivery:hash([...delivered].join()),unknown:0});
  function live(i:number) {
    const saved = roster[i];
    if (!stopped.has(i)) return saved;
    return {...saved,terminal:`new${i}`,home:{...saved.home,owner:{pid:71,birth:fault.drift==='identity'?'old':'new'}}};
  }
  let clean = true;
  const ports:RestorePorts = {
    async settle(){once('settled');},
    async restore(machine){
      const i = sites.indexOf(machine), saved = roster[i];
      once(`arm${i}`);
      return pin(i,'arm',{...base(i),approval,core:`core${i}`,at,plan:clean?(fault.drift==='plan-origin'?{...plan,ref:{...plan.ref,from:{...plan.ref.from,action:hash('wrong-producer')}}}:plan):null,shim,wrapper:{wrapper:evidence(i,'wrapper.js'),wrapperSha256:wrapper,originalShimSha256:shim.sha256},
        capability:evidence(i,'capability.json'),journal:evidence(i,'shim.json'),permit:evidence(i,'restore.json'),
        armed:fault.drift==='loader'?shim.sha256:wrapper,services,admission:'roster',completed:normal.has(i)?finished.get(i):null,
        clean:clean&&fault.drift!=='holds',
        owners:[{saved,transcript,stopped:stopped.has(i),recovered:launched.get(i)??null}]});
    },
    async restart(machine,row){
      const i = sites.indexOf(machine);
      if (launched.has(i)) throw Error('duplicate');
      const session = row.home.sessionId, owner = live(i), from = {run,action:hash(session),slot:'act'};
      const ref = (name:string) => ({from,artifact:{name,sha256:hash(name+session),bytes:123}});
      const launch = pin(i,'launch',{...base(i),owner,transcript,argv:[fault.drift==='argv'?'--resume':'--session',row.file,'--provider',row.provider,'--model',row.model,'--thinking',row.thinking],
        bound:{launch:ref('launch-0.json'),binding:fault.drift==='binding'?{...ref('binding.json'),from:{...from,action:hash('other')}}:ref('binding.json'),run,generation:2,session,pid:71,birth:'new',boot:row.boot,wrapperSha256:wrapper},
        selection:{run,session,pid:71,birth:'new',boot:row.boot,file:row.file,leaf:transcript.leaf,provider:row.provider,model:fault.drift==='selection'?'different':row.model,
          thinking:row.thinking,loadedBuild:fault.drift==='build'?'changed':owner.home.build,wrapperSha256:wrapper},beforeLoad:fault.drift!=='wrapper',summary:'read-only'});
      launched.set(i,launch); once(`launch${i}`); return launch;
    },
    async verify(machine,launches){
      const i = sites.indexOf(machine), final = normal.has(i);
      const phase = final?'normal':'finish';
      once(`${phase}${i}`);
      const owner = fault.drift==='terminal'?{...live(i),terminal:'replaced'}:live(i);
      return pin(i,phase,{...base(i),launches,owners:[{owner,transcript:fault.drift==='transcript'?{...transcript,bytes:99}:transcript}],services:fault.drift==='service'?[]:services,brokers:[{pid:93,birth:final&&fault.drift==='broker'?'other':'live',boot:owner.boot,
          build:old[machine],clients:fault.drift==='clients'?[]:[owner.home.sessionId]}],delivery:fault.drift==='delivery'?hash('lost'):base(i).delivery,
        shim:fault.drift==='mode'?{...shim,mode:0o644}:shim,admission:final?'normal':'roster',triggersRestored:final,
        unknown:final&&fault.drift==='late'?1:0});
    },
    async normal(machine,proof){const i=sites.indexOf(machine);if (normal.has(i)) throw Error('duplicate admission');finished.set(i,proof);normal.add(i);once(`open${i}`);},
  };
  const restore = (planned=true) => {
    clean = planned;
    return restoreTrial(driver,planned?plan.ref:null,roster,ports);
  };
  const scopeBindings = async () => ({
    trial:{cut,scope,context,archive:approval.archiveSha256},
    apply:{cut:apply,scope:requested,context:requestedContext,archive:next.archiveSha256},
  });
  const checkTrial = (requestedCut = apply, requestedApproval = next) => requireTrial(root,requestedApproval,requestedCut,scopeBindings);
  return {driver,root,restore,file,at,records,pin,select,apply,requested,requestedContext,next,approval,normal,launched,stopped,fault,effects,delivered,ports,checkTrial,scopeBindings,plan,roster};
}

test('journal restoration certifies each missing site after the verified trial receipt',async()=>{
  const f=fixture(), sites=f.driver.sites, roots=sites.map(machine=>({intent:{target:machine,step:'restore' as const,action:hash(`root:${machine}`)},result:null}));
  const state={spec:{...f.driver.run.spec,cut:f.driver.cut},specSha256:f.driver.run.specSha256,progress:{plan:f.plan},roots,proofs:[]} as unknown as Parameters<ReturnType<typeof bindTrialRestore>>[0];
  const seen:string[]=[];
  const restore=bindTrialRestore({driver:async()=>f.driver as import('../deploy-driver').Driver,roster:async()=>f.roster,ports:async()=>f.ports,
    async attest(_state,root,receipt){seen.push(root.intent.target);return {kind:'proof',role:'restored',pin:{machine:root.intent.target,ref:{artifact:receipt.artifact,from:{...receipt.from,action:root.intent.action}}},
      observation:{...receipt,from:{...receipt.from,action:root.intent.action,slot:`observe-${'a'.repeat(32)}`}},expiresAt:2000};}});
  const proofs=await restore(state,f.plan,roots[0].intent.action);
  expect(proofs).toHaveLength(8);expect(seen).toEqual(sites);
  expect(proofs.map(proof=>proof.pin.ref.from.action)).toEqual(roots.map(root=>root.intent.action));
  expect(f.effects.filter(e=>e.startsWith('launch'))).toEqual([1,2,3,4,5,6,7,0].map(i=>`launch${i}`));
  const resumed={...state,proofs:proofs.slice(0,2).map(proof=>({kind:'restored' as const,pin:proof.pin}))} as unknown as typeof state;
  expect(await restore(resumed,f.plan,roots[0].intent.action)).toHaveLength(6);
  expect(f.effects.filter(e=>e.startsWith('launch'))).toHaveLength(8);
});
test('a retirement-aware trial certificate says retirement is not reversed',async()=>{
  const f=fixture(),spec=f.driver.run.spec;
  f.driver.run.spec={...spec,version:3,retirement:1,cut:f.driver.cut,cutPin:{attempt:f.driver.cut.attempt,sha256:hash('cut'),bytes:1},
    generations:Object.fromEntries(f.driver.sites.map(site=>[site,2]))};
  const ref=await f.restore();
  expect(JSON.parse(readFileSync(f.file,'utf8')).retirement).toBe('not-reversed');
  f.select(ref);
  await expect(f.checkTrial()).resolves.toEqual(ref);
});

test('trial stops at first plan and restores the controller last',async()=>{
  const f = fixture();
  const artifact = await f.restore();
  expect(f.effects.filter(e=>e.startsWith('launch'))).toEqual([1,2,3,4,5,6,7,0].map(i=>`launch${i}`));
  expect(f.effects.indexOf('open0')).toBeGreaterThan(f.effects.indexOf('finish7'));
  expect(f.effects.indexOf('normal0')).toBeGreaterThan(f.effects.indexOf('open7'));
  expect(JSON.parse(readFileSync(f.file,'utf8')).restored[0]).toMatchObject({
    prior:{delivery:hash('edit'),install:false,firstApply:null,services:[{label:'hub',active:true},{label:'timer',active:false}]},
    owners:[{owner:{model:'m',thinking:'high',terminal:'new0',home:{owner:{pid:71,birth:'new'}}}}],
  });
  expect(hash(readFileSync(f.file))).toBe(artifact.artifact.sha256);
  f.select(artifact);
  await expect(requireTrial(f.root,f.next,f.apply)).rejects.toThrow();
  await expect(f.checkTrial()).resolves.toEqual(artifact);
  const evidence = await readTrialEvidence(f.root,f.next,f.apply,f.scopeBindings);
  expect(evidence.receipt).toEqual(artifact);
  expect(evidence.cut.mode).toBe('trial');
  expect(evidence.scope.window).toEqual({start:1,end:2000});
});

test('lost launch reply never creates a duplicate',async()=>{
  const f = fixture(); f.fault.after='launch2';
  await expect(f.restore()).rejects.toThrow('lost reply');
  expect(f.normal.size).toBe(0);
  await f.restore();
  expect(f.launched.size).toBe(8);
});

test('CI or partial restore cannot authorize apply',async()=>{
  const f = fixture('isolated',8);
  f.select(await f.restore());
  await expect(f.checkTrial({...f.apply,environment:'live'})).rejects.toThrow();
  const partial = fixture('live',3);
  await expect(partial.restore()).rejects.toThrow();
  expect(partial.launched.size).toBe(0);
  const aborted = fixture(); aborted.stopped.clear(); aborted.stopped.add(2);
  aborted.select(await aborted.restore(false));
  expect([...aborted.launched.keys()]).toEqual([2]);
  await expect(aborted.checkTrial()).rejects.toThrow();
});

for (const drift of ['selection','terminal','wrapper','mode','late','delivery','identity','argv','clients','service','broker','transcript','intent','build','holds','plan-origin']) {
  test(`refuses ${drift} drift`,async()=>{
    const f = fixture(); f.fault.drift=drift;
    await expect(f.restore()).rejects.toThrow();
    expect(f.normal.size).toBe(drift==='late'||drift==='broker'?8:0);
    await expect(f.checkTrial()).rejects.toThrow();
  });
}

for (const effect of ['settled','arm3','launch0','finish3','open3','normal3']) {
  test(`recovers after ${effect} without repeating a launch`,async()=>{
    const f = fixture(); f.fault.after=effect;
    await expect(f.restore()).rejects.toThrow('lost reply');
    f.select(await f.restore());
    await expect(f.checkTrial()).resolves.toMatchObject({artifact:{name:'trial.json'}});
    expect(f.launched.size).toBe(8);
  });
}

test('requires a separate matching approval, scope and window',async()=>{
  const f = fixture(); f.select(await f.restore());
  const a = f.apply;
  for (const cut of [{...a,mode:'trial' as const},{...a,window:{start:1,end:2000}},
    {...a,scope:hash('changed command')},{...a,helper:hash('changed helper')},{...a,policy:hash('different policy')},
    {...a,release:hash('different release')},{...a,old:{...a.old,[f.next.hub]:hash('different build')}}]) {
    await expect(f.checkTrial(cut)).rejects.toThrow();
  }
  for (const next of [{...f.next,archiveSha256:hash('other archive')},
    {...f.next,peers:f.next.peers.map(p=>({...p,core:'other'}))}]) {
    await expect(f.checkTrial({...a,approval:digest(next)},next)).rejects.toThrow();
  }
  writeFileSync(f.file,bytes({restored:true}));
  await expect(f.checkTrial(a)).rejects.toThrow();
});

test('a different pinned command is not a window-only change',async()=>{
  const f = fixture();
  const receipt = await f.restore();
  f.requestedContext.command = hash('replacement');
  f.select(receipt);
  await expect(f.checkTrial()).rejects.toThrow();
});

test('a settled terminal retry reuses its immutable receipt',async()=>{
  const f = fixture();
  const first = await f.restore();
  expect(await f.restore()).toEqual(first);
  expect(f.launched.size).toBe(8);
});

test('unsettled and irreversible actions block even the first arm',async()=>{
  const f = fixture();
  const target = f.driver.run.targets[0];
  target.history = [{intent:{target:target.target,action:hash('intent'),step:'stop'},intentAt:1,revision:1,ordinal:1,nonce:id(99),result:null}];
  await expect(f.restore()).rejects.toThrow();
  const entry = target.history[0];
  entry.intent.step = 'install';
  entry.result = {...entry.intent,kind:'success',digest:hash('install')};
  await expect(f.restore()).rejects.toThrow();
  expect(f.effects).toEqual(['plan','settled']);
});

test('no restart if a site armed the wrong loader',async()=>{
  const f = fixture(); f.fault.drift='loader';
  await expect(f.restore()).rejects.toThrow();
  expect(f.launched.size).toBe(0);
});

test('mismatched launch-file binding cannot pass verification',async()=>{
  const f = fixture(); f.fault.drift='binding';
  await expect(f.restore()).rejects.toThrow();
  expect(f.normal.size).toBe(0);
});

test('retargeting a receipt to a different observation fails even with a new outer hash',async()=>{
  const f = fixture();
  const first = await f.restore();
  const doc = JSON.parse(readFileSync(f.file,'utf8'));
  doc.restored[0].observation.ref.artifact.sha256 = hash('unrelated');
  const replacement = bytes(doc);
  writeFileSync(f.file,replacement);
  f.select({...first,artifact:{...first.artifact,bytes:replacement.length,sha256:hash(replacement)}});
  await expect(f.checkTrial()).rejects.toThrow();
});

test('a successful trial cannot authorize its own attempt',async()=>{
  const f = fixture();
  const artifact = await f.restore();
  const apply = {...f.apply,attempt:f.approval.attempt,approval:f.driver.cut.approval};
  f.next.attempt = apply.attempt;
  f.select(artifact);
  await expect(f.checkTrial(apply,f.approval)).rejects.toThrow();
});

test('an approval cannot claim a different core from the pinned scope',async()=>{
  const f = fixture();
  f.approval.peers[0].core = 'wrong';
  f.driver.cut.approval = digest(f.approval);
  await expect(f.restore()).rejects.toThrow();
  expect(f.launched.size).toBe(0);
});

test('site attestation requires an independent final readback and binds the local restore root',async()=>{
  const f=fixture(), receipt=await f.restore(), machine=f.driver.sites[2], action=hash('restore:'+machine);
  const {run}=f.driver.run.spec;
  const site={root:f.root,agentDir:f.root,runDir:join(f.root,'roam/deploy/runs'),machine,role:'box' as const};
  const data=readFileSync(f.file);
  const final=JSON.parse(data.toString()).restored[2].observation as Pin;
  const read=()=>f.driver.read(machine,final.ref);
  const args={site,action,receipt,data,run,specSha256:f.driver.run.specSha256,cut:f.driver.cut,generation:2,expiresAt:2000};
  await expect(attestTrialRoot(args,async()=>null)).rejects.toThrow('trial-attestation-missing');
  const first=await attestTrialRoot(args,read), second=await attestTrialRoot(args,read);
  expect(first.pin.ref.from).toEqual({action,run,slot:'act'});
  expect(second.pin).toEqual(first.pin);
  expect(second.observation.from.slot).not.toEqual(first.observation.from.slot);
  await expect(attestTrialRoot(args,async()=>Buffer.from('{}'))).rejects.toThrow();
});

test('eight-site journal replays stops, settlement, backup and lost restore replies before completion',async()=>{
  const f=fixture(), {sites,cut}=f.driver, {spec:initial,directory}=f.driver.run;
  const spec:MigrationSpec={...initial,version:3,cut,cutPin:{attempt:cut.attempt,sha256:digest(cut),bytes:bytes(cut).length},
    generations:Object.fromEntries(sites.map(m=>[m,2]))};
  const base:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal}),
    verify:()=>true,beforeIntent:async()=>false};
  const s=trialJournal(spec,base),{log}=s;
  const replay=()=>replayMigration(structuredClone(log),spec,base,directory);
  const policyIO:TrialPolicyIO={
    async current(state){return {revision:state.revision,specSha256:state.specSha256,revoked:state.events.some(e=>e.kind==='revoke-permits')};},
    async now(){return 1000+log.revision;},async refresh(_state,pin){return structuredClone(pin);},
    async revoke(){throw Error('unexpected revoke');},async revokeJournal(){throw Error('unexpected revoke');},
  };
  s.stop();
  const parent=s.begin('prepare');
  for (const verb of ['db:settle','db:inventory','db:backup-a'] as const) for (const m of sites) s.child(parent,m,verb);
  s.child(parent,spec.hub,'pin:backup-a');s.child(parent,spec.hub,'db:sync');
  for (const sample of [0,1]) for (const m of sites) s.child(parent,m,'db:streams',sample);
  for (const m of sites) s.child(parent,m,'db:inventory',1);
  for (const m of sites) s.child(parent,m,'db:backup-b');
  s.child(parent,spec.hub,'pin:backup-b');
  for (const m of sites) s.child(parent,m,'db:collect');
  const plan=s.proof('plan',spec.hub,s.child(parent,spec.hub,'db:plan'));
  const planBytes=await f.driver.read(spec.hub,f.plan.ref);
  plan.ref.artifact=f.plan.ref.artifact;
  const planResult=log.journal.at(-2)!.event;
  if (planResult.kind!=='result' || !planResult.pin) throw Error('plan fixture');
  planResult.pin=plan; f.plan.ref=plan.ref;f.records.set(canonicalJson(plan),planBytes);
  s.add({kind:'finish',action:parent,pin:plan});s.add({kind:'revoke-permits'});
  for (const m of sites) {const action=s.begin('restore',m);if (m===spec.hub) f.at.action=action;}
  const site=(machine:string)=>({machine,role:machine===spec.hub?'hub' as const:'box' as const,root:f.root,agentDir:f.root,runDir:join(f.root,'roam/deploy/runs')});
  const {restore,ports:policy}=productionJournalBindings(base,policyIO,{
    driver:async state=>({...f.driver,run:{...state,outcome:'active' as const},cold:async()=>{throw Error();},inputs:async()=>{throw Error();},
      hubAct:async()=>{throw Error();},observe:async()=>{throw Error();}}),
    roster:async()=>f.roster,
    async settle(){return {pending:0,launchesRevoked:true,syncRevoked:true};},
    async dispatch(_state,root,op){
      const m=root.intent.target;
      switch(op.step){
        case 'resume':return f.ports.restore(m);
        case 'restart':return f.ports.restart(m,op.row);
        case 'verify':return f.ports.verify(m,op.launches);
        case 'finish':await f.ports.normal(m,op.proof);return op.proof;
      }
    },
    async attest(st,root,receipt){
      const m=root.intent.target;
      return attestTrialRoot({site:site(m),action:root.intent.action,receipt,data:readFileSync(join(directory,f.at.action,'act','trial.json')),
        run:spec.run,specSha256:st.specSha256,cut,generation:2,expiresAt:2000},pin=>f.driver.read(m,pin.ref));
    },
    async read(m,ref){return ref.artifact.name==='trial.json' || ref.artifact.name.startsWith('restored')?readFileSync(join(directory,ref.from.action,ref.from.slot,ref.artifact.name)):f.driver.read(m,ref);},
  });
  const rows=log.journal.splice(0);log.revision=0;
  for (const row of rows) {
    const e=row.event;
    if (e.kind==='intent' || e.kind==='child' || e.kind==='begin') {
      const state=replay();
      expect(await policy.beforeIntent(state,e,state.lastAt),`intent ${log.revision}`).toBe(true);
    }
    log.journal.push(row);log.revision++;
    if (e.kind==='intent' || e.kind==='child' || e.kind==='begin') {
      const recovered=replay();
      expect(recovered.revision).toBe(log.revision);
      if (e.kind==='child') expect(recovered.children.at(-1)?.result).toBeNull();
    }
  }
  for (const lost of ['arm3','launch2','finish5','open6','normal7']) {
    f.fault.after=lost;
    await expect(restore(replay(),plan,f.at.action)).rejects.toThrow('lost reply');
  }
  const proofs=await restore(replay(),plan,f.at.action);
  expect(proofs).toHaveLength(8);
  for (const proof of proofs) s.add(proof);
  for (const proof of proofs) s.add({kind:'finish',action:proof.pin.ref.from.action,pin:proof.pin});
  s.add({kind:'close',outcome:'trial-complete'});
  expect(replay().outcome).toBe('trial-complete');
  expect(f.effects.filter(e=>e.startsWith('launch'))).toEqual([1,2,3,4,5,6,7,0].map(i=>`launch${i}`));
});
