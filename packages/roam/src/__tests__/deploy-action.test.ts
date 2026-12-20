import { createHash,randomUUID } from "node:crypto";
import { existsSync,readFileSync,watch,mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join } from "node:path";
import { expect,onTestFinished,test,vi } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { journalStep,jobEffect,localJobs,execute,settle,type LocalJobs,type SettleContext } from "../deploy-action";
import { actionId,artifactPath,canonicalJson,encodeRequest,encodeReceipt,parseReceipt,type Request,type Site,type WireReceipt,type JobState } from "../deploy-wire";
import type { DeployRoute } from "../deploy-route";
import { openRun,transition,type FleetSpec } from "../fleet-record";
import { expectedEffect,pinExpected } from "../fleet-evidence";
import { foldReceipt,pinnedRequest } from "../fleet-step";

vi.mock("../deploy-owner",()=>({deployEnv:()=>({LANG:"C"})}));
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
  const spec:FleetSpec = {version:2,run:id,hub,archiveSha256:d,runtimeSha256:d,rosterSha256:d,drainBudgetMs:120000,readyAt:Date.now()-200000,
    releaseSha256:d,schema:1,runtime:"node",build:"new",machines:hub===target?[target]:[hub,target],homes:[],scopeSha256:d,authoritySha256:d,settings:{[hub]:d,[target]:d}};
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
  const ctx:SettleContext = {site,local:route?null:jobs,verify:async()=>({ok:true}),stage:{archiveSha256:d,workerSha256:d,node:{path:"/node",sha256:d},manifest:{artifact:q.input,from:{run:id,action,slot:"in"}}}};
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
  expect(await execute(site,q,provider)).toEqual(f.result);
  await expect(execute(site,q,provider)).rejects.toThrow();
  expect(f.fake.effects).toEqual([q.action]);
});

// Exercise the actual pipes. The process emits bytes only in its private slot.
test.each(["clean","noisy","wrong-exit"])("local job publication and bounded streams: %s",async mode=>{
  const {ctx,q,wire} = await setup("hub"), {site,stage} = ctx;
  const node = realpathSync(process.execPath);
  stage.node = {path:node,sha256:sha(readFileSync(node))};
  const request = {...q,role:"observe" as const,nonce:randomUUID()};
  const slot = `observe-${request.nonce.replaceAll("-","")}`;
  const dir = dirname(artifactPath(site,q.run,q.action,slot,"request.json"));
  const receipt = encodeReceipt(wire(request));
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

test.each(["boot","workerSha256","nonce"] as const)("cannot mix wire receipts with a different %s",async field=>{
  const f = await setup("box"), jobs = f.route!, read = jobs.readReceipt;
  f.set({state:"receipt",receipt:f.wire(f.q)});
  jobs.readReceipt = async (site,q,slot)=>{
    const result = await read(site,q,slot);
    if (q.role === "observe" && result.state === "receipt") result.receipt[field] = field === "workerSha256" ? sha("changed") : randomUUID();
    return result;
  };
  expect((await f.check()).kind).not.toBe("success");
});

test("the observer is a different job and reconstructs the stable digest without a claim",async()=>{
  const {ctx,q,fake} = await setup("hub"), {site} = ctx;
  const read = {...q,role:"observe" as const,nonce:randomUUID()}, slot = `observe-${read.nonce.replaceAll("-","")}`;
  const save = (slot:string,name:string,bytes:Buffer)=>put(artifactPath(site,q.run,q.action,slot,name),bytes);
  save("in","spec.json",readFileSync(join(site.runDir,q.run,"spec.json")));
  save("act","request.json",encodeRequest(q));
  save("act","started.json",Buffer.from(canonicalJson({pid:47,birth:"old"})));
  save(slot,"request.json",encodeRequest(read));
  save(slot,"started.json",Buffer.from(canonicalJson({pid:process.pid,birth:"fixture"})));
  const artifact = await execute(site,read,fake.provider);
  expect(artifact.name).toBe("observation.json");
  expect(jobEffect(site,read,artifact)).toBe(sha(canonicalJson({run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256})+"\n"));
  expect(fake.effects).toHaveLength(0);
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
