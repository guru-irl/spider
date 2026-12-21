import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, open, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Site, Artifact } from "../deploy-wire";
import { artifactPath, canonicalJson } from "../deploy-wire";
import { workerPins, type FleetRun, type FleetSpec } from "../fleet-record";
import { requireEvidencePin, createEvidenceTransfer, inspectEvidenceIndex, materializeEvidence, type Pin, type TransferPorts } from "../deploy-ledger-transfer";
import { createDriver, type Cut, type Child, type DriverPorts, type MigrationRequest } from "../deploy-ledger-driver";
import { deployFakes, fixtureBuild } from "./deploy-fakes";

const run = "00000000-0000-4000-8000-000000000001";
const hub = "00000000-0000-4000-8000-000000000002";
const box1 = "00000000-0000-4000-8000-000000000003";
const box2 = "00000000-0000-4000-8000-000000000004";
const id = (n:number) => n.toString(16).padStart(64,"0");
const sha = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
async function writeDurable(file:string,bytes:Buffer|string):Promise<void> {
  const fd=await open(file,"wx",0o600);
  try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  const dir=await open(dirname(file),"r"); try { await dir.sync(); } finally { await dir.close(); }
}
const inputRequest = (inputsSha256:string):MigrationRequest => ({version:1,run,target:box1,action:id(101),parent:id(102),ordinal:0,revision:1,intentAt:10,
  step:"prepare",verb:"db:collect",role:"act",nonce:"00000000-0000-4000-8000-000000000101",specSha256:id(103),workerSha256:id(104),
  input:{name:"spec.json",sha256:id(103),bytes:3},inputsSha256});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(),"b00x-"));
  onTestFinished(async () => { await rm(root,{recursive:true,force:true}); });
  async function site(machine:MachineId,role:"hub"|"box"):Promise<Site> {
    const dir = join(root,machine), runDir = join(dir,"roam","deploy","runs");
    await mkdir(join(runDir,run),{recursive:true,mode:0o700});
    return {root:dir,agentDir:dir,machine,role,runDir};
  }
  const sites = new Map<MachineId,Site>();
  for (const [machine,role] of [[hub,"hub"],[box1,"box"],[box2,"box"]] as const) sites.set(machine,await site(machine,role));
  let next = 10, partial = false, syncFailure = false, calls = 0, maxChunk = 0;
  type TransferRow = {status:"pending"|"complete";stage:string;target:string;result?:Pin};
  const journalDir=sites.get(hub)!.root;
  const journalPath=(source:Pin,to:MachineId)=>join(journalDir,`${sha(Buffer.from(canonicalJson([source,to])))}.json`);
  async function saveRow(file:string,row:TransferRow,replace=false) {
    const path=replace ? `${file}.next` : file, fd=await open(path,"wx",0o600);
    try { await fd.writeFile(canonicalJson(row)); await fd.sync(); } finally { await fd.close(); }
    if (replace) await rename(path,file);
    const dir=await open(journalDir,"r"); try { await dir.sync(); } finally { await dir.close(); }
  }
  async function move(source:string,destination:string,ref:Artifact) {
    const src = await open(source,"r"), dst = await open(destination,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
    try {
      const hash = createHash("sha256"); let offset = 0;
      while (offset < ref.bytes) {
        const size = Math.min(4*1024*1024,ref.bytes-offset);
        const chunk = Buffer.allocUnsafe(size); const {bytesRead} = await src.read(chunk,0,size,offset);
        if (bytesRead !== size) throw Error("short");
        maxChunk = Math.max(maxChunk,size); hash.update(chunk);
        if (partial) { await dst.write(chunk,0,Math.floor(size/2),offset); partial = false; throw Error("partial"); }
        const out = await dst.write(chunk,0,size,offset); if (out.bytesWritten !== size) throw Error("short");
        offset += size;
      }
      if (hash.digest("hex") !== ref.sha256) throw Error("digest");
      if (syncFailure) { syncFailure=false; throw Error("sync-failed"); }
      await dst.sync();
    } finally { await src.close(); await dst.close(); }
    const dir=await open(dirname(destination),"r"); try { await dir.sync(); } finally { await dir.close(); }
  }
  const routes = new Map([...sites].filter(([m])=>m!==hub).map(([m,s])=>[m,{
    async transfer(direction:"put"|"get",r:string,a:string,slot:string,ref:Artifact,file:string,limit:number) {
      calls++; if (ref.bytes > limit) throw Error("limit");
      const remote = artifactPath(s,r,a,slot,ref.name);
      if (direction === "put") { await mkdir(join(s.runDir,r,a),{mode:0o700}); await mkdir(join(s.runDir,r,a,slot),{mode:0o700}); await move(file,remote,ref); }
      else await move(remote,file,ref);
    },
  }]));
  const ports:TransferPorts = {
    hub:sites.get(hub)!, sites,
    route(machine) { const result = routes.get(machine); if (!result) throw Error("route"); return result; },
    async authorize() {},
    async intent(source,to) {
      const file=journalPath(source,to); let saved:TransferRow|undefined;
      try { saved=JSON.parse(await readFile(file,"utf8")) as TransferRow; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (saved) return saved.status === "complete" ? {kind:"complete",stageAction:saved.stage,targetAction:saved.target,result:saved.result!} : {kind:"pending"};
      const stage = id(next++), target = id(next++);
      await saveRow(file,{status:"pending",stage,target});
      return {kind:"new",stageAction:stage,targetAction:target};
    },
    async readbackAction() { return id(next++); },
    async commit(source,to,result) {
      const file=journalPath(source,to), row=JSON.parse(await readFile(file,"utf8")) as TransferRow;
      await saveRow(file,{...row,status:"complete",result},true);
    },
  };
  async function produce(machine:MachineId,bytes:Buffer,ordinal=1,name="part.json"):Promise<Pin> {
    const site = sites.get(machine)!, action=id(ordinal), slot="act";
    await mkdir(join(site.runDir,run,action),{mode:0o700}); await mkdir(join(site.runDir,run,action,slot),{mode:0o700});
    const artifact={name,bytes:bytes.length,sha256:sha(bytes)};
    await writeFile(artifactPath(site,run,action,slot,artifact.name),bytes,{mode:0o600,flag:"wx"});
    return {machine,ref:{artifact,from:{run,action,slot}}};
  }
  async function substitute(source:Pin,to:MachineId) {
    const path=journalPath(source,to), saved=JSON.parse(await readFile(path,"utf8")) as TransferRow, original=saved.result!, site=sites.get(to)!;
    const action=id(900), file=artifactPath(site,run,original.ref.from.action,"in",original.ref.artifact.name);
    await mkdir(join(site.runDir,run,action),{mode:0o700}); await mkdir(join(site.runDir,run,action,"in"),{mode:0o700});
    await writeFile(artifactPath(site,run,action,"in",original.ref.artifact.name),await readFile(file),{mode:0o600,flag:"wx"});
    saved.result={...original,ref:{...original.ref,from:{...original.ref.from,action}}};
    await saveRow(path,saved,true);
  }
  function recorded(source:Pin,to:MachineId):Pin {
    const row=JSON.parse(readFileSync(journalPath(source,to),"utf8")) as TransferRow;
    if (row.status !== "complete" || !row.result) throw Error("unsettled");
    return row.result;
  }
  return {sites,ports,produce,substitute,recorded,failPartial:()=>{partial=true;},failSync:()=>{syncFailure=true;},counts:()=>({calls,maxChunk})};
}

it("65 MiB part survives bounded transfer",async () => {
  const f=await fixture();
  const bytes=Buffer.alloc(65*1024*1024,0xa5); bytes[17]=0x42;
  const original=await f.produce(box1,bytes);
  const copied=await createEvidenceTransfer(f.ports)(original,box2);
  expect(copied.ref.from.action).not.toBe(original.ref.from.action);
  const file=await materializeEvidence(f.sites.get(box2)!,copied,128*1024*1024);
  expect(sha(await readFile(file))).toBe(original.ref.artifact.sha256);
  expect(copied.ref.from.slot).toBe("in");
  expect(f.counts().calls).toBe(3);
  expect(f.counts().maxChunk).toBe(4*1024*1024);
});

it("substituted slot and partial chunk hold",async () => {
  const f=await fixture(); const original=await f.produce(box1,Buffer.from("one"));
  const copy=createEvidenceTransfer(f.ports);
  await copy(original,box2); await f.substitute(original,box2);
  await expect(copy(original,box2)).rejects.toThrow();
  const g=await fixture(), input=await g.produce(box1,Buffer.from("two"));
  g.failPartial(); await expect(createEvidenceTransfer(g.ports)(input,box2)).rejects.toThrow();
  const before=g.counts().calls;
  await expect(createEvidenceTransfer(g.ports)(input,box2)).rejects.toThrow();
  expect(g.counts().calls).toBe(before);
});

it("accepts the authenticated child input slot for transfer",async()=>{
  const f=await childFixture();
  const pin={...f.input,ref:{...f.input.ref,artifact:{...f.input.ref.artifact,name:"inputs.json"},from:{...f.input.ref.from,slot:"inputs"}}};
  expect(()=>requireEvidencePin(box1,pin,65536)).not.toThrow();
});
it("accepts the authenticated child input slot for dispatch",async()=>{
  const f=await childFixture();
  Object.assign(f.input.ref.from,{slot:"inputs"}); Object.assign(f.input.ref.artifact,{name:"inputs.json"});
  expect(await createDriver(f.fleet,f.cut,f.p).effect(box1,"db:inventory",f.input.ref,0)).toEqual(f.primary.ref);
});
async function childFixture() {
  const f=await fixture(), fake=deployFakes(), input=await f.produce(box1,Buffer.from("input"));
  const spec:FleetSpec={version:2,run,hub,runtime:"runtime",...workerPins(run,{[hub]:id(33),[box1]:id(33),[box2]:id(33)}),drainBudgetMs:120000,machines:[hub,box1,box2],homes:[],rosterSha256:id(34),scopeSha256:id(35),authoritySha256:id(36),settings:{[hub]:id(37),[box1]:id(38),[box2]:id(39)},readyAt:0,archiveSha256:id(40),releaseSha256:id(41),schema:14,build:fixtureBuild};
  const specBytes=Buffer.from(canonicalJson(spec)), specSha256=sha(specBytes);
  const fleet:FleetRun={directory:f.sites.get(hub)!.root,spec,specSha256,revision:7,deadline:600000,lastAt:fake.clock.now(),targets:[],next:[],outcome:"active",sleepMs:0,unknownMs:0};
  const cut:Cut={id:"ledger-v15",mode:"trial",attempt:run,approval:id(41),scope:id(35),release:id(42),old:{[hub]:id(43),[box1]:id(44),[box2]:id(45)},helperManifestSha256:'a'.repeat(64),helper:helperPins([hub,box1,box2],id(46)),policy:id(47),window:{start:0,end:5000},environment:"isolated"};
  const parent=id(50), worker=id(51), child:Child={parent,step:"prepare",verb:"db:inventory",target:box1,ordinal:0,inputsSha256:input.ref.artifact.sha256};
  const childId=(p:string,m:MachineId,v:string,s:string,o:number)=>sha(Buffer.from(canonicalJson({parent:p,machine:m,verb:v,inputSha256:s,ordinal:o})));
  const action=childId(parent,box1,child.verb,specSha256,0), nonce="00000000-0000-4000-8000-000000000101", observed="00000000-0000-4000-8000-000000000102";
  const request:MigrationRequest={version:1,run,target:box1,action,parent,ordinal:0,revision:8,intentAt:fake.clock.now(),step:"prepare",verb:child.verb,role:"act",nonce,specSha256,workerSha256:worker,input:{name:"spec.json",sha256:specSha256,bytes:specBytes.length},inputsSha256:child.inputsSha256};
  const output=Buffer.from("one"), extraOutput=Buffer.from("four"), artifact={name:"result.json",sha256:sha(output),bytes:output.length};
  const extra={name:"extra.json",sha256:sha(extraOutput),bytes:extraOutput.length};
  const primary:Pin={machine:box1,ref:{artifact,from:{run,action,slot:"act"}}};
  const observation:Pin={machine:box1,ref:{artifact:{name:"observation.json",sha256:id(53),bytes:2},from:{run,action,slot:`observe-${observed.replaceAll("-","")}`}}};
  let dispatches=0, settled=0;
  const record=join(f.sites.get(hub)!.root,"intent.json"), effect=join(f.sites.get(hub)!.root,"effect.json");
  const p:DriverPorts={
    async active(){return {parent,step:"prepare",planned:[child]};}, actionId:childId, validateRequest(q){if (q.version!==1) throw Error("request");}, workerFor(){return worker;},
    async verifyInputs(){}, async authorize(_child,pin){expect(pin).toEqual(input);},
    async intent(_child,pin){
      expect(pin).toEqual(input);
      try { return {request:JSON.parse(await readFile(record,"utf8")) as MigrationRequest,created:false}; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const fd=await open(record,"wx",0o600);
      try { await fd.writeFile(canonicalJson(request)); await fd.sync(); } finally { await fd.close(); }
      const dir=await open(f.sites.get(hub)!.root,"r"); try { await dir.sync(); } finally { await dir.close(); }
      return {request,created:true};
    },
    async dispatch(){
      dispatches++; const site=f.sites.get(box1)!;
      await mkdir(join(site.runDir,run,action),{mode:0o700}); await mkdir(join(site.runDir,run,action,"act"),{mode:0o700});
      await writeDurable(artifactPath(site,run,action,"act",artifact.name),output);
      await writeDurable(artifactPath(site,run,action,"act",extra.name),extraOutput);
      await writeDurable(effect,canonicalJson([artifact,extra]));
      throw Error("lost reply");
    },
    async settle(q){expect(q).toEqual(request); expect(JSON.parse(await readFile(effect,"utf8"))).toEqual([artifact,extra]); settled++; return {primary,artifacts:[artifact,extra],observation,nonce:observed};},
    resolve(machine,ref){
      if (machine!==box1) throw Error("missing");
      if (canonicalJson(ref)===canonicalJson(input.ref)) return input;
      const returned=JSON.parse(readFileSync(effect,"utf8")) as Artifact[];
      if (canonicalJson(ref.from)!==canonicalJson({run,action,slot:"act"}) || !returned.some(x=>canonicalJson(x)===canonicalJson(ref.artifact))) throw Error("unlisted");
      return {machine,ref};
    },
    async copy(){throw Error("unused");}, async read(pin,limit){return readFile(await materializeEvidence(f.sites.get(pin.machine)!,pin,limit));}, async check(){},
  };
  return {fleet,cut,p,input,request,artifact,extra,primary,observation,child,observed,counts:()=>({dispatches,settled})};
}

it("lost reply observes original action",async () => {
  const f=await childFixture();
  expect(await createDriver(f.fleet,f.cut,f.p).effect(box1,"db:inventory",f.input.ref,0)).toEqual(f.primary.ref);
  expect(await createDriver(f.fleet,f.cut,f.p).effect(box1,"db:inventory",f.input.ref,0)).toEqual(f.primary.ref);
  const reopened=createDriver(f.fleet,f.cut,f.p);
  expect(await reopened.read(box1,f.primary.ref)).toEqual(Buffer.from("one"));
  expect(await reopened.read(box1,{...f.primary.ref,artifact:f.extra})).toEqual(Buffer.from("four"));
  await expect(reopened.read(box1,{...f.primary.ref,artifact:{name:"hidden.json",sha256:id(90),bytes:1}})).rejects.toThrow();
  await expect(reopened.read(box1,{...f.primary.ref,from:{...f.primary.ref.from,action:id(999)}})).rejects.toThrow();
  expect(f.counts()).toEqual({dispatches:1,settled:2});
});

it("authenticates every indexed origin before returning evidence",async () => {
  const f=await fixture(), site=f.sites.get(box1)!;
  const part=await f.produce(box1,Buffer.from("part"),1);
  const index=await f.produce(box1,Buffer.from(canonicalJson({version:1,entries:[part]})),2,"index.json");
  const envelope={version:1,kind:"collect",index:index.ref};
  const q=inputRequest(sha(Buffer.from(canonicalJson(envelope))));
  const p={readInputs<T>(_site:Site,_q:MigrationRequest,parse:(v:unknown)=>T):T {
    expect(_q.inputsSha256).toBe(sha(Buffer.from(canonicalJson(envelope)))); return parse(envelope);
  },async authorize(pin:Pin){if (![canonicalJson(part),canonicalJson(index)].includes(canonicalJson(pin))) throw Error("unlisted");}};
  expect(await inspectEvidenceIndex(site,q,p,{entries:4,partBytes:128,totalBytes:256},"collect")).toEqual([part]);
  await expect(inspectEvidenceIndex(site,q,p,{entries:4,partBytes:128,totalBytes:256},"plan")).rejects.toThrow();
  await expect(inspectEvidenceIndex(site,{...q,target:box2},p,{entries:4,partBytes:128,totalBytes:256},"collect")).rejects.toThrow();
  const limits={entries:4,partBytes:128,totalBytes:3};
  const widening={...p,async authorize(pin:Pin){await p.authorize(pin); limits.totalBytes=256;}};
  await expect(inspectEvidenceIndex(site,q,widening,limits,"collect")).rejects.toThrow();
  await writeFile(artifactPath(site,run,part.ref.from.action,"act",part.ref.artifact.name),"evil",{mode:0o600});
  await expect(inspectEvidenceIndex(site,q,p,{entries:4,partBytes:128,totalBytes:256},"collect")).rejects.toThrow();
});

it("does not inspect remote paths on the hub",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("remote"));
  const original=f.sites.get(box1)!, collision=join(f.sites.get(hub)!.root,"collision");
  await mkdir(collision,{mode:0o755});
  f.sites.set(box1,{...original,runDir:collision});
  const copied=await createEvidenceTransfer(f.ports)(source,box2);
  const result=await materializeEvidence(f.sites.get(box2)!,copied,1024);
  expect(await readFile(result,"utf8")).toBe("remote");
});

