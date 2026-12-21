import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { readFileSync } from "node:fs";
import { actionId, encodeRequest } from "../deploy-wire";
import type { MigrationSpec } from "../fleet-migration";
import { syncBuiltinESMExports } from "node:module";
import fsPromises from "node:fs/promises";
import nodeFs from "node:fs";
import { onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { openRun, type FleetSpec } from "../fleet-record";
import { drive } from "../deploy-driver";
import { pinExpected } from "../fleet-evidence";
import { fixtureBuild } from "./deploy-fakes";
import { artifactPath, canonicalJson, deployPhases, type Request, type WireReceipt } from "../deploy-wire";
import type { LocalJobs } from "../deploy-action";
import { composeDriver, migrationTransport } from "../deploy-compose";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test, expect, vi } from "vitest";
import { decisionApprovalText } from "../deploy-approve";
import { composeSites, observeEnrollment, type SiteMaterial } from "../deploy-compose";
import { workerPins } from "../fleet-record";
import { deployFakes } from "./deploy-fakes";

const sha = "d".repeat(64);
function material() {
  const ids=Array.from({length:8},()=>randomUUID()), hub=ids[0],run=randomUUID();
  const peers=ids.slice(1).map((machineId,i)=>({machineId,alias:`Box-${i}`,globalRoot:`/box-${i}`,agentDir:`/agent-${i}`,
    node:"/bin/node",cli:"/entry",pi:"/bin/pi",core:"/bin/hc"}));
  const approval={version:1 as const,attempt:run,hub,controller:piSessionId(),archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,
    peers:peers.map(p=>({uuid:p.machineId,core:`core-${p.alias}`}))};
  const pins=workerPins(run,Object.fromEntries(ids.map((m,i)=>[m,String(i).repeat(64)])));
  const workers=new Map(ids.map((id,i)=>[id,{archiveSha256:sha,workerSha256:pins.workers[id],
    node:{path:i ? peers[i-1].node : process.execPath,sha256:sha},manifest:{from:pins.bootstrap[id],artifact:{name:"tree.json",bytes:10,sha256:pins.workers[id]}}}]));
  const input:SiteMaterial={approval,hub:{root:"/hub",agentDir:"/agent",core:"local"},peers,workers,pins,
    enrollment:[{id:hub,root:"/hub",agentDir:"/agent",alias:"Hub",core:"local"},...peers.map(p=>({id:p.machineId,root:p.globalRoot,agentDir:p.agentDir,alias:p.alias,core:`core-${p.alias}`}))]};
  return {input,ids,peers,workers};
}

test("approval pins inventory IDs for exact aliases, never executable paths",async()=>{
  const {peers}=material();
  const inventory=vi.fn(async (alias:string)=>({local:"local",remote:`core-${alias}`}));
  const rows=await observeEnrollment(peers,inventory);
  expect(inventory.mock.calls.flat()).toEqual(peers.map(p=>p.alias));
  expect(rows.map(p=>p.core)).toEqual(peers.map(p=>`core-${p.alias}`));
  expect(decisionApprovalText({archivePrefix:sha.slice(0,12),releaseSha256:sha,operation:"compatible",cohort:["Hub",...rows.map(p=>p.alias)]})).toContain("Box-0,Box-1,Box-2,Box-3,Box-4,Box-5,Box-6,Hub");
  await expect(observeEnrollment(peers,async()=>({local:"local",remote:peers[0].core}))).rejects.toThrow(peers[0].machineId);
});

test("all eight sites use their own enrolled roots, node and approved worker",async()=>{
  const {input,ids,workers}=material();
  const sites=await composeSites(input,async()=>deployFakes().route);
  expect(sites.size).toBe(8);
  for (const [index,id] of ids.entries()) {
    const member=sites.get(id)!, row=input.enrollment[index];
    expect(member.ctx.site).toEqual({machine:id,root:row.root,agentDir:row.agentDir,runDir:join(row.root,"roam/deploy/runs"),role:index?"box":"hub"});
    expect(member.core).toBe(row.core);
    expect(member.ctx.stage).toEqual(workers.get(id));
    expect(member.route===null).toBe(!index);
    expect(!!member.ctx.local).toBe(!index);
  }
});

test("identity, enrollment, node, artifact and bootstrap drift hold before opening any routes",async()=>{
  for (const change of ["missing","root","agent","core","alias","worker","tree","bootstrap","node","peer","path"]) {
    const {input,ids,peers,workers}=material();
    const target=ids[3], stage=workers.get(target)!;
    switch(change) {
      case "missing":workers.delete(target);break;
      case "root":peers[2].globalRoot="/elsewhere";break;
      case "agent":peers[2].agentDir="";break;
      case "core":Object.assign(input.approval.peers[2],{core:"other"});break;
      case "alias":peers[2].alias="box-2";break;
      case "worker":stage.workerSha256=sha;break;
      case "tree":stage.manifest.artifact.sha256=sha;break;
      case "bootstrap":stage.manifest.from=workers.get(ids[4])!.manifest.from;break;
      case "node":stage.node.path="/changed";break;
      case "peer":peers.splice(2,1);break;
      case "path":Object.assign(input.approval.peers[2],{core:peers[2].core});break;
    }
    const open=vi.fn(async()=>deployFakes().route);
    await expect(composeSites(input,open),change).rejects.toThrow(target);
    expect(open).not.toHaveBeenCalled();
  }
});

