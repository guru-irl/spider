import { helperPins } from "./deploy-helper-fixture";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { fixtureBuild } from "./deploy-fakes";
import { actionId, canonicalJson, type Phase } from "../deploy-wire";
import { workerPins, type FleetSpec } from "../fleet-record";
import { migrationJournal, migrationOrdinal, replayMigration, type MigrationSpec, type MigrationLog, type MigrationEvent, type MigrationPorts, type ChildVerb, type Pin } from "../fleet-migration";
import { replayTrial, trialBarrier } from "../deploy-migration-record";
import { applyJournal } from "../deploy-ledger-conversion";
import { driverJournal, observeChild, type DriverEffects } from "../fleet-driver-journal";

vi.mock(import("@spider/herdr/sessions/id-lock"), async original => ({...await original(),localBootId:async()=>"00000000-0000-4000-8000-000000000009"}));
vi.mock(import("../../../subagents/src/process-identity.js"), async original => ({...await original(),processStartTime:()=>"birth"}));

const uuid = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const sha = (x:unknown) => createHash("sha256").update(canonicalJson(x)).digest("hex");
const machines = Array.from({length:8},(_,i) => uuid(i+1)), hub = machines[0]!, run = uuid(20), attempt = uuid(21);
const map = <T>(f:(m:string,i:number)=>T):Record<string,T> => Object.fromEntries(machines.map((m,i)=>[m,f(m,i)]));
const digest = sha("release"), workers = map(m => sha(m));
const base:FleetSpec = {version:2,hub,run,machines,build:fixtureBuild,readyAt:1000,schema:1,runtime:"node",drainBudgetMs:120000,
  archiveSha256:digest,releaseSha256:digest,rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,...workerPins(run,workers),
  homes:[hub,hub,machines[1]!].map((machine,i)=>({machine,sessionId:uuid(30+i),owner:{pid:i+1,birth:"birth"},epoch:i,role:"ordinary",build:"old"}))};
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

