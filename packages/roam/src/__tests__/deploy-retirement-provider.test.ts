import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { openSqliteRaw } from "@spider/db-core";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { fixtureBuild } from "./deploy-fakes";
import { actionId, artifactPath, canonicalJson, type Request, type Site } from "../deploy-wire";
import { setAdmission, readAdmission } from "../deploy-admission";
import { workerPins, type FleetSpec } from "../fleet-record";
import { validMigrationSpec, type MigrationSpec } from "../fleet-migration";
import { bindRetireAudit, readRetireAudit, retirementProvider, verifyRetirementEvidence } from "../deploy-retirement";
import { verifyRetireAudit } from "../store-retire";

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const h=(s:string)=>s.repeat(64);
const hash=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
const machine=id(1),run=id(20),attempt=id(21),machines=Array.from({length:8},(_,n)=>id(n+1));

async function fixture(aware=true,interruptAfterCommit=false,selected=true,interruptBeforeCommit=false) {
  const global=createReplica("global",machine),root=global.root,anchor=join(root,"anchor"),project=join(anchor,"missing"),dbPath=join(project,".spider","project.db");
  mkdirSync(anchor);mkdirSync(join(root,"roam"),{recursive:true,mode:0o700});
  writeFileSync(join(root,"roam","config.json"),"{}",{mode:0o600});
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run(project,project,dbPath);
  const row=global.db.prepare("SELECT * FROM projects WHERE project_key=?").get(project);
  const expectBytes=bytes([{kind:"absent-registration",projectKey:project,realPath:project,dbPath,rowDigest:hash(bytes(row))}]);
  global.db.close();renameSync(join(root,"store.db"),join(root,"spider.db"));
  await setAdmission(root,run,"closed");const admission=await readAdmission(root);if(admission.state!=="valid")throw Error("admission");
  const protectBytes=Buffer.alloc(0),workers=Object.fromEntries(machines.map(id=>[id,h("1")])),settings=Object.fromEntries(machines.map(id=>[id,h("2")]));
  const counts={absent:1,stub:0,legacy:0,staleBinding:0,orphanBinding:0};
  const approved={expectSha256:hash(expectBytes),protectSha256:hash(protectBytes),counts};
  const scope={cohort:machines.map(id=>({id,core:`core-${id}`})),limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1000,planBytes:1000}])),
    release:h("3"),old:settings,helper:h("4"),policy:h("5"),window:{start:1,end:Number.MAX_SAFE_INTEGER},
    ...(selected?{retire:{[machine]:approved}}:{})};
  const base:FleetSpec={version:2,run,hub:machine,machines,readyAt:1,archiveSha256:h("6"),releaseSha256:scope.release,schema:15,runtime:"node",
    ...workerPins(run,workers),build:fixtureBuild,homes:[],rosterSha256:h("7"),scopeSha256:h("8"),authoritySha256:h("9"),settings,drainBudgetMs:120000};
  const spec:MigrationSpec={...base,version:3,...(aware?{retirement:1 as const}:{}),generations:Object.fromEntries(machines.map(id=>[id,admission.generation])),cutPin:{attempt,sha256:h("a"),bytes:10},
    cut:{id:"ledger-v15",mode:"trial",attempt,approval:h("b"),scope:hash(bytes(scope)),release:scope.release,old:settings,helper:scope.helper,policy:scope.policy,window:scope.window,environment:"isolated"}};
  expect(validMigrationSpec(spec)).toBe(true);
  const specBytes=bytes(spec),specSha256=hash(specBytes),parent=h("c"),action=actionId(parent,machine,"catalog:retire",specSha256,13);
  const site:Site={root,agentDir:root,machine,role:"hub",runDir:join(root,"runs")};
  const publish=(action:string,slot:string,name:string,data:Buffer)=>{
    const dir=join(site.runDir,run,action,slot);mkdirSync(dir,{recursive:true,mode:0o700});writeFileSync(join(dir,name),data,{mode:0o600});
    return {artifact:{name,sha256:hash(data),bytes:data.length},from:{run,action,slot}};
  };
  const expectRef=publish(h("d"),"in","expect.json",expectBytes),protectRef=publish(h("e"),"in","protect.txt",protectBytes);
  const inputBytes=bytes(selected?{version:1,verb:"catalog:retire",mode:"retire",expect:expectRef,protect:protectRef}:{version:1,verb:"catalog:retire",mode:"skip"});
  publish(action,"inputs","inputs.json",inputBytes);publish(action,"in","spec.json",specBytes);
  mkdirSync(join(site.runDir,run,action,"act"),{recursive:true,mode:0o700});
  const q:Request={version:1,run,target:machine,action,parent,ordinal:13,revision:1,intentAt:1,step:"prepare",verb:"catalog:retire",role:"act",nonce:id(31),
    specSha256,workerSha256:workers[machine],inputsSha256:hash(inputBytes),input:{name:"spec.json",sha256:specSha256,bytes:specBytes.length}};
  let exclusions=0;
  const provider=retirementProvider({scope:async()=>scope,exclusion:async()=>{exclusions++;if(interruptBeforeCommit && exclusions===3)throw Error("before-commit");if(interruptAfterCommit && exclusions===4)throw Error("after-commit");},now:()=>100});
  return {root,project,site,q,scope,approved,provider,exclusions:()=>exclusions,expectRef,expectBytes,protectRef};
}
function projects(root:string) {const db=openSqliteRaw(join(root,"spider.db"),{fileMustExist:true});try{return db.prepare("SELECT project_key FROM projects").all();}finally{db.close();}}

