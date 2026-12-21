import {executeTrialActor} from '../deploy-ledger-restore';
import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { applyJournal } from "../deploy-ledger-conversion";
import { createCommitApply } from "../deploy-ledger-intent";
import { completedUnit } from "../deploy-ledger-receipts";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { captureReadback, pinReadback } from "../fleet-observe";
import { pinnedRequest } from "../fleet-step";
import { bindMigrationJournal, driverJournal, type DriverEffects } from "../fleet-driver-journal";
import { bindTrialPolicy } from "../deploy-ledger-journal-bindings";
import * as journalBindings from '../deploy-ledger-journal-bindings';
import * as ledgerPolicy from '../deploy-ledger-policy';
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { actionId, canonicalJson, strictFleetJson, type Phase } from "../deploy-wire";
import { eligible as compatibleGrant, openRun, transition, workerPins, type FleetSpec } from "../fleet-record";
import { nextActions } from "../fleet-order";
import * as migration from '../fleet-migration';
import * as recovery from '../deploy-recovery-roster';
import * as siteEvidence from '../deploy-ledger-site-evidence';
import { withApplyRestoreWorker } from '../deploy-trial-worker';
import { recoveryRoster } from '../deploy-recovery-roster';
import type { ProcessSnapshot } from '../deploy-processes';
import type { Session, Site } from '../deploy-wire';
import { backupProducers, currentHead, migrationJournal, migrationOrdinal, replayMigration, revokeJournal, trialView, validMigrationSpec,
  type MigrationSpec, type MigrationLog, type MigrationEvent, type MigrationPorts, type ChildVerb, type Pin } from "../fleet-migration";

vi.mock(import("@spider/herdr/sessions/id-lock"), async original => ({ ...await original(), localBootId: async () => "00000000-0000-4000-8000-000000000009" }));
vi.mock(import("../../../subagents/src/process-identity.js"), async original => ({ ...await original(), processStartTime: () => "birth" }));

const uuid = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const sha = (x:unknown) => createHash("sha256").update(canonicalJson(x)).digest("hex");
const machines = Array.from({length:8},(_,i) => uuid(i+1)), hub = machines[0]!, run = uuid(20), attempt = uuid(21);
const map = <T>(f:(m:string,i:number)=>T):Record<string,T> => Object.fromEntries(machines.map((m,i)=>[m,f(m,i)]));
const digest = sha("release"), workers = map(m => sha(m));
const base:FleetSpec = {version:2,hub,run,machines,build:fixtureBuild,readyAt:1000,schema:1,runtime:"node",drainBudgetMs:120000,
  archiveSha256:digest,releaseSha256:digest,rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,...workerPins(run,workers),
  homes:[hub,hub,machines[1]!].map((machine,i)=>({machine,sessionId:piSessionId(30+i),owner:{pid:i+1,birth:"birth"},epoch:i,role:"ordinary",build:"old"}))};
const spec:MigrationSpec = {...base,version:3,schema:15,generations:map((_,i)=>i+1),cutPin:{attempt,sha256:sha("retained"),bytes:42},
  cut:{id:"ledger-v15",mode:"trial",attempt,approval:sha("approval"),scope:sha("scope"),release:digest,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,digest),policy:digest,
    window:{start:1000,end:Number.MAX_SAFE_INTEGER},environment:"isolated"}};
const ports:MigrationPorts = {
  actionId:(parent,machine,verb,inputSha256,ordinal) => sha({parent,machine,verb,inputSha256,ordinal}),
  verify:()=>true, beforeIntent:async()=>true, confirmedRevocations:()=>machines,
};
const clock = (at:number) => ({at,mono:at,up:at,boot:uuid(100)});
const pin = (machine:string,action:string,slot="act"):Pin => ({machine,ref:{from:{run,action,slot},artifact:{name:"proof.json",sha256:sha([action,slot]),bytes:1}}});
const observation = (machine:string,action:string,id="1") => pin(machine,action,`observe-${id.repeat(32)}`).ref;

// Build real journal rows independently of the scheduler so bad prefixes can be replayed too.
function scenario(header = spec) {
  const log:MigrationLog = {spec:header,specSha256:sha(header),revision:0,start:clock(1000),journal:[]};
  const ordinals = map(()=>0), last = map(()=>"");
  function add(event:MigrationEvent) {
    const revision = ++log.revision;
    log.journal.push({...clock(1000+revision),event,...(["intent","begin","child"].includes(event.kind)?{nonce:uuid(100+revision)}:{})});
  }
  function root(target:string,step:Phase,session?:string) {
    const action = actionId(run,target,step,log.specSha256,ordinals[target]++);
    const effect = {target,step,action,...(session?{session}:{})};
    add({kind:"intent",...effect,inputsSha256:digest});
    add({kind:"success",...effect,digest});
    last[target] = action;
  }
  function proof(role:"permit"|"cold"|"plan"|"restored",target:string,action=last[target]!) {
    const p = pin(target,action);
    add({kind:"proof",role,pin:p,observation:observation(target,action,role==="cold"?"2":"1"),expiresAt:Number.MAX_SAFE_INTEGER});
    return p;
  }
  function pause() {
    for (const step of ["preflight","stage","pause"] as const) for (const m of machines) root(m,step);
    for (const m of machines) add({kind:"permit",pin:proof("permit",m)});
  }
  function stop() {
    pause();
    for (const h of base.homes) root(h.machine,"stop",h.sessionId);
    for (const m of machines) proof("cold",m);
  }
  function begin(step:"prepare"|"restore"|"convert"|"ready",target=hub) {
    const action = ports.actionId(run,target,step,log.specSha256,ordinals[target]++);
    add({kind:"begin",step,target,action});
    return action;
  }
  function child(parent:string,target:string,verb:ChildVerb,sample=0,step:"prepare"|"convert"="prepare") {
    const ordinal = migrationOrdinal(step,verb,sample), input = pin(target,last[target]!);
    const inputsSha256 = input.ref.artifact.sha256;
    const action = ports.actionId(parent,target,verb,log.specSha256,ordinal);
    add({kind:"reserve",parent,target,verb,step,input,inputsSha256,sample,ordinal,action});
    add({kind:"child",action});
    add({kind:"result",action,outcome:"success",pin:pin(target,action),observation:observation(target,action)});
    return action;
  }
  function prepare() {
    stop();
    const parent = begin("prepare");
    for (const m of machines) child(parent,m,"db:settle");
    for (const m of machines) child(parent,m,"db:inventory");
    for (const m of machines) child(parent,m,"db:backup-a");
    child(parent,hub,"pin:backup-a");
    child(parent,hub,"db:sync");
    for (const pass of [0,1]) for (const m of machines) child(parent,m,"db:streams",pass);
    for (const m of machines) child(parent,m,"db:inventory",1);
    for (const m of machines) child(parent,m,"db:backup-b");
    child(parent,hub,"pin:backup-b");
    for (const m of machines) child(parent,m,"db:collect");
    const plan = proof("plan",hub,child(parent,hub,"db:plan"));
    if (header.cut.mode==="apply") for (const m of machines) child(parent,m,"db:distribute");
    add({kind:"finish",action:parent,pin:plan});
    return plan;
  }
  function complete() {
    prepare();
    add({kind:"revoke-permits"});
    for (const m of machines) {
      const action = begin("restore",m);
      add({kind:"finish",action,pin:proof("restored",m,action)});
    }
    add({kind:"close",outcome:"trial-complete"});
    return log;
  }
  return {log,add,root,pause,stop,begin,child,prepare,complete,last};
}
const replay = (log:MigrationLog) => replayMigration(log,spec,ports);

test("trial stop grants refresh all permits under the journal policy",async()=>{
  const s=scenario();s.pause();
  for (const {event} of s.log.journal) if ((event.kind==='proof' && event.role==='permit') || event.kind==='permit') event.pin.ref.artifact.name='ledger-permit.json';
  const state=replayMigration(s.log,spec,ports), checked:string[]=[];let revoked=0;
  const bound=bindTrialPolicy(ports,{async stopDriver(){return {run:state,sites:machines,async check(){},stopSet:{async refresh(pin){checked.push(pin.machine);return pin;},async revoke(){revoked++;}}};},
    async authorizePin(){return true;},async authorize(){return true;}});
  const target=base.homes[0]!,event={kind:'intent' as const,target:target.machine,step:'stop' as const,session:target.sessionId,action:sha('new-stop'),inputsSha256:digest};
  expect(await bound.beforeIntent(state,event,1000+s.log.revision)).toBe(true);
  expect(checked.sort()).toEqual([...machines].sort());expect(revoked).toBe(0);
  const denied=bindTrialPolicy(ports,{async stopDriver(){return {run:state,sites:machines,async check(){},stopSet:{async refresh(){throw Error('expired');},async revoke(){revoked++;}}};},
    async authorizePin(){return true;},async authorize(){return true;}});
  expect(await denied.beforeIntent(state,event,1000+s.log.revision)).toBe(false);expect(revoked).toBe(1);
});

test('trial policy admits a reserved settlement child after the stop barrier',async()=>{
  const s=scenario();s.stop();const parent=s.begin('prepare'),target=machines[0]!,ordinal=migrationOrdinal('prepare','db:settle',0);
  const input=pin(target,s.last[target]!),action=ports.actionId(parent,target,'db:settle',s.log.specSha256,ordinal);
  s.add({kind:'reserve',parent,target,verb:'db:settle',step:'prepare',input,inputsSha256:input.ref.artifact.sha256,sample:0,ordinal,action});
  const state=replay(s.log), policy=bindTrialPolicy(ports,{async stopDriver(){throw Error('unused');},async authorizePin(){return true;},async authorize(){return true;}});
  expect(await policy.beforeIntent(state,{kind:'child',action},1000+s.log.revision)).toBe(true);
});