async function seed(dir:string, log:MigrationLog) {
  await writeFile(join(dir,"spec.json"), canonicalJson(log.spec), {flag:"wx",mode:0o600});
  await writeFile(join(dir,"fleet.json"), canonicalJson(log), {flag:"wx",mode:0o600});
}
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "journal-guards-"));
  onTestFinished(() => rm(dir, {recursive:true,force:true}));
  return dir;
}
async function readyToApply() {
  const apply:MigrationSpec = {...spec,cut:{...spec.cut,mode:"apply"}};
  const s = scenario(apply); s.prepare();
  const parent = s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:repeat",i,"convert");
  s.child(parent,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(parent,m,"db:preflight",i,"convert");
  const input = pin(hub,sha("first"),"inputs"); input.ref.artifact.name = "inputs.json";
  s.add({kind:"inputs",parent,verb:"db:apply",pin:input});
  const answer = pin(hub,parent).ref; answer.artifact.name="cut-answer.json";
  const first = {unit:"base",answer,plan:digest,firstApply:input.ref,
    child:{parent,target:hub,step:"convert",verb:"db:apply",inputsSha256:input.ref.artifact.sha256,ordinal:migrationOrdinal("convert","db:apply",0)}} as const;
  const request = {...first.child,input,sample:0} as const;
  const dir = await directory(); await seed(dir,s.log);
  const record = migrationJournal(dir,apply,ports);
  const state = await record.read();
  return {dir,record,state,request,first,parent,apply};
}

// A stale, otherwise valid append must not advance the durable journal.
test("refuses an append at an obsolete revision without writing", async () => {
  const dir=await directory(), record=migrationJournal(dir,spec,ports), initial=await record.open();
  const actions=record.fleet.nextActions(initial,base.homes,initial.lastAt);
  expect(actions).toHaveLength(8);
  const event=(i:number)=>({kind:"intent" as const,step:"preflight" as const,target:actions[i]!.target,action:actions[i]!.operationId,inputsSha256:digest});
  await record.fleet.transition(dir,initial.revision,event(0));
  const before=await readFile(join(dir,"fleet.json"));
  await expect(record.fleet.transition(dir,initial.revision,event(1))).rejects.toThrow("revision-conflict");
  expect(await readFile(join(dir,"fleet.json"))).toEqual(before);
});

test("refuses a forged journal revision without rewriting it", async () => {
  const dir=await directory(), record=migrationJournal(dir,spec,ports);
  await record.open();
  const file=join(dir,"fleet.json"), log=JSON.parse(await readFile(file,"utf8"));
  log.revision=1; await writeFile(file,canonicalJson(log));
  const before=await readFile(file);
  await expect(record.read()).rejects.toThrow("record-invalid");
  expect(await readFile(file)).toEqual(before);
});

test("refuses a first latch at a stale revision without writing", async () => {
  const f=await readyToApply(), before=await readFile(join(f.dir,"fleet.json"));
  await expect(f.record.intent(f.request,{revision:f.state.revision-1,first:f.first})).rejects.toThrow("transition-invalid");
  expect(await readFile(join(f.dir,"fleet.json"))).toEqual(before);
});

test("the first-apply adapter rejects a stale caller revision before latching", async () => {
  const f=await readyToApply();
  const refuse=async ():Promise<never>=>{throw Error("unexpected effect");};
  const effects:DriverEffects={check:refuse,read:refuse,restore:refuse,revoke:refuse,copy:refuse,inputs:refuse,cold:refuse,
    observe:refuse,dispatch:refuse,settle:refuse,plan:refuse};
  const adapter=applyJournal(f.record,driverJournal(f.record,effects),new Map());
  const before=await readFile(join(f.dir,"fleet.json"));
  await expect(adapter.record.transition(f.dir,f.state.revision-1,{kind:"first-apply",intent:f.first})).rejects.toThrow("apply-revision-conflict");
  expect(await readFile(join(f.dir,"fleet.json"))).toEqual(before);
});

test("refuses a second first-write latch without writing", async () => {
  const f=await readyToApply();
  const first=await f.record.intent(f.request,{revision:f.state.revision,first:f.first});
  await f.record.append((await f.record.read()).revision,{kind:"result",action:first.action,outcome:"success",pin:pin(hub,first.action),observation:observation(hub,first.action)});
  const target=machines[1]!, input=pin(target,sha("second"),"inputs"); input.ref.artifact.name="inputs.json";
  await f.record.append((await f.record.read()).revision,{kind:"inputs",parent:f.parent,verb:"db:apply",pin:input});
  const ordinal=migrationOrdinal("convert","db:apply",1), action=ports.actionId(f.parent,target,"db:apply",sha(f.apply),ordinal);
  const reservation={kind:"reserve",parent:f.parent,target,step:"convert",verb:"db:apply",sample:1,ordinal,action,input,inputsSha256:input.ref.artifact.sha256} as const;
  const second={...f.first,firstApply:input.ref,child:{parent:f.parent,target,step:"convert",verb:"db:apply",ordinal,inputsSha256:input.ref.artifact.sha256}} as const;
  const before=await readFile(join(f.dir,"fleet.json"));
  await expect(f.record.append((await f.record.read()).revision,{kind:"child",action,reservation,first:second})).rejects.toThrow("record-invalid");
  expect(await readFile(join(f.dir,"fleet.json"))).toEqual(before);
});

test.each(["revision", "document"] as const)("will not dispatch a recorded child with a forged %s", async mismatch => {
  const f=await readyToApply();
  await f.record.intent(f.request,{revision:f.state.revision,first:f.first});
  const run=await f.record.fleet.openRun(f.dir), state=await f.record.read(), original=state.children.at(-1)!;
  const altered={...original,...(mismatch==="revision"?{revision:original.revision-1}:{document:pin(hub,sha("other"),"inputs")})};
  // Model a corrupted projection at this adapter boundary; the real journal built the original child.
  const record={...f.record,applyState:()=>({...state,children:[...state.children.slice(0,-1),altered]})};
  let sends=0, settles=0;
  const journal={async dispatch(){sends++;},async settle(){settles++;}} as unknown as Parameters<typeof applyJournal>[1];
  const site={route:null,ctx:{}} as unknown as Parameters<typeof applyJournal>[2] extends ReadonlyMap<string,infer S> ? S : never;
  const adapter=applyJournal(record,journal,new Map([[hub,site]]));
  const before=await readFile(join(f.dir,"fleet.json"));
  await expect(adapter.dispatchRecorded(run,f.first)).rejects.toThrow("apply-intent-mismatch");
  expect([sends,settles]).toEqual([0,0]);
  expect(await readFile(join(f.dir,"fleet.json"))).toEqual(before);
});

test("retirement-mode first apply requires its latch and writes nothing without it", async () => {
  const scope={cohort:machines.map((id,i)=>({id,core:`core-${i}`})),limits:map(()=>({partBytes:1,planBytes:1})),release:digest,old:workers,
    helperManifestSha256:"a".repeat(64),helper:helperPins(machines,digest),policy:digest,window:spec.cut.window};
  const header:MigrationSpec={...spec,retirement:1,cut:{...spec.cut,mode:"apply",scope:sha(scope)}};
  const documents=new Map<string,Buffer>();
  const retirement={scope:()=>scope,read:(_spec:unknown,_target:string,ref:unknown)=>{
    const bytes=documents.get(canonicalJson(ref)); if (!bytes) throw Error("missing input"); return bytes;
  }};
  const checked={...ports,retirement}, s=scenario(header); s.stop(); const parent=s.begin("prepare");
  const paths=new Map<string,Pin>();
  function ordered(target:string,verb:"db:settle"|"db:list"|"catalog:retire",sample:number) {
    const doc=verb==="db:list"?{version:1,verb}:verb==="catalog:retire"?{version:1,verb,mode:"skip"}:
      sample===0?{version:1,verb,scope:"global"}:{version:1,verb,scope:"stores",input:paths.get(target)!.ref};
    const bytes=Buffer.from(canonicalJson(doc)), input=pin(target,sha([target,verb,sample]),"inputs");
    input.ref.artifact={name:"inputs.json",sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
    documents.set(canonicalJson(input.ref),bytes);
    const ordinal=migrationOrdinal("prepare",verb,sample),action=ports.actionId(parent,target,verb,s.log.specSha256,ordinal);
    s.add({kind:"inputs",parent,verb,pin:input});
    s.add({kind:"reserve",parent,target,verb,step:"prepare",input,inputsSha256:input.ref.artifact.sha256,sample,ordinal,action});
    s.add({kind:"child",action});
    const result=pin(target,action);
    if (verb==="db:list") {result.ref.artifact.name="paths.json"; paths.set(target,result);}
    if (verb==="catalog:retire") result.ref.artifact.name="retirement.json";
    s.add({kind:"result",action,outcome:"success",pin:result,observation:observation(target,action)});
  }
  for (const m of machines) ordered(m,"db:settle",0);
  for (const m of machines) ordered(m,"db:list",0);
  for (const m of machines) ordered(m,"db:settle",1);
  for (const m of machines) ordered(m,"catalog:retire",0);
  for (const m of machines) s.child(parent,m,"db:inventory");
  for (const m of machines) s.child(parent,m,"db:backup-a");
  s.child(parent,hub,"pin:backup-a"); s.child(parent,hub,"db:sync");
  for (const pass of [0,1]) for (const m of machines) s.child(parent,m,"db:streams",pass);
  for (const m of machines) s.child(parent,m,"db:inventory",1);
  for (const m of machines) s.child(parent,m,"db:backup-b");
  s.child(parent,hub,"pin:backup-b"); for (const m of machines) s.child(parent,m,"db:collect");
  const planAction=s.child(parent,hub,"db:plan"), plan=pin(hub,planAction);
  const summary={cohort:`ledger-${run}`,manifest:{name:"manifest.json",sha256:digest,bytes:1},plan:{name:"plan.json",sha256:digest,bytes:1},
    confirm:digest,parts:[],release:digest,limit:1,scopeSha256:header.cut.scope,backups:{}};
  plan.ref.artifact={name:"summary.json",sha256:sha(summary),bytes:Buffer.byteLength(canonicalJson(summary))};
  Object.assign(s.log.journal.at(-1)!.event,{pin:plan,summary});
  s.add({kind:"proof",role:"plan",pin:plan,observation:observation(hub,planAction),expiresAt:Number.MAX_SAFE_INTEGER});
  for (const m of machines) s.child(parent,m,"db:distribute");
  s.add({kind:"finish",action:parent,pin:plan});
  const convert=s.begin("convert");
  for (const [i,m] of machines.entries()) s.child(convert,m,"db:inventory",i,"convert");
  for (const [i,m] of machines.entries()) s.child(convert,m,"db:repeat",i,"convert");
  s.child(convert,hub,"db:repeat",8,"convert");
  for (const [i,m] of machines.entries()) s.child(convert,m,"db:preflight",i,"convert");
  const input=pin(hub,sha("unlatched"),"inputs"); input.ref.artifact.name="inputs.json";
  s.add({kind:"inputs",parent:convert,verb:"db:apply",pin:input});
  expect(replayMigration(s.log,header,checked).firstApply).toBeNull();
  const dir=await directory(); await seed(dir,s.log);
  const record=migrationJournal(dir,header,checked), before=await readFile(join(dir,"fleet.json"));
  await expect(record.intent({parent:convert,target:hub,step:"convert",verb:"db:apply",sample:0,input,inputsSha256:input.ref.artifact.sha256})).rejects.toThrow("record-invalid");
  expect(await readFile(join(dir,"fleet.json"))).toEqual(before);
});

test.each(["success","failed","unknown","unpublished"] as const)("recovers a pending plan from its %s observation without dispatching again", async outcome => {
  const clock=vi.spyOn(Date,"now").mockReturnValue(1_000_000);
  onTestFinished(()=>clock.mockRestore());
  const s=scenario(); s.prepare();
  const planIndex=s.log.journal.findIndex(row=>row.event.kind==="reserve" && row.event.verb==="db:plan");
  expect(planIndex).toBeGreaterThan(0);
  s.log.journal.splice(planIndex+2); s.log.revision=s.log.journal.length;
  const dir=await directory(); await seed(dir,s.log);
  const record=migrationJournal(dir,spec,ports), runState=await record.read(), fleet=await record.fleet.openRun(dir), view=record.trial(fleet);
  expect(trialBarrier(replayTrial(view.trial.cut,view.trial.events),view,runState.lastAt+1)).toBe("recover");
  const pending=runState.children.at(-1)!;
  expect(pending.verb).toBe("db:plan"); expect(pending.result).toBeNull();
  let sends=0, reads=0, restores=0, revokes=0;
  const refuse=async ():Promise<never>=>{throw Error("unexpected effect");};
  const effects:DriverEffects={check:refuse,read:refuse,copy:refuse,inputs:refuse,cold:refuse,observe:refuse,plan:refuse,
    async dispatch(){sends++;}, async revoke(){revokes++;},
    async restore(state){
      restores++;
      return state.roots.filter(r=>r.intent.step==="restore" && !r.result).map(({intent:{target,action}})=>
        ({kind:"proof" as const,role:"restored" as const,pin:pin(target,action),observation:observation(target,action,"3"),expiresAt:Number.MAX_SAFE_INTEGER}));
    },
    async settle(child){
      reads++; expect(child.action).toBe(pending.action);
      return outcome==="success" ? {kind:"result",action:child.action,outcome,pin:pin(hub,child.action),observation:observation(hub,child.action)} :
        {kind:"result",action:child.action,outcome,pin:null,observation:null};
    }};
  const driver=driverJournal(record,effects);
  const sites=new Map([[hub,{ctx:{local:{readReceipt:refuse}},route:null}]]) as unknown as Parameters<NonNullable<typeof driver.recoverTrial>>[1];
  const saved=await driver.fleet.openRun(dir);
  if (outcome==="success" || outcome==="failed") {
    expect(await driver.recoverTrial!(saved,sites)).toBe("trial-restored");
    const recovered=await record.read();
    expect(recovered.children.at(-1)?.result?.outcome).toBe(outcome);
    expect(recovered.outcome).toBe("trial-restored");
    expect(restores).toBe(1);
  } else {
    await expect(driver.recoverTrial!(saved,sites)).rejects.toThrow();
    const held=await record.read();
    expect(held.children.at(-1)?.result).toBeNull();
    expect(held.events.some(event=>event.kind==="revoke-permits")).toBe(true);
    expect(restores).toBe(0);
  }
  expect([reads,sends,revokes]).toEqual([1,0,1]);
});

test("only matching terminal child results settle a pending plan observation", async () => {
  const action=sha("pending-plan");
  const success={kind:"result",action,outcome:"success",pin:pin(hub,action),observation:observation(hub,action)} as const;
  const failed={kind:"result",action,outcome:"failed",pin:null,observation:null} as const;
  expect(await observeChild(action,async()=>success,100,200)).toEqual(success);
  expect(await observeChild(action,async()=>failed,100,200)).toEqual(failed);
  for (const outcome of ["unknown","unpublished"] as const) {
    const pending={kind:"result",action,outcome,pin:null,observation:null} as const;
    expect(await observeChild(action,async()=>pending,100,200)).toBeNull();
  }
  await expect(observeChild(action,async()=>({...success,action:sha("different")}),100,200)).rejects.toThrow();
});