test("the action retires only approved bytes and binds an audit plus result",async()=>{
  const f=await fixture(),claim=await f.provider.act(f.site,f.q);
  expect(projects(f.root)).toEqual([]);
  expect(claim.name).toBe("claim.json");
  expect(claim.artifacts?.map(a=>a.name)).toEqual(["retirement.json","retire-audit.json"]);
  const result=JSON.parse(readFileSync(artifactPath(f.site,run,f.q.action,"act","retirement.json"),"utf8"));
  expect(result).toMatchObject({run,action:f.q.action,mode:"retire",counts:f.approved.counts});
  const observation=await f.provider.observe(f.site,{...f.q,role:"observe",nonce:id(32)},id(32));
  expect(observation.action).toBe(f.q.action);
  expect(observation.digest).toBe(claim.sha256);
  const claimBytes=readFileSync(artifactPath(f.site,run,f.q.action,"act","claim.json"));
  const resultBytes=readFileSync(artifactPath(f.site,run,f.q.action,"act","retirement.json"));
  const parts=claim.artifacts!.slice(1).map(artifact=>({artifact,bytes:readFileSync(artifactPath(f.site,run,f.q.action,"act",artifact.name))}));
  const input={mode:"retire" as const,expect:f.expectRef,protect:f.protectRef,approved:f.approved};
  expect(verifyRetirementEvidence(f.q,input,f.expectBytes,claimBytes,resultBytes,parts,observation.facts)).toMatchObject({mode:"retire",action:f.q.action});
  const damaged=parts.map((part,index)=>index?part:{...part,bytes:Buffer.from("changed")});
  expect(()=>verifyRetirementEvidence(f.q,input,f.expectBytes,claimBytes,resultBytes,damaged,observation.facts)).toThrow();
  expect(f.exclusions()).toBeGreaterThanOrEqual(3);
});

test("a large action audit is bound in bounded parts and verified on readback",async()=>{
  const f=await fixture(),audit=Buffer.alloc(1048576+19,0x61),file=artifactPath(f.site,run,f.q.action,"act","retire-audit.json");
  writeFileSync(file,audit,{mode:0o600});
  const bound=bindRetireAudit(f.site,f.q);
  expect(bound.sha256).toBe(hash(audit));expect(bound.bytes).toBe(audit.length);
  expect(bound.parts.map(part=>part.bytes)).toEqual([1048576,19]);
  expect(readRetireAudit(f.site,f.q,bound)).toEqual(audit);
  writeFileSync(artifactPath(f.site,run,f.q.action,"act",bound.parts[1].name),"corrupt");
  expect(()=>readRetireAudit(f.site,f.q,bound)).toThrow();
});

test("an unselected site records a skip and leaves its catalog untouched",async()=>{
  const f=await fixture(true,false,false),before=readFileSync(join(f.root,"spider.db"));
  const claim=await f.provider.act(f.site,f.q);
  expect(claim.artifacts?.map(a=>a.name)).toEqual(["retirement.json"]);
  expect(readFileSync(join(f.root,"spider.db"))).toEqual(before);
  expect(f.exclusions()).toBeGreaterThanOrEqual(2);
  const observation=await f.provider.observe(f.site,{...f.q,role:"observe",nonce:id(32)},id(32));
  expect(observation.digest).toBe(claim.sha256);
  const claimBytes=readFileSync(artifactPath(f.site,run,f.q.action,"act","claim.json")), resultBytes=readFileSync(artifactPath(f.site,run,f.q.action,"act","retirement.json"));
  expect(verifyRetirementEvidence(f.q,{mode:"skip"},null,claimBytes,resultBytes,[],observation.facts)).toMatchObject({mode:"skip"});
  expect(()=>verifyRetirementEvidence(f.q,{mode:"skip"},Buffer.alloc(0),claimBytes,resultBytes,[],observation.facts)).toThrow();
});

