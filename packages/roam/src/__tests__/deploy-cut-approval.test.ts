import { piSessionId } from "./deploy-session-fixture";
import {withProcessLock} from '@spider/herdr/sessions/registry';
import {ownerOperation} from '../deploy-owner';
import {fixtureBuild} from './deploy-fakes';
import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
vi.mock("../../../subagents/src/process-identity.js",()=>({processStartTime:()=>"synthetic:1"}));
import { canonicalJson, type Site, type Request } from "../deploy-wire";
import { bindRetainedPlanScope } from "../deploy-ledger-prepare";
import { bindCut, readCut, retainCut, readRetainedCut, planScope, checkCutForLaunch, describeCutScope, type ApprovalBinding, type BackupProducer, type Context, type Cut, type CutPorts, type Scope, type ScopeDocument, type TrialEvidence, type Window } from "../deploy-cut-approval";
import type { Approval } from "../deploy-release";

const hash = (v:unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
const id = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const h = (c:string) => c.repeat(64);
const window:Window = {start:100,end:200};
const run = id(90);
const receipt = {artifact:{name:"trial.json",sha256:h("f"),bytes:42},from:{run:id(91),action:h("e"),slot:"act"}};
const machines = Array.from({length:8},(_,n)=>({id:id(n+1),core:`core-${n+1}`,build:h("a")}));
const context:Context = {controller:piSessionId(1),router:piSessionId(2),command:h("c"),successor:null};
function doc(s:Scope,w:Window):ScopeDocument {
  return {cohort:s.machines.map(({id,core})=>({id,core})),limits:s.limits,release:s.release,
    old:Object.fromEntries(s.machines.map(m=>[m.id,m.build])),helperManifestSha256:s.helperManifestSha256,helper:s.helper,policy:s.policy,window:w};
}
function fixture(root:string,mode:"trial"|"migration"="trial") {
  const a:Approval = {version:1,attempt:id(40),archiveSha256:h("1"),manifestSha256:h("2"),platformsSha256:h("3"),
    hub:machines[0].id,peers:machines.slice(1).map(m=>({uuid:m.id,core:m.core})),controller:context.controller};
  const scope:Scope = {machines, ...context, helperManifestSha256:'a'.repeat(64),helper:helperPins(machines.map(m=>m.id),h("4")),policy:h("5"),release:h("6"),environment:"isolated",
    limits:Object.fromEntries(machines.map(m=>[m.id,{partBytes:1234,planBytes:5678}]))};
  const dir=join(root,"roam/deploy/approvals");mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,`${a.archiveSha256}.json`),canonicalJson(a),{mode:0o600});
  const claim:ApprovalBinding = {approval:a,release:scope.release,operation:mode,scope:hash(doc(scope,window)),context:hash(context),environment:scope.environment,used:false};
  let answered=true;
  const ports:CutPorts = {async withApproval(_root,_a,fn) {if(!answered) throw Error("decision-unanswered"); return fn(claim);},async checkSuccessor(s){if(s.successor) throw Error("successor-not-approved");}};
  return {a,scope,claim,ports,unanswer:()=>{answered=false;}};
}
function producers():BackupProducer[] {
  return machines.flatMap((m,i)=>(["a","b"] as const).map((g,j)=>{
    const action=(j ? "b" : "a").repeat(63)+(i+1).toString(16);
    return {machine:m.id,verb:g === "a" ? "db:backup-a" as const : "db:backup-b" as const,action,
      ref:{artifact:{name:`backup-${g}.json`,sha256:h(j ? "d" : "e"),bytes:42},from:{run,action,slot:"act"}}};
  }));
}
const setup = (onTestFinished:(fn:()=>void)=>void) => {
  const root=mkdtempSync(join(tmpdir(),"cut-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));return root;
};

test("the approval preview covers all static inputs without run evidence",({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),preview=describeCutScope(f.scope,window);
  expect(preview.scope).toEqual(doc(f.scope,window));
  expect(preview.context).toEqual(context);
  expect(preview.scopeSha256).toBe(f.claim.scope);
  expect(preview.contextSha256).toBe(f.claim.context);
  expect(preview.environment).toBe("isolated");
  expect(describeCutScope({...f.scope,machines:[...f.scope.machines].reverse()},window)).toEqual(preview);
  const limits={...f.scope.limits};delete limits[machines[0].id];
  expect(()=>describeCutScope({...f.scope,limits},window)).toThrow();
});

test("retirement digests and counts are part of the approved retained scope",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);
  const retire={ [machines[0].id]:{expectSha256:h("a"),protectSha256:h("b"),counts:{absent:2,stub:1,legacy:3,staleBinding:4,orphanBinding:5}} };
  const input={...f.scope,retire}, preview=describeCutScope(input,window);
  expect(preview.scope).toMatchObject({retire});
  expect(preview.scopeSha256).not.toBe(f.claim.scope);
  await expect(bindCut(root,f.a,input,window,"trial",f.ports)).rejects.toThrow();
  f.claim.scope=preview.scopeSha256;
  const pin=await bindCut(root,f.a,input,window,"trial",f.ports),cut=await readCut(root,f.a,pin);
  mkdirSync(join(root,"roam/deploy/runs",run),{recursive:true,mode:0o700});
  await retainCut(root,f.a,pin,run);
  expect(readRetainedCut(root,f.a,pin,run,cut).scope).toMatchObject({retire});
  const rows=producers();
  const planned=await planScope(root,f.a,pin,run,cut,{producers:async()=>rows,verify:async()=>{}});
  expect(planned).toMatchObject({retire});
  expect(()=>describeCutScope({...input,retire:{[id(99)]:retire[machines[0].id]}},window)).toThrow();
  expect(()=>describeCutScope({...input,retire:{[machines[0].id]:{...retire[machines[0].id],counts:{...retire[machines[0].id].counts,stub:-1}}}},window)).toThrow();
});

