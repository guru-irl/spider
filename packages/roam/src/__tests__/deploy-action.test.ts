import { workerPins, openRun,transition,type FleetSpec } from "../fleet-record";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash,randomUUID } from "node:crypto";
import { chmodSync,existsSync,readFileSync,readdirSync,watch,mkdtempSync,mkdirSync,realpathSync,renameSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join } from "node:path";
import { expect,onTestFinished,test,vi } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { readInputs,journalStep,jobEffect,successReceipt,localJobs,localChildProbe,execute,settle,type LocalJobs,type SettleContext } from "../deploy-action";
import { actionId,artifactPath,canonicalJson,encodeRequest,encodeReceipt,parseReceipt,type Request,type Site,type WireReceipt,type JobState } from "../deploy-wire";
import * as admission from "../deploy-admission";
import type { DeployRoute } from "../deploy-route-types";
import { expectedEffect,pinExpected } from "../fleet-evidence";
import { foldReceipt,pinnedRequest } from "../fleet-step";

vi.mock("../deploy-owner",()=>({deployEnv:()=>({LANG:"C"})}));
test.runIf(process.platform==="darwin")("birth checks use the system ps regardless of PATH",async()=>{
  const real=await vi.importActual<typeof import("@spider/herdr/jobs/handoff")>("@spider/herdr/jobs/handoff");
  const saved=process.env.PATH;
  try {
    process.env.PATH="/nonexistent";
    expect(real.processStartIdentity(process.pid)).toBeTruthy();
  } finally { process.env.PATH=saved; }
});
vi.mock("@spider/herdr/jobs/handoff",()=>({processStartIdentity:()=>"fixture"}));
vi.mock("@spider/herdr/sessions/id-lock",()=>({localBootId:async()=>"boot-1"}));
const sha = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const ref = (name:string,bytes:Buffer) => ({name,bytes:bytes.length,sha256:sha(bytes)});
function put(file:string,bytes:Buffer) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,bytes,{flag:"wx",mode:0o600});
}
async function setup(role:Site["role"]) {
  const fake = deployFakes(), target = fake.site.machine, hub = role === "hub" ? target : randomUUID();
  const root = mkdtempSync(join(realpathSync(tmpdir()),"actions-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id = randomUUID(), d = sha("release"), site = {...fake.site,root,role,runDir:join(root,"roam/deploy/runs")};
  const spec:FleetSpec = {version:2,run:id,hub,archiveSha256:d,...workerPins(id,{[hub]:sha("darwin"),[target]:d}),rosterSha256:d,drainBudgetMs:120000,readyAt:Date.now()-200000,
    releaseSha256:d,schema:1,runtime:"node",build:fixtureBuild,machines:hub===target?[target]:[hub,target],homes:[],scopeSha256:d,authoritySha256:d,settings:{[hub]:d,[target]:d}};
  const dir = join(site.runDir,id); mkdirSync(dir,{recursive:true,mode:0o700});
  let run = await openRun(dir,spec);
  const action = actionId(id,target,"preflight",run.specSha256,0);
  run = await transition(dir,run.revision,{kind:"intent",step:"preflight",action,target});
  const q = pinnedRequest(run,{target,step:"preflight",operationId:action});
  put(join(dir,"outbox",`${action}.json`),encodeRequest(q));
  const facts = {run:id,step:q.step,revision:q.revision,settingsSha256:d,rosterSha256:d,compatible:true};
  const claim = Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+"\n");
  const result = ref("claim.json",claim);
  const wire = (request:Request,artifact=result):WireReceipt => parseReceipt(encodeReceipt({version:1,run:id,machine:target,action,role:request.role,
    nonce:request.nonce,boot:fake.clock.boot,workerSha256:d,outcome:"success",effectSha256:result.sha256,artifacts:[artifact]}));
  let state:JobState = {state:"in-flight",started:{pid:12,birth:"linux:7"}};
  const jobs:LocalJobs = {
    async startJob(_,request) {
      expect(request.role).toBe("observe");
      const bytes = Buffer.from(canonicalJson({request,boot:fake.clock.boot,facts}));
      const slot = `observe-${request.nonce.replaceAll("-","")}`;
      put(artifactPath(site,id,action,slot,"observation.json"),bytes);
      fake.remote.set(slot,bytes);
      return {state:"unknown",reason:"pending"};
    },
    async readReceipt(_,request,slot) {
      if (slot === "act") {expect(request).toEqual(q);return state;}
      const bytes = fake.remote.get(slot)!;
      return {state:"receipt",receipt:wire(request,ref("observation.json",bytes))};
    },
  };
  const route:DeployRoute|null = role === "hub" ? null : {...jobs,
    async transfer(direction,runId,key,slot,artifact,file) {
      expect([direction,runId,key]).toEqual(["get",id,action]);
      put(file,slot === "act" ? claim : fake.remote.get(slot)!);
    },async runShort(){throw Error();},async probe(){throw Error();},async confirmProbeAbsent(){throw Error();}};
  const ctx:SettleContext = {site,local:route?null:jobs,verify:async()=>({ok:true}),stage:{archiveSha256:d,workerSha256:d,node:{path:"/node",sha256:d},manifest:{artifact:{name:"tree.json",sha256:d,bytes:1},from:run.spec.bootstrap[target]}}};
  return {run,q,route,ctx,fake,wire,claim,result,set:(s:JobState)=>{state=s;},check:()=>settle(run,q,route,ctx)};
}

test.each(["hub","box"] as const)("lost reply while job still runs: %s",async role=>{
  const f = await setup(role);
  await f.fake.provider.act(f.ctx.site,f.q);
  const first = await f.check();
  expect(first.kind).toBe("observe");
  const waiting = await foldReceipt(f.run,first);
  vi.useFakeTimers({toFake:["Date"]});
  onTestFinished(()=>{vi.useRealTimers();});
  f.fake.clock.advance(180001);
  vi.setSystemTime(f.q.intentAt+f.fake.clock.now());
  f.set({state:"unknown",reason:"pending"});
  expect((await f.check()).kind).toBe("observe");
  put(artifactPath(f.ctx.site,f.q.run,f.q.action,"act","claim.json"),f.claim);
  f.set({state:"receipt",receipt:f.wire(f.q)});
  const second = await settle(waiting,f.q,f.route,f.ctx);
  expect(second.kind).toBe("success");
  const done = await foldReceipt(waiting,second);
  expect(done.targets.find(t=>t.target === f.q.target)?.history[0].result).toEqual(second);
  expect(f.fake.effects).toEqual([f.q.action]);
});

test("local child evidence reads the published request and does not invent an absence proof",async()=>{
  const {ctx:{site},q}=await setup("hub"), probe=localChildProbe(async()=>"possible");
  const file=(name:string)=>artifactPath(site,q.run,q.action,"act",name);
  expect(await probe.read(site,q)).toMatchObject({request:null,started:null,process:null,launch:"possible"});
  put(file("request.json"),encodeRequest(q));
  expect(await probe.read(site,q)).toMatchObject({request:encodeRequest(q),started:null,process:null,launch:"possible"});
  const owner=Buffer.from(canonicalJson({pid:42,birth:"old"}));put(file("started.json"),owner);
  expect(await probe.read(site,q)).toMatchObject({request:encodeRequest(q),started:owner,process:"dead",boot:"boot-1"});
});

test("local child evidence verifies the saved exit against receipt bytes and owner",async()=>{
  const {ctx:{site},q,wire}=await setup("hub"), probe=localChildProbe(async()=>"possible");
  const file=(name:string)=>artifactPath(site,q.run,q.action,"act",name);
  put(file("request.json"),encodeRequest(q));
  put(file("started.json"),Buffer.from(canonicalJson({pid:42,birth:"old"})));
  const receipt=encodeReceipt(wire(q));put(file("receipt.json"),receipt);
  put(file("exit.json"),Buffer.from(canonicalJson({pid:42,exit:0,digest:sha(receipt)})));
  expect(await probe.read(site,q)).toMatchObject({receipt,exit:0,process:"dead",boot:"boot-1"});
});

test("only an unpublished slot proves non-execution",async()=>{
  const f = await setup("hub");
  f.set({state:"absent"}); expect((await f.check()).kind).toBe("unpublished");
});

test("an explicit failure stays failed; a hub without a local adapter refuses",async()=>{
  const f = await setup("hub");
  const {effectSha256,...receipt} = f.wire(f.q);
  f.set({state:"receipt",receipt:{...receipt,outcome:"failed",artifacts:[]}});
  expect((await f.check()).kind).toBe("failed");
  f.ctx.local=null;
  expect((await f.check()).kind).toBe("hold");
});

test("an action returns every verified provider artifact in its receipt result",async()=>{
  const f = await setup("hub"), {site} = f.ctx, {q} = f;
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  put(file("request.json"),encodeRequest(q));
  put(file("started.json"),Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  put(artifactPath(site,q.run,q.action,"in","spec.json"),Buffer.from(canonicalJson(f.run.spec)));
  const extraBytes = Buffer.from("restart evidence"), extra = ref("launch-0.json",extraBytes);
  const result = await execute(site,q,{...f.fake.provider,async act(){
    put(file("claim.json"),f.claim); put(file(extra.name),extraBytes);
    return {...f.result,artifacts:[extra]};
  }});
  expect(result.artifacts).toEqual([f.result,extra]);
  expect(successReceipt(site,q,result,"boot-1").artifacts).toEqual([f.result,extra]);
  expect(()=>successReceipt(site,q,{...result,artifacts:[f.result]},"boot-1")).toThrow();
});

test.each([
  {step:"stage" as const,names:[],allowed:false},
  {step:"stage" as const,names:["prior-tree.json"],allowed:true},
  {step:"install" as const,names:["publication.json","replacement.json"],allowed:false},
  {step:"install" as const,names:["publication.json","replacement.json","replacements.json"],allowed:true},
])("receipt requires $step evidence: $allowed",async({step,names,allowed})=>{
  const f = await setup("hub"), site = f.ctx.site, q = {...f.q,step,verb:step,action:actionId(f.q.parent,f.q.target,step,f.q.input.sha256,f.q.ordinal)};
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  const primary = ref("claim.json",f.claim); put(file(primary.name),f.claim);
  const extra = names.map(name=>{const bytes = Buffer.from(name); put(file(name),bytes); return ref(name,bytes);});
  const result = {...primary,artifacts:[primary,...extra]};
  put(file("result.json"),Buffer.from(canonicalJson({primary,artifacts:result.artifacts,owner:{pid:1,birth:"x"},boot:"boot-1"})));
  if (allowed) expect(successReceipt(site,q,result,"boot-1").artifacts).toEqual(result.artifacts);
  else expect(()=>successReceipt(site,q,result,"boot-1")).toThrow("receipt-invalid");
});

test.each([
  {session:undefined,names:[],allowed:true},
  {session:"00000000-0000-4000-8000-000000000003",names:[],allowed:false},
  {session:"00000000-0000-4000-8000-000000000003",names:["launch-0.json"],allowed:false},
  {session:"00000000-0000-4000-8000-000000000003",names:["launch-0.json","terminals.json"],allowed:true},
])("restart receipt requires launch evidence only for a session: $session $names",async({session,names,allowed})=>{
  const f = await setup("hub"), site = f.ctx.site, step = "restart" as const;
  const q = {...f.q,step,verb:step,action:actionId(f.q.parent,f.q.target,step,f.q.input.sha256,f.q.ordinal),...(session === undefined ? {} : {session})};
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  const primary = ref("claim.json",f.claim); put(file(primary.name),f.claim);
  const extra = names.map(name=>{const bytes = Buffer.from(name); put(file(name),bytes); return ref(name,bytes);});
  const result = {...primary,artifacts:[primary,...extra]};
  put(file("result.json"),Buffer.from(canonicalJson({primary,artifacts:result.artifacts,owner:{pid:1,birth:"x"},boot:"boot-1"})));
  if (allowed) expect(successReceipt(site,q,result,"boot-1").artifacts).toEqual(result.artifacts);
  else expect(()=>successReceipt(site,q,result,"boot-1")).toThrow("receipt-invalid");
});

test.each(["valid","changed"] as const)("settlement verifies and retains each returned artifact: %s",async variant=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  const extraBytes = Buffer.from("launch evidence"), extra = ref("launch-0.json",extraBytes);
  const observationBytes = Buffer.from("census evidence"), observation = ref("adoption-census.json",observationBytes);
  const act = f.wire(f.q); f.set({state:"receipt",receipt:{...act,artifacts:[...act.artifacts,extra]}});
  jobs.readReceipt = async (site,q,slot)=>{
    const result = await read(site,q,slot);
    if (q.role === "observe" && result.state === "receipt") result.receipt.artifacts = [...result.receipt.artifacts,observation];
    return result;
  };
  jobs.transfer = async (_direction,_run,_action,slot,artifact,file)=>{
    const bytes = slot === "act" ? (artifact.name === "claim.json" ? f.claim : variant === "changed" ? Buffer.from("altered") : extraBytes)
      : artifact.name === "observation.json" ? f.fake.remote.get(slot)! : observationBytes;
    put(file,bytes);
  };
  const result = await f.check();
  expect(result.kind).toBe(variant === "valid" ? "success" : "hold");
  if (variant === "valid") {
    const base = join(f.run.directory,"evidence",f.q.action);
    expect(readFileSync(join(base,"act",extra.name))).toEqual(extraBytes);
    const observer = readdirSync(base).find(name=>name.startsWith("observe-"));
    expect(observer).toBeDefined();
    expect(readFileSync(join(base,observer!,observation.name))).toEqual(observationBytes);
  }
});

test("a prepared single writer rejects a late grant and an altered input",async()=>{
  const f = await setup("hub"), {site} = f.ctx, {q} = f;
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  put(file("request.json"),encodeRequest(q));
  put(file("started.json"),Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  const provider = {...f.fake.provider,async act(s:Site,request:Request){
    await f.fake.provider.act(s,request);put(file("claim.json"),f.claim);return f.result;
  }};
  await expect(execute(site,q,provider)).rejects.toThrow();
  expect(f.fake.effects).toHaveLength(0);
  put(artifactPath(site,q.run,q.action,"in","spec.json"),Buffer.from(canonicalJson(f.run.spec)));
  expect(await execute(site,q,provider)).toEqual({...f.result,artifacts:[f.result]});
  await expect(execute(site,q,provider)).rejects.toThrow();
  expect(f.fake.effects).toEqual([q.action]);
});

// Exercise the actual pipes. The process emits bytes only in its private slot.
test.each(["clean","noisy","wrong-exit","wrong-boot"])("local job publication and bounded streams: %s",async mode=>{
  const {ctx,q,wire} = await setup("hub"), {site,stage} = ctx;
  const node = realpathSync(process.execPath);
  stage.node = {path:node,sha256:sha(readFileSync(node))};
  const request = {...q,role:"observe" as const,nonce:randomUUID()};
  const slot = `observe-${request.nonce.replaceAll("-","")}`;
  const dir = dirname(artifactPath(site,q.run,q.action,slot,"request.json"));
  const receipt = encodeReceipt({...wire(request),boot:mode === "wrong-boot" ? "old" : "boot-1"});
  const entry = join(site.root,"roam/deploy/staged",stage.archiveSha256,"package/dist/roam/cli.mjs");
  put(entry,Buffer.from(`import {writeFileSync} from 'node:fs';
    const dir = ${JSON.stringify(dir)};
    writeFileSync(dir+'/started.json',JSON.stringify({pid:process.pid,birth:'fixture'}),{mode:0o600,flag:'wx'});
    const r = Buffer.from(${JSON.stringify(receipt.toString("base64"))},'base64');
    writeFileSync(dir+'/receipt.json',r,{mode:0o600,flag:'wx'});
    const block = Buffer.alloc(1024*1024);
    for(let i=0;i<${mode==="noisy" ? 105 : 0};i++) {
      if(!process.stderr.write(block)) await new Promise(done=>process.stderr.once('drain',done));
      if(!process.stdout.write(block)) await new Promise(done=>process.stdout.once('drain',done));
    }
    process.stdout.write(r);process.exitCode=${mode==="wrong-exit"?10:0};`));
  const jobs = localJobs(async()=>({ok:true}));
  expect((await jobs.readReceipt(site,request,slot)).state).toBe("absent");
  expect((await jobs.startJob(site,request,stage,ctx.verify)).state).toBe("unknown");
  expect(readFileSync(join(dir,"request.json"))).toEqual(encodeRequest(request));
  const end = join(dir,"exit.json");
  if (!existsSync(end)) await new Promise<void>(resolve=>{
    const done = ()=>{ if(existsSync(end)){clearInterval(t);watcher.close();resolve();} };
    const watcher = watch(dir,done), t = setInterval(done,250);
    onTestFinished(()=>{watcher.close();clearInterval(t);}); done();
  });
  expect((await jobs.readReceipt(site,request,slot)).state).toBe(mode==="clean"?"receipt":"unknown");
  expect((await jobs.readReceipt(site,{...request,nonce:randomUUID()},slot)).state).toBe("unknown");
  await jobs.startJob(site,request,stage,async()=>{throw Error("duplicate");});
  expect((await jobs.readReceipt(site,request,slot)).state).toBe(mode==="clean"?"receipt":"unknown");
});

test("a late grant cannot be accepted after proving non-publication",async()=>{
  const f = await setup("box");
  f.set({state:"absent"}); expect((await f.check()).kind).toBe("unpublished");
  f.set({state:"receipt",receipt:f.wire(f.q)});
  expect((await f.check()).kind).toBe("hold");
  expect(f.fake.remote.size).toBe(0);
});

test("rechecks the same detached observation without a second launch",async()=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  f.set({state:"receipt",receipt:f.wire(f.q)});
  jobs.readReceipt = async (site,q,slot)=>q.role === "act" ? read(site,q,slot) : {state:"in-flight",started:{pid:42,birth:"linux:7"}};
  expect((await f.check()).kind).toBe("observe");
  jobs.readReceipt = read;
  expect((await f.check()).kind).toBe("success");
  expect(f.fake.remote.size).toBe(1);
});

test.each(["boot","workerSha256","nonce","effectSha256"] as const)("cannot mix wire receipts with a different %s",async field=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  f.set({state:"receipt",receipt:f.wire(f.q)});
  jobs.readReceipt = async (site,q,slot)=>{
    const result = await read(site,q,slot);
    if (q.role === "observe" && result.state === "receipt") result.receipt[field] = field === "workerSha256" || field === "effectSha256" ? sha("changed") : randomUUID();
    return result;
  };
  expect((await f.check()).kind).not.toBe("success");
});