vi.mock("@spider/herdr/sessions/id-lock",async original=>({
  ...await original<typeof import("@spider/herdr/sessions/id-lock")>(),localBootId:async()=>"boot-1"
}));
function skipFixtureFlushes(root: string) {
  const under = (file: unknown) => typeof file === "string" && file.startsWith(root + "/");
  const fds = new Set<number>();
  const { openSync, closeSync, fsyncSync } = nodeFs, { open } = fsPromises;
  const acquire = vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (under(file)) fds.add(fd);
    return fd;
  });
  const release = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => {
    fds.delete(fd);
    closeSync(fd);
  });
  const flush = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!fds.has(fd)) fsyncSync(fd); });
  const asyncOpen = vi.spyOn(fsPromises, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (under(file)) handle.sync = async () => { };
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => {
    asyncOpen.mockRestore();
    flush.mockRestore();
    release.mockRestore();
    acquire.mockRestore();
    syncBuiltinESMExports();
  });
}
const digest=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
function put(file:string,data:Buffer) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,data,{flag:"wx",mode:0o600});
}
test("a compatible deployment reopens after an observed effect and never launches it twice",async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),"compose-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const {input,ids}=material(), {hub,attempt:run}=input.approval;
  input.hub.root=root;input.enrollment[0].root=root;
  const directory=join(root,"roam/deploy/runs",run);mkdirSync(directory,{recursive:true,mode:0o700});
  const spec:FleetSpec={version:2,run,hub,archiveSha256:sha,releaseSha256:sha,build:fixtureBuild,readyAt:Date.now()-1,schema:14,runtime:"node",
    machines:ids,homes:[],settings:Object.fromEntries(ids.map(m=>[m,sha])),...input.pins,drainBudgetMs:120000,scopeSha256:sha,authoritySha256:sha,rosterSha256:sha};
  const fake=deployFakes(), files=new Map<string,Buffer>(), receipts=new Map<string,WireReceipt>(), effects:Request[]=[];
  const jobs:LocalJobs={
    async startJob(site,q){
      const act=q.role==="act", key=act ? "act" : `observe-${q.nonce.replaceAll("-","")}`;
      if (act) effects.push(q);
      const facts={run,step:q.step,revision:q.revision,settingsSha256:sha,workerSha256:q.workerSha256,rosterSha256:sha,compatible:true,
        archiveSha256:sha,generation:2,jobs:[],homes:[],quiet:true,restored:true,selectionSha256:sha,releaseSha256:sha,filesSha256:sha,
        pointerSha256:sha,shimSha256:sha,launchSha256:sha,native:{ok:true,launchSha256:sha},health:{doctor:"ok",status:"ok",sync:"ok"}};
      const claim=Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+"\n");
      const data=act ? claim : Buffer.from(canonicalJson({request:q,boot:"boot-1",facts:{...facts,censusAgeMs:0}}));
      const extra=q.step==="adoption" ? ["adoption-census.json"] : !act ? [] : q.step==="stage" ? ["prior-tree.json"] :
        q.step==="install" ? ["publication.json","replacement.json","replacements.json"] : [];
      const artifacts=[act ? "claim.json" : "observation.json",...extra].map((name,i)=>{
        const bytes=i ? Buffer.from(name) : data;
        if (site.role==="hub") put(artifactPath(site,run,q.action,key,name),bytes);
        files.set(q.action+key+name,bytes);return {name,bytes:bytes.length,sha256:digest(bytes)};
      });
      receipts.set(q.action+key,{version:1,run,machine:q.target,action:q.action,role:q.role,nonce:q.nonce,boot:"boot-1",
        workerSha256:q.workerSha256,outcome:"success",effectSha256:digest(claim),artifacts});
      return {state:"unknown",reason:"pending"};
    },
    async readReceipt(_,q,key){const receipt=receipts.get(q.action+key);return receipt ? {state:"receipt",receipt} : {state:"absent"};},
  };
  let crash=true;
  async function owner(){
    const initial=await openRun(directory,spec);
    const members=await composeSites(input,async()=>({...fake.route,...jobs,
      async transfer(_,__,action,slot,ref,file){put(file,files.get(action+slot+ref.name)!);}}));
    members.get(hub)!.ctx.local=jobs;
    const ok={ok:true} as const;
    return drive(directory,composeDriver(initial,members,{
      // Keep the interruption deterministic. No other receipt can race the first remote effect.
      phases:{async before(){return new Set(crash?[ids[1]]:ids);}},
      providers:new Map(deployPhases.map(step=>[step,fake.provider])),checkIn:async()=>"pending",report:async()=>{},
      async preconditions(_,at){return {authority:ok,reservation:ok,compatibility:ok,census:{homes:[]},
        sites:new Map(ids.map(m=>[m,{at,inhibition:ok,routerHandoff:ok,reloadDrain:ok}]))};}
    },()=>({async inputsSha256(){return null;},async upload(_,q){pinExpected(directory,q,{generation:2,jobs:[],selectionSha256:sha,filesSha256:sha,shimSha256:sha,launchSha256:sha,pointerSha256:sha});},
      async capture(_,q,event){if (crash && event.kind==="success" && q.target===ids[1]){crash=false;throw Error("interrupted");}}})));
  }
  await expect(owner()).rejects.toThrow("interrupted");
  expect(effects.map(q=>q.target)).toEqual([ids[1]]);
  // The crash boundary uses real flushes. Only the remaining ordering checks skip them.
  skipFixtureFlushes(root);
  expect((await owner()).outcome).toBe("completed");
  expect(new Set(effects.map(q=>q.action)).size).toBe(effects.length);
  for (const id of ids) expect(effects.filter(q=>q.target===id).map(q=>q.step)).toEqual(deployPhases);
});