test("an early durable revoke blocks every later stop while a post-plan revoke remains valid",()=>{
  const early=scenario();early.pause();early.add({kind:"revoke-permits"});
  const stopped=replay(early.log);expect(stopped.events.at(-1)?.kind).toBe("revoke-permits");
  expect(stopped.progress.plan).toBeNull();
  const home=base.homes[0]!;early.root(home.machine,"stop",home.sessionId);
  expect(()=>replay(early.log)).toThrow("record-invalid");
  const late=scenario();late.prepare();late.add({kind:"revoke-permits"});
  const saved=replay(late.log);expect(saved.progress.plan).not.toBeNull();expect(saved.events.at(-1)?.kind).toBe("revoke-permits");
  late.begin("restore");
  expect(()=>replayMigration(late.log,spec,{...ports,confirmedRevocations:undefined})).toThrow("record-invalid");
  expect(()=>replayMigration(late.log,spec,{...ports,confirmedRevocations:()=>machines.slice(1)})).toThrow("record-invalid");
  expect(()=>replayMigration(late.log,spec,{...ports,confirmedRevocations:()=>machines.map(()=>hub)})).toThrow("record-invalid");
  expect(()=>replayMigration(late.log,spec,{...ports,confirmedRevocations:(approved,request)=>{
    expect(approved).toEqual(spec);expect(request.sites.map(s=>s.machine)).toEqual(machines);
    expect(request.sites.every(s=>s.generation===spec.generations[s.machine] && /^[a-f0-9]{64}$/.test(s.pause))).toBe(true);
    return machines;
  }})).not.toThrow();
});

test("a retirement-aware run cannot bypass missing authorization or skip records",()=>{
  const header={...spec,retirement:1} as MigrationSpec;
  expect(validMigrationSpec(header)).toBe(true);
  const s=scenario(header);s.stop();const parent=s.begin("prepare");s.child(parent,hub,"db:settle");
  expect(()=>replayMigration(s.log,header,ports)).toThrow("record-invalid");
  const retirement={scope:()=>{throw Error("missing scope");},read:()=>{throw Error("missing input");}};
  expect(()=>replayMigration(s.log,header,{...ports,retirement})).toThrow("record-invalid");
});

test("global settle, list and stores settle precede every retirement or skip and inventory",async()=>{
  const expectBytes=Buffer.from(canonicalJson([{kind:"absent-registration"}])),protectBytes=Buffer.from("/protected\n");
  const byteHash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
  const scope={cohort:machines.map((id,i)=>({id,core:`core-${i}`})),limits:map(()=>({partBytes:1,planBytes:1})),release:digest,old:workers,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,digest),policy:digest,window:spec.cut.window,retire:{[hub]:{expectSha256:byteHash(expectBytes),protectSha256:byteHash(protectBytes),
      counts:{absent:1,stub:0,legacy:0,staleBinding:0,orphanBinding:0}}}};
  const header:MigrationSpec={...spec,retirement:1,cut:{...spec.cut,scope:sha(scope)}};
  const files=new Map<string,Buffer>();
  const mkref=(name:string,b:Buffer,slot:string,action:string)=>({artifact:{name,sha256:byteHash(b),bytes:b.length},from:{run,action,slot}});
  const er=mkref("expect.json",expectBytes,"in",sha("expect")),pr=mkref("protect.txt",protectBytes,"in",sha("protect"));
  files.set(canonicalJson(er),expectBytes);files.set(canonicalJson(pr),protectBytes);
  const auth={scope:()=>scope,read:(_spec:unknown,_target:string,ref:unknown)=>{const b=files.get(canonicalJson(ref));if(!b)throw Error("missing");return b;}};
  const checked={...ports,retirement:auth},s=scenario(header);s.stop();const parent=s.begin("prepare");
  const paths=new Map<string,ReturnType<typeof pin>>();
  function prepare(target:string,verb:'db:list'|'db:settle',sample:number) {
    const document=verb==='db:list'?{version:1,verb}:sample===0?{version:1,verb,scope:'global'}:{version:1,verb,scope:'stores',input:paths.get(target)?.ref};
    const body=Buffer.from(canonicalJson(document)),input={machine:target,ref:mkref('inputs.json',body,'inputs',sha([target,verb,sample]))};
    files.set(canonicalJson(input.ref),body);
    const ordinal=migrationOrdinal('prepare',verb,sample),action=ports.actionId(parent,target,verb,s.log.specSha256,ordinal);
    s.add({kind:'inputs',parent,verb,pin:input});
    s.add({kind:'reserve',parent,target,verb,step:'prepare',input,inputsSha256:input.ref.artifact.sha256,sample,ordinal,action});
    if (target===hub) expect(replayMigration(s.log,header,checked).planned.at(-1)?.action).toBe(action);
    s.add({kind:'child',action});
    if (target===hub) expect(replayMigration(s.log,header,checked).children.at(-1)?.result).toBeNull();
    const result=pin(target,action);
    if (verb==='db:list') {result.ref.artifact.name='paths.json';paths.set(target,result);}
    s.add({kind:'result',action,outcome:'success',pin:result,observation:observation(target,action)});
    if (target===hub) expect(replayMigration(s.log,header,checked).children.at(-1)?.result?.outcome).toBe('success');
  }
  for (const m of machines) prepare(m,'db:settle',0);
  for (const m of machines) prepare(m,'db:list',0);
  for (const m of machines) prepare(m,'db:settle',1);
  const beforeRetire=structuredClone(s.log);
  s.child(parent,hub,'db:inventory');expect(()=>replayMigration(s.log,header,checked)).toThrow();
  Object.assign(s.log,beforeRetire);
  for (const [i,target] of machines.entries()) {
    const doc=target===hub?{version:1,verb:"catalog:retire",mode:"retire",expect:er,protect:pr}:{version:1,verb:"catalog:retire",mode:"skip"};
    const body=Buffer.from(canonicalJson(doc)),input={machine:target,ref:mkref("inputs.json",body,"inputs",sha(`input-${i}`))};
    files.set(canonicalJson(input.ref),body);
    const verb="catalog:retire" as ChildVerb,ordinal=migrationOrdinal("prepare",verb,0),action=ports.actionId(parent,target,verb,s.log.specSha256,ordinal);
    s.add({kind:"inputs",parent,verb,pin:input});
    s.add({kind:"reserve",parent,target,verb,step:"prepare",input,inputsSha256:input.ref.artifact.sha256,sample:0,ordinal,action});
    const state=replayMigration(s.log,header,checked);
    const policy=bindTrialPolicy(checked,{async stopDriver(){throw Error("unused");},async authorizePin(){return true;},async authorize(){return true;}});
    expect(await policy.beforeIntent(state,{kind:"child",action},1000+s.log.revision)).toBe(true);
    const result=pin(target,action);result.ref.artifact.name="retirement.json";
    s.add({kind:"child",action});s.add({kind:"result",action,outcome:"success",pin:result,observation:observation(target,action)});
  }
  const state=replayMigration(s.log,header,checked);
  expect(state.children.filter(child=>child.verb==="catalog:retire")).toHaveLength(8);
  expect(state.children.filter(child=>child.target===hub).map(child=>child.ordinal)).toEqual([9,14,15,13]);
  expect(trialView(state).trial.children.map(child=>child.child.verb)).toEqual(['db:settle','db:list','db:settle','catalog:retire'].flatMap(verb=>Array(8).fill(verb)));
  const reordered=structuredClone(s.log),first=reordered.journal.findIndex(r=>r.event.kind==='inputs');
  const moved=reordered.journal.splice(first+3*8*4,4);reordered.journal.splice(first+2*8*4,0,...moved);
  reordered.journal.forEach((row,i)=>Object.assign(row,clock(1001+i)));
  expect(()=>replayMigration(reordered,header,checked)).toThrow('record-invalid');
  const wrongResult=structuredClone(s.log),last=wrongResult.journal.at(-1)!.event;
  if(last.kind!=="result" || last.outcome!=="success") throw Error("fixture");
  last.pin.ref.artifact.name="other.json";
  expect(()=>replayMigration(wrongResult,header,checked)).toThrow("record-invalid");
  files.set(canonicalJson(pr),Buffer.from("changed"));
  expect(()=>replayMigration(s.log,header,checked)).toThrow("record-invalid");
  expect(()=>replayMigration(s.log,header,ports)).toThrow("record-invalid");
});

test("trial slots are fixed and disjoint even when providers reuse sample zero",()=>{
  const verbs = ["db:inventory","db:backup-a","db:sync","db:streams","db:streams","db:inventory","db:backup-b","db:collect","db:plan","db:settle","pin:backup-a","pin:backup-b"] as const;
  expect(verbs.map((v,i)=>migrationOrdinal("prepare",v,i===4||i===5?1:0))).toEqual([0,1,2,3,4,5,6,7,8,9,10,11]);
  expect(()=>migrationOrdinal("prepare","db:inventory",2)).toThrow();
});

test("round trips the complete journal and materializes distinct trial revisions and only real backup producers",()=>{
  const log = scenario().complete(), state = replayMigration(strictFleetJson(Buffer.from(canonicalJson(log))),spec,ports);
  expect(state.outcome).toBe("trial-complete");
  expect(state.targets.every(t=>t.next==="restored")).toBe(true);
  const view = trialView(state), j = view.trial;
  expect(j.cut).toEqual(spec.cut);
  expect(j.generations).toEqual(spec.generations);
  expect(j.workers).toEqual(workers);
  expect(j.bindings).toHaveLength(24+3+1+8);
  expect(j.events.filter(e=>e.kind==="restored")).toHaveLength(8);
  expect(j.children.map(c=>c.child)).toEqual(j.planned);
  expect(j.children.every(c=>c.result?.kind==="success" && c.child.verb.startsWith("db:"))).toBe(true);
  const revisions = [...j.events,...j.proofs,...j.children,...view.targets.flatMap(t=>t.history)].map(e=>e.revision);
  expect(new Set(revisions).size).toBe(revisions.length);
  const backups = backupProducers(state);
  expect(backups).toHaveLength(16);
  expect(backups.every(b=>b.action===b.ref.from.action && b.machine===j.children.find(c=>c.action===b.action)?.child.target)).toBe(true);
});