it("rejects an invalid worker even when both grant and worker port agree",async () => {
  const f=await childFixture(); let calls=0;
  const p:DriverPorts={...f.p,workerFor(){return "not-a-digest";},
    async intent(){return {request:{...f.request,workerSha256:"not-a-digest"},created:true};},
    async dispatch(){calls++;},
    async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:f.observation,nonce:f.observed};},
  };
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
  expect(calls).toBe(0);
});

it("snapshots input pins across asynchronous admission checks",async () => {
  const f=await childFixture(), argument=structuredClone(f.input.ref);
  const p:DriverPorts={...f.p,async verifyInputs(){argument.artifact.sha256=id(999);}};
  expect(await createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",argument,0)).toEqual(f.primary.ref);
  expect(f.counts().dispatches).toBe(1);
});

it("failed sync leaves the transfer unpublished and is never replayed",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("sync"));
  const copy=createEvidenceTransfer(f.ports); f.failSync();
  await expect(copy(source,box2)).rejects.toThrow("sync-failed");
  const calls=f.counts().calls;
  await expect(copy(source,box2)).rejects.toThrow("transfer-pending");
  expect(f.counts().calls).toBe(calls);
});

it("requires a fresh observation and explicitly returned primary",async () => {
  const f=await childFixture();
  const p:DriverPorts={...f.p,async intent(){return {request:f.request,created:false};},
    async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:{...f.observation,ref:{...f.observation.ref,from:{...f.observation.ref.from,slot:`observe-${f.request.nonce.replaceAll("-","")}`}}},nonce:f.request.nonce};},
  };
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow("child-unsettled");
  p.settle=async()=>({primary:f.primary,artifacts:[f.extra],observation:f.observation,nonce:f.observed});
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow("child-unsettled");
});