test("an approved trial round trips its pinned private bytes and cannot replay",async ({onTestFinished})=>{
  const root=setup(onTestFinished), f=fixture(root);
  const pin=await bindCut(root,f.a,f.scope,window,undefined,f.ports);
  const cut=await readCut(root,f.a,pin);
  expect(cut).toMatchObject({id:"ledger-v15",mode:"trial",attempt:f.a.attempt,scope:hash(doc(f.scope,window)),release:f.scope.release,window});
  expect(pin.bytes).toBe(readFileSync(join(root,"roam/deploy/cuts",`${f.a.attempt}.json`)).length);
  await expect(bindCut(root,f.a,f.scope,window,"apply",f.ports)).rejects.toThrow();
  await expect(bindCut(root,f.a,f.scope,window,"trial",f.ports)).rejects.toThrow();
});

test("the one-use cut pin must match its durable claim",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  expect((await readCut(root,f.a,pin)).mode).toBe("trial");
  const dir=join(root,"roam/deploy/cut-claims");mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,`${f.a.attempt}.json`),canonicalJson({version:1,approval:h("9"),pin}),{mode:0o600});
  await expect(readCut(root,f.a,pin)).rejects.toThrow();
});

test("a cut is published whole rather than exposed before its bytes",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),target=join(root,"roam/deploy/cuts",`${f.a.attempt}.json`);
  let exposed=false;const original=fs.writeFileSync;
  const spy=vi.spyOn(fs,"writeFileSync").mockImplementation((file,data,options)=>{
    if (typeof file === "number" && fs.existsSync(target) && fs.statSync(target).size === 0) exposed=true;
    return original(file,data,options);
  });
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  expect(exposed).toBe(false);expect((await readCut(root,f.a,pin)).mode).toBe("trial");
});