for (const start of [0,80,160,240]) test(`crash replay retains pending identities and never grants past a prefix at ${start}`,()=>{
  const log = scenario().complete();
  for (let i=start;i<=Math.min(start+79,log.revision);i++) {
    const prefix = {...log,journal:log.journal.slice(0,i),revision:i};
    const state = replay(prefix);
    expect(state.revision).toBe(i);
    expect(state.outcome).toBe(i===log.revision?"trial-complete":"active");
    const last = prefix.journal.at(-1)?.event;
    if (last?.kind==="child") expect(state.children.at(-1)).toMatchObject({action:last.action,result:null,revision:i});
    if (last?.kind==="begin") expect(state.roots.at(-1)?.intent.action).toBe(last.action);
    if (last?.kind==="intent") expect(state.targets.find(t=>t.target===last.target)?.next).toBe("observe");
  }
});

test("a pause, unresolved stop, missing empty-site cold proof or expired proof cannot release prepare",()=>{
  const s = scenario(); s.stop(); s.begin("prepare");
  expect(replay(s.log).roots.at(-1)?.intent.step).toBe("prepare");
  for (const end of [64,65,69,77]) {
    const journal = [...s.log.journal.slice(0,end),s.log.journal.at(-1)!];
    expect(()=>replay({...s.log,journal,revision:journal.length})).toThrow();
  }
  const proof = s.log.journal.at(-2)!.event;
  if (proof.kind!=="proof") throw Error();
  proof.expiresAt = s.log.journal.at(-2)!.at;
  expect(()=>replay(s.log)).toThrow();
});

test("trial refuses write verbs, a second prepare, forged slots, early backup, and missing producer evidence",()=>{
  const s = scenario(); s.stop(); const parent = s.begin("prepare"); s.child(parent,hub,"db:settle");
  expect(replay(s.log).children).toHaveLength(1);
  expect(()=>backupProducers(replay(s.log))).toThrow();
  const first = s.log.journal.at(-3)!.event;
  for (const verb of ["db:apply","db:export","db:proof","db:committed","db:distribute","db:repeat","db:preflight","seal","convert","install","publish"]) {
    const copy = structuredClone(s.log);
    Object.assign(copy.journal.at(-3)!.event,{verb,action:ports.actionId(parent,hub,verb as ChildVerb,sha(spec),9)});
    expect(()=>replay(copy)).toThrow();
  }
  const prefix = structuredClone(s.log);
  Object.assign(prefix.journal.at(-3)!.event,{ordinal:0});
  expect(()=>replay(prefix)).toThrow();
  for (const change of [()=>s.add(first),()=>s.begin("prepare"),()=>s.child(parent,hub,"db:backup-a"),()=>s.root(hub,"install"),()=>s.begin("convert")]) {
    const revision = s.log.revision;
    change(); expect(()=>replay(s.log)).toThrow();
    s.log.journal.length = s.log.revision = revision;
  }
});

test("the seal binds mode, attempt, workers, generations and exact cohort; unverified evidence holds",()=>{
  const s = scenario(); s.stop();
  expect(replay(s.log).spec).toEqual(spec);
  for (const changed of [{...spec,cut:{...spec.cut,mode:"apply" as const}},{...spec,generations:map(()=>0)},
    {...spec,cutPin:{...spec.cutPin,attempt:uuid(90)}},{...spec,workers:map(()=>digest)},{...spec,machines:machines.slice(1)}]) {
    expect(()=>replay({...s.log,spec:changed,specSha256:sha(changed)})).toThrow();
  }
  expect(()=>replayMigration(s.log,spec,{...ports,verify:(_s,row)=>row.event.kind!=="proof"})).toThrow();
});

test("durable append reopens an interrupted root without a second dispatch; v2 cannot read or advance v3",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const journal = migrationJournal(dir,spec,ports);
  const state = await journal.open();
  const actions = journal.fleet.nextActions(state,base.homes,state.lastAt);
  expect(actions).toHaveLength(8);
  const event = {kind:"intent",step:"preflight",target:hub,action:actions[0]!.operationId,inputsSha256:digest} as const;
  const pending = await journal.fleet.transition(dir,0,event);
  const recovered = await migrationJournal(dir,spec,ports).fleet.openRun(dir);
  expect(recovered.targets).toEqual(pending.targets);
  expect(recovered.targets[0]!.next).toBe("observe");
  expect(nextActions(recovered,base.homes,recovered.lastAt)).toEqual([]);
  expect(compatibleGrant(recovered.spec,recovered.targets,recovered.targets[1]!)).toBeUndefined();
  const q = pinnedRequest(recovered,actions[0]!);
  const nonce = await pinReadback(dir,q);
  const observed = await captureReadback(dir,q,nonce,Buffer.from(canonicalJson({request:{...q,role:"observe",nonce},boot:"boot-1",
    facts:{run,step:q.step,revision:q.revision,settingsSha256:digest,rosterSha256:digest,compatible:true}})));
  expect(observed.facts.specSha256).toBe(sha(spec));
  await expect(journal.fleet.transition(dir,0,event)).rejects.toThrow();
  await expect(openRun(dir)).rejects.toThrow();
  await expect(transition(dir,1,event)).rejects.toThrow();
  await expect(migrationJournal(dir,{...spec,generations:map(()=>9)},ports).open()).rejects.toThrow();
  expect(await readFile(join(dir,"spec.json"),"utf8")).toBe(canonicalJson(spec));
});

test.each(["throw","allow"] as const)("a failed stop records revocation under the held lock and survives reopening (%s)",async decision=>{
  const dir=await mkdtemp(join(tmpdir(),"migration-revoke-"));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s=scenario();s.pause();await seed(dir,s.log);
  let journal:ReturnType<typeof migrationJournal>,inside=false;
  journal=migrationJournal(dir,spec,{...ports,beforeIntent:async(state,event)=>{
    if(event.kind!=="intent" || event.step!=="stop") return true;
    inside=true;expect(await currentHead(journal)).toEqual({revision:state.revision,specSha256:state.specSha256,revoked:false});
    await Promise.all([revokeJournal(journal,state),revokeJournal(journal,state)]);
    expect(await currentHead(journal)).toEqual({revision:state.revision+1,specSha256:state.specSha256,revoked:true});
    if (decision==="throw") throw Error("site-revocation-unconfirmed");
    return true; // A late or mistaken allow cannot overwrite the revocation.
  }});
  const before=await journal.open(),op=journal.fleet.nextActions(before,base.homes,before.lastAt).find(a=>a.step==="stop")!;
  expect(op).toBeDefined();const event={kind:"intent" as const,step:"stop" as const,target:op.target,session:op.session,action:op.operationId,inputsSha256:digest};
  await expect(journal.fleet.transition(dir,before.revision,event)).rejects.toThrow();expect(inside).toBe(true);
  const reopened=migrationJournal(dir,spec,ports),after=await reopened.open();
  expect(await currentHead(reopened)).toEqual({revision:before.revision+1,specSha256:before.specSha256,revoked:true});
  expect(after.events.filter(e=>e.kind==="revoke-permits")).toHaveLength(1);
  expect(after.targets.flatMap(t=>t.history).some(e=>e.intent.step==="stop")).toBe(false);
  await expect(reopened.fleet.transition(dir,after.revision,event)).rejects.toThrow();
});

test("worker death after revocation cannot publish the proposed stop",async({onTestFinished})=>{
  const dir=await mkdtemp(join(tmpdir(),"migration-revoke-crash-"));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s=scenario();s.pause();await seed(dir,s.log);
  const journal=migrationJournal(dir,spec,ports),before=await journal.open();
  const op=journal.fleet.nextActions(before,base.homes,before.lastAt).find(a=>a.step==="stop")!;expect(op).toBeDefined();
  const event={kind:"intent" as const,step:"stop" as const,target:op.target,session:op.session,action:op.operationId,inputsSha256:digest};
  const script=String.raw`
    import {createServer} from 'vite';
    const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);
    const {dir,spec,event,revision}=JSON.parse(Buffer.concat(chunks).toString());
    const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,watch:null},ssr:{noExternal:['@spider/db-core','@spider/herdr']}});
    try {
      const {migrationJournal,currentHead,revokeJournal}=await server.ssrLoadModule('/packages/roam/src/fleet-migration.ts');
      let journal;const ports={actionId:()=>'',verify:()=>true,beforeIntent:async(state,q)=>{
        if(q.kind!=='intent'||q.step!=='stop')return true;
        if((await currentHead(journal)).revoked)process.exit(41);
        await revokeJournal(journal,state);
        if(!(await currentHead(journal)).revoked)process.exit(42);
        process.kill(process.pid,'SIGKILL');
      }};
      journal=migrationJournal(dir,spec,ports);await journal.fleet.transition(dir,revision,event);process.exitCode=43;
    } catch(error){console.error(String(error));process.exitCode=44;}finally{await server.close();}
  `;
  const child=spawn(process.execPath,["--input-type=module","-e",script],{cwd:process.cwd(),stdio:["pipe","ignore","pipe"]});
  onTestFinished(async()=>{if(child.exitCode===null && child.signalCode===null){child.kill("SIGKILL");await once(child,"exit");}});
  let stderr="";child.stderr.on("data",data=>{stderr+=String(data).slice(0,4096);});
  const exited=once(child,"exit");child.stdin.end(JSON.stringify({dir,spec,event,revision:before.revision}));
  const [code,signal]=await exited;expect([code,signal],stderr).toEqual([null,"SIGKILL"]);
  const recovered=await migrationJournal(dir,spec,ports).open();
  expect(recovered.revision).toBe(before.revision+1);expect(recovered.events.at(-1)?.kind).toBe("revoke-permits");
  expect(recovered.targets.flatMap(t=>t.history).some(e=>e.intent.step==="stop")).toBe(false);
  await expect(journal.fleet.transition(dir,recovered.revision,event)).rejects.toThrow();
});

test("compatible v2 stays readable but cannot contain a cut or start prepare",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"compatible-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const state = await openRun(dir,base);
  await expect(openRun(dir,{...base,...{cut:spec.cut}})).rejects.toThrow();
  await expect(transition(dir,0,{kind:"intent",step:"prepare" as Phase,target:hub,action:digest})).rejects.toThrow();
  expect(await openRun(dir)).toEqual(state);
});

async function seed(dir:string,log:MigrationLog) {
  await writeFile(join(dir,"spec.json"),canonicalJson(log.spec),{flag:"wx",mode:0o600});
  await writeFile(join(dir,"fleet.json"),canonicalJson(log),{flag:"wx",mode:0o600});
}