it("reopens a completed transfer and rechecks its original slot",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("saved"));
  const first=await createEvidenceTransfer(f.ports)(source,box2), before=f.counts().calls;
  const second=await createEvidenceTransfer(f.ports)(source,box2);
  expect(second).toEqual(first);
  expect(f.counts().calls).toBe(before+1);
});

it("keeps a 65 MiB indexed file outside the nested input budget",async () => {
  const f=await fixture(), site=f.sites.get(box1)!, bytes=Buffer.alloc(65*1024*1024,0x33);
  const part=await f.produce(box1,bytes,1);
  const index=await f.produce(box1,Buffer.from(canonicalJson({version:1,entries:[part]})),2,"index.json");
  const envelope={version:1,kind:"collect",index:index.ref}, encoded=Buffer.from(canonicalJson(envelope));
  const q=inputRequest(sha(encoded));
  const p={readInputs<T>(_site:Site,_q:MigrationRequest,parse:(v:unknown)=>T):T {
    if (encoded.length>1024*1024 || index.ref.artifact.bytes>64*1024*1024 || _q.inputsSha256!==sha(encoded)) throw Error("inputs-cap");
    return parse(envelope);
  },async authorize(pin:Pin){if (![canonicalJson(part),canonicalJson(index)].includes(canonicalJson(pin))) throw Error("unlisted");}};
  expect(await inspectEvidenceIndex(site,q,p,{entries:2,partBytes:128*1024*1024,totalBytes:128*1024*1024},"collect")).toEqual([part]);
});