test("competing claims cannot publish two cuts for one attempt",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);
  const results=await Promise.allSettled([
    bindCut(root,f.a,f.scope,window,"trial",f.ports),bindCut(root,f.a,f.scope,window,"trial",f.ports),
  ]);
  const accepted=results.filter(result=>result.status === "fulfilled"),refused=results.filter(result=>result.status === "rejected");
  expect(accepted).toHaveLength(1);expect(refused).toHaveLength(1);
  if (accepted[0].status !== "fulfilled") throw Error("missing-cut");
  expect((await readCut(root,f.a,accepted[0].value)).mode).toBe("trial");
});

test("same archive with a different operation is refused",async ({onTestFinished})=>{
  const root=setup(onTestFinished), f=fixture(root);
  await expect(bindCut(root,f.a,f.scope,window,"apply",f.ports)).rejects.toThrow();
  const pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  expect((await readCut(root,f.a,pin)).mode).toBe("trial");
});

test("unanswered or reused decision never starts",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);f.unanswer();
  await expect(bindCut(root,f.a,f.scope,window,"trial",f.ports)).rejects.toThrow();
  const root2=setup(onTestFinished),g=fixture(root2);g.claim.used=true;
  await expect(bindCut(root2,g.a,g.scope,window,"trial",g.ports)).rejects.toThrow();
  g.claim.used=false;expect((await bindCut(root2,g.a,g.scope,window,"trial",g.ports)).attempt).toBe(g.a.attempt);
});

test("approved release, identity, limits, window and context cannot drift",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);
  const drift:Scope[]=[
    {...f.scope,helperManifestSha256:h("9")},
    {...f.scope,helper:{...f.scope.helper,[machines[1].id]:{...f.scope.helper[machines[1].id],nodePath:'/other/node'}}},
    {...f.scope,release:h("9")}, {...f.scope,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines.map(m=>m.id),h("9"))}, {...f.scope,policy:h("9")},
    {...f.scope,machines:f.scope.machines.map((m,i)=>i === 1 ? {...m,core:"other-core"} : m)},
    {...f.scope,machines:f.scope.machines.map((m,i)=>i === 1 ? {...m,build:h("9")} : m)},
    {...f.scope,limits:{...f.scope.limits,[machines[0].id]:{partBytes:1235,planBytes:5678}}},
    {...f.scope,command:h("9")}, {...f.scope,environment:"live"},
  ];
  for (const changed of drift) await expect(bindCut(root,f.a,changed,window,"trial",f.ports)).rejects.toThrow();
  await expect(bindCut(root,f.a,f.scope,{start:100,end:201},"trial",f.ports)).rejects.toThrow();
  expect((await bindCut(root,f.a,f.scope,window,"trial",f.ports)).attempt).toBe(f.a.attempt);
});

test("approval binding must have a definite unused state",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);
  (f.claim as {used:unknown}).used=undefined;
  await expect(bindCut(root,f.a,f.scope,window,"trial",f.ports)).rejects.toThrow();
  f.claim.used=false;
  expect((await bindCut(root,f.a,f.scope,window,"trial",f.ports)).attempt).toBe(f.a.attempt);
});

test("approval binding may not change while checking a successor",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root);f.scope.successor=h("7");
  f.claim.context=hash({...context,successor:h("7")});
  f.ports.checkSuccessor=async()=>{f.claim.operation="migration";};
  await expect(bindCut(root,f.a,f.scope,window,"trial",f.ports)).rejects.toThrow();
  f.claim.operation="trial";f.ports.checkSuccessor=async()=>{};
  expect((await bindCut(root,f.a,f.scope,window,"trial",f.ports)).attempt).toBe(f.a.attempt);
});