test("restart after reservation or lost child reply never redispatches or consumes another input",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s = scenario(); s.stop();
  await seed(dir,s.log);
  let grant = false;
  const journal = migrationJournal(dir,spec,{...ports,beforeIntent:async(state,event)=>{
    if (event.kind!=="child") return true;
    expect(trialView(state).trial.planned).toHaveLength(1);
    return grant;
  }});
  const parent = await journal.begin(await journal.open(),"prepare");
  expect(await journal.begin(await journal.read(),"prepare")).toBe(parent);
  const input = pin(hub,sha("settle inputs"),"inputs");
  input.ref.artifact.name = "inputs.json";
  await journal.append((await journal.read()).revision,{kind:"inputs",parent,verb:"db:settle",pin:input});
  expect(journal.pending(parent,hub)).toEqual({verb:"db:settle",pin:input});
  const child = {parent,target:hub,step:"prepare",verb:"db:settle",input,inputsSha256:input.ref.artifact.sha256,sample:0} as const;
  await expect(journal.intent(child)).rejects.toThrow();
  const reserved = await journal.read();
  expect(reserved.children).toHaveLength(0);
  expect(reserved.planned).toHaveLength(1);
  grant=true;
  const saved = await journal.intent(child);
  expect(journal.pending(parent,hub)).toBeNull();
  expect(saved).toEqual({fresh:true,ordinal:9,action:ports.actionId(parent,hub,"db:settle",sha(spec),9)});
  const again = migrationJournal(dir,spec,ports);
  expect(await again.intent(child)).toEqual({...saved,fresh:false});
  await expect(again.intent({...child,input:pin(hub,digest)})).rejects.toThrow();
  const result = {kind:"result",action:saved.action,outcome:"success",pin:pin(hub,saved.action),observation:observation(hub,saved.action)} as const;
  const settled = await again.append(reserved.revision+1,result);
  expect(await again.append(reserved.revision+1,result)).toEqual(settled);
  expect(await again.intent(child)).toEqual({...saved,fresh:false});
  expect((await again.read()).children).toHaveLength(1);
  const reopened = await again.fleet.openRun(dir);
  expect(again.producers(reopened)).toContainEqual(result.pin);
  expect(await again.firstApply(reopened)).toBeNull();
  const copy = pin(machines[1]!,sha("transfer"),"in");
  copy.ref.artifact = result.pin.ref.artifact;
  await again.append(reopened.revision,{kind:"transfer",parent,source:result.pin,pin:copy});
  expect(again.producers(reopened)).toContainEqual(copy);
  const changed = pin(machines[1]!,sha("different"),"in");
  await expect(again.append(reopened.revision+1,{kind:"transfer",parent,source:result.pin,pin:changed})).rejects.toThrow();
});

test("all stream samples precede the second inventory and no early success releases backup B",()=>{
  const s = scenario(); s.prepare();
  const start = s.log.journal.findIndex(r=>r.event.kind==="reserve" && r.event.verb==="db:streams");
  const journal = s.log.journal.filter((_,i)=>i<start || i>=start+3);
  expect(()=>replay({...s.log,journal,revision:journal.length})).toThrow();
});