it("does not let an admission port rewrite a producer digest",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("good"));
  const file=artifactPath(f.sites.get(box1)!,run,source.ref.from.action,"act",source.ref.artifact.name);
  await writeFile(file,"evil",{mode:0o600});
  const ports:TransferPorts={...f.ports,async authorize(pin){pin.ref.artifact.sha256=sha(Buffer.from("evil"));}};
  await expect(createEvidenceTransfer(ports)(source,box2)).rejects.toThrow();
});

it("keeps the original digest while opening a local evidence file",async () => {
  const f=await fixture(), site=f.sites.get(box1)!, pin=await f.produce(box1,Buffer.from("good"));
  await writeFile(artifactPath(site,run,pin.ref.from.action,"act",pin.ref.artifact.name),"evil",{mode:0o600});
  const pending=materializeEvidence(site,pin,1024);
  pin.ref.artifact.sha256=sha(Buffer.from("evil"));
  await expect(pending).rejects.toThrow();
});

it("revocation after intent never relaunches an occupied action",async () => {
  const f=await childFixture(); let checks=0;
  const p:DriverPorts={...f.p,async authorize(child,pin){await f.p.authorize(child,pin); if (++checks===2) throw Error("revoked");}};
  const runEffect=()=>createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0);
  await expect(runEffect()).rejects.toThrow("revoked");
  await expect(runEffect()).rejects.toThrow();
  expect(f.counts().dispatches).toBe(0);
});