test("migration transport pins inputs, rejects corrupt transfers and settles the original grant",async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),"migration-"));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const {input,ids}=material(),{hub,attempt:run}=input.approval;
  input.hub.root=root;input.enrollment[0].root=root;
  const directory=join(root,"roam/deploy/runs",run);mkdirSync(directory,{recursive:true,mode:0o700});
  const spec:MigrationSpec={version:3,run,hub,archiveSha256:sha,releaseSha256:sha,build:fixtureBuild,readyAt:1,schema:15,runtime:"node",
    machines:ids,homes:[],settings:Object.fromEntries(ids.map(m=>[m,sha])),...input.pins,drainBudgetMs:120000,scopeSha256:sha,authoritySha256:sha,rosterSha256:sha,
    cut:{id:"ledger-v15",mode:"trial",attempt:run,approval:sha,scope:sha,release:sha,old:Object.fromEntries(ids.map(m=>[m,sha])),helperManifestSha256:'a'.repeat(64),helper:helperPins(ids,sha),policy:sha,
      window:{start:1,end:Number.MAX_SAFE_INTEGER},environment:"isolated"},cutPin:{attempt:run,sha256:sha,bytes:90},generations:Object.fromEntries(ids.map(m=>[m,2]))};
  const uploads=new Map<string,Buffer>(), starts:Request[]=[], observed:Request[]=[];
  const members=await composeSites(input,async peer=>({...deployFakes().route,
    async startJob(_,q){starts.push(q);return {state:"unknown",reason:"pending"};},
    async transfer(direction,_,action,slot,ref,file){
      const key=[peer.machineId,action,slot,ref.name].join(":");
      if (direction==="put") uploads.set(key,readFileSync(file));else put(file,Buffer.from("corrupt"));
    }}));
  const target=ids[2], parent="b".repeat(64), verb="db:inventory" as const, bytes=Buffer.from(canonicalJson({version:1}));
  const transport=migrationTransport(spec,members,async(_spec,child,q)=>{
    observed.push(q);return {kind:"result",action:child.action,outcome:"unknown",pin:null,observation:null};
  });
  const pin=await transport.inputs(parent,target,verb,bytes);
  expect(await transport.read(pin)).toEqual(bytes);
  const specBytes=Buffer.from(canonicalJson(spec));
  const action=actionId(parent,target,verb,digest(specBytes),0);
  const child={parent,verb,target,action,kind:"reserve" as const,ordinal:0,step:"prepare" as const,revision:1,intentAt:1,nonce:randomUUID(),
    inputsSha256:digest(bytes),input:pin,document:pin,sample:0,worker:spec.workers[target],generation:2,result:null};
  const site=members.get(target)!;
  await transport.dispatch(child,site);
  expect(uploads.get(`${target}:${action}:in:spec.json`)).toEqual(specBytes);
  expect(uploads.get(`${target}:${action}:inputs:inputs.json`)).toEqual(bytes);
  expect(starts).toHaveLength(1);
  await transport.settle(child,site.route,site.ctx);
  expect(encodeRequest(observed[0])).toEqual(encodeRequest(starts[0]));
  await expect(transport.settle({...child,worker:sha},site.route,site.ctx)).rejects.toThrow(target);
  await expect(transport.dispatch(child,members.get(ids[1])!)).rejects.toThrow();
  await expect(transport.read({...pin,ref:{...pin.ref,from:{...pin.ref.from,slot:"act"}}})).rejects.toThrow();
  expect(starts).toHaveLength(1);
});