test("changed policy invalidates a live trial for apply",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root,"migration");
  f.scope.environment="live";f.claim.environment="live";
  const pin=await bindCut(root,f.a,f.scope,window,"apply",f.ports);
  const apply=await readCut(root,f.a,pin), oldScope={...doc(f.scope,window),policy:h("9"),window:{start:10,end:20}};
  const trialCut:Cut={...apply,mode:"trial",attempt:id(41),approval:h("8"),policy:h("9"),scope:hash(oldScope),window:oldScope.window};
  const evidence:TrialEvidence={cut:trialCut,scope:oldScope,context,archive:f.a.archiveSha256,receipt};
  const p={now:()=>150,assertConsumed:async()=>{},trial:async()=>evidence,checkSuccessor:async()=>{}};
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
  const goodScope={...oldScope,policy:f.scope.policy};evidence.scope=goodScope;
  evidence.cut={...trialCut,policy:f.scope.policy,scope:hash(goodScope),environment:"isolated"};
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
  evidence.cut={...evidence.cut,environment:"live"};
  const saved=evidence.receipt;(evidence as {receipt:unknown}).receipt=null;
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
  evidence.receipt=saved;
  expect((await checkCutForLaunch(root,f.a,pin,p)).mode).toBe("apply");
});

test("the run plan scope comes from the approved static scope and verified producers",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports),cut=await readCut(root,f.a,pin);
  mkdirSync(join(root,"roam/deploy/runs",run),{recursive:true,mode:0o700});
  await retainCut(root,f.a,pin,run);
  expect(readRetainedCut(root,f.a,pin,run,cut)).toEqual({cut,scope:doc(f.scope,window),context,archive:f.a.archiveSha256});
  const rows=producers(), verified:string[]=[];
  const result=await planScope(root,f.a,pin,run,cut,{producers:async()=>rows,verify:async(m,v,ref)=>{verified.push(`${m}/${v}/${ref.from.action}`);}});
  expect(result.cohort).toEqual(machines.map(m=>m.id));
  expect(result.limits[machines[0].id]).toEqual({partBytes:1234,planBytes:5678});
  expect(result.backups[machines[0].id]).toEqual({a:rows[0].ref,b:rows[1].ref});
  expect(verified).toHaveLength(16);
  const site:Site = {root,agentDir:root,machine:machines[0].id,role:"hub",runDir:join(root,"roam/deploy/runs")};
  const q:Request = {version:1,run,target:site.machine,action:h("a"),parent:id(92),ordinal:0,revision:0,intentAt:100,step:"preflight",verb:"preflight",role:"act",nonce:id(93),specSha256:h("b"),workerSha256:h("c"),inputsSha256:null,input:{name:"input.json",sha256:h("d"),bytes:1}};
  const joinedVerified:string[]=[];
  const joined=bindRetainedPlanScope(async()=>({approval:f.a,pin,cut,ports:{producers:async()=>rows,verify:async(m,v,ref)=>{joinedVerified.push(`${m}/${v}/${ref.from.action}`);}}}));
  expect(await joined(site,q)).toEqual(result);
  expect(joinedVerified).toHaveLength(16);
  await expect(joined(site,{...q,run:id(91)})).rejects.toThrow();
  await expect(joined(site,{...q,target:machines[1].id})).rejects.toThrow();
  await expect(planScope(root,f.a,pin,run,cut,{producers:async()=>rows.slice(1),verify:async()=>{}})).rejects.toThrow();
  await expect(planScope(root,f.a,pin,run,cut,{producers:async()=>[...rows,rows[0]],verify:async()=>{}})).rejects.toThrow();
  const foreign=structuredClone(rows);foreign[0].ref.from.run=id(91);
  await expect(planScope(root,f.a,pin,run,cut,{producers:async()=>foreign,verify:async()=>{}})).rejects.toThrow();
  const duplicate=structuredClone(rows);duplicate[2].action=duplicate[0].action;duplicate[2].ref.from.action=duplicate[0].action;
  await expect(planScope(root,f.a,pin,run,cut,{producers:async()=>duplicate,verify:async()=>{}})).rejects.toThrow();
  const altered=structuredClone(rows);altered[0].ref.artifact.sha256=h("9");
  await expect(planScope(root,f.a,pin,run,cut,{producers:async()=>altered,verify:async(m,v,ref)=>{
    const saved=rows.find(r=>r.machine === m && r.verb === v);if (!saved || canonicalJson(saved.ref) !== canonicalJson(ref)) throw Error("bad-backup");
  }})).rejects.toThrow();
});

