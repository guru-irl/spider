import {helperPins} from './deploy-helper-fixture';
import { observeApprovedRoots } from "../deploy-site-producers";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
import { discoverEnrolledSources, globalSettlementStores, inventoryEvidence, listSettlementStores, retiredInventoryFromProof } from '../deploy-ledger-sources';
import { planSettlement, settleStores } from '../store-settle';
import { backup } from '../deploy-ledger-backup';

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const h=(s:string)=>s.repeat(64);
const hash=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
const machine=id(1),run=id(20),attempt=id(21),machines=Array.from({length:8},(_,n)=>id(n+1));

async function fixture(aware=true,interruptAfterCommit=false,selected=true,interruptBeforeCommit=false,kind:'absent-registration'|'stub-store'|'legacy-store'='absent-registration') {
  const global=createReplica("global",machine),root=global.root,anchor=join(root,"anchor"),project=join(anchor,"missing"),dbPath=join(project,".spider","project.db");
  mkdirSync(anchor);mkdirSync(join(root,"roam"),{recursive:true,mode:0o700});
  writeFileSync(join(root,"roam","config.json"),"{}",{mode:0o600});
  if (kind!=='absent-registration') {
    mkdirSync(join(project,'.spider'),{recursive:true});const db=openSqliteRaw(dbPath);
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE todos(id INTEGER PRIMARY KEY,done INTEGER NOT NULL); PRAGMA user_version=13');
    if (kind==='legacy-store') db.prepare('INSERT INTO sessions VALUES (?)').run('history');
    db.close();chmodSync(dbPath,0o600);
  }
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run(project,project,dbPath);
  const row=global.db.prepare("SELECT * FROM projects WHERE project_key=?").get(project);
  const expectBytes=bytes([{kind,projectKey:project,realPath:project,dbPath,rowDigest:hash(bytes(row)),...(kind==='legacy-store'?{fileSha256:hash(readFileSync(dbPath)),userVersion:13}:{})}]);
  global.db.close();renameSync(join(root,"store.db"),join(root,"spider.db"));
  await setAdmission(root,run,"closed");const admission=await readAdmission(root);if(admission.state!=="valid")throw Error("admission");
  const protectBytes=Buffer.alloc(0),workers=Object.fromEntries(machines.map(id=>[id,h("1")])),settings=Object.fromEntries(machines.map(id=>[id,h("2")]));
  const counts={absent:Number(kind==='absent-registration'),stub:Number(kind==='stub-store'),legacy:Number(kind==='legacy-store'),staleBinding:0,orphanBinding:0};
  const approved={expectSha256:hash(expectBytes),protectSha256:hash(protectBytes),counts};
  const scope={cohort:machines.map(id=>({id,core:`core-${id}`})),limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1000,planBytes:1000}])),
    release:h("3"),old:settings,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(settings),h("4")),policy:h("5"),window:{start:1,end:Number.MAX_SAFE_INTEGER},
    ...(selected?{retire:{[machine]:approved}}:{})};
  const base:FleetSpec={version:2,run,hub:machine,machines,readyAt:1,archiveSha256:h("6"),releaseSha256:scope.release,schema:15,runtime:"node",
    ...workerPins(run,workers),build:fixtureBuild,homes:[],rosterSha256:h("7"),scopeSha256:h("8"),authoritySha256:h("9"),settings,drainBudgetMs:120000};
  const spec:MigrationSpec={...base,version:3,...(aware?{retirement:1 as const}:{}),generations:Object.fromEntries(machines.map(id=>[id,admission.generation])),cutPin:{attempt,sha256:h("a"),bytes:10},
    cut:{id:"ledger-v15",mode:"trial",attempt,approval:h("b"),scope:hash(bytes(scope)),release:scope.release,old:settings,helperManifestSha256:scope.helperManifestSha256,helper:scope.helper,policy:scope.policy,window:scope.window,environment:"isolated"}};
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
  let exclusions=0;const phases:string[]=[];
  const provider=retirementProvider({scope:async()=>scope,holders:{inspect:async()=>({sessions:[],cwds:[]})},exclusion:async(_site,_q,phase:'check'|'commit')=>{phases.push(phase);exclusions++;if(interruptBeforeCommit && exclusions===3)throw Error("before-commit");if(interruptAfterCommit && exclusions===4)throw Error("after-commit");},now:()=>100});
  return {root,project,dbPath,site,q,scope,approved,provider,exclusions:()=>exclusions,phases,expectRef,expectBytes,protectRef,spec};
}
function projects(root:string) {const db=openSqliteRaw(join(root,"spider.db"),{fileMustExist:true});try{return db.prepare("SELECT project_key FROM projects").all();}finally{db.close();}}
function prepareInventory(f:Awaited<ReturnType<typeof fixture>>) {
  mkdirSync(join(f.root,'sessions'),{mode:0o700});
  writeFileSync(join(f.root,'roam','machine.json'),JSON.stringify({machineId:machine}),{mode:0o600});
  writeFileSync(join(f.root,'roam','config.json'),JSON.stringify({role:'hub',machineId:machine,hubMachineId:machine,coreUnit:'fixture.service'}),{mode:0o600});
  const journal=openSqliteRaw(join(f.root,'roam','journal.db'));
  journal.exec('CREATE TABLE roam_operations(result_json TEXT);CREATE TABLE roam_operation_actions(result_json TEXT)');journal.close();
  chmodSync(join(f.root,'roam','journal.db'),0o600);chmodSync(join(f.root,'spider.db'),0o600);
  return {roots:[f.root],rootIdentities:observeApprovedRoots([f.root]),formerWriters:[{path:f.dbPath,scope:'worktree' as const,project:f.project}],transcriptRoots:[],state:[]};
}

