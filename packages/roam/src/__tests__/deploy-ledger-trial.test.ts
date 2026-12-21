import { piSessionId } from "./deploy-session-fixture";
import {nativeFixture} from './deploy-native-fixture';
import {scopePolicy} from '../deploy-hub-enrollment';
import {helperPins} from './deploy-helper-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import * as hubStages from '../deploy-hub-stage';
import { dirname } from 'node:path';
import { runDeploy } from '../deploy-cli';
import { retainedRunCut, saveDeployApproval } from '../deploy-approve';
import { describeCutScope } from '../deploy-cut-approval';
import { sessionDigest } from '../deploy-preflight';
import { recordIO } from '../fleet-record';
import * as routes from '../deploy-route';
import { bindRetirement, composeTrial, snapshotTrial, type TrialCompositionIO } from '../deploy-trial-compose';
import type { ComposedSite } from '../deploy-compose';
import { actionId, artifactPath, type WireReceipt, type Site } from '../deploy-wire';
import { retireStep } from '../deploy-retirement';
import type { Driver as JournalDriver } from '../deploy-driver';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { workerPins } from '../fleet-record';
import { canonicalJson, type Artifact, type Session } from '../deploy-wire';
import { trialSuccessors, readTrialEvidence, requireTrial, restoreTrial, type RestorePorts } from '../deploy-ledger-trial';
import { trialJournal } from './deploy-ledger-journal-fixture';
import type { TrialPolicyIO } from '../deploy-ledger-policy';
import { productionJournalBindings } from '../deploy-ledger-production';
import { migrationActions, migrationOrdinal, replayMigration, type MigrationSpec, type MigrationPorts } from '../fleet-migration';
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
    home:{machine,sessionId:piSessionId(i+20),epoch:3,role:i?'ordinary':'controller',owner:{pid:71,birth:'old'},build:`abc1234@2025-05-01T00:00:00.000Z v1.2.${i}`},
    kind:'managed',launcher:'herdr-pane',uid:1,createdAt:100,boot:'boot-1',core:`core${i}`,terminal:`old${i}`,
    cwd:'/work',file:`/private/${i}.jsonl`,provider:'p',model:'m',thinking:'high',
  }));
  const approval:Approval = {version:1,attempt:run,archiveSha256:hash('tgz'),manifestSha256:hash('manifest'),
    platformsSha256:hash('platforms'),hub,controller:roster[0].home.sessionId,peers:sites.slice(1).map((uuid,i)=>({uuid,core:roster[i+1].core}))};
  const scope:ScopeDocument = {cohort:sites.map((id,i)=>({id,core:roster[i].core})),
    limits:Object.fromEntries(sites.map(id=>[id,{partBytes:1048576,planBytes:1048576}])),release:hash('candidate'),old,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(sites,hash('helper')),policy:hash('policy'),window:{start:1,end:2000}};
  const context:Context = {controller:approval.controller,router:roster[0].home.sessionId,command:hash('cli'),successor:null};
  const requestedContext = {...context};
  const cut:Driver['cut'] = {id:'ledger-v15',mode:'trial',attempt:approval.attempt,approval:digest(approval),old,
    scope:digest(scope),release:hash('candidate'),helperManifestSha256:'a'.repeat(64),helper:helperPins(sites,hash('helper')),policy:hash('policy'),environment,window:{start:1,end:2000}};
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
    return {artifact:{name,sha256:name==='wrapper.js'?wrapper:hash(name+i),bytes:123},from:{run,action:hash(name+i),
      slot:name==='wrapper.js' && fault.drift==='wrapper-origin'?`observe-${'a'.repeat(32)}`:'act'}};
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
      const replay={originalSha256:hash(session),launchSha256:hash('stop'+session),address:owner.terminal,created_ms:owner.createdAt,
        added:{SPIDER_DEPLOY_LAUNCH_FILE:join(directory,from.action,'act',`launch-${'1'.repeat(32)}.token`),SPIDER_HERDR_HANDOFF_FILE:join(directory,from.action,'act','handoff.json')}};
      const launch = pin(i,'launch',{...base(i),owner,transcript,originalSha256:fault.drift==='argv'?hash('changed'):replay.originalSha256,
        bound:{replay,launch:ref('launch-0.json'),binding:fault.drift==='binding'?{...ref('binding.json'),from:{...from,action:hash('other')}}:ref('binding.json'),run,generation:2,session,pid:71,birth:'new',boot:row.boot,wrapperSha256:wrapper},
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
  expect(trialSuccessors(f.root,evidence.receipt,f.next.hub,evidence.cut.policy)).toMatchObject([
    {saved:{terminal:'old0'},owner:{terminal:'new0',home:{owner:{pid:71,birth:'new'}}}},
  ]);
  const forged={...artifact,artifact:{...artifact.artifact,sha256:hash('substitute')}};
  expect(()=>trialSuccessors(f.root,forged,f.next.hub,evidence.cut.policy)).toThrow();
  expect(evidence.cut.mode).toBe('trial');
  expect(evidence.scope.window).toEqual({start:1,end:2000});
});