test("the last session cannot start before all peer adoptions",()=>{
  const apply:MigrationSpec = {...spec,homes:spec.homes.map((h,i)=>i===0?{...h,role:"controller"}:h),cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const parent = s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:repeat",i,"convert");
  s.child(parent,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:preflight",i,"convert");
  s.child(parent,hub,"db:apply",0,"convert");
  s.add({kind:"finish",action:parent,pin:null});
  function phase(target:string,step:Phase,session?:string){
    const ordinal=s.log.journal.filter(r=>r.event.kind==='intent' && r.event.target===target).length;
    const action=actionId(run,target,step,s.log.specSha256,ordinal);
    const row={target,step,action,...(session?{session}:{})};
    s.add({kind:'intent',...row,inputsSha256:digest});s.add({kind:'success',...row,digest});
  }
  for(const m of [...machines.slice(1),hub]){phase(m,"install");phase(m,"verify");}
  const ready=ports.actionId(run,hub,"ready",s.log.specSha256,s.log.journal.filter(r=>r.event.kind==='intent' && r.event.target===hub || r.event.kind==='begin').length);
  s.add({kind:"begin",action:ready,target:hub,step:"ready"});
  s.add({kind:"finish",action:ready,pin:null});
  for(const m of machines)phase(m,"resume");
  for(const m of machines)phase(m,"health");
  const ordinary=base.homes[1].sessionId;
  phase(hub,"restart",ordinary);phase(hub,"adoption",ordinary);
  const last=base.homes[0].sessionId;
  const copy=structuredClone(s.log);
  phase(hub,"restart",last);
  expect(()=>replayMigration(s.log,apply,ports)).toThrow();
  Object.assign(s.log,copy);
  for(const m of machines.slice(1)) {
    const session=base.homes.find(h=>h.machine===m)?.sessionId;
    phase(m,"restart",session);phase(m,"adoption",session);
  }
  const ordinal=s.log.journal.filter(row=>row.event.kind==="intent" && row.event.target===hub).length;
  const action=actionId(run,hub,"restart",s.log.specSha256,ordinal);
  s.add({kind:"intent",target:hub,step:"restart",session:last,action,inputsSha256:digest});
  expect(replayMigration(s.log,apply,ports).targets[0].history.at(-1)?.intent.session).toBe(last);
});

test("completion requires the observed producer and exact transfer in this apply",()=>{
  const apply:MigrationSpec = {...spec,cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const parent = s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:repeat",i,"convert");
  s.child(parent,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:preflight",i,"convert");
  const machine=machines[1],unit={machine,id:"a",pass:"base",files:["file"],proofs:[],exports:[],requires:[]} as const;
  s.child(parent,machine,"db:apply",0,"convert");
  const action=s.child(parent,machine,"db:committed",0,"convert");
  const data=Buffer.from(canonicalJson({version:1,unit:unit.id,machine,plan:digest,files:[{path:"file",status:"committed"}]}));
  const source=pin(machine,action);
  source.ref.artifact={name:"local.json",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")};
  Object.assign(s.log.journal.at(-1)!.event,{pin:source});
  const copy=pin(hub,sha("transfer"),"in");copy.ref.artifact=source.ref.artifact;
  s.add({kind:"transfer",parent,source,pin:copy});
  const state=replayMigration(s.log,apply,ports);
  expect(completedUnit(state,parent,copy,data,unit,digest)).toBe(unit.id);
  for(const change of [{run:uuid(77)},{slot:"act"},{action:sha("other")}]) {
    const forged={machine:hub,ref:{...copy.ref,from:{...copy.ref.from,...change}}};
    expect(()=>completedUnit(state,parent,forged,data,unit,digest)).toThrow("ledger-producer-missing");
  }
  expect(()=>completedUnit(state,parent,copy,data,{...unit,id:"b"},digest)).toThrow("ledger-completion-missing");
  expect(()=>completedUnit(state,parent,copy,data,unit,sha("other"))).toThrow("ledger-completion-missing");
});

test("first write reserves and latches in one revision and never redispatches",async()=>{
  const apply:MigrationSpec = {...spec,cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const parent = s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:repeat",i,"convert");
  s.child(parent,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:preflight",i,"convert");
  const dir=await mkdtemp(join(tmpdir(),"atomic-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const input=pin(hub,sha("first"),"inputs");input.ref.artifact.name="inputs.json";
  s.add({kind:"inputs",parent,verb:"db:apply",pin:input});
  await seed(dir,s.log);
  const answer=pin(hub,parent).ref;answer.artifact.name="cut-answer.json";
  const first={unit:"base",answer,plan:digest,firstApply:input.ref,
    child:{parent,target:hub,step:"convert",verb:"db:apply",inputsSha256:input.ref.artifact.sha256,ordinal:migrationOrdinal("convert","db:apply",0)}} as const;
  const sends:string[]=[];
  const sites=new Map([[hub,{core:"local",peer:null,route:null,ctx:{site:{...deployFakes().site,machine:hub,role:"hub" as const},
    stage:{archiveSha256:digest,workerSha256:workers[hub],node:{path:"/fixture/node",sha256:digest},manifest:pin(hub,parent).ref},
    verify:refuse,local:{startJob:refuse,readReceipt:refuse}}}]]);
  function open(crash:boolean){
    const record=migrationJournal(dir,apply,ports);
    const journal=driverJournal(record,{...effects,async dispatch(c){sends.push(c.action);},async settle(c){
      if(crash)throw Error("lost reply");
      return {kind:"result",action:c.action,outcome:"success",pin:pin(hub,c.action),observation:observation(hub,c.action)};
    }});
    return {record,adapter:applyJournal(record,journal,sites)};
  }
  const a=open(true),initial=await a.record.fleet.openRun(dir);
  const latched=await createCommitApply(a.adapter.record)(initial,first);
  expect(latched.revision).toBe(initial.revision+1);
  await expect(a.adapter.dispatchRecorded(latched,first)).rejects.toThrow("lost reply");
  const b=open(false),reopened=await b.record.fleet.openRun(dir);
  expect(b.adapter.record.inspect(reopened)).toEqual({kind:"latched",intent:first});
  const resumed=await b.adapter.settle({run:reopened,sites:machines,cut:apply.cut,effect:refuse,read:refuse,check:refuse,transfer:refuse});
  expect(resumed.state).toBe("settled");
  await expect(b.record.begin(resumed.run,"restore")).rejects.toThrow();
  expect(sends).toHaveLength(1);
});

test("apply keeps the first-write latch and rejects nonterminal child results",()=>{
  const apply:MigrationSpec = {...spec,cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const parent = s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:repeat",i,"convert");
  s.child(parent,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:preflight",i,"convert");
  const action = s.child(parent,hub,"db:apply",0,"convert");
  const event = s.log.journal.at(-1)!.event;
  for (const outcome of ["unknown", "unpublished"]) {
    Object.assign(event,{outcome,pin:null,observation:null});
    expect(()=>replayMigration(s.log,apply,ports),outcome).toThrow("record-invalid");
  }
  Object.assign(event,{outcome:"failed",pin:null,observation:null});
  const state = replayMigration(s.log,apply,ports);
  expect(state.firstApply).toEqual(pin(hub,s.last[hub]!));
  expect(state.children.at(-1)?.action).toBe(action);
  expect(state.outcome).toBe("blocked");
  expect(()=>trialView(state)).toThrow();
  s.add({kind:"finish",action:parent,pin:null});
  expect(()=>replayMigration(s.log,apply,ports)).toThrow();
});


test("migration requires schema 15 and rejects substituted generation, observation, and extra row fields",()=>{
  const s = scenario(); s.stop();
  const incompatible = {...spec,schema:14};
  expect(()=>replayMigration({...s.log,spec:incompatible,specSha256:sha(incompatible),journal:[],revision:0},incompatible,ports)).toThrow();
  const proof = s.log.journal.at(-1)!.event;
  if (proof.kind!=="proof") throw Error();
  for (const patch of [{generation:42},{observation:proof.pin.ref},{role:"permit"},{unused:1}]) {
    const copy = structuredClone(s.log);
    Object.assign(copy.journal.at(-1)!.event,patch);
    expect(()=>replay(copy),JSON.stringify(patch)).toThrow();
  }
});

test("per-owner scheduler retains the original hub owner until each stop settles",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s = scenario(); s.pause(); s.root(hub,"stop",base.homes[0]!.sessionId);
  await seed(dir,s.log);
  const j = migrationJournal(dir,spec,ports);
  const run = await j.fleet.openRun(dir);
  const observed = base.homes.map((h,i)=>i===0?{...h,owner:null}:h);
  expect(j.fleet.nextActions(run,observed,run.lastAt).find(a=>a.target===hub)).toMatchObject({step:"stop",session:base.homes[1]!.sessionId});
  expect(j.fleet.nextActions(run,base.homes,run.lastAt).some(a=>a.target===hub)).toBe(false);
  expect(j.fleet.nextActions(run,observed,run.lastAt).some(a=>a.step==="install")).toBe(false);
});


const refuse = async():Promise<never>=>{throw Error("unexpected effect");};
const effects:DriverEffects = {check:refuse,read:refuse,restore:refuse,revoke:refuse,copy:refuse,inputs:refuse,cold:refuse,
  observe:refuse,dispatch:refuse,settle:refuse,plan:refuse};

test("driver records the mapped slot once and settles a lost reply without dispatch",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s = scenario(); s.stop(); const parent = s.begin("prepare");
  await seed(dir,s.log);
  const journal = migrationJournal(dir,spec,ports);
  let sent = 0;
  const bound:DriverEffects = {...effects,async dispatch(saved) { expect(saved.ordinal).toBe(9); sent++; throw Error("lost reply"); },
    async settle(saved) { return {kind:"result",action:saved.action,outcome:"success",pin:pin(hub,saved.action),observation:observation(hub,saved.action)}; }};
  const driver = driverJournal(journal,bound);
  const request = {parent,step:"prepare",target:hub,verb:"db:settle",sample:0,input:pin(hub,s.last[hub]!),inputsSha256:null} as const;
  const grant = await driver.intent(request);
  expect(grant).toMatchObject({ordinal:9,fresh:true});
  const site:Parameters<typeof driver.dispatch>[2] = {ctx:{site:{...deployFakes().site,machine:hub,role:"hub"},
    stage:{archiveSha256:digest,workerSha256:workers[hub]!,node:{path:"/synthetic/node",sha256:digest},manifest:pin(hub,parent).ref},
    verify:refuse,local:{startJob:refuse,readReceipt:refuse}},route:null};
  await expect(driver.dispatch(request,grant.action,site)).rejects.toThrow("lost reply");
  const resumed = driverJournal(migrationJournal(dir,spec,ports),bound);
  expect(await resumed.intent(request)).toEqual({...grant,fresh:false});
  await expect(resumed.dispatch(request,grant.action,site)).rejects.toThrow();
  const pending=driverJournal(migrationJournal(dir,spec,ports),{...bound,async settle(saved){
    return {kind:'result',action:saved.action,outcome:'unpublished',pin:null,observation:null};
  }});
  const before=await readFile(join(dir,'fleet.json'));
  await expect(pending.settle(request,grant.action,null,{...site.ctx,local:null})).rejects.toThrow('child-port-unavailable');
  await expect(pending.settle(request,grant.action,null,site.ctx)).rejects.toThrow('child-pending');
  expect(await readFile(join(dir,'fleet.json'))).toEqual(before);
  const saved = await resumed.settle(request,grant.action,null,site.ctx);
  expect(saved).toEqual(pin(hub,grant.action));
  expect(sent).toBe(1);
  expect((await journal.read()).children[0]?.result?.outcome).toBe("success");
});

test("driver resumes the interrupted last restore and closes without repeating any earlier site",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const log = scenario().complete();
  log.journal.splice(-3); log.revision-=3;
  await seed(dir,log);
  const journal = migrationJournal(dir,spec,ports);
  const driver = driverJournal(journal,{...effects,async restore(state) {
    const missing = state.roots.filter(r=>r.intent.step==="restore" && !r.result);
    expect(missing).toHaveLength(1);
    return missing.map(({intent:{target,action}})=>({kind:"proof",role:"restored",pin:pin(target,action),observation:observation(target,action),expiresAt:Number.MAX_SAFE_INTEGER}));
  }});
  const state = await driver.fleet.openRun(dir);
  const parent = await driver.begin(state,"restore");
  const restored = await driver.restore(state,driver.progress(state).plan!,parent);
  expect(restored.map(p=>p.machine).sort()).toEqual(machines);
  await driver.finish(parent,"restore");
  await driver.close(await driver.fleet.openRun(dir),"trial-complete");
  expect((await journal.read()).outcome).toBe("trial-complete");
});


test("only verified replay can supply trial policy or plan backups, not a modified copy",()=>{
  const log = scenario().complete(), state = replay(log);
  const forged = structuredClone(state);
  forged.spec.generations = map(()=>999);
  expect(()=>trialView(forged)).toThrow();
  expect(()=>backupProducers(forged)).toThrow();
  log.spec = {...spec,cut:{...spec.cut,mode:"apply"}};
  expect(trialView(state).trial.cut).toEqual(spec.cut);
});

test("an apply cut cannot skip distribution, repeated planning or cohort preflight",()=>{
  const apply:MigrationSpec = {...spec,cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const action = s.begin("convert");
  s.child(action,hub,"db:preflight",0,"convert");
  expect(()=>replayMigration(s.log,apply,ports)).toThrow();
});

test("a child cannot consume a descriptor attributed to an unrecorded producer",()=>{
  const s = scenario(); s.stop(); const parent = s.begin("prepare");
  s.child(parent,hub,"db:settle");
  const reservation = s.log.journal.find(row=>row.event.kind==="reserve")!.event;
  if (reservation.kind!=="reserve") throw Error();
  reservation.input.ref.from.action = sha("unrecorded producer");
  expect(()=>replay(s.log)).toThrow("record-invalid");
});

test("a stopped cohort without every successful settle cannot start backup A",()=>{
  const s = scenario(); s.stop(); const action = s.begin("prepare");
  for (const m of machines.slice(1)) s.child(action,m,"db:settle");
  for (const m of machines) s.child(action,m,"db:inventory");
  expect(replay(s.log).children).toHaveLength(15);
  s.child(action,hub,"db:backup-a");
  expect(()=>replay(s.log)).toThrow();
});

test("trial closure needs the last verified restore result and rejects any trailing row",()=>{
  const log = scenario().complete();
  const journal = [...log.journal.slice(0,-2),log.journal.at(-1)!];
  expect(()=>replay({...log,journal,revision:journal.length})).toThrow();
  const after = [...log.journal,log.journal.at(-1)!];
  expect(()=>replay({...log,journal:after,revision:after.length})).toThrow();
});


test("the driver can cross the stop barrier on verified empty sites without synthetic actions",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s = scenario(); s.stop();
  const last = s.log.journal.pop()!.event;
  s.log.revision--;
  await seed(dir,s.log);
  const j = migrationJournal(dir,spec,ports), driver = bindMigrationJournal(dir,spec,ports,effects);
  const open = await driver.fleet.openRun(dir);
  expect(driver.stopped(open,open.lastAt)).toBe(false);
  await expect(driver.begin(open,"prepare")).rejects.toThrow();
  await j.append(open.revision,last);
  const verified = await driver.fleet.openRun(dir);
  expect(driver.stopped(verified,verified.lastAt)).toBe(true);
  expect(verified.targets[7]!.history.map(e=>e.intent.step)).toEqual(["preflight","stage","pause"]);
  await driver.begin(verified,"prepare");
  expect((await j.read()).roots).toHaveLength(1);
});


test("hub backup-set input is reserved under its pin action",()=>{
  const s=scenario();s.stop();const parent=s.begin('prepare');
  for (const m of machines) s.child(parent,m,'db:settle');
  for (const m of machines) s.child(parent,m,'db:inventory');
  for (const m of machines) s.child(parent,m,'db:backup-a');
  const input=pin(hub,sha('backup-set'),'inputs');input.ref.artifact.name='inputs.json';
  s.add({kind:'inputs',parent,verb:'pin:backup-a',pin:input});
  const ordinal=migrationOrdinal('prepare','pin:backup-a',0), action=ports.actionId(parent,hub,'pin:backup-a',s.log.specSha256,ordinal);
  s.add({kind:'reserve',parent,step:'prepare',target:hub,verb:'pin:backup-a',sample:0,ordinal,action,input,inputsSha256:input.ref.artifact.sha256});
  s.add({kind:'child',action});
  const child=replay(s.log).children.at(-1)!;
  expect(child.document).toEqual(input);expect(child.ordinal).toBe(10);
});

test("replay supplies earlier same-site stops to receipt verification",()=>{
  const s=scenario();s.stop();let previous=false;
  replayMigration(s.log,spec,{...ports,verify(...args){
    const e=args[1].event;
    if(e.kind==="success" && e.step==="stop" && e.target===hub && e.session===piSessionId(31)) {
      const history:import("../fleet-record").TargetState["history"] = args[4] ?? [];
      previous=history.some(entry=>entry.intent.step==="stop" && entry.intent.session===piSessionId(30) && entry.result?.kind==="success");
    }
    return true;
  }});
  expect(previous).toBe(true);
});
test("distinct stream samples journal their input even when the bytes match",async({onTestFinished})=>{
  const dir=await mkdtemp(join(tmpdir(),"migration-"));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s=scenario();s.stop();const parent=s.begin("prepare");
  for(const verb of ["db:settle","db:inventory","db:backup-a"] as const) for(const m of machines)s.child(parent,m,verb);
  s.child(parent,hub,"pin:backup-a");s.child(parent,hub,"db:sync");
  const bytes=Buffer.from(canonicalJson({version:1,verb:"db:streams"})),input=pin(hub,sha("document"),"inputs");
  input.ref.artifact={name:"inputs.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
  s.add({kind:"inputs",parent,verb:"db:streams",pin:input});
  const ordinal=migrationOrdinal("prepare","db:streams",0),action=ports.actionId(parent,hub,"db:streams",s.log.specSha256,ordinal);
  const child={parent,target:hub,step:"prepare",verb:"db:streams",input,inputsSha256:input.ref.artifact.sha256} as const;
  s.add({...child,kind:"reserve",sample:0,action,ordinal});s.add({kind:"child",action});
  s.add({kind:"result",action,outcome:"success",pin:pin(hub,action),observation:observation(hub,action)});
  for(const m of machines.slice(1))s.child(parent,m,"db:streams");
  await seed(dir,s.log);
  const record=migrationJournal(dir,spec,ports),driver=driverJournal(record,{...effects,inputs:async()=>input});
  await driver.inputs(parent,hub,"db:streams",bytes);
  expect((await driver.intent({...child,sample:1})).fresh).toBe(true);
  expect((await record.read()).children.at(-1)?.document).toEqual(input);
});

test("re-entering the prepare hook reuses consumed inputs and completed transfers without a second grant",async({onTestFinished})=>{
  const dir = await mkdtemp(join(tmpdir(),"migration-"));
  onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  const s = scenario(); s.stop(); const parent = s.begin("prepare");
  await seed(dir,s.log);
  const bytes = Buffer.from(canonicalJson({version:1,verb:"db:settle"}));
  const input = pin(hub,sha("document"),"inputs");
  input.ref.artifact={name:"inputs.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
  const record = migrationJournal(dir,spec,ports), driver = driverJournal(record,{...effects,inputs:async()=>input});
  await driver.inputs(parent,hub,"db:settle",bytes);
  const request = {parent,step:"prepare",target:hub,verb:"db:settle",sample:0,input,inputsSha256:input.ref.artifact.sha256} as const;
  const {action} = await driver.intent(request);
  const result = pin(hub,action), to = machines[1]!;
  const settled = await record.append((await record.read()).revision,{kind:"result",action,outcome:"success",pin:result,observation:observation(hub,action)});
  const copy = pin(to,sha("transfer"),"in"); copy.ref.artifact=result.ref.artifact;
  const before = await record.append(settled.revision,{kind:"transfer",parent,source:result,pin:copy});
  const reopened = migrationJournal(dir,spec,ports), resumed = driverJournal(reopened,effects);
  expect(await resumed.inputs(parent,hub,"db:settle",bytes)).toEqual(input);
  expect(resumed.pending(parent,hub)).toEqual({verb:"db:settle",pin:input});
  expect(await resumed.intent(request)).toEqual({action,fresh:false,ordinal:9});
  expect(resumed.pending(parent,hub)).toBeNull();
  expect(await resumed.copy(result,to,parent)).toEqual(copy);
  expect((await reopened.read()).revision).toBe(before.revision);
});

for (const failure of ['partial pause','busy pause','refused stop','timeout','prepare','early revoke'] as const) {
  test(`restores exactly the pause intents after ${failure} and never issues an apply certificate`,()=>{
    const s=scenario();
    const touched=failure==='partial pause'?machines.slice(1,3):machines;
    if (failure==='partial pause') {
      for(const step of ['preflight','stage'] as const) for(const m of machines) s.root(m,step);
      for(const m of touched) s.root(m,'pause');
    } else if (failure==='busy pause') {
      for(const step of ['preflight','stage','pause'] as const) for(const m of machines) s.root(m,step);
      const row=s.log.journal.at(-1)!;
      if(row.event.kind!=='success') throw Error('missing pause');
      const {digest:_,...event}=row.event;
      row.event={...event,kind:'failed',reason:'busy'};
    } else if (failure==='prepare') {
      s.stop();const parent=s.begin('prepare');
      s.child(parent,hub,'db:settle');
      const action=s.child(parent,machines[1],'db:settle');
      s.log.journal.at(-1)!.event={kind:'result',action,outcome:'failed',pin:null,observation:null};
    } else {
      s.pause();
      if (failure==='refused stop') {
        s.root(hub,'stop',base.homes[0].sessionId);
        const row=s.log.journal.at(-1)!;
        if(row.event.kind!=='success') throw Error('missing stop');
        const {digest:_,...event}=row.event;
        row.event={...event,kind:'failed',reason:'explicit-failure'};
      }
    }
    s.add({kind:'revoke-permits'});
    const interrupted=structuredClone(s.log);
    const changed=failure==='busy pause'?touched.slice(0,-1):touched;
    for(const machine of changed) {
      const action=s.begin('restore',machine);
      const state=replayMigration(s.log,spec,{...ports,confirmedRevocations:(_,request)=>request.sites.map(row=>row.machine)});
      expect(state.roots.at(-1)?.intent.action).toBe(action);
      const p=pin(machine,action);
      s.add({kind:'proof',role:'restored',pin:p,observation:observation(machine,action,'3'),expiresAt:Number.MAX_SAFE_INTEGER});
      s.add({kind:'finish',action,pin:p});
    }
    const effects=s.log.journal.flatMap(({event})=>event.kind==='result' && event.outcome==='success'?[{verb:'db:settle' as const,pin:event.pin}]:[]);
    s.add({kind:'close',outcome:'trial-restored',effects});
    const recovery={...ports,confirmedRevocations:(_:MigrationSpec,request:import('../fleet-migration').RevocationRequest)=>request.sites.map(r=>r.machine)};
    const result=replayMigration(s.log,spec,recovery);
    expect(result.outcome).toBe('trial-restored');
    expect(result.progress.plan).toBeNull();
    expect(result.roots.filter(r=>r.intent.step==='restore').map(r=>r.intent.target)).toEqual(changed);
    if(failure==='busy pause') expect(()=>replayMigration(s.log,spec,{...ports,confirmedRevocations:()=>changed})).toThrow();
    expect(replayMigration(interrupted,spec,recovery).progress.restored).toBe(false);
    const mixed=structuredClone(s.log);mixed.journal.at(-1)!.event={kind:'close',outcome:'trial-complete'};
    expect(()=>replayMigration(mixed,spec,recovery)).toThrow();
    if (failure==='prepare') {
      const lost=structuredClone(s.log);lost.journal.at(-1)!.event={kind:'close',outcome:'trial-restored',effects:[]};
      expect(()=>replayMigration(lost,spec,recovery)).toThrow();
    }
    s.begin('prepare');expect(()=>replayMigration(s.log,spec,recovery)).toThrow();
  });
}
test('production apply stop policy binds refresh and revocation to the live journal head',async()=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}},s=scenario(header);s.pause();
  const state=replayMigration(s.log,header,ports),now=state.lastAt+1;let revoked=false;const sites:string[]=[];
  const make=(ledgerPolicy as unknown as {productionApplyStopPolicy?:(io:ledgerPolicy.TrialPolicyIO)=>Parameters<typeof bindTrialPolicy>[1]}).productionApplyStopPolicy;
  expect(make,'production apply stop policy').toBeTypeOf('function');
  const policy=make!({current:async()=>({revision:state.revision,specSha256:state.specSha256,revoked}),now:async()=>now,
    refresh:async(_state,pin)=>pin,revoke:async machine=>{sites.push(machine);},revokeJournal:async()=>{revoked=true;}});
  const driver=await policy.stopDriver(state),pin=state.proofs.find(p=>p.kind==='permit')!.pin;
  expect(await driver.stopSet!.refresh(pin)).toEqual(pin);
  await driver.stopSet!.revoke();
  expect(sites.sort()).toEqual([...machines].sort());expect(revoked).toBe(true);
  await expect(driver.stopSet!.refresh(pin)).rejects.toThrow();
});

test('apply stop policy refreshes all permits and delegates unrelated intents',async()=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}},s=scenario(header);s.pause();
  for(const row of s.log.journal){const e=row.event;if(e.kind==='permit' || e.kind==='proof' && e.role==='permit')e.pin.ref.artifact.name='ledger-permit.json';}
  const state=replayMigration(s.log,header,ports),checked:string[]=[];let revoked=0,delegated=0;
  const bind=(journalBindings as unknown as {bindApplyStopPolicy?:(base:MigrationPorts,policy:Parameters<typeof bindTrialPolicy>[1])=>MigrationPorts}).bindApplyStopPolicy;
  expect(bind,'apply stop intent policy').toBeTypeOf('function');
  const policy={async stopDriver(){return {run:state,sites:machines,async check(){},stopSet:{async refresh(pin:Pin){checked.push(pin.machine);return pin;},async revoke(){revoked++;}}};},
    async authorize(){return true;},async authorizePin(){return false;}};
  const bound=bind!({...ports,async beforeIntent(){delegated++;return true;}},policy);
  const event={kind:'intent' as const,target:hub,step:'stop' as const,session:base.homes[0].sessionId,action:sha('stop'),inputsSha256:digest};
  expect(await bound.beforeIntent(state,event,state.lastAt)).toBe(true);
  expect(checked.sort()).toEqual([...machines].sort());expect(revoked).toBe(0);
  expect(await bound.beforeIntent(state,{kind:'begin',target:hub,step:'convert',action:sha('convert')},state.lastAt)).toBe(true);
  expect(delegated).toBe(1);
});

test.each(['trial','apply'] as const)('%s revokes the cohort when a stop permit cannot be refreshed',async mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();
  for(const row of s.log.journal){const e=row.event;if(e.kind==='permit' || e.kind==='proof' && e.role==='permit')e.pin.ref.artifact.name='ledger-permit.json';}
  const state=replayMigration(s.log,header,ports);let revoked=0;
  const policy={async stopDriver(){return {run:state,sites:machines,async check(){},stopSet:{async refresh():Promise<Pin>{throw Error('lost permit');},async revoke(){revoked++;}}};},
    async authorize(){return true;},async authorizePin(){return true;}};
  const bound=mode==='trial'?bindTrialPolicy(ports,policy):journalBindings.bindApplyStopPolicy(ports,policy);
  const event={kind:'intent' as const,target:hub,step:'stop' as const,session:base.homes[0].sessionId,action:sha('stop'),inputsSha256:digest};
  expect(await bound.beforeIntent(state,event,state.lastAt)).toBe(false);expect(revoked).toBe(1);
});

test('apply stop eligibility is tied to the next roster session and unrevoked permits',()=>{
  const apply:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}},s=scenario(apply);s.pause();
  const state=replayMigration(s.log,apply,ports);
  const allow=migration.allowApplyStop;
  expect(allow,'apply stop policy').toBeTypeOf('function');
  expect(()=>allow!(state,hub,base.homes[0].sessionId,state.lastAt)).not.toThrow();
  expect(()=>allow!(state,hub,base.homes[1].sessionId,state.lastAt)).toThrow();
  expect(()=>allow!(structuredClone(state),hub,base.homes[0].sessionId,state.lastAt)).toThrow();
});

test.each(['trial','apply'] as const)('%s writer enrollment rebinds only a receipt-backed successor',mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();
  const [stopped,unchanged]=base.homes.filter(h=>h.machine===hub);
  s.root(hub,'stop',stopped.sessionId);s.root(hub,'stop',unchanged.sessionId);
  const busy=s.log.journal.at(-1)!,success=busy.event as Extract<MigrationEvent,{kind:'success'}>;
  const {kind:_,digest:ignored,...effect}=success;busy.event={...effect,kind:'hold',reason:'busy'};
  s.add({kind:'revoke-permits'});s.begin('restore',hub);
  const state=replayMigration(s.log,header,ports),pins=[stopped,unchanged].map(home=>({role:'owner' as const,pid:home.owner!.pid,birth:home.owner!.birth,uid:1,boot:'boot',executable:digest,path:'/node'}));
  const change={session:stopped.sessionId,pid:77,birth:'successor'};
  const rebind=siteEvidence.recoveryWriterPins;
  expect(rebind,'receipt-backed writer enrollment').toBeTypeOf('function');
  expect(rebind!(state,hub,pins,[change])).toEqual([{...pins[0],pid:77,birth:'successor'},pins[1]]);
  expect(()=>rebind!(state,hub,pins,[{...change,session:unchanged.sessionId}])).toThrow();
  expect(()=>rebind!(state,hub,pins,[change,change])).toThrow();
  expect(()=>rebind!(state,hub,[pins[1]],[change])).toThrow();
  const service={...pins[0],role:'service' as const,pid:55,birth:'old-service'};
  const services=[{prior:{pid:55,birth:'old-service'},current:{pid:88,birth:'new-service'}}];
  expect(rebind(state,hub,[...pins,service],[change],services)).toEqual([{...pins[0],pid:77,birth:'successor'},pins[1],{...service,pid:88,birth:'new-service'}]);
  expect(()=>rebind(state,hub,[...pins,service],[change],[...services,...services])).toThrow();
});