it("holds an unplanned child or a grant for another worker",async () => {
  const f=await childFixture(); let grants=0, dispatched=0;
  const wrongPlan:DriverPorts={...f.p,async active(){return {parent:f.child.parent,step:"prepare",planned:[]};},async intent(){grants++; return {request:f.request,created:true};}};
  await expect(createDriver(f.fleet,f.cut,wrongPlan).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow("child-not-planned");
  expect(grants).toBe(0);
  const wrongWorker:DriverPorts={...f.p,async intent(){return {request:{...f.request,workerSha256:id(999)},created:true};},async dispatch(){dispatched++;}};
  await expect(createDriver(f.fleet,f.cut,wrongWorker).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow("child-grant");
  expect(dispatched).toBe(0);
});

it("rejects malformed artifact names in a settled result",async () => {
  const f=await childFixture(), bad={...f.artifact,name:123} as unknown as Artifact;
  const primary={...f.primary,ref:{...f.primary.ref,artifact:bad}};
  const p:DriverPorts={...f.p,async intent(){return {request:f.request,created:false};},
    async settle(){return {primary,artifacts:[bad],observation:f.observation,nonce:f.observed};}};
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
});

it("rejects an ambiguous intent creation flag before dispatch",async () => {
  const f=await childFixture(); let calls=0;
  const p:DriverPorts={...f.p,async intent(){return {request:f.request,created:"false" as unknown as boolean};},
    async dispatch(){calls++;},async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:f.observation,nonce:f.observed};}};
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
  expect(calls).toBe(0);
});