test('unlatched apply recovery shares partial restoration but cannot issue a trial certificate',async()=>{
  const f=fixture(),cut=f.driver.cut;
  cut.mode='apply';
  const header:MigrationSpec={...f.driver.run.spec,version:3,cut,cutPin:{attempt:cut.attempt,sha256:hash('cut'),bytes:1},
    generations:Object.fromEntries(f.driver.sites.map(site=>[site,2]))};
  const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal}),
    verify:()=>true,beforeIntent:async()=>true,confirmedRevocations:()=>f.driver.sites};
  const journal=trialJournal(header,ports);journal.pause();
  const stopped=f.roster[2].home,action=actionId(header.run,stopped.machine,'stop',digest(header),3),effect={target:stopped.machine,step:'stop' as const,session:stopped.sessionId,action};
  journal.add({kind:'intent',...effect,inputsSha256:header.releaseSha256});journal.add({kind:'success',...effect,digest:header.releaseSha256});
  journal.add({kind:'revoke-permits'});
  const state=replayMigration(journal.log,header,ports,f.driver.run.directory);
  f.driver.run=state as unknown as typeof f.driver.run;f.stopped.clear();f.stopped.add(2);
  const ref=await f.restore(false);
  expect(ref.artifact.name).toBe('apply-restore.json');
  expect([...f.launched.keys()]).toEqual([2]);
  const body=JSON.parse(readFileSync(join(f.driver.run.directory,f.at.action,'act','apply-restore.json'),'utf8'));
  expect(body.recovery.outcome).toBe('apply-restored');
  f.select(ref);await expect(f.checkTrial()).rejects.toThrow();
});