test('recovery census allows a verified busy unchanged owner but not an unresolved stopped writer',()=>{
  const stopped={...base.homes[0],owner:null},live=base.homes[1],homes=[stopped,live];
  const census={strictness:'migration',valid:true,unknown:0,homes,writers:{name:'writers.json',sha256:digest,bytes:1},
    turns:[{session:stopped.sessionId,state:'stopped'},{session:live.sessionId,state:'busy'}],busy:[{session:live.sessionId,kind:'turn',ageMs:1}]};
  const check=(recovery as unknown as {requireRecoveryCensus?:(value:unknown,roster:typeof homes,target:string,unchanged:readonly string[])=>void}).requireRecoveryCensus;
  expect(check,'recovery census').toBeTypeOf('function');
  expect(()=>check!(census,homes,stopped.sessionId,[live.sessionId])).not.toThrow();
  expect(()=>check!(census,homes,stopped.sessionId,[])).toThrow(live.sessionId);
  expect(()=>check!({...census,unknown:1},homes,stopped.sessionId,[live.sessionId])).toThrow();
  expect(()=>check!({...census,busy:[...census.busy,{session:stopped.sessionId,kind:'write',ageMs:1}]},homes,stopped.sessionId,[live.sessionId])).toThrow(stopped.sessionId);
  expect(()=>check!({...census,homes:[{...stopped,owner:{pid:5,birth:'survivor'}},live]},homes,stopped.sessionId,[live.sessionId])).toThrow();
});