it("rejects extra fields in returned artifact references",async () => {
  const f=await childFixture(), bad={...f.artifact,path:"/untrusted"};
  const primary={...f.primary,ref:{...f.primary.ref,artifact:bad}};
  const p:DriverPorts={...f.p,async intent(){return {request:f.request,created:false};},
    async settle(){return {primary,artifacts:[bad],observation:f.observation,nonce:f.observed};}};
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
});

it("rejects extra fields in a transfer source",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("part"));
  const bad={...source,ref:{...source.ref,artifact:{...source.ref.artifact,path:"/untrusted"}}};
  await expect(createEvidenceTransfer(f.ports)(bad,box2)).rejects.toThrow();
  expect(f.counts().calls).toBe(0);
});

it("rejects extra fields in a located producer origin",async () => {
  const f=await childFixture(); let calls=0;
  const p:DriverPorts={...f.p,resolve(){return {...f.input,ref:{...f.input.ref,from:{...f.input.ref.from,path:"/untrusted"}}};},async authorize(){},
    async intent(){return {request:f.request,created:true};},async dispatch(){calls++;},
    async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:f.observation,nonce:f.observed};}};
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
  expect(calls).toBe(0);
});

it("trial never grants distribution or conversion even if planned",async () => {
  const f=await childFixture(); let intents=0;
  for (const [step,verb] of [["prepare","db:distribute"],["convert","db:apply"]] as const) {
    const child:Child={...f.child,step,verb};
    const p:DriverPorts={...f.p,async active(){return {parent:child.parent,step,planned:[child]};},
      async intent(){intents++; return {request:f.request,created:true};}};
    await expect(createDriver(f.fleet,f.cut,p).effect(box1,verb,f.input.ref,0)).rejects.toThrow("child-not-planned");
  }
  expect(intents).toBe(0);
});