test.each([true,false])("independent observer reconstructs the digest only for a different writer: same=%s",async same=>{
  const {ctx,q,fake} = await setup("hub"), {site} = ctx;
  const read = {...q,role:"observe" as const,nonce:randomUUID()}, slot = `observe-${read.nonce.replaceAll("-","")}`;
  const save = (slot:string,name:string,bytes:Buffer)=>put(artifactPath(site,q.run,q.action,slot,name),bytes);
  save("in","spec.json",readFileSync(join(site.runDir,q.run,"spec.json")));
  save("act","request.json",encodeRequest(q));
  save("act","started.json",Buffer.from(canonicalJson(same ? {pid:process.pid,birth:"fixture"} : {pid:47,birth:"old"})));
  save(slot,"request.json",encodeRequest(read));
  save(slot,"started.json",Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  if (same) {
    await expect(execute(site,read,fake.provider)).rejects.toThrow("owner-drift");
    return;
  }
  const artifact = await execute(site,read,fake.provider);
  expect(artifact.name).toBe("observation.json");
  expect(jobEffect(site,read,artifact)).toBe(sha(canonicalJson({run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256})+"\n"));
  expect(fake.effects).toHaveLength(0);
});

test("an observer binds its extra artifact to the successful wire receipt",async()=>{
  const {ctx,q,fake} = await setup("hub"), {site} = ctx;
  const read = {...q,role:"observe" as const,nonce:randomUUID()}, readSlot = `observe-${read.nonce.replaceAll("-","")}`;
  const save = (slot:string,name:string,bytes:Buffer)=>put(artifactPath(site,q.run,q.action,slot,name),bytes);
  save("in","spec.json",readFileSync(join(site.runDir,q.run,"spec.json")));
  save("act","request.json",encodeRequest(q)); save("act","started.json",Buffer.from(canonicalJson({pid:47,birth:"old"})));
  save(readSlot,"request.json",encodeRequest(read)); save(readSlot,"started.json",Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  const evidence = Buffer.from("census"), extra = ref("census.json",evidence);
  const provider = {...fake.provider,async observe(s:Site,request:Request,nonce:string){
    const result = await fake.provider.observe(s,request,nonce); save(readSlot,extra.name,evidence); return {...result,artifacts:[extra]};
  }};
  const result = await execute(site,read,provider), receipt = successReceipt(site,read,result,"boot-1");
  expect(receipt.artifacts).toEqual([expect.objectContaining({name:"observation.json"}),extra]);
});

test("a missing observation request gets a fresh nonce, never another action",async()=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  f.set({state:"receipt",receipt:f.wire(f.q)});
  jobs.readReceipt = async (site,q,slot)=>q.role === "act" ? read(site,q,slot) : {state:"absent"};
  expect((await f.check()).kind).toBe("observe");
  jobs.readReceipt = read;
  expect((await f.check()).kind).toBe("success");
  expect(f.fake.remote.size).toBe(2);
});

test("journals each mutation before calling it and never repeats an interrupted step",async()=>{
  const {ctx:{site},q,run} = await setup("hub");
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  put(file("request.json"),encodeRequest(q));
  put(file("started.json"),Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  put(artifactPath(site,q.run,q.action,"in","spec.json"),Buffer.from(canonicalJson(run.spec)));
  let calls = 0;
  const change = async()=>{
    calls++;
    expect(JSON.parse(readFileSync(file("step-0.json"),"utf8"))).toMatchObject({ordinal:0,expectedSha256:sha("expected")});
    throw Error("interrupted");
  };
  await expect(execute(site,q,{
    async act(){return journalStep(site,q,0,sha("expected"),change);},async observe(){throw Error();},
  })).rejects.toThrow("interrupted");
  await expect(journalStep(site,q,0,sha("expected"),change)).rejects.toThrow();
  expect(calls).toBe(1);
});

test("settling a restore binds the exact act receipt", async()=>{
  const f=await setup("hub"), receipt=f.wire(f.q);
  const targets=f.run.targets.map(t=>({...t,history:t.history.map(e=>({...e,restoreOf:sha("failed")}))}));
  put(artifactPath(f.ctx.site,f.q.run,f.q.action,"act","claim.json"),f.claim);
  f.set({state:"receipt",receipt});
  expect(await settle({...f.run,targets},f.q,null,f.ctx)).toMatchObject({kind:"success",receiptSha256:sha(encodeReceipt(receipt))});
});

test("a pending observer cannot reconcile a changed durable result",async()=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  const receipt = f.wire(f.q);
  f.set({state:"receipt",receipt});
  jobs.readReceipt = async (site,q,slot)=>q.role === "act" ? read(site,q,slot) : {state:"unknown",reason:"pending"};
  expect((await f.check()).kind).toBe("observe");
  jobs.readReceipt = read;
  f.set({state:"receipt",receipt:{...receipt,artifacts:[...receipt.artifacts,ref("different.json",Buffer.from("new"))]}});
  expect((await f.check()).kind).toBe("hold");
});


test("expected values are immutable and bound to the complete grant",async()=>{
  const {run,q} = await setup("hub");
  const expected = {generation:7,shimSha256:sha("shim")};
  pinExpected(run.directory,q,expected);
  expect(()=>pinExpected(run.directory,q,{...expected,generation:8})).toThrow();
  expect(()=>expectedEffect(run.directory,{...q,nonce:randomUUID()})).toThrow();
  expect(expectedEffect(run.directory,q)).toEqual(expected);
});

test.each(["before publication","during verification"])("hub refuses retirement %s",async when=>{
  const f = await setup("hub"), {q,ctx,run} = f, {site,stage} = ctx;
  const node = join(site.root,"node"), bytes = Buffer.from("fixture");
  put(node,bytes); chmodSync(node,0o700);
  stage.node = {path:node,sha256:sha(bytes)};
  const early = when === "before publication";
  if (early) {
    f.set({state:"absent"});
    expect((await f.check()).kind).toBe("unpublished");
  }
  const jobs = localJobs(async()=>{
    if (!early) put(join(run.directory,`${q.action}.revoked`),encodeRequest(q));
    return {ok:true};
  });
  const spawn = vi.spyOn(childProcess,"spawn").mockImplementation(()=>{throw Error("unexpected launch");});
  onTestFinished(()=>{spawn.mockRestore();syncBuiltinESMExports();});
  syncBuiltinESMExports();
  expect((await jobs.startJob(site,q,stage,ctx.verify)).state).toBe("unknown");
  expect(existsSync(artifactPath(site,q.run,q.action,"act","request.json"))).toBe(!early);
  expect(spawn).not.toHaveBeenCalled();
});

async function writer(birth="fixture") {
  const f = await setup("hub"), {q,ctx:{site}} = f;
  const file = (name:string)=>artifactPath(site,q.run,q.action,"act",name);
  put(file("request.json"),encodeRequest(q));
  put(file("started.json"),Buffer.from(canonicalJson({pid:process.pid,birth})));
  put(artifactPath(site,q.run,q.action,"in","spec.json"),Buffer.from(canonicalJson(f.run.spec)));
  const act = vi.fn(async()=>{put(file("claim.json"),f.claim);return f.result;});
  const run = (before?:()=>Promise<void>)=>execute(site,q,{...f.fake.provider,async act(){await before?.();return act();}});
  const work = vi.fn(async()=>true);
  const step = (n:number)=>journalStep(site,q,n,sha("expected"),work);
  return {f,file,act,run,step,work};
}

test.each(["reused pid","retired","closed","after prepare"])("refuses the writer before effects: %s",async mode=>{
  const {f,run,file,act} = await writer(mode === "reused pid" ? "previous" : "fixture");
  if (mode === "retired") put(join(f.run.directory,`${f.q.action}.revoked`),encodeRequest(f.q));
  if (mode === "closed" || mode === "after prepare") {
    const read = vi.spyOn(admission,"readAdmission").mockImplementation(async()=>({state:"valid",mode:mode === "closed" ? "closed" : "normal",
      run:f.q.run,generation:mode === "after prepare" && existsSync(file("prepared.json")) ? 2 : 1}));
    onTestFinished(()=>{read.mockRestore();});
  }
  await expect(run()).rejects.toThrow(mode === "reused pid" ? "owner-drift" : "not-authorized");
  expect(act).not.toHaveBeenCalled();
});

test.each(["prepared","step"])("rejects a changed admission generation after the %s record",async record=>{
  const {file,run,step,work} = await writer();
  let enteringStep = false;
  const read = vi.spyOn(admission,"readAdmission").mockImplementation(async()=>({state:"valid",mode:"normal",run:null,
    generation:(record === "prepared" ? enteringStep : existsSync(file("step-0.json"))) ? 2 : 1}));
  onTestFinished(()=>{read.mockRestore();});
  await expect(run(async()=>{enteringStep=true;await step(0);})).rejects.toThrow("not-authorized");
  expect(work).not.toHaveBeenCalled();
  expect(existsSync(file("step-0.json"))).toBe(record === "step");
});

test("an interrupted step blocks the next step and result publication",async()=>{
  const {f,file,run,step,work} = await writer();
  await expect(run(async()=>{
    await expect(journalStep(f.ctx.site,f.q,0,sha("expected"),async()=>{throw Error("interrupted");})).rejects.toThrow("interrupted");
  })).rejects.toThrow();
  expect(existsSync(file("claim.json"))).toBe(true);
  expect(existsSync(file("result.json"))).toBe(false);
  await expect(step(1)).rejects.toThrow();
  expect(work).not.toHaveBeenCalled();
});

test("a completed result closes the step journal",async()=>{
  const {run,step,work} = await writer();
  await run(async()=>{await step(0);});
  await expect(step(1)).rejects.toThrow("not-authorized");
  expect(work).toHaveBeenCalledTimes(1);
});

test("rechecks absence after retirement",async()=>{
  const f = await setup("box");
  f.route!.readReceipt = async()=>existsSync(join(f.run.directory,`${f.q.action}.revoked`)) ? {state:"unknown",reason:"pending"} : {state:"absent"};
  expect((await f.check()).kind).toBe("observe");
});

test("settlement requires the grant nonce and exact outbox request",async()=>{
  const f = await setup("box"), changed = {...f.q,nonce:randomUUID()};
  await expect(settle(f.run,changed,f.route,f.ctx)).rejects.toThrow("invalid-input");
  const outbox = join(f.run.directory,"outbox",`${f.q.action}.json`);
  put(`${outbox}.new`,encodeRequest(changed));
  renameSync(`${outbox}.new`,outbox);
  f.set({state:"receipt",receipt:f.wire(f.q)});
  expect((await f.check()).kind).toBe("observe");
  expect(f.fake.remote.size).toBe(0);
});

test("a Linux box holds a receipt from the Darwin worker", async () => {
  const f = await setup("box");
  const darwin = f.run.spec.workers[f.run.spec.hub];
  expect(f.q.workerSha256).not.toBe(darwin);
  f.set({state:"receipt",receipt:{...f.wire(f.q),workerSha256:darwin}});
  expect(await f.check()).toMatchObject({kind:"hold",reason:"evidence-conflict"});
});

test.each(["wrong digest","missing","extra with null","wrong origin","tampered","valid"])("action inputs: %s",async variant=>{
  const f = await setup("hub"), {site} = f.ctx;
  const from = {run:f.q.run,action:sha("prior"),slot:"act"};
  const data = Buffer.from("prior evidence"), artifact = ref("prior.json",data);
  put(artifactPath(site,from.run,from.action,from.slot,artifact.name),variant === "tampered" ? Buffer.from("prior evidencX") : data);
  const value = {rows:[{artifact,from:variant === "wrong origin" ? {...from,action:sha("other")} : from}]};
  const bytes = Buffer.from(canonicalJson(value));
  const q = {...f.q,inputsSha256:variant === "extra with null" ? null : variant === "wrong digest" ? sha("other") : sha(bytes)};
  const file = (slot:string,name:string)=>artifactPath(site,q.run,q.action,slot,name);
  put(file("act","request.json"),encodeRequest(q));
  put(file("act","started.json"),Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  put(file("in","spec.json"),Buffer.from(canonicalJson(f.run.spec)));
  if (variant !== "missing") put(file("inputs","inputs.json"),bytes);
  const provider = {...f.fake.provider,async act(){
    await f.fake.provider.act(site,q);
    expect(readInputs(site,q,v=>v)).toEqual(value);
    put(file("act","claim.json"),f.claim);return f.result;
  }};
  if (variant === "valid") expect(await execute(site,q,provider)).toEqual({...f.result,artifacts:[f.result]});
  else {
    await expect(execute(site,q,provider)).rejects.toThrow();
    expect(f.fake.effects).toEqual([]);
  }
});