test.each(['trial','apply'] as const)('%s partial recovery restarts only a settled stop and verifies the busy owner',async mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();
  const homes=base.homes.filter(h=>h.machine===hub);
  s.root(hub,'stop',homes[0].sessionId);s.root(hub,'stop',homes[1].sessionId);
  const busy=s.log.journal.at(-1)!,success=busy.event as Extract<MigrationEvent,{kind:'success'}>;
  const {kind:_,digest:ignored,...effect}=success;busy.event={...effect,kind:'hold',reason:'busy'};
  const state=replayMigration(s.log,header,ports);
  const rows:Session[]=homes.map((home,i)=>({home,kind:'managed',launcher:'herdr-pane',uid:1,createdAt:100,boot:'boot',core:'core',
    terminal:`terminal${i}`,cwd:'/work',file:`/work/${i}`,provider:'p',model:'m',thinking:'high'}));
  const site={machine:hub} as Site,checked:string[]=[];
  const observe=async (_site:Site,[row]:readonly Session[])=>{
    checked.push(row.home.sessionId);
    return {boot:row.boot,uid:row.uid,unknown:0,rosterProblems:[],rows:[{home:row.home,
      presence:{sessionId:row.home.sessionId,pid:row.home.owner!.pid,startIdentity:row.home.owner!.birth},
      process:{kind:'live',pi:true,uid:row.uid,...row.home.owner},
      terminal:{id:row.terminal,core:row.core,cwd:row.cwd,createdAt:row.createdAt}}]} as unknown as ProcessSnapshot;
  };
  const scope=await recoveryRoster(state,site,rows,observe);
  expect(scope.stopped.map(row=>row.home.sessionId)).toEqual([homes[0].sessionId]);
  expect(scope.unchanged.map(row=>row.home.sessionId)).toEqual([homes[1].sessionId]);
  expect(checked).toEqual([homes[1].sessionId]);
  await expect(recoveryRoster(state,site,rows,async (_site,[row])=>({boot:row.boot,uid:row.uid,unknown:0,rosterProblems:[],rows:[{home:row.home,
    presence:{sessionId:row.home.sessionId,pid:row.home.owner!.pid,startIdentity:row.home.owner!.birth},
    process:{kind:'live',pi:true,uid:row.uid,pid:row.home.owner!.pid,birth:'replaced-birth'},
    terminal:{id:row.terminal,core:row.core,cwd:row.cwd,createdAt:row.createdAt}}]} as unknown as ProcessSnapshot)))
    .rejects.toThrow(`recovery-owner-unverified:${homes[1].sessionId}`);
  await expect(recoveryRoster(state,site,rows,async()=>({boot:'boot',uid:1,unknown:0,rows:[]} as unknown as ProcessSnapshot)))
    .rejects.toThrow(homes[1].sessionId);
});

test.each(['trial','apply'] as const)('%s recovery holds the named session when stop outcome is unknown',async mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();
  s.root(hub,'stop',base.homes[0].sessionId);
  s.log.journal.pop();s.log.revision--;
  const state=replayMigration(s.log,header,ports);
  const rows=base.homes.filter(h=>h.machine===hub).map((home,i)=>({home,kind:'managed',launcher:'herdr-pane',uid:1,createdAt:100,
    boot:'boot',core:'core',terminal:`terminal${i}`,cwd:'/work',file:`/work/${i}`,provider:'p',model:'m',thinking:'high'})) as Session[];
  const observe=vi.fn(async()=>({boot:'boot',uid:1,unknown:0,rows:[]} as unknown as ProcessSnapshot));
  await expect(recoveryRoster(state,{machine:hub} as Site,rows,observe)).rejects.toThrow(`stop-outcome-unknown:${base.homes[0].sessionId}`);
  expect(observe).not.toHaveBeenCalled();
});

test.each(['trial','apply'] as const)('%s driver holds by session name on an unresolved stop',async mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();s.root(hub,'stop',base.homes[0].sessionId);
  const last=s.log.journal.at(-1)!,success=last.event as Extract<MigrationEvent,{kind:'success'}>;
  const {kind:_,digest:ignored,...effect}=success;last.event={...effect,kind:'observe',reason:'missing-reply'};
  const dir=await mkdtemp(join(tmpdir(),'unresolved-stop-'));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await seed(dir,s.log);const journal=migrationJournal(dir,header,ports),restore=vi.fn(),revoke=vi.fn(async()=>{});
  const driver=driverJournal(journal,{...effects,restore,revoke}),run=await driver.fleet.openRun(dir);
  const recover=mode==='trial'?driver.recoverTrial:driver.recoverApply;
  await expect(recover!(run,new Map())).rejects.toThrow(base.homes[0].sessionId);
  expect(restore).not.toHaveBeenCalled();expect(revoke).toHaveBeenCalledTimes(1);
  expect((await journal.read()).events.some(e=>e.kind==='revoke-permits')).toBe(true);
});