test('settles catalog sidecars and listed stores before catalog retirement',async()=>{
  const f=await fixture(true,false,true,false,'stub-store'),scope=prepareInventory(f),catalog=join(f.root,'spider.db');
  const cmd=spawnSync(process.execPath,['-e',`const D=require('better-sqlite3');const db=new D(process.argv[1]);db.pragma('journal_mode=WAL');db.pragma('wal_checkpoint(TRUNCATE)');process.exit(0);`,catalog],{cwd:process.cwd()});
  expect(cmd.status,String(cmd.stderr)).toBe(0);
  expect(existsSync(`${catalog}-wal`)).toBe(true);expect(existsSync(`${catalog}-shm`)).toBe(true);
  const deps={holders:()=>new Map<string,readonly number[]>()};
  const first=planSettlement(globalSettlementStores(f.site,scope),deps);expect(first.entries.find(e=>e.path===catalog)?.kind).toBe('settle');
  expect(settleStores(first.entries,deps,first.otherHuman).held).toEqual([]);
  expect(existsSync(`${catalog}-wal`)).toBe(false);expect(existsSync(`${catalog}-shm`)).toBe(false);
  const list=listSettlementStores(f.site,scope);expect(list.stores).toContain(f.dbPath);
  const second=planSettlement(list.stores,deps);expect(settleStores(second.entries,deps,second.otherHuman).held).toEqual([]);
  await f.provider.act(f.site,f.q);
  expect(projects(f.root)).toEqual([]);
  expect(existsSync(`${catalog}-wal`)).toBe(false);expect(existsSync(`${catalog}-shm`)).toBe(false);
});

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
  expect(f.phases.slice(0,4)).toEqual(['check','check','commit','check']);
});

