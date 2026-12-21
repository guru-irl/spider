import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { runDeployJob } from "../deploy-job";
import { actionId, artifactPath, canonicalJson, encodeRequest, jobArgv, parseReceipt, type Provider, type Site } from "../deploy-wire";
import { openRun, transition, workerPins, type FleetSpec } from "../fleet-record";
import { pinnedRequest } from "../fleet-step";
import { fixtureBuild } from "./deploy-fakes";

vi.mock("@spider/herdr/sessions/id-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@spider/herdr/sessions/id-lock")>(),
  localBootId: async () => "00000000-0000-4000-8000-000000000009",
}));
vi.mock("@spider/herdr/jobs/handoff", async importOriginal => ({
  ...await importOriginal<typeof import("@spider/herdr/jobs/handoff")>(),
  processStartIdentity:(pid:number)=>pid === process.pid ? "synthetic:birth" : null,
}));
const hash = (value:string|Buffer) => createHash("sha256").update(value).digest("hex");
const machine = "00000000-0000-4000-8000-000000000001";
const digest = "a".repeat(64);
function put(file:string, bytes:Buffer) {
  mkdirSync(dirname(file), { recursive:true, mode:0o700 });
  writeFileSync(file, bytes, { flag:"wx", mode:0o600 });
}

test("a verified job writes one durable receipt and cannot run twice", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "deploy-job-"));
  onTestFinished(() => rmSync(root, { recursive:true, force:true }));
  const run = randomUUID(), site:Site = { root, agentDir:root, machine, role:"hub", runDir:join(root,"roam/deploy/runs") };
  const directory = join(site.runDir,run); mkdirSync(directory,{recursive:true,mode:0o700});
  const spec:FleetSpec = {version:2,run,hub:machine,archiveSha256:digest,releaseSha256:digest,schema:14,build:fixtureBuild,
    readyAt:1,runtime:"node",...workerPins(run,{[machine]:digest}),machines:[machine],homes:[],
    rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:{[machine]:digest},drainBudgetMs:120000};
  let fleet = await openRun(directory,spec);
  const action = actionId(run,machine,"preflight",fleet.specSha256,0);
  fleet = await transition(directory,fleet.revision,{kind:"intent",target:machine,step:"preflight",action});
  const q = pinnedRequest(fleet,{target:machine,step:"preflight",operationId:action});
  const request = encodeRequest(q);
  put(artifactPath(site,run,action,"in","spec.json"),Buffer.from(canonicalJson(fleet.spec)));
  put(artifactPath(site,run,action,"act","request.json"),request);
  let effects = 0;
  const provider:Provider = {
    async act(_site,actual) {
      effects++;
      const bytes = Buffer.from(canonicalJson({run,step:actual.step,revision:actual.revision,specSha256:actual.specSha256})+"\n");
      put(artifactPath(site,run,action,"act","claim.json"),bytes);
      const evidence=Buffer.from("explicit evidence"), ignored=Buffer.from("not part of this result");
      put(artifactPath(site,run,action,"act","evidence.json"),evidence);
      const second=Buffer.from("second result");
      put(artifactPath(site,run,action,"act","second.json"),second);
      put(artifactPath(site,run,action,"act","ignored.json"),ignored);
      return {name:"claim.json",bytes:bytes.length,sha256:hash(bytes),artifacts:[{name:"evidence.json",bytes:evidence.length,sha256:hash(evidence)},{name:"second.json",bytes:second.length,sha256:hash(second)}]};
    },
    async observe() { throw Error("unexpected"); },
  };
  const out:string[] = [], err:string[] = [], io = {out:(s:string)=>out.push(s),err:(s:string)=>err.push(s)};
  const args = jobArgv(resolve(process.execPath),"/synthetic/entry.mjs",q,root,"act").slice(4);
  const providers = new Map([["preflight" as const,provider]]);
  expect(await runDeployJob(site,args,Buffer.from("unexpected"),io,providers)).toBe(12);
  expect(await runDeployJob(site,[...args.slice(0,9),"0".repeat(64),...args.slice(10)],Buffer.alloc(0),io,providers)).toBe(12);
  expect(await runDeployJob(site,args,Buffer.alloc(0),io,providers)).toBe(0);
  const started = JSON.parse(readFileSync(artifactPath(site,run,action,"act","started.json"),"utf8"));
  expect(started).toMatchObject({pid:process.pid});
  expect(started.birth).toBe("synthetic:birth");
  const receipt = readFileSync(artifactPath(site,run,action,"act","receipt.json"));
  expect(receipt.equals(Buffer.from(out.join("")))).toBe(true);
  const parsed=parseReceipt(receipt);
  expect(parsed).toMatchObject({run,action,role:"act",machine,workerSha256:digest,outcome:"success"});
  expect(parsed.artifacts.map(ref=>ref.name)).toEqual(["claim.json","evidence.json","second.json"]);
  expect(await runDeployJob(site,args,Buffer.alloc(0),io,providers)).not.toBe(0);
  expect(effects).toBe(1);
  expect(readFileSync(artifactPath(site,run,action,"act","receipt.json"))).toEqual(receipt);
});