test("a cut cannot authorize a launch outside the consumed approval",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  let consumed=false;
  const p={now:()=>150,assertConsumed:async()=>{if(!consumed) throw Error("not-consumed");},trial:async()=>{throw Error("no-trial");},checkSuccessor:async()=>{}};
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
  consumed=true;expect((await checkCutForLaunch(root,f.a,pin,p)).mode).toBe("trial");
});

test("the approved window must still be open after trial verification",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root,"migration"),pin=await bindCut(root,f.a,f.scope,window,"apply",f.ports);
  const apply=await readCut(root,f.a,pin),prior={...doc(f.scope,window),window:{start:10,end:20}};
  const trialCut:Cut={...apply,mode:"trial",attempt:id(41),approval:h("8"),scope:hash(prior),window:prior.window};
  const evidence:TrialEvidence={cut:trialCut,scope:prior,context,archive:f.a.archiveSha256,receipt};
  let now=150;const p={now:()=>now,assertConsumed:async()=>{},trial:async()=>{now=201;return evidence;},checkSuccessor:async()=>{}};
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
});

test("changing the pinned context during trial verification holds",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root,"migration"),pin=await bindCut(root,f.a,f.scope,window,"apply",f.ports);
  const apply=await readCut(root,f.a,pin),prior={...doc(f.scope,window),window:{start:10,end:20}};
  const previous:Cut={...apply,mode:"trial",attempt:id(41),approval:h("8"),scope:hash(prior),window:prior.window};
  const evidence:TrialEvidence={cut:previous,scope:prior,context,archive:f.a.archiveSha256,receipt};
  const p={now:()=>150,assertConsumed:async()=>{},trial:async()=>evidence,checkSuccessor:async()=>{}};
  expect((await checkCutForLaunch(root,f.a,pin,p)).mode).toBe("apply");
  p.trial=async()=>{
    const file=join(root,"roam/deploy/cuts",`${f.a.attempt}.json`),data=JSON.parse(readFileSync(file,"utf8"));
    data.context.command=h("9");const bytes=Buffer.from(canonicalJson(data));writeFileSync(file,bytes,{mode:0o600});
    pin.sha256=createHash("sha256").update(bytes).digest("hex");pin.bytes=bytes.length;return evidence;
  };
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
});

test("an apply cannot use a trial window that overlaps its own",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root,"migration"),pin=await bindCut(root,f.a,f.scope,window,"apply",f.ports);
  const apply=await readCut(root,f.a,pin),prior={...doc(f.scope,window),window:{start:10,end:150}};
  const previous:Cut={...apply,mode:"trial",attempt:id(41),approval:h("8"),scope:hash(prior),window:prior.window};
  const p={now:()=>150,assertConsumed:async()=>{},trial:async()=>({cut:previous,scope:prior,context,archive:f.a.archiveSha256,receipt}),checkSuccessor:async()=>{}};
  await expect(checkCutForLaunch(root,f.a,pin,p)).rejects.toThrow();
});

test("reading a cut cannot follow a pin changed during approval lookup",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  const file=join(root,"roam/deploy/cuts",`${f.a.attempt}.json`),data=JSON.parse(readFileSync(file,"utf8"));
  const read=readCut(root,f.a,pin);data.context.command=h("9");
  const bytes=Buffer.from(canonicalJson(data));writeFileSync(file,bytes,{mode:0o600});
  pin.sha256=createHash("sha256").update(bytes).digest("hex");pin.bytes=bytes.length;
  await expect(read).rejects.toThrow();
});

test("a modified cut or scope digest is rejected",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root),pin=await bindCut(root,f.a,f.scope,window,"trial",f.ports);
  const file=join(root,"roam/deploy/cuts",`${f.a.attempt}.json`),value=JSON.parse(readFileSync(file,"utf8"));
  value.cut.mode="apply";writeFileSync(file,canonicalJson(value),{mode:0o600});
  await expect(readCut(root,f.a,pin)).rejects.toThrow();
});