test.each(['absent-registration','stub-store','legacy-store'] as const)('inventory authenticates the %s retirement evidence',async kind=>{
  const f=await fixture(true,false,true,false,kind),claim=await f.provider.act(f.site,f.q);
  const observation=await f.provider.observe(f.site,{...f.q,role:'observe',nonce:id(32)},id(32));
  const get=(name:string)=>readFileSync(artifactPath(f.site,run,f.q.action,'act',name));
  const parts=claim.artifacts!.slice(1).map(artifact=>({artifact,bytes:get(artifact.name)}));
  const inputBytes=readFileSync(artifactPath(f.site,run,f.q.action,'inputs','inputs.json')),inputAction=hash('input producer');
  mkdirSync(join(f.site.runDir,run,inputAction,'inputs'),{recursive:true,mode:0o700});
  writeFileSync(artifactPath(f.site,run,inputAction,'inputs','inputs.json'),inputBytes,{mode:0o600});
  const document={artifact:{name:'inputs.json',sha256:hash(inputBytes),bytes:inputBytes.length},from:{run,action:inputAction,slot:'inputs'}};
  const observationSlot=`observe-${id(32).replaceAll('-','')}`, observationRequest={...f.q,role:'observe' as const,nonce:id(32)};
  const {specSha256:_specSha,...observedFacts}=observation.facts;
  const observationBytes=bytes({request:observationRequest,boot:'boot',facts:observedFacts});
  mkdirSync(join(f.site.runDir,run,f.q.action,observationSlot),{recursive:true,mode:0o700});
  writeFileSync(artifactPath(f.site,run,f.q.action,observationSlot,'observation.json'),observationBytes,{mode:0o600});
  const retirementArtifact=claim.artifacts![0];
  const child={action:f.q.action,verb:'catalog:retire',target:machine,parent:f.q.parent,ordinal:13,step:'prepare',inputsSha256:f.q.inputsSha256,
    revision:f.q.revision,intentAt:f.q.intentAt,nonce:f.q.nonce,worker:f.q.workerSha256,
    document:{machine,ref:document},
    result:{outcome:'success',pin:{machine,ref:{artifact:retirementArtifact,from:{run,action:f.q.action,slot:'act'}}},
      observation:{artifact:{name:'observation.json',sha256:hash(observationBytes),bytes:observationBytes.length},from:{run,action:f.q.action,slot:observationSlot}}}};
  const state={spec:f.spec,specSha256:f.q.specSha256,children:[child]} as unknown as import('../fleet-migration').MigrationState;
  const authority={scope:()=>f.scope,read:(_spec:unknown,_target:string,ref:{artifact:{name:string};from:{run:string;action:string;slot:string}})=>
    readFileSync(artifactPath(f.site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name))};
  const proof={state,request:f.q,document,authority,claim:get('claim.json'),resultBytes:get('retirement.json'),parts,facts:observation.facts};
  const retired=retiredInventoryFromProof(f.site,proof);
  expect(retired).toMatchObject({run,action:f.q.action,counts:f.approved.counts,entries:[{kind,path:f.dbPath}]});
  if (kind!=='absent-registration') expect(retired!.entries[0]).toMatchObject({sha256:hash(readFileSync(f.dbPath))});
  expect(()=>retiredInventoryFromProof(f.site,{...proof,state:{...state,spec:{...f.spec,run:id(99)}}})).toThrow();
  expect(()=>retiredInventoryFromProof(f.site,{...proof,state:{...state,spec:{...f.spec,cut:{...f.spec.cut,scope:hash('forged')}}}})).toThrow();
  expect(()=>retiredInventoryFromProof(f.site,{...proof,claim:Buffer.from('forged')})).toThrow();
  const badAuthority={...authority,read:(spec:unknown,target:string,ref:Parameters<typeof authority.read>[2])=>
    ref.artifact.name==='observation.json'?Buffer.from('forged'):authority.read(spec,target,ref)};
  expect(()=>retiredInventoryFromProof(f.site,{...proof,authority:badAuthority})).toThrow();
  const scope=prepareInventory(f);
  const before={machine:f.site.machine,stores:[join(f.root,'spider.db'),join(f.root,'uncovered.db')],state:[join(f.root,'roam','journal.db')],transcripts:[]};
  await expect(discoverEnrolledSources(f.site,scope,proof,before)).rejects.toThrow('ledger-writer-incomplete');
  const inventory=await discoverEnrolledSources(f.site,scope,proof);
  expect(inventory.retired).toEqual(retired);
  if (kind!=='absent-registration') expect(inventory.state).toContain(f.dbPath);
  expect(inventory.stores).not.toContain(f.dbPath);
  const inventoryAction=hash('inventory');mkdirSync(join(f.site.runDir,run,inventoryAction,'act'),{recursive:true,mode:0o700});
  const artifact=await inventoryEvidence(f.site,inventory,{run,action:inventoryAction,slot:'act'});
  const published=readFileSync(artifactPath(f.site,run,inventoryAction,'act',artifact.name));
  expect(JSON.parse(published.toString()).retired).toEqual(retired);
  expect(hash(published)).toBe(artifact.sha256);
  const backupAction=hash('backup');mkdirSync(join(f.site.runDir,run,backupAction,'act'),{recursive:true,mode:0o700});
  const b=await backup(f.site,inventory,'A',{async cold(){return {census:{valid:true,strictness:'migration',unknown:0,homes:[],turns:[],busy:[],writers:{name:'writers.json',sha256:hash('writers'),bytes:1}},restarters:{strictness:'migration',ok:true}};},async pin(_site,_generation,digest){return digest;}},
    {run,action:backupAction,slot:'act'});
  const manifest=JSON.parse(readFileSync(artifactPath(f.site,run,backupAction,'act',b.name),'utf8'));
  if (kind!=='absent-registration') expect(manifest.files.map((row:{source:string})=>row.source)).toContain(f.dbPath);
  if (kind!=='absent-registration') {
    writeFileSync(f.dbPath,Buffer.from('changed'));
    await expect(discoverEnrolledSources(f.site,scope,proof)).rejects.toThrow();
  }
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

test('a retirement skip holds if catalog sidecars reappear',async()=>{
  const f=await fixture(true,false,false);let checks=0;
  const provider=retirementProvider({scope:async()=>f.scope,now:()=>100,async exclusion(){
    if (++checks===2) {writeFileSync(join(f.root,'spider.db-wal'),'',{mode:0o600});writeFileSync(join(f.root,'spider.db-shm'),'',{mode:0o600});}
  }});
  await expect(provider.act(f.site,f.q)).rejects.toThrow();
  expect(existsSync(artifactPath(f.site,run,f.q.action,'act','retirement.json'))).toBe(false);
});

test("a failed final writer exclusion stops before opening a transaction",async()=>{
  const f=await fixture(true,false,true,true);
  await expect(f.provider.act(f.site,f.q)).rejects.toThrow("before-commit");
  expect(projects(f.root)).toHaveLength(1);
  expect(f.phases.at(-1)).toBe('commit');
  expect(existsSync(join(f.site.runDir,run,f.q.action,'act','retire-audit.rolled-back.json'))).toBe(true);
  expect(verifyRetireAudit(f.root,{site:f.site,run,action:f.q.action,inputsSha256:f.q.inputsSha256!,...f.approved})).toBe('not-committed');
  expect(existsSync(artifactPath(f.site,run,f.q.action,'act','retirement.json'))).toBe(false);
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
    import fs from 'node:fs';
    import {join} from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk);
    const {site,q,scope,phase}=JSON.parse(Buffer.concat(chunks).toString());
    const prepared=join(site.runDir,q.run,q.action,'act','retire-audit.json'),flush=fs.fsyncSync;
    if(phase==='before'){
      // Interrupt after the prepared record reaches disk, before the cold census and BEGIN.
      fs.fsyncSync=fd=>{
        flush(fd);
        if(!fs.existsSync(prepared))return;
        const file=fs.statSync(prepared),opened=fs.fstatSync(fd);
        if(file.ino===opened.ino && file.dev===opened.dev)process.kill(process.pid,'SIGKILL');
      };
      syncBuiltinESMExports();
    }
    const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,watch:null},ssr:{noExternal:['@spider/db-core','@spider/herdr']}});
    try {
      const {retirementProvider}=await server.ssrLoadModule('/packages/roam/src/deploy-retirement.ts'); let checks=0;
      const provider=retirementProvider({scope:async()=>scope,holders:{inspect:async()=>({sessions:[],cwds:[]})},exclusion:async()=>{if(phase==='after' && ++checks===4) process.kill(process.pid,'SIGKILL');},now:()=>100});
      await provider.act(site,q); process.exitCode=30;
    } catch (error) { console.error(String(error)); process.exitCode=31; }
    finally {fs.fsyncSync=flush;syncBuiltinESMExports();await server.close();}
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