test("an observer receipt includes each returned artifact and ignores unlisted files", async ({onTestFinished}) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-observer-job-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),site:Site={root,agentDir:root,machine,role:"hub",runDir:join(root,"roam/deploy/runs")};
  const directory=join(site.runDir,run);mkdirSync(directory,{recursive:true,mode:0o700});
  const spec:FleetSpec={version:2,run,hub:machine,archiveSha256:digest,releaseSha256:digest,schema:14,build:fixtureBuild,readyAt:1,
    runtime:"node",...workerPins(run,{[machine]:digest}),machines:[machine],homes:[],rosterSha256:digest,scopeSha256:digest,
    authoritySha256:digest,settings:{[machine]:digest},drainBudgetMs:120000};
  let fleet=await openRun(directory,spec);
  const action=actionId(run,machine,"preflight",fleet.specSha256,0);
  fleet=await transition(directory,fleet.revision,{kind:"intent",target:machine,step:"preflight",action});
  const act=pinnedRequest(fleet,{target:machine,step:"preflight",operationId:action});
  const q={...act,role:"observe" as const,nonce:randomUUID()},slot=`observe-${q.nonce.replaceAll("-","")}`;
  put(artifactPath(site,run,action,"in","spec.json"),Buffer.from(canonicalJson(fleet.spec)));
  put(artifactPath(site,run,action,"act","request.json"),encodeRequest(act));
  put(artifactPath(site,run,action,"act","started.json"),Buffer.from(canonicalJson({pid:process.pid+1,birth:"prior"})));
  put(artifactPath(site,run,action,slot,"request.json"),encodeRequest(q));
  const provider:Provider={async act(){throw Error("unexpected");},async observe(_site,request,nonce){
    const first=Buffer.from("one"),second=Buffer.from("two");
    put(artifactPath(site,run,action,slot,"first.json"),first);
    put(artifactPath(site,run,action,slot,"second.json"),second);
    put(artifactPath(site,run,action,slot,"ignored.json"),Buffer.from("ignored"));
    return {action,target:machine,at:1,job:nonce,digest:hash("facts"),facts:{run,step:request.step,revision:request.revision,specSha256:request.specSha256},
      artifacts:[{name:"first.json",bytes:first.length,sha256:hash(first)},{name:"second.json",bytes:second.length,sha256:hash(second)}]};
  }};
  const args=jobArgv(resolve(process.execPath),"/synthetic/entry.mjs",q,root,slot).slice(4),out:string[]=[];
  expect(await runDeployJob(site,args,Buffer.alloc(0),{out:s=>out.push(s),err:()=>{}},new Map([["preflight",provider]]))).toBe(0);
  expect(parseReceipt(Buffer.from(out.join(""))).artifacts.map(item=>item.name)).toEqual(["observation.json","first.json","second.json"]);
});

test("a missing listed artifact produces a hold and cannot be replaced", async ({ onTestFinished }) => {
  const root=mkdtempSync(join(tmpdir(),"deploy-missing-result-"));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),site:Site={root,agentDir:root,machine,role:"hub",runDir:join(root,"roam/deploy/runs")};
  const directory=join(site.runDir,run);mkdirSync(directory,{recursive:true,mode:0o700});
  const spec:FleetSpec={version:2,run,hub:machine,archiveSha256:digest,releaseSha256:digest,schema:14,build:fixtureBuild,readyAt:1,
    runtime:"node",...workerPins(run,{[machine]:digest}),machines:[machine],homes:[],rosterSha256:digest,scopeSha256:digest,
    authoritySha256:digest,settings:{[machine]:digest},drainBudgetMs:120000};
  let fleet=await openRun(directory,spec);
  const action=actionId(run,machine,"preflight",fleet.specSha256,0);
  fleet=await transition(directory,fleet.revision,{kind:"intent",target:machine,step:"preflight",action});
  const q=pinnedRequest(fleet,{target:machine,step:"preflight",operationId:action});
  put(artifactPath(site,run,action,"in","spec.json"),Buffer.from(canonicalJson(fleet.spec)));
  put(artifactPath(site,run,action,"act","request.json"),encodeRequest(q));
  let effects=0;
  const provider:Provider={async act(_site,actual){
    effects++;const claim=Buffer.from(canonicalJson({run,step:actual.step,revision:actual.revision,specSha256:actual.specSha256})+"\n");
    put(artifactPath(site,run,action,"act","claim.json"),claim);
    return {name:"claim.json",bytes:claim.length,sha256:hash(claim),artifacts:[{name:"missing.json",bytes:1,sha256:hash("x")}]};
  },async observe(){throw Error("unexpected");}};
  const args=jobArgv(resolve(process.execPath),"/synthetic/entry.mjs",q,root,"act").slice(4),out:string[]=[];
  const io={out:(value:string)=>out.push(value),err:(_value:string)=>{}};
  const providers=new Map([["preflight" as const,provider]]);
  expect(await runDeployJob(site,args,Buffer.alloc(0),io,providers)).toBe(11);
  const file=artifactPath(site,run,action,"act","receipt.json"),first=readFileSync(file);
  expect(parseReceipt(first)).toMatchObject({outcome:"unknown",artifacts:[]});
  expect(await runDeployJob(site,args,Buffer.alloc(0),io,providers)).toBe(11);
  expect(effects).toBe(1);expect(readFileSync(file)).toEqual(first);
});