test("a failed final writer exclusion rolls back before commit",async()=>{
  const f=await fixture(true,false,true,true);
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow("before-commit");
  expect(projects(f.root)).toHaveLength(1);
  expect(verifyRetireAudit(f.root,{site:f.site,run,action:f.q.action,inputsSha256:f.q.inputsSha256!,...f.approved})).toBe("not-committed");
});

test("a lost reply after commit holds and never repeats retirement",async()=>{
  const f=await fixture(true,true);
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow("after-commit");
  expect(projects(f.root)).toEqual([]);
  const authorization={site:f.site,run,action:f.q.action,inputsSha256:f.q.inputsSha256!,...f.approved};
  expect(verifyRetireAudit(f.root,authorization)).toBe("committed");
  expect(existsSync(artifactPath(f.site,run,f.q.action,"act","retirement.json"))).toBe(false);
  await expect(f.provider.observe(f.site,{...f.q,role:"observe",nonce:id(32)},id(32))).rejects.toThrow("unknown-effect");
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow();
  expect(projects(f.root)).toEqual([]);
});

test.each(["before","after"] as const)("a real worker crash %s commit cannot authorize a duplicate",async phase=>{
  const f=await fixture();
  const script=String.raw`
    import {createServer} from 'vite';
    const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk);
    const {site,q,scope,phase}=JSON.parse(Buffer.concat(chunks).toString());
    const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,watch:null},ssr:{noExternal:['@spider/db-core','@spider/herdr']}});
    try {
      const {retirementProvider}=await server.ssrLoadModule('/packages/roam/src/deploy-retirement.ts'); let checks=0;
      const provider=retirementProvider({scope:async()=>scope,exclusion:async()=>{if(++checks===(phase==='before'?3:4)) process.kill(process.pid,'SIGKILL');},now:()=>100});
      await provider.act(site,q); process.exitCode=30;
    } catch (error) { console.error(String(error)); process.exitCode=31; }
    finally {await server.close();}
  `;
  const child=spawn(process.execPath,["--input-type=module","-e",script],{cwd:process.cwd(),stdio:["pipe","ignore","pipe"]});
  onTestFinished(async()=>{if(child.exitCode===null && child.signalCode===null){child.kill("SIGKILL");await once(child,"exit");}});
  let stderr="";child.stderr.on("data",data=>{stderr+=String(data).slice(0,4096);});
  const exited=once(child,"exit");child.stdin.end(JSON.stringify({site:f.site,q:f.q,scope:f.scope,phase}));
  const [code,signal]=await exited;
  expect([code,signal],stderr).toEqual([null,"SIGKILL"]);
  const rows=projects(f.root);
  expect(rows).toHaveLength(phase==="before"?1:0);
  const db=openSqliteRaw(join(f.root,"spider.db"),{fileMustExist:true});try{db.prepare("SELECT count(*) FROM sqlite_schema").get();}finally{db.close();}
  const authorization={site:f.site,run,action:f.q.action,inputsSha256:f.q.inputsSha256!,...f.approved};
  expect(verifyRetireAudit(f.root,authorization)).toBe(phase==="before"?"not-committed":"committed");
  await expect(f.provider.observe(f.site,{...f.q,role:"observe",nonce:id(32)},id(32))).rejects.toThrow("unknown-effect");
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow();
  expect(projects(f.root)).toHaveLength(phase==="before"?1:0);
});

test("a legacy v3 specification cannot grant retirement",async()=>{
  const f=await fixture(false);
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow();
  expect(projects(f.root)).toHaveLength(1);
});

test("changed uploaded protection bytes hold without changing the catalog",async()=>{
  const f=await fixture();
  writeFileSync(artifactPath(f.site,run,f.protectRef.from.action,"in",f.protectRef.artifact.name),"changed");
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow();
  expect(projects(f.root)).toHaveLength(1);
});