it("never writes large evidence into an occupied spec slot",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("part")), site=f.sites.get(hub)!, taken=id(777);
  const dir=join(site.runDir,run,taken,"in"); await mkdir(dir,{recursive:true,mode:0o700});
  const spec=join(dir,"spec.json"); await writeFile(spec,"sealed",{flag:"wx",mode:0o600});
  const ports:TransferPorts={...f.ports,async intent(){return {kind:"new",stageAction:taken,targetAction:id(778)};}};
  await expect(createEvidenceTransfer(ports)(source,box2)).rejects.toThrow();
  expect(await readFile(spec,"utf8")).toBe("sealed"); expect(f.counts().calls).toBe(0);
});

it("moves evidence in both hub directions without a box callback",async () => {
  const f=await fixture(), up=await f.produce(box2,Buffer.from("up")), down=await f.produce(hub,Buffer.from("down"));
  const copy=createEvidenceTransfer(f.ports);
  const atHub=await copy(up,hub), atBox=await copy(down,box1);
  expect(await readFile(await materializeEvidence(f.sites.get(hub)!,atHub,100),"utf8")).toBe("up");
  expect(await readFile(await materializeEvidence(f.sites.get(box1)!,atBox,100),"utf8")).toBe("down");
  expect(f.counts().calls).toBe(3);
});

it("does not settle a duplicate while its original dispatch is starting",async () => {
  const f=await childFixture(); let started!:()=>void, release!:()=>void;
  const dispatchStarted=new Promise<void>(resolve=>{started=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const p:DriverPorts={...f.p,async dispatch(){started(); await gate;},
    async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:f.observation,nonce:f.observed};}};
  const d=createDriver(f.fleet,f.cut,p);
  const first=d.effect(box1,"db:inventory",f.input.ref,0);
  try {
    await dispatchStarted;
    const reopened=createDriver(f.fleet,f.cut,p);
    await expect(reopened.effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow("child-pending");
  } finally { release(); }
  expect(await first).toEqual(f.primary.ref);
});

it("rejects a local site whose run directory belongs to another root",async () => {
  const f=await fixture(), site=f.sites.get(box1)!, pin=await f.produce(box1,Buffer.from("part"));
  await expect(materializeEvidence({...site,root:f.sites.get(hub)!.root},pin,100)).rejects.toThrow();
});

it("rejects a mismatched hub root before starting a transfer",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("part")), site=f.sites.get(hub)!;
  f.sites.set(hub,{...site,root:f.sites.get(box2)!.root});
  await expect(createEvidenceTransfer(f.ports)(source,box2)).rejects.toThrow();
  expect(f.counts().calls).toBe(0);
});

it("refuses an unknown transfer journal state",async () => {
  const f=await fixture(), source=await f.produce(box1,Buffer.from("part"));
  const ports:TransferPorts={...f.ports,async intent(){return {kind:"unknown",stageAction:id(10),targetAction:id(11)} as unknown as Awaited<ReturnType<TransferPorts["intent"]>>;}};
  await expect(createEvidenceTransfer(ports)(source,box2)).rejects.toThrow();
  expect(f.counts().calls).toBe(0);
});

it("rejects unsafe file modes, hard links and symlinks",async () => {
  const f=await fixture(), site=f.sites.get(box1)!, pin=await f.produce(box1,Buffer.from("part"));
  const file=artifactPath(site,run,pin.ref.from.action,"act",pin.ref.artifact.name);
  await chmod(file,0o644); await expect(materializeEvidence(site,pin,100)).rejects.toThrow();
  await chmod(file,0o600); const alias=join(site.root,"alias"); await link(file,alias);
  await expect(materializeEvidence(site,pin,100)).rejects.toThrow(); await unlink(alias);
  const moved=join(site.root,"moved"); await rename(file,moved); await symlink(moved,file);
  await expect(materializeEvidence(site,pin,100)).rejects.toThrow();
});