test.each(['trial','apply'] as const)('%s driver recovers a partial stop and replays without another restore',async(mode)=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.pause();
  s.root(hub,'stop',base.homes[0].sessionId);s.root(hub,'stop',base.homes[1].sessionId);
  const busy=s.log.journal.at(-1)!,success=busy.event as Extract<MigrationEvent,{kind:'success'}>;
  const {kind:_,digest:ignored,...effect}=success;busy.event={...effect,kind:'hold',reason:'busy'};
  const dir=await mkdtemp(join(tmpdir(),'partial-recovery-'));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await seed(dir,s.log);
  const journal=migrationJournal(dir,header,ports);let calls=0;
  const driver=driverJournal(journal,{...effects,async revoke(){},async restore(state){
    calls++;
    return state.roots.filter(r=>r.intent.step==='restore' && !r.result).map(({intent:{target,action}})=>
      ({kind:'proof',role:'restored',pin:pin(target,action),observation:observation(target,action,'3'),expiresAt:Number.MAX_SAFE_INTEGER}));
  }});
  const run=await driver.fleet.openRun(dir);
  const recover=mode==='trial'?driver.recoverTrial:driver.recoverApply;
  expect(recover,'recovery driver').toBeTypeOf('function');
  expect(await recover!(run,new Map())).toBe(`${mode}-restored`);
  expect((await journal.read()).outcome).toBe(`${mode}-restored`);
  expect(await recover!(await driver.fleet.openRun(dir),new Map())).toBe(`${mode}-restored`);
  expect(calls).toBe(1);
});

test.each(['input','reservation'] as const)('apply recovery discards a provably unlaunched pre-write %s',async kind=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}},s=scenario(header);s.prepare();
  const parent=s.begin('convert');
  if(kind==='input'){
    const pending=pin(hub,sha('pending-input'),'inputs');pending.ref.artifact.name='inputs.json';
    s.add({kind:'inputs',parent,verb:'db:repeat',pin:pending});
  }else{
    s.child(parent,hub,'db:inventory',0,'convert');s.log.journal.splice(-2);s.log.revision-=2;
  }
  const before=replayMigration(s.log,header,ports);expect(before.firstApply).toBeNull();
  const dir=await mkdtemp(join(tmpdir(),'prewrite-recovery-'));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await seed(dir,s.log);const journal=migrationJournal(dir,header,ports);
  const driver=driverJournal(journal,{...effects,async revoke(){},async restore(state){
    return state.roots.filter(r=>r.intent.step==='restore' && !r.result).map(({intent:{target,action}})=>
      ({kind:'proof',role:'restored',pin:pin(target,action),observation:observation(target,action,'3'),expiresAt:Number.MAX_SAFE_INTEGER}));
  }});
  const unlatched=await driver.fleet.openRun(dir);
  expect(await (driver as unknown as {canRecoverApply?:(run:typeof unlatched)=>Promise<boolean>}).canRecoverApply?.(unlatched)).toBe(true);
  expect(await driver.recoverApply!(unlatched,new Map())).toBe('apply-restored');
  const after=await journal.read();expect(after.pendingInputs).toHaveLength(0);expect(after.planned).toHaveLength(after.children.length);
});

test('apply can revoke permits and restore the affected sites before a latch',()=>{
  const apply:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}};
  const s=scenario(apply);s.pause();s.root(hub,'stop',base.homes[0].sessionId);
  s.add({kind:'revoke-permits'});
  const recovery={...ports,confirmedRevocations:(_:MigrationSpec,request:import('../fleet-migration').RevocationRequest)=>request.sites.map(row=>row.machine)};
  expect(replayMigration(s.log,apply,recovery).events.at(-1)?.kind).toBe('revoke-permits');
  for(const machine of machines){
    const action=s.begin('restore',machine), p=pin(machine,action);
    s.add({kind:'proof',role:'restored',pin:p,observation:observation(machine,action,'3'),expiresAt:Number.MAX_SAFE_INTEGER});
    s.add({kind:'finish',action,pin:p});
  }
  s.add({kind:'close',outcome:'apply-restored',effects:[]} as unknown as MigrationEvent);
  const result=replayMigration(s.log,apply,recovery);
  expect(result.outcome).toBe('apply-restored');
  expect(result.firstApply).toBeNull();
  expect(result.roots.filter(r=>r.intent.step==='restore').map(r=>r.intent.target)).toEqual(machines);
});

test.each(['reserved','durable'] as const)('apply %s latch prevents a journaled restore',async kind=>{
  const apply:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}};
  const s=scenario(apply);s.prepare();
  const parent=s.begin('convert');
  for(const [i,m] of machines.entries())s.child(parent,m,'db:inventory',i,'convert');
  for(const [i,m] of machines.entries())s.child(parent,m,'db:repeat',i,'convert');
  s.child(parent,hub,'db:repeat',8,'convert');
  for(const [i,m] of machines.entries())s.child(parent,m,'db:preflight',i,'convert');
  s.child(parent,hub,'db:apply',0,'convert');
  if(kind==='reserved'){s.log.journal.splice(-2);s.log.revision-=2;}
  const recovery={...ports,confirmedRevocations:(_:MigrationSpec,request:import('../fleet-migration').RevocationRequest)=>request.sites.map(row=>row.machine)};
  const latched=replayMigration(s.log,apply,recovery);
  expect(()=>migration.requireApplyUnlatched(latched)).toThrow('transition-invalid');
  // Isolate the entry guard from the downstream settled-state check.
  const settled=vi.spyOn(migration,'applyRestoreSettled').mockReturnValue(true);
  onTestFinished(()=>settled.mockRestore());
  const grant=vi.fn();
  await expect(executeTrialActor(latched,{machine:hub} as Site,{} as never,{} as never,{grant} as never))
    .rejects.toThrow('transition-invalid');
  expect(grant).not.toHaveBeenCalled();
  settled.mockRestore();
  const dir=await mkdtemp(join(tmpdir(),'latched-recovery-'));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await seed(dir,s.log);const driver=driverJournal(migrationJournal(dir,apply,ports),effects),runState=await driver.fleet.openRun(dir);
  expect(await (driver as unknown as {canRecoverApply?:(run:typeof runState)=>Promise<boolean>}).canRecoverApply?.(runState)).toBe(false);
  const local={machine:hub,role:'hub',root:'/synthetic',agentDir:'/synthetic',runDir:'/synthetic/runs'} as Site;
  const workerGrant={raw:s.log,approved:apply,ports:recovery,io:{sources:{route:{}}}} as unknown as Parameters<typeof withApplyRestoreWorker>[1];
  const launch=vi.fn();await expect(withApplyRestoreWorker(local,workerGrant,launch)).rejects.toThrow('transition-invalid');expect(launch).not.toHaveBeenCalled();
  s.add({kind:'revoke-permits'});
  expect(()=>replayMigration(s.log,apply,recovery)).toThrow('record-invalid');
  const malicious=structuredClone(s.log),revision=++malicious.revision;
  malicious.journal.push({...clock(1000+revision),event:{kind:'discard-prewrite',reservation:latched.planned.at(-1)?.action??null,inputs:latched.pendingInputs}});
  expect(()=>replayMigration(malicious,apply,recovery)).toThrow('record-invalid');
  s.begin('restore');
  expect(()=>replayMigration(s.log,apply,recovery)).toThrow('record-invalid');
});

test.each(['trial','apply'] as const)('%s revokes permits when a child outcome is unknown',async mode=>{
  const header:MigrationSpec={...spec,cut:{...spec.cut,mode}},s=scenario(header);s.stop();
  const parent=s.begin('prepare'),action=s.child(parent,hub,'db:settle');s.log.journal.pop();s.log.revision--;
  const dir=await mkdtemp(join(tmpdir(),'unknown-writer-'));onTestFinished(()=>rm(dir,{recursive:true,force:true}));
  await seed(dir,s.log);const journal=migrationJournal(dir,header,ports),revoked:string[]=[];
  let settled=0;
  const driver=driverJournal(journal,{...effects,async revoke(){revoked.push('cohort');},
    async settle(){settled++;return {kind:'result',action,outcome:'unknown',pin:null,observation:null};}});
  const fleet=await driver.fleet.openRun(dir);
  const sites=new Map([[hub,{ctx:{local:{readReceipt:async()=>null}},route:null}]]) as unknown as Parameters<NonNullable<typeof driver.recoverTrial>>[1];
  await expect(mode==='trial'?driver.recoverTrial!(fleet,sites):driver.recoverApply!(fleet,sites)).rejects.toThrow();
  expect(settled).toBe(1);expect(revoked).toEqual(['cohort']);expect((await journal.read()).events.some(event=>event.kind==='revoke-permits')).toBe(true);
});

test('an unsettled child blocks plan-free recovery and apply never enters trial recovery',()=>{
  const s=scenario();s.stop();const parent=s.begin('prepare');
  const action=s.child(parent,hub,'db:settle');
  s.log.journal.at(-1)!.event={kind:'result',action,outcome:'unknown',pin:null,observation:null};
  s.add({kind:'revoke-permits'});s.begin('restore');expect(()=>replay(s.log)).toThrow();
  const apply:MigrationSpec={...spec,cut:{...spec.cut,mode:'apply'}};
  const a=scenario(apply);a.pause();a.begin('restore');expect(()=>replayMigration(a.log,apply,ports)).toThrow();
});

test('a long stop sequence can renew the original pause permit, never replace it or renew after revoke',()=>{
  const s=scenario();s.pause();
  const original=pin(hub,s.last[hub]);
  s.root(hub,'stop',base.homes[0].sessionId);
  const renew={kind:'proof' as const,role:'permit' as const,pin:original,observation:observation(hub,original.ref.from.action,'4'),expiresAt:100000};
  renew.observation.artifact.name="permit-read.json";s.add(renew);
  expect(replay(s.log).proofs.at(-1)?.pin).toEqual(original);
  const changed=structuredClone(s.log),row=changed.journal.at(-1)!.event;
  if(row.kind!=='proof') throw Error('missing');
  row.pin.ref.artifact.sha256=sha('different');expect(()=>replay(changed)).toThrow();
  s.add({kind:'revoke-permits'});
  s.add({...renew,observation:observation(hub,original.ref.from.action,'5')});
  expect(()=>replay(s.log)).toThrow();
});

test("cold census writers must share the verified observation origin",()=>{
  const s=scenario();s.stop();
  const event=s.log.journal.at(-1)!.event;
  if(event.kind!=="proof") throw Error("missing-cold");
  const writers={from:{...event.observation.from},artifact:{name:"writers.json",sha256:digest,bytes:1}};
  Object.assign(event,{writers});
  expect(replayMigration(s.log,spec,ports).producers).toContainEqual({machine:event.pin.machine,ref:writers});
  writers.from.slot="observe-"+"c".repeat(32);
  expect(()=>replayMigration(s.log,spec,ports)).toThrow();
});