test('replay rejects changing the kind of wrapper evidence',async()=>{
  const f=fixture(),first=await f.restore();
  f.fault.drift='wrapper-origin';
  await expect(f.restore()).rejects.toThrow('trial-evidence-invalid');
  f.fault.drift='';
  expect(await f.restore()).toEqual(first);
  expect(f.launched.size).toBe(8);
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
    {...a,scope:hash('changed command')},{...a,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(a.old),hash('changed helper'))},{...a,policy:hash('different policy')},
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
  const base:MigrationPorts={confirmedRevocations:()=>sites,actionId:(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal}),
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


test('replay stops probes in policy order, preserves ordinary order and waits for peers before the controller',()=>{
  const f=fixture(),{sites,cut}=f.driver,{spec:initial}=f.driver.run;
  const [controller,peer]=initial.homes;
  const homes=[controller,...[31,32,33,34].map(pid=>({...peer,machine:initial.hub,sessionId:piSessionId(pid),owner:{pid,birth:'old'}})),peer];
  const spec:MigrationSpec={...initial,version:3,cut,homes,quiesceFirst:[piSessionId(34),piSessionId(32)],
    cutPin:{attempt:cut.attempt,sha256:digest(cut),bytes:bytes(cut).length},generations:Object.fromEntries(sites.map(m=>[m,2]))};
  const ports:MigrationPorts={actionId:(...args)=>digest(args),verify:()=>true,beforeIntent:async()=>true};
  const journal=trialJournal(spec,ports);journal.pause();
  const observed=structuredClone(homes);
  function actions(){
    const state=replayMigration(journal.log,spec,ports);
    return migrationActions(state,observed,state.lastAt);
  }
  function stop(session:string){
    const next=actions().find(a=>a.session===session)!;
    expect(next).toMatchObject({step:'stop',session});
    const effect={step:'stop' as const,session,target:next.target,action:next.operationId};
    journal.add({kind:'intent',...effect,inputsSha256:spec.releaseSha256});
    journal.add({kind:'success',...effect,digest:spec.releaseSha256});
    observed.find(h=>h.sessionId===session)!.owner=null;
  }
  for(const n of [34,32,31,33])stop(piSessionId(n));
  expect(actions().map(a=>a.session)).toEqual([peer.sessionId]);
  stop(peer.sessionId);
  expect(actions().map(a=>a.session)).toEqual([controller.sessionId]);
});

test('approved eight-site trial settles a lost child reply and restores once through the composed journal',async()=>{
  const f=fixture('isolated'), {root,roster,approval}=f, {sites,cut}=f.driver, {directory,spec:initial}=f.driver.run;
  const {run,hub}=initial, {peers,controller,archiveSha256,manifestSha256,platformsSha256}=approval;
  onTestFinished(()=>{vi.restoreAllMocks();});
  vi.spyOn(Date,'now').mockReturnValue(1500);
  vi.spyOn(recordIO,'sample').mockResolvedValue({at:1500,mono:1500,up:1500,boot:id(100)});
  const file=join(root,'release.tgz'), source=join(root,'scope.json'), cohort=sites.map((_,i)=>`site-${i}`);
  const entries=[{kind:'absent-registration'}], protect=bytes([]), counts={absent:1,stub:0,legacy:0,staleBinding:0,orphanBinding:0};
  const probe={session:roster[1].home.sessionId,command:{path:'/opt/bin/idle',argv:[],sha256:hash('probe')},timeoutMs:5000,deferMs:20000,maxDefers:2};
  const policy={v:2,machines:Object.fromEntries(sites.map((m,i)=>[m,{platform:!i?'darwin':'linux',arch:!i?'arm64':'x64',native:nativeFixture(!i),nodePath:'/node',restarters:idleRestarters(),reserveBytes:1,roots:{approved:[root],transcripts:[],state:[],formerWriters:[]},
    ...(i===1?{quiesce:[probe]}:{}),
    managers:[{kind:i?'systemd':'launchd',id:i?'spider-roam-supervisor-v0.service':'com.spider.roam.hub-v0',owner:501,route:{coreId:roster[i].core,socket:'/fixture/core.sock'}}]}]))};
  const policyFile=join(root,'roam/deploy/cut-inputs',`${digest(policy)}.json`);
  mkdirSync(dirname(policyFile),{mode:0o700,recursive:true});writeFileSync(policyFile,bytes(policy),{mode:0o600});
  const scope={machines:sites.map((id,i)=>({id,core:roster[i].core,build:cut.old[id]})),controller,router:piSessionId(31),command:hash('command'),
    successor:null,helperManifestSha256:cut.helperManifestSha256,helper:cut.helper,policy:digest(policy),release:cut.release,environment:cut.environment,
    limits:Object.fromEntries(sites.map(m=>[m,{partBytes:1000,planBytes:2000}])),
    retire:{[hub]:{expectSha256:digest(entries),protectSha256:hash(protect),counts}}};
  writeFileSync(source,bytes(scope),{mode:0o600});
  // The approved launch must still fit the 60s startup margin at the fixture clock (1500).
  const window={start:1,end:65000};
  const {scopeSha256,contextSha256}=describeCutScope(scope,window);
  const args=['--scope-sha256',scopeSha256,'--context-sha256',contextSha256,'--environment','isolated','--window-start','1','--window-end',String(window.end)];
  const release={archiveSha256,releaseSha256:cut.release,build:fixtureBuild.join('\n'),schema:15,pi:'1.2.3',readyAt:1,lockSha256:hash('lock')};
const fixtureOwner={async checkLaunch(){},async ownerOperation(){return 'trial' as const;},trial:{
  async bindings():Promise<never>{throw Error('not launched');},async pipeline():Promise<never>{throw Error('not launched');},
  async retirementFiles():Promise<never>{throw Error('not launched');},
}};
  const cli={out:()=>{},err:()=>{}};
  expect(await runDeploy(root,['--approve',file,'--decision','D1','--migration','ledger-v15','--mode','trial','--scope',source,...args],cli,{
    async approveRelease(_file,_root,_io,{migration}) {
      return saveDeployApproval(root,{archiveSha256,manifestSha256,platformsSha256,hub,peers,controller,cohort,releaseSha256:cut.release,
        operation:'trial',migration},()=>run);
    },
  })).toBe(0);
  approval.attempt=run;
  expect(await runDeploy(root,['--release',file,'--migration','ledger-v15','--trial',...args],cli,{
    ...fixtureOwner,readRelease:async()=>release,enrollment:async()=>({hub,peers,cohort}),cacheInputs:async()=>file,
    async launchDeploy(_,start){expect(start).toEqual({approval,release});return {run,cli:'resume'};},
  })).toBe(3);
  const retained=retainedRunCut(root,approval);
  Object.assign(cut,retained.cut);
  const map=<T>(fn:(m:string,i:number)=>T)=>Object.fromEntries(sites.map((m,i)=>[m,fn(m,i)]));
  const pins=workerPins(run,initial.workers), members=new Map<string,ComposedSite>();
  const evidence=new Map<string,Buffer>(), receipts=new Map<string,WireReceipt>();
  const put=(name:string,data:Buffer)=>{mkdirSync(dirname(name),{recursive:true,mode:0o700});writeFileSync(name,data,{mode:0o600});};
  const over=structuredClone(policy);
  over.machines[sites[1]].quiesce![0].maxDefers=4;
  put(join(dirname(policyFile),`${digest(over)}.json`),bytes(over));
  expect(()=>scopePolicy(root,hub,{...retained.scope,policy:digest(over)})).toThrow(/quiesce/);
  const launched:string[]=[],refresh:string[]=[],revoked:string[]=[];
  for (const [i,machine] of sites.entries()) {
    const base=i?join(root,machine):root;
    const site:Site={machine,role:i?'box':'hub',root:base,agentDir:base,runDir:join(base,'roam/deploy/runs')};
    const workerSha256=pins.workers[machine];
    const stage={archiveSha256,workerSha256,node:{path:'/node',sha256:hash('node')},manifest:{from:pins.bootstrap[machine],artifact:{name:'tree.json',bytes:1,sha256:workerSha256}}};
    const route:routes.DeployRoute={...deployFakes().route,
      async transfer(direction,run,action,slot,ref,file){
        const remote=artifactPath(site,run,action,slot,ref.name);
        if (direction==='put') put(remote,readFileSync(file)); else put(file,readFileSync(remote));
      },
      async startJob(_,q){
        const slot=q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`;
        const save=(name:string,data:Buffer)=>{put(artifactPath(site,run,q.action,slot,name),data);return {name,bytes:data.length,sha256:hash(data)};};
        const extra:Artifact[]=[], common={version:1,run,action:q.action,inputsSha256:q.inputsSha256};
        let result:unknown={...common,mode:'skip'};
        const name=q.verb==='catalog:retire'?'retirement.json':q.verb==='db:settle'?'settlement.json':'backup-a.json';
        if (q.verb!=='catalog:retire') result={...common,verb:q.verb,held:[]};
        else if (!i && q.role==='act') {
          const plan={entries,protection:{sha256:hash(protect)}}, planSha256=digest(plan);
          const data=bytes({version:1,state:'prepared',digest:planSha256,plan,post:{},binding:{run,action:q.action,inputsSha256:q.inputsSha256,
            expectSha256:digest(entries),protectSha256:hash(protect)}});
          const audit=save('retire-audit.json',data);extra.push(audit);
          result={...common,mode:'retire',planSha256,counts,audit:{bytes:data.length,sha256:hash(data),parts:[audit]}};
        }
        const output=q.role==='act'?bytes(result):readFileSync(artifactPath(site,run,q.action,'act',name));
        const facts={run,parent:q.parent,step:q.step,verb:q.verb,revision:q.revision,ordinal:q.ordinal,inputsSha256:q.inputsSha256,outputSha256:hash(output)};
        const claim=Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+'\n');
        const artifacts=q.role==='act'?[save('claim.json',claim),save(name,output),...extra]:[save('observation.json',bytes({request:q,boot:'test',facts}))];
        if (q.role==='act') launched.push(machine);
        receipts.set(q.action+slot,{version:1,run,role:q.role,action:q.action,machine,nonce:q.nonce,workerSha256,boot:'test',outcome:'success',effectSha256:hash(claim),artifacts});
        return {state:'unknown',reason:'pending'};
      },
      async readReceipt(_,q,slot){return {state:'receipt',receipt:receipts.get(q.action+slot)!};},
    };
    members.set(machine,{core:roster[i].core,peer:null,route:i?route:null,ctx:{site,stage,verify:async()=>({ok:true}),local:i?null:route}});
  }
  const snapshots=map(m=>({from:{run,action:'snapshot' as const,slot:`observe-${m.replaceAll('-','')}`},artifact:{name:'snapshot.json',bytes:1,sha256:hash(m)}}));
  const facts:Record<string,import('../deploy-snapshot').SnapshotFacts>=map((m,i)=>({restarters:idleRestarters(),writers:{formerWritersSha256:hash(m),pins:[]},homes:[roster[i].home],settingsSha256:hash(m),rosterSha256:sessionDigest([roster[i]]),policySha256:cut.policy,deployPolicySha256:cut.policy,
    configSha256:hash('config'),loader:'/loader',loaderSha256:hash('loader'),activeBuild:release.build,activeCli:'/fixture/pkg/dist/roam/cli.mjs',activeSha256:hash('cli'),
    jobs:[i ? {mode:'supervisor-v0' as const,label:'spider-roam-supervisor-v0.service',definitionSha256:hash('unit'),node:'/fixture/node',path:'/bin',active:false as const,pid:null,birth:null}
      : {mode:'hub-v0' as const,label:'com.spider.roam.hub-v0',definitionSha256:hash('unit'),node:'/fixture/node',path:'/bin',active:true as const,pid:12,birth:'birth'}],
    managerInventory:{platform:i?'linux':'darwin',uid:501,route:{coreId:roster[i].core,socket:'/fixture/core.sock'},
      listed:[i?'spider-roam-supervisor-v0.service':'com.spider.roam.hub-v0'],units:[]},
    roots:{roots:['/fixture','/private'],formerWriters:[],transcriptRoots:['/private'],state:[]},
    rootIdentities:[{path:'/fixture',dev:'1',ino:'2'},{path:'/private',dev:'1',ino:'3'}],
    installed:{packageDir:'/fixture/pkg',treeSha256:cut.old[m],archiveSha256:hash('old'),bundleSha256:hash('bundle'),publishedSha256:hash('publication'),
      handler:{node:'/fixture/node',entry:'/fixture/pkg/dist/roam/cli.mjs',nodeSha256:hash('node'),entrySha256:hash('cli')}},
    staticInspection:{version:'1.2.3',entry:'/fixture/pkg/dist/roam/cli.mjs',entrySha256:hash('cli'),node:'/fixture/node',nodeSha256:hash('node'),
      nodeVersion:'v22.19.0',exit:0,stdoutSha256:hash('v22.19.0\n')},
    shim:{mode:'active',path:'/loader',dev:'1',ino:'2',fileMode:0o600,sha256:hash('loader')},
  }));
  const stages=map(m=>({from:{run,action:'stage' as const,slot:`observe-${hash(m).slice(0,32)}`},artifact:{name:'stage.json',bytes:1,sha256:hash(m)},receipt:{name:'receipt.json',bytes:2,sha256:hash(m+'receipt')}}));
  vi.spyOn(hubStages,'stageSite').mockImplementation(async (_,__,m)=>({ref:stages[m]}) as Awaited<ReturnType<typeof hubStages.stageSite>>);
  vi.spyOn(hubStages,'checkedSiteStage').mockImplementation(async (_,__,m)=>({ref:stages[m],generation:2}) as Awaited<ReturnType<typeof hubStages.checkedSiteStage>>);
  const start=vi.spyOn(routes,'snapshotSite').mockImplementation(async(_,__,m)=>{
    put(join(directory,`snapshot-${m}.json`),bytes(snapshots[m]));
    if (m===sites[3]) throw Error('lost snapshot');
    return snapshots[m];
  });
  vi.spyOn(routes,'snapshotInputs').mockResolvedValue({snapshots,facts});
  const owner={approval,release,retained,pins,sites:members,archive:file,platforms:new Map<string,string>(),
    index:{version:1 as const,archiveSha256,manifestSha256,lockSha256:release.lockSha256,platforms:[],compatibility:[]}};
  await expect(snapshotTrial(root,owner,map(()=>2))).rejects.toThrow('lost snapshot');
  const header=await snapshotTrial(root,owner,map(()=>2)), {spec}=header;
  expect(spec.quiesceFirst).toEqual([probe.session]);
  expect(spec.homes).toEqual(roster.map(row=>row.home));
  expect(start).toHaveBeenCalledTimes(8);
  const uploads=bindRetirement(owner,async machine=>{
    expect(machine).toBe(hub);
    return {expect:bytes(entries),protect};
  });
  const unused=async():Promise<never>=>{throw Error('unexpected effect');};
  const io:TrialCompositionIO={verify:()=>true,check:async()=>{},cold:unused,plan:unused,observe:unused,
    confirmedRevocations:()=>revoked,
    async stopProof(state,machine,role){
      const action=state.targets.find(t=>t.target===machine)!.history.at(-1)!.intent.action;
      const pin={machine,ref:{from:{run,action,slot:'act'},artifact:{name:'proof.json',sha256:digest([action,'act']),bytes:1}}};
      return {kind:'proof',role,pin,observation:{...pin.ref,from:{run,action,slot:`observe-${'2'.repeat(32)}`}},expiresAt:2000};
    },
    retirement:{scope:()=>retained.scope,read:(spec,m,ref)=>evidence.get(canonicalJson({machine:m,ref}))??uploads.authority.read(spec,m,ref)},
    async target(state,member){
      const {site}=member.ctx,m=site.machine,i=sites.indexOf(m);
      const materialize=async(pin:Pin)=>{
        const {from,artifact}=pin.ref;put(artifactPath(site,run,from.action,from.slot,artifact.name),await f.driver.read(m,pin.ref));return pin;
      };
      return {
        async refresh(pin){refresh.push(m);return pin;},async revoke(){revoked.push(m);},roster:()=>[roster[i]],
        async settle(){return {pending:0,launchesRevoked:true,syncRevoked:true};},
        async dispatch(_,op){
          switch(op.step){
            case 'resume':return materialize(await f.ports.restore(m));
            case 'restart': {
              const pin=await materialize(await f.ports.restart(m,op.row));
              if (i===2) throw Error('lost reply');
              return pin;
            }
            case 'verify':return materialize(await f.ports.verify(m,op.launches));
            case 'finish':await f.ports.normal(m,op.proof);return op.proof;
          }
        },
        attest:(root,receipt,data)=>attestTrialRoot({site,action:root.intent.action,receipt,data,run,specSha256:state.specSha256,
          cut,generation:2,expiresAt:2000},pin=>f.driver.read(m,pin.ref)),
      };
    },
  };
  const compose=()=>composeTrial(header,members,io);
  let trial=compose();
  await trial.record.open();
  const scenario=trialJournal(spec,trial.ports),{log}=scenario;
  const saveLog=()=>{
    for (const row of log.journal) {
      row.at=row.mono=row.up=1500;
      if (row.event.kind==='proof') row.event.expiresAt=row.event.role==='permit'?cut.window.end:2000;
    }
    put(join(directory,'fleet.json'),bytes(log));
  };
  scenario.stop();
  const parent=scenario.begin('prepare');
  const later=log.journal.splice(log.journal.findLastIndex(r=>r.event.kind==='intent' && r.event.step==='stop'));
  log.revision=log.journal.length;saveLog();
  for (const row of later) {
    const e=row.event;
    if (e.kind==='proof') continue;
    if (e.kind==='begin') {
      expect(await trial.journal.stopProofs!(await trial.journal.fleet.openRun(directory))).toBe(true);
      log.revision=(await trial.record.read()).revision;
    }
    await trial.record.append(log.revision++,e);
  }
  expect([...refresh].sort()).toEqual(sites);
  const approved=await uploads.inputs(hub);
  const d:JournalDriver={...f.driver,cold:unused,hubAct:unused,observe:unused,
    async inputs(target,verb,doc){
      const data=bytes(doc),artifact={name:'inputs.json',sha256:hash(data),bytes:data.length};
      const key={machine:target,ref:{artifact,from:{run,action:digest({run,parent,target,verb,artifact}),slot:'inputs'}}};
      evidence.set(canonicalJson(key),data);
      return (await trial.journal.inputs(parent,target,verb,data)).ref;
    },
    async effect(target,verb,ref){
      const child={parent,target,verb,input:{machine:target,ref},inputsSha256:ref.artifact.sha256,step:'prepare' as const,sample:0};
      const {action,fresh}=await trial.journal.intent(child),member=members.get(target)!;
      if (fresh) await trial.journal.dispatch(child,action,member);
      if (fresh && target===hub && verb==='catalog:retire') throw Error('lost retirement reply');
      return (await trial.journal.settle(child,action,member.route,member.ctx)).ref;
    },
  };
  Object.assign(log,JSON.parse(readFileSync(join(directory,'fleet.json'),'utf8')));
  const lists=new Map<string,Pin>();
  for(const [verb,sample] of [['db:settle',0],['db:list',0],['db:settle',1]] as const) for(const target of sites) {
    const ordinal=migrationOrdinal('prepare',verb,sample),action=trial.ports.actionId(parent,target,verb,log.specSha256,ordinal);
    const data=bytes(verb==='db:list'?{version:1,verb}:sample===0?{version:1,verb,scope:'global'}:{version:1,verb,scope:'stores',input:lists.get(target)!.ref});
    const input={machine:target,ref:{artifact:{name:'inputs.json',bytes:data.length,sha256:hash(data)},from:{run,action:hash(target+verb+sample),slot:'inputs'}}};
    evidence.set(canonicalJson(input),data);
    scenario.add({kind:'inputs',parent,verb,pin:input});
    scenario.add({kind:'reserve',parent,target,step:'prepare',verb,input,inputsSha256:hash(data),ordinal,sample,action});
    scenario.add({kind:'child',action});
    const pin={machine:target,ref:{from:{run,action,slot:'act'},artifact:{name:verb==='db:list'?'paths.json':'settlement.json',bytes:1,sha256:hash(action)}}};
    if(verb==='db:list') lists.set(target,pin);
    scenario.add({kind:'result',action,outcome:'success',pin,observation:{...pin.ref,from:{run,action,slot:`observe-${action.slice(0,32)}`}}});
  }
  saveLog();
  await expect(retireStep(hub,d,approved)).rejects.toThrow('lost retirement reply');
  trial=compose();
  await retireStep(hub,d,approved);
  await retireStep(sites[1],d,await uploads.inputs(sites[1]));
  expect(launched).toEqual(sites.slice(0,2));
  Object.assign(log,JSON.parse(readFileSync(join(directory,'fleet.json'),'utf8')));
  // The other six identical remote skips are stored receipts. Replay verifies each input and target.
  for (const target of sites.slice(2)) {
    const verb='catalog:retire',ordinal=migrationOrdinal('prepare',verb,0);
    const data=bytes({version:1,verb,mode:'skip'}),action=trial.ports.actionId(parent,target,verb,log.specSha256,ordinal);
    const input={machine:target,ref:{artifact:{name:'inputs.json',bytes:data.length,sha256:hash(data)},from:{run,action:hash(target),slot:'inputs'}}};
    evidence.set(canonicalJson(input),data);
    scenario.add({kind:'inputs',parent,verb,pin:input});
    scenario.add({kind:'reserve',parent,target,step:'prepare',verb,input,inputsSha256:hash(data),ordinal,sample:0,action});
    scenario.add({kind:'child',action});
    const pin={machine:target,ref:{from:{run,action,slot:'act'},artifact:{name:'retirement.json',bytes:1,sha256:hash(action)}}};
    scenario.add({kind:'result',action,outcome:'success',pin,observation:{...pin.ref,from:{run,action,slot:`observe-${action.slice(0,32)}`}}});
  }
  for (const m of sites) scenario.child(parent,m,'db:inventory');
  for (const verb of ['db:backup-a'] as const) {
    for (const m of sites.slice(1)) scenario.child(parent,m,verb);
    saveLog();
    const output=await d.effect(hub,verb,await d.inputs(hub,verb,{version:1,verb}));
    expect(output.artifact.name).toBe('backup-a.json');
    Object.assign(log,JSON.parse(readFileSync(join(directory,'fleet.json'),'utf8')));
  }
  scenario.child(parent,hub,'pin:backup-a');scenario.child(parent,hub,'db:sync');
  for (const sample of [0,1]) for (const m of sites) scenario.child(parent,m,'db:streams',sample);
  for (const m of sites) scenario.child(parent,m,'db:inventory',1);
  for (const m of sites) scenario.child(parent,m,'db:backup-b');
  scenario.child(parent,hub,'pin:backup-b');
  for (const m of sites) scenario.child(parent,m,'db:collect');
  const plan=scenario.proof('plan',hub,scenario.child(parent,hub,'db:plan'));
  const planBytes=await f.driver.read(hub,f.plan.ref);
  plan.ref.artifact=f.plan.ref.artifact;f.plan.ref=plan.ref;
  const result=log.journal.at(-2)!.event;
  if (result.kind!=='result'||!result.pin) throw Error('plan missing');
  result.pin=plan;
  put(join(directory,plan.ref.from.action,'act',plan.ref.artifact.name),planBytes);
  scenario.add({kind:'finish',action:parent,pin:plan});saveLog();
  const resume=async()=>{
    const {journal}=compose(),run=await journal.fleet.openRun(directory);
    f.at.action=await journal.begin(run,'restore');
    await journal.restore(run,plan,f.at.action);
    await journal.close(await journal.fleet.openRun(directory),'trial-complete');
  };
  await expect(resume()).rejects.toThrow('lost reply');
  await resume();
  expect([...revoked].sort()).toEqual(sites);
  expect((await compose().record.read()).outcome).toBe('trial-complete');
  expect(f.effects.filter(e=>e.startsWith('launch'))).toEqual([1,2,3,4,5,6,7,0].map(i=>`launch${i}`));
});