test("disposable approval binds normalized prefixes and disclosed counts",({onTestFinished})=>{
  const {scope}=fixture(setup(onTestFinished));
  const counts={absent:0,stub:0,legacy:0,staleBinding:0,orphanBinding:0,disposable:2,tables:{projects:2},
    content:{stores:1,openTodos:1,todos:2,decisions:3,runs:4,sessions:5}};
  const approve=(disposablePrefixes:string[],values=counts)=>describeCutScope({...scope,retire:{[id(1)]:{
    expectSha256:h("1"),protectSha256:h("2"),disposablePrefixes,counts:values}}},window).scopeSha256;
  const digest=approve(["/a","/b"]);
  expect(approve(["/a"])).not.toBe(digest);
  expect(approve(["/a","/b"],{...counts,content:{...counts.content,runs:3}})).not.toBe(digest);
  for (const prefixes of [["relative"],["/"],["/a/../b"],["/b","/a"],["/a","/a"],[]]) expect(()=>approve(prefixes)).toThrow();
  expect(()=>approve(["/a"],{...counts,disposable:1})).toThrow();
  expect(()=>approve(["/a"],{...counts,content:{...counts.content,todos:0}})).toThrow();
});

test("the apply owner reads only the pinned spend while the launcher holds the approval lock",async ({onTestFinished})=>{
  const root=setup(onTestFinished),f=fixture(root,"migration"),{a}=f,base=join(root,"roam/deploy");
  const pin=await bindCut(root,a,f.scope,window,"apply",f.ports),cut=await readCut(root,a,pin);
  const run=a.attempt,dir=join(base,'runs',run),used=join(base,'approval-attempts',`${run}.json`);
  for(const d of [dir,join(base,'approval-attempts')])mkdirSync(d,{mode:0o700,recursive:true});
  await retainCut(root,a,pin,run);
  const save=(file:string,v:unknown)=>writeFileSync(file,canonicalJson(v),{mode:0o600});
  save(join(dir,'cut-pin.json'),{pin,cut});
  const release={archiveSha256:a.archiveSha256,releaseSha256:cut.release,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:h('a'),readyAt:1,schema:15};
  const input={approval:a,release},route={socket:join(root,'core.sock'),coreId:machines[0].core};
  const spent={version:2,attempt:run,archiveSha256:a.archiveSha256,releaseSha256:cut.release,operation:'migration',
    approvalSha256:hash(a),cutSha256:pin.sha256,cohortSha256:hash(doc(f.scope,window).cohort),aliasesSha256:hash(machines.map(m=>m.id)),enrollmentSha256:hash(null)};
  function start(record:unknown){
    const spentSha256=hash(record);
    save(join(base,'active.json'),{version:1,run,input,route,phase:'starting',startedAt:1,launch:id(80),spentSha256,inputSha256:hash({input,route,spentSha256})});
  }
  fs.unlinkSync(join(base,'approvals',`${a.archiveSha256}.json`));
  await withProcessLock(base,'approval',async()=>{
    start(spent);
    await expect(ownerOperation(root,run)).rejects.toThrow();expect(fs.existsSync(used)).toBe(false);
    save(used,spent);expect(await ownerOperation(root,run)).toBe('migration');
    for(const change of [{attempt:id(99)},{releaseSha256:h('b')},{cutSha256:h('c')},{cohortSha256:h('d')},{operation:'trial'}]){
      const other={...spent,...change};start(other);save(used,other);
      await expect(ownerOperation(root,run)).rejects.toThrow();
      expect(readFileSync(used,'utf8')).toBe(canonicalJson(other));
    }
    start(spent);save(used,{...spent,aliasesSha256:h('e')});await expect(ownerOperation(root,run)).rejects.toThrow();
    save(used,spent);expect(await ownerOperation(root,run)).toBe('migration');
  });
},30000);
