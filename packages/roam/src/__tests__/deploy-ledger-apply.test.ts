import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { CheckedFile, HomeProof, Pin } from "@spider/db-core/roam/upgrade-contracts";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { canonicalJson, type Request, type Artifact } from "../deploy-wire";
import type { FleetRun } from "../fleet-record";
import { createApplyProviders, type WritePorts, createLedgerApply, type ApplyPorts, type Driver } from "../deploy-ledger-apply";
import { createCommitApply, ForwardOnly, type ApplyIntent } from "../deploy-ledger-intent";
import { deployFakes } from "./deploy-fakes";

const hub = "00000000-0000-4000-8000-000000000001";
const box = deployFakes().site.machine;
const run = "00000000-0000-4000-8000-000000000003";
const sha = evidenceDigest("release");
const artifact = (name:string):Artifact => ({name,sha256:evidenceDigest(name),bytes:Buffer.byteLength(canonicalJson(name))});
const plan = {plan:artifact("plan"),manifest:artifact("manifest"),confirm:evidenceDigest("confirmation"),
  cohort:"fixture",parts:[artifact("part")],release:sha,limit:1000};
const pin:Pin = {machine:box,key:"global",instance:"home",stream:"stream"};
const origin = {home:{...pin,through:0,digest:sha},epoch:1,history:{count:0,sha256:sha},project:"project",root:"root",input:sha};
const completion = {...origin,after:0,through:0,ids:[],envelopes:[],count:0,rows:evidenceDigest([])};
const root = {kind:"home",value:{...completion,result:evidenceDigest(completion)},mapping:[]} as const;
const proof:HomeProof = {kind:"roaming",pin,manifest:sha,root,readback:evidenceDigest({manifest:sha,pin,root})};
const bytes = Buffer.from(canonicalJson(proof));
const exported = {name:"home.json",sha256:evidenceDigest(proof),bytes:bytes.length};
function checked(instance:string,machine:string):CheckedFile {
  return {inventory:{version:14,scope:"global",file:{path:"/synthetic/"+instance,dev:"1",ino:"2",birthtimeNs:null,instance,sha256:sha},
    machine,stream:"stream",storeKey:"global",nativeProject:null,head:0,digest:sha,schema:[],tables:{}},
    globalRoot:"/synthetic",release:sha,manifest:sha,machine,generation:sha,dispositions:[],homes:[],plan:null,
    roots:instance==="home" ? [{...origin,kind:"home",rows:[]}] : []};
}
// The fixture stores the event, never a separate latch. Reopen decodes the
// published bytes even if the original writer never returned a revision.
function durableRecord(directory:string) {
  const file = join(directory,"record.json");
  writeFileSync(file,"",{flag:"wx",mode:0o600});
  return {
    read:()=>readFileSync(file,"utf8"),
    publish(bytes:string) {
      const next = join(directory,"next.json");
      writeFileSync(next,bytes,{flag:"wx",mode:0o600,flush:true});
      renameSync(next,file);
      const fd = openSync(directory,"r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  };
}
function fixture(record?:ReturnType<typeof durableRecord>) {
  const { clock } = deployFakes();
  const sites = [hub,box];
  const base:FleetRun = {directory:"/synthetic",specSha256:sha,revision:7,lastAt:1000,deadline:2000,sleepMs:0,unknownMs:0,
    next:[],targets:[],outcome:"active",spec:{version:2,hub,run,readyAt:1000,releaseSha256:sha,archiveSha256:sha,schema:1,
      runtime:"node",runtimeSha256:sha,build:"build",machines:sites,homes:[],scopeSha256:sha,authoritySha256:sha,
      settings:{[hub]:sha,[box]:sha},rosterSha256:sha,drainBudgetMs:120000}};
  const units = [{id:"base",machine:box,pass:"base",files:["home","other"],requires:[],exports:["root"]},
    {id:"repo",machine:hub,pass:"repo",files:["repo"],requires:["root","root"],exports:[]}] as const;
  const files = [checked("home",box),checked("other",box),checked("repo",hub)];
  const flags = {crash:"",drift:"",unknown:"",missing:false,unsafe:false,ambiguous:false,renewed:false,stale:false};
  const converted:string[] = [], effects:string[] = [], copies:string[] = [];
  let journal = "", observed = 0, closed = 0, revision = base.revision;
  const reopen = ():ApplyIntent|null => {
    const raw = record?.read() ?? journal;
    return raw ? JSON.parse(raw).intent : null;
  };
  const current = () => ({...base,revision});
  function apply(id:string) {
    if (!reopen()) throw Error("unlatched");
    for (const file of units.find(u=>u.id===id)!.files) {
      if (converted.includes(file)) continue;
      converted.push(file);
      if (flags.crash===file) throw Error("lost reply");
    }
  }
  const d:Driver = {run:base,sites,cut:{id:"ledger-v15",mode:"apply",attempt:run,approval:sha,scope:sha,release:sha,
    old:{[hub]:sha,[box]:sha},helper:sha,policy:sha,window:{start:1000,end:2000},environment:"isolated"},
    async check(){ if (flags.stale) throw Error("stage"); },
    async read(){ return bytes; },async transfer(from,to,a){ copies.push(`${from}:${to}`); return a; },
    async effect(_,verb,input){
      revision++;
      effects.push(verb+":"+input.name);
      if (verb==="db:apply") apply(input.name);
      if (verb==="db:export") {
        if (flags.missing) throw Error("missing export");
        return exported;
      }
      return artifact(verb);
    }};
  const p:ApplyPorts = {
    record:{inspect(){
      if (d.cut.mode==="trial") return {kind:"trial"};
      const intent = reopen();
      return flags.ambiguous ? {kind:"ambiguous"} : intent ? {kind:"latched",intent} : {kind:"clear"};
    },
      async transition(_,expected,event){
        if (reopen() || revision!==expected) throw Error("stale intent");
        if (flags.crash==="before") throw Error("death");
        if (record) record.publish(canonicalJson(event)); else journal = canonicalJson(event);
        revision++;
        if (flags.crash==="after") throw Error("death");
        return current();
      }},
    async settle(){return {state:flags.crash==="running" ? "in-flight" : "settled",run:current()};},
    async contain(){closed++;}, async requireTrial(){return artifact("trial");},
    async repeatLedger(){return {plan,units};},async reopenSealed(){return {plan,units};},
    async confirmCut(){return artifact("answer");},locate(_,a){return {artifact:a,from:{run,action:sha,slot:"act"}};},
    async checked(){return files;},
    async cold(){return {census:{strictness:"migration",valid:true,homes:[],writers:artifact("writers"),unknown:+flags.unsafe,turns:[],busy:[]},
      restarters:{ok:true,strictness:"migration"}};},
    async observe(){observed++; return files.map(({machine,inventory:{file:{instance:file}}})=>({machine,file,...(
      flags.unknown===file ? {state:"unknown" as const} : converted.includes(file) ?
        {state:"committed" as const,schema:15,backup:artifact("product")} : {state:"untouched" as const})}));},
    async verifyBackupSet(_,untouched){if (untouched.includes(flags.drift)) throw Error("changed B");},
    async verifyRetired(){},async authorize(){if (clock.now()>=2000 && !flags.renewed) throw Error("expired");},
    async prepare(_,__,job){
      if (job.verb==="db:proof") expect(job.proofs).toEqual([exported]);
      return {input:artifact(job.unit.id),ordinal:revision,parent:sha};
    },
    async dispatchRecorded(_,intent){effects.push("first:"+intent.unit); apply(intent.unit);},
    proof(b){return JSON.parse(b.toString());},exportKey(h){if(h.kind!=="roaming") throw Error(); return h.root.value.root;},
    async verifyCommitted(unit){if (!unit.files.every(f=>converted.includes(f))) throw Error("incomplete");}
  };
  return {p,d,flags,clock,converted,effects,copies,reopen,observed:()=>observed,closed:()=>closed,
    start:()=>createLedgerApply(p)({...d,run:current()},plan.plan)};
}

test("crash before and after first intent", async ({onTestFinished}) => {
  for (const edge of ["before","after"]) {
    const dir = mkdtempSync(join(tmpdir(),"apply-record-"));
    onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
    const f = fixture(durableRecord(dir)); f.flags.crash=edge;
    await expect(f.start()).rejects.toThrow();
    expect(f.effects).toEqual([]);
    if (edge==="before") expect(f.reopen()).toBeNull();
    else expect(f.reopen()).toMatchObject({firstApply:artifact("base"),unit:"base",plan:plan.confirm,
      child:{step:"convert",verb:"db:apply",target:box,inputsSha256:artifact("base").sha256}});
    f.flags.crash=""; await f.start();
    expect(f.converted).toEqual(["home","other","repo"]);
  }
});

test("reply lost after one file",async()=>{
  const f=fixture(); f.flags.crash="home";
  let oldStarts=0;
  const resume = async()=>{
    try { await f.start(); } catch (error) {
      if (!(error instanceof ForwardOnly)) oldStarts++;
      throw error;
    }
  };
  await expect(resume()).rejects.toThrow();
  expect(f.reopen()?.firstApply).toEqual(artifact("base"));
  expect(f.closed()).toBeGreaterThan(0);
  for (const flags of [{crash:"running"},{crash:"",unknown:"other"},{unknown:"",drift:"other"}]) {
    Object.assign(f.flags,flags); await expect(resume()).rejects.toThrow();
    expect(f.effects).toEqual(["first:base"]);
  }
  f.flags.drift=""; f.flags.missing=true;
  await expect(resume()).rejects.toThrow();
  expect(f.converted).toEqual(["home","other"]);
  f.flags.missing=false; f.flags.crash="repo";
  await expect(resume()).rejects.toThrow();
  expect(f.converted).toEqual(["home","other","repo"]);
  await resume();
  expect(f.effects.filter(x=>x.startsWith("db:apply"))).toEqual(["db:apply:base","db:apply:repo"]);
  expect(oldStarts).toBe(0);
  expect(f.copies).toContain(`${box}:${hub}`);
});

test("expired window never clears latch",async()=>{
  const f=fixture(); f.flags.crash="home";
  await expect(f.start()).rejects.toThrow();
  const saved=f.reopen(), before=f.observed(); f.clock.advance(1000);
  await expect(f.start()).rejects.toThrow();
  expect(f.observed()).toBeGreaterThan(before);
  expect(f.reopen()).toEqual(saved); expect(f.effects).toEqual(["first:base"]);
  f.flags.renewed=true; await f.start(); expect(f.converted).toEqual(["home","other","repo"]);
});

test("a trial, an unverified answer or any cold hold cannot reach the latch",async()=>{
  for (const fault of ["trial","answer","restored","stale","busy","retired","missing","expired"]) {
    const f = fixture();
    const refuse = async()=>{throw Error("hold");};
    if (fault==="trial") f.d.cut.mode="trial";
    if (fault==="answer") f.p.confirmCut=refuse;
    if (fault==="restored") f.p.requireTrial=refuse;
    if (fault==="stale") f.flags.stale=true;
    if (fault==="busy") f.flags.unsafe=true;
    if (fault==="retired") f.p.verifyRetired=refuse;
    if (fault==="missing") f.p.observe=async()=>[];
    if (fault==="expired") f.clock.advance(1000);
    await expect(f.start()).rejects.toThrow();
    expect(f.reopen()).toBeNull(); expect(f.effects).toEqual([]);
  }
});

test("ambiguous record or unexpected committed data requires forward recovery",async()=>{
  for (const fault of ["record","partial","unknown"]) {
    const f=fixture();
    if (fault==="record") f.flags.ambiguous=true;
    if (fault==="partial") f.converted.push("home");
    if (fault==="unknown") f.flags.unknown="home";
    await expect(f.start()).rejects.toThrow("ledger-forward-only");
    expect(f.closed()).toBeGreaterThan(0); expect(f.effects).toEqual([]);
  }
});

test("a different latch on readback or a drift between append and dispatch holds",async()=>{
  for (const fault of ["record","B"]) {
    const f=fixture(), append=f.p.record.transition;
    f.p.record.transition=async(...args)=>{
      const next=await append(...args);
      if (fault==="record") f.flags.ambiguous=true;
      else f.flags.drift="other";
      return next;
    };
    await expect(f.start()).rejects.toThrow("ledger-forward-only");
    expect(f.effects).toEqual([]); expect(f.reopen()).not.toBeNull();
  }
});

test("a corrupted home or missing product backup cannot release a dependent",async()=>{
  for (const fault of ["readback","hash","backup","schema"]) {
    const f=fixture(), observe=f.p.observe;
    if (fault==="readback") f.p.proof=()=>({...proof,readback:evidenceDigest("wrong")});
    if (fault==="hash") f.d.read=async()=>Buffer.from("wrong");
    if (fault==="backup" || fault==="schema") f.p.observe=async(...args)=>(await observe(...args)).map(row=>
      row.state!=="committed" ? row : fault==="schema" ? {...row,schema:14} : {...row,backup:{...row.backup,bytes:0}});
    await expect(f.start()).rejects.toThrow("ledger-forward-only");
    expect(f.converted).toEqual(["home","other"]);
  }
});

function worker() {
  const {site}=deployFakes();
  const f=fixture(), writes:string[]=[];
  const ref = f.p.locate(box,plan.plan);
  const unit = {id:"base",pass:"base",machine:box,files:["home"],requires:[],exports:["root"]} as const;
  const inputs = {unit:unit.id,plan:ref,key:null,proof:null,exports:[]};
  const intent:ApplyIntent = {unit:unit.id,plan:plan.confirm,firstApply:artifact("input"),answer:ref,
    child:{parent:sha,step:"convert",verb:"db:apply",target:box,inputsSha256:evidenceDigest(inputs),ordinal:1}};
  const ports:WritePorts = {
    async bind(){return {cut:f.d.cut,plan,unit,inputs,intent};},
    cold:()=>f.p.cold(box),authorize:()=>f.d.check(),
    async checkLocal(){return artifact("checked");},
    async applyUnit(){writes.push("apply");return artifact("claim");},
    async observeUnit(c){return artifact(c.at.slot);},
    async exportHome(){return exported;},async readHomes(){return [proof];},
    async writeProof(){return artifact("proof");},checked:f.p.checked,exportKey:f.p.exportKey
  };
  // Simulate the decoded convert child until the shared wire includes DB verbs.
  const request = (role:Request["role"]):Request=>JSON.parse(canonicalJson({version:1,run,action:sha,role,nonce:hub,
    revision:8,intentAt:1000,specSha256:sha,workerSha256:sha,input:artifact("input"),...intent.child}));
  const providers = (body:unknown=inputs)=>createApplyProviders(ports)((_,__,parse)=>parse(body));
  return {f,request,site,providers,writes,ports,inputs,ref};
}

test("apply observation reopens the unit without a new write grant",async()=>{
  const {f,request,site,providers,writes}=worker();
  const all=providers();
  expect([...all.keys()].sort()).toEqual(["db:apply","db:committed","db:export","db:proof"]);
  const apply=all.get("db:apply")!;
  await expect(apply.act(site,request("act"))).resolves.toEqual(artifact("claim"));
  f.flags.stale=true;
  await expect(apply.act(site,request("act"))).rejects.toThrow();
  const read=await apply.observe(site,request("observe"),hub);
  expect(read.digest).toBe(artifact(`observe-${hub.replaceAll("-","")}`).sha256);
  expect(writes).toEqual(["apply"]);
});

test("wrong inputs, unsafe census, trial and mismatched verbs refuse local writes",async()=>{
  const {f,request,site,providers,writes}=worker();
  await expect(providers({unit:"other"}).get("db:apply")!.act(site,request("act"))).rejects.toThrow();
  await expect(providers().get("db:proof")!.act(site,request("act"))).rejects.toThrow();
  f.flags.unsafe=true;
  await expect(providers().get("db:apply")!.act(site,request("act"))).rejects.toThrow();
  f.flags.unsafe=false; f.d.cut.mode="trial";
  await expect(providers().get("db:apply")!.act(site,request("act"))).rejects.toThrow();
  expect(writes).toEqual([]);
});

test("a completed repo with a pending home cannot be treated as resumable",async()=>{
  const f=fixture(); f.flags.crash="after";
  await expect(f.start()).rejects.toThrow();
  f.converted.push("repo"); f.flags.crash="";
  await expect(f.start()).rejects.toThrow("ledger-forward-only");
  expect(f.effects).toEqual([]);
});

test("a lost export reply cannot replay the home conversion",async()=>{
  const f=fixture(), send=f.d.effect;
  let dropped=false;
  f.d.effect=async(...args)=>{
    const result=await send(...args);
    if (!dropped && args[1]==="db:export") {dropped=true; throw Error("lost export");}
    return result;
  };
  await expect(f.start()).rejects.toThrow("ledger-forward-only");
  expect(f.converted).toEqual(["home","other"]);
  await f.start();
  expect(f.effects.filter(x=>x.endsWith(":base") && (x.startsWith("first:") || x.startsWith("db:apply:")))).toEqual(["first:base"]);
  expect(f.converted).toEqual(["home","other","repo"]);
});

test("the proof worker verifies the exact home set on act and fresh observation",async()=>{
  const {ports,site,providers,request,inputs,ref}=worker();
  const body = {...inputs,exports:[{...ref,artifact:exported}]};
  const original=ports.bind;
  ports.bind=async(...args)=>{
    const bound=await original(...args);
    return {...bound,unit:{...bound.unit,requires:["root","root"]},inputs:body};
  };
  const provider=providers(body).get("db:proof")!;
  const child=(role:Request["role"]):Request=>JSON.parse(canonicalJson({...request(role),verb:"db:proof",inputsSha256:evidenceDigest(body)}));
  await expect(provider.act(site,child("act"))).resolves.toEqual(artifact("proof"));
  ports.readHomes=async()=>[proof,proof];
  await expect(provider.observe(site,child("observe"),hub)).rejects.toThrow();
  ports.readHomes=async()=>[];
  await expect(provider.act(site,child("act"))).rejects.toThrow();
});

test("the record boundary refuses trial and reports uncertain append as forward-only",async()=>{
  const f=fixture();
  const commit=createCommitApply(f.p.record);
  const intent:ApplyIntent={unit:"base",plan:plan.confirm,firstApply:artifact("input"),answer:f.p.locate(hub,artifact("answer")),
    child:{parent:sha,step:"convert",verb:"db:apply",target:box,inputsSha256:artifact("input").sha256,ordinal:1}};
  f.d.cut.mode="trial";
  await expect(commit(f.d.run,intent)).rejects.toThrow();
  expect(f.reopen()).toBeNull();
  f.d.cut.mode="apply"; f.flags.crash="after";
  await expect(commit(f.d.run,intent)).rejects.toBeInstanceOf(ForwardOnly);
  expect(f.reopen()).toEqual(intent);
});