it("rejects duplicate, foreign and unreturned indexed origins",async () => {
  const f=await fixture(), site=f.sites.get(box1)!;
  const part=await f.produce(box1,Buffer.from("one"),1), other=await f.produce(box1,Buffer.from("two"),2);
  async function check(entries:Pin[],ordinal:number) {
    const index=await f.produce(box1,Buffer.from(canonicalJson({version:1,entries})),ordinal,"index.json");
    const envelope={version:1,kind:"collect",index:index.ref}, q=inputRequest(sha(Buffer.from(canonicalJson(envelope))));
    const p={readInputs<T>(_site:Site,_q:MigrationRequest,parse:(v:unknown)=>T):T{return parse(envelope);},
      async authorize(pin:Pin){if (![canonicalJson(part),canonicalJson(index)].includes(canonicalJson(pin))) throw Error("unlisted");}};
    await expect(inspectEvidenceIndex(site,q,p,{entries:4,partBytes:128,totalBytes:256},"collect")).rejects.toThrow();
  }
  await check([part,part],3);
  await check([{...part,machine:box2}],4);
  await check([other],5);
});

it("checks bytes returned by the bounded control reader",async () => {
  const f=await childFixture(), p:DriverPorts={...f.p,async read(){return Buffer.from("other");}};
  await expect(createDriver(f.fleet,f.cut,p).read(box1,f.input.ref)).rejects.toThrow("evidence-mismatch");
});

it("refuses new child intents for a blocked run",async () => {
  const f=await childFixture(), d=createDriver({...f.fleet,outcome:"blocked"},f.cut,f.p);
  await expect(d.effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
  expect(await d.read(box1,f.input.ref)).toEqual(Buffer.from("input"));
  expect(f.counts().dispatches).toBe(0);
});

it("resolves a transferred result from the journal after reopening the driver",async () => {
  const f=await fixture(), c=await childFixture(), source=await f.produce(box1,Buffer.from("transfer"));
  const p:DriverPorts={...c.p,
    resolve(machine,ref){
      const pin = machine===box1 ? source : machine===box2 ? f.recorded(source,box2) : null;
      if (!pin || canonicalJson(ref)!==canonicalJson(pin.ref)) throw Error("unlisted");
      return pin;
    },
    copy:createEvidenceTransfer(f.ports),
    async read(pin,limit){return readFile(await materializeEvidence(f.sites.get(pin.machine)!,pin,limit));},
  };
  const transferred=await createDriver(c.fleet,c.cut,p).transfer(box1,box2,source.ref);
  expect(transferred).toEqual(f.recorded(source,box2).ref);
  expect(await createDriver(c.fleet,c.cut,p).read(box2,transferred)).toEqual(Buffer.from("transfer"));
  await expect(createDriver(c.fleet,c.cut,p).read(box2,source.ref)).rejects.toThrow();
});

it("refuses two planned inputs for the same child action",async () => {
  const f=await childFixture(); let calls=0;
  const conflict:Child={...f.child,inputsSha256:id(999)};
  const p:DriverPorts={...f.p,async active(){return {parent:f.child.parent,step:"prepare",planned:[f.child,conflict]};},
    async intent(){return {request:f.request,created:true};},async dispatch(){calls++;},
    async settle(){return {primary:f.primary,artifacts:[f.artifact],observation:f.observation,nonce:f.observed};}};
  await expect(createDriver(f.fleet,f.cut,p).effect(box1,"db:inventory",f.input.ref,0)).rejects.toThrow();
  expect(calls).toBe(0);
});

it("refuses an oversized control read before fetching bytes",async () => {
  const f=await childFixture(), artifact={name:"large.json",sha256:id(65),bytes:1024*1024+1}; let reads=0;
  const pin:Pin={machine:box1,ref:{artifact,from:{run,action:id(66),slot:"act"}}};
  const p:DriverPorts={...f.p,resolve(){return pin;},async read(){reads++; return Buffer.alloc(0);}};
  await expect(createDriver(f.fleet,f.cut,p).read(box1,pin.ref)).rejects.toThrow("control-limit");
  expect(reads).toBe(0);
});
