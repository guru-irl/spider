import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { readAdmission, setAdmission } from "../deploy-admission";
import { actionId, artifactPath, canonicalJson, type Request, type Site } from "../deploy-wire";
import { describeCutScope, type Scope } from "../deploy-cut-approval";
import { saveCutInput } from "../deploy-approve";
import { retirementProvider, retireStep, verifyRetirementInputs, type RetirementAuthority } from "../deploy-retirement";
import { workerPins, type FleetSpec } from "../fleet-record";
import type { MigrationSpec } from "../fleet-migration";
import type { Driver } from "../deploy-driver";
import { fixtureBuild } from "./deploy-fakes";
import { runSelectRetire, selectRetirement } from "../deploy-select";
import { retireStores } from "../store-retire";

const machine="11111111-1111-4111-8111-111111111111";
const run="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const noHolders={inspect:async()=>({sessions:[] as string[],cwds:[] as string[]})};

function fixture() {
  const global=createReplica("global",machine), root=global.root, anchor=join(root,"anchor"), project=join(anchor,"missing"), dbPath=join(project,".spider","project.db");
  mkdirSync(anchor); mkdirSync(join(root,"roam"),{recursive:true,mode:0o700});
  writeFileSync(join(root,"roam","config.json"),"{}",{mode:0o600});
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run(project,project,dbPath);
  global.db.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run("session",project);
  global.db.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run("orphan",join(anchor,"orphan"));
  const row=global.db.prepare("SELECT * FROM projects WHERE project_key=?").get(project);
  const binding=global.db.prepare("SELECT * FROM session_bindings WHERE session_id=?").get("session");
  const orphan=global.db.prepare("SELECT * FROM session_bindings WHERE session_id=?").get("orphan");
  global.db.close();renameSync(join(root,"store.db"),join(root,"spider.db"));
  const protectFile=join(root,"protect.txt"),outDir=join(root,"out");writeFileSync(protectFile,"",{mode:0o600});mkdirSync(outDir,{mode:0o700});
  const entries=[{kind:"absent-registration",projectKey:project,dbPath,realPath:project,rowDigest:sha(canonicalJson(row))},
    {kind:"stale-binding",sessionId:"session",worktreeRoot:project,rowDigest:sha(canonicalJson(binding))}];
  const orphanEntry={kind:"orphan-binding",sessionId:"orphan",worktreeRoot:join(anchor,"orphan"),rowDigest:sha(canonicalJson(orphan))};
  return {root,project,protectFile,outDir,entries,orphanEntry,holders:noHolders};
}

test("selects exact approval bytes and separates orphan bindings without changing the catalog",async()=>{
  const f=fixture();await setAdmission(f.root,run,"closed");
  const catalog=join(f.root,"spider.db"),before=readFileSync(catalog);
  const result=await selectRetirement(f), expected=Buffer.from(canonicalJson(f.entries));
  expect(result).toEqual({counts:{absent:1,stub:0,legacy:0,staleBinding:1,orphanBinding:0},held:{"orphan-binding-review":1},expectSha256:sha(expected),protectSha256:sha("")});
  const expectPath=join(f.root,"roam/deploy/cut-inputs",`${result.expectSha256}.json`),protectPath=join(f.root,"roam/deploy/cut-inputs",`${result.protectSha256}.txt`);
  expect(readFileSync(expectPath)).toEqual(expected);expect(readFileSync(protectPath)).toEqual(Buffer.alloc(0));
  for(const path of [expectPath,protectPath,join(f.outDir,"held.json")]) {
    const st=statSync(path);expect(st.mode & 0o7777).toBe(0o600);expect(st.nlink).toBe(1);
  }
  expect(JSON.parse(readFileSync(join(f.outDir,"held.json"),"utf8"))).toMatchObject({orphans:[f.orphanEntry]});
  expect(readFileSync(catalog)).toEqual(before);
  expect(JSON.stringify(result)).not.toContain(f.root);
});

test.each([false,true])("selected binding passes approval, retireStep and replay (disposable: %s)",async disposable=>{
  const f=fixture();await setAdmission(f.root,run,"closed");
  const extra=disposable?{disposablePrefixes:[f.project]}:{};
  const selected=await selectRetirement({...f,...extra}), expected=readFileSync(join(f.root,"roam/deploy/cut-inputs",`${selected.expectSha256}.json`)),
    protection=readFileSync(join(f.root,"roam/deploy/cut-inputs",`${selected.protectSha256}.txt`));
  if(disposable) expect(selected.counts).toMatchObject({disposable:2,tables:{projects:1,session_bindings:1}});
  const machines=[machine,...Array.from({length:7},(_,i)=>`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`)],
    digest="a".repeat(64),workers=Object.fromEntries(machines.map(id=>[id,digest])), window={start:1,end:Number.MAX_SAFE_INTEGER};
  const scope:Scope={machines:machines.map((id,i)=>({id,core:`core-${i}`,build:digest})),controller:piSessionId(1),router:piSessionId(2),command:digest,successor:null,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,digest),policy:digest,release:digest,environment:"isolated",limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1234,planBytes:5678}])),
    retire:{[machine]:{...extra,expectSha256:selected.expectSha256!,protectSha256:selected.protectSha256,counts:selected.counts}}};
  const described=describeCutScope(scope,window),scopeFile=join(f.root,"scope.json");writeFileSync(scopeFile,canonicalJson(scope),{mode:0o600});
  saveCutInput(f.root,scopeFile,{scopeSha256:described.scopeSha256,contextSha256:described.contextSha256,environment:"isolated",window,mode:"trial"});
  const base:FleetSpec={version:2,run,hub:machine,machines,readyAt:1,archiveSha256:digest,releaseSha256:digest,schema:15,runtime:"node",
    ...workerPins(run,workers),build:fixtureBuild,homes:[],rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,drainBudgetMs:120000};
  const admission=await readAdmission(f.root);
  if(admission.state!=="valid") throw Error("fixture-admission");
  const spec:MigrationSpec={...base,version:3,retirement:1,generations:Object.fromEntries(machines.map(id=>[id,admission.generation])),
    cutPin:{attempt:run,sha256:digest,bytes:42},cut:{id:"ledger-v15",mode:"trial",attempt:run,approval:digest,scope:described.scopeSha256,
      release:digest,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,digest),policy:digest,window,environment:"isolated"}};
  const site:Site={root:f.root,agentDir:f.root,machine,role:"hub",runDir:join(f.root,"roam/deploy/runs")};
  const put=(action:string,slot:string,name:string,data:Buffer)=>{
    const path=artifactPath(site,run,action,slot,name);mkdirSync(join(path,".."),{recursive:true,mode:0o700});writeFileSync(path,data,{mode:0o600});
    return {artifact:{name,sha256:sha(data),bytes:data.length},from:{run,action,slot}};
  };
  const expectRef=put("b".repeat(64),"in","expect.json",expected),protectRef=put("c".repeat(64),"in","protect.txt",protection);
  const specBytes=Buffer.from(canonicalJson(spec)),specSha256=sha(specBytes),parent="d".repeat(64),ordinal=13,
    action=actionId(parent,machine,"catalog:retire",specSha256,ordinal);
  put(action,"in","spec.json",specBytes);mkdirSync(join(site.runDir,run,action,"act"),{recursive:true,mode:0o700});
  const provider=retirementProvider({scope:async()=>described.scope,holders:f.holders,exclusion:async()=>{},now:()=>100});
  const auth:RetirementAuthority={scope:()=>described.scope,read:(_spec,_target,ref)=>readFileSync(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name))};
  let document:ReturnType<typeof put>|undefined, q:Request|undefined;
  const driver={async inputs(target:string,verb:string,value:unknown){
    expect([target,verb]).toEqual([machine,"catalog:retire"]);
    document=put(action,"inputs","inputs.json",Buffer.from(canonicalJson(value)));
    q={version:1,run,target:machine,parent,action,ordinal,revision:1,intentAt:1,step:"prepare",verb:"catalog:retire",role:"act",
      nonce:"22222222-2222-4222-8222-222222222222",specSha256,workerSha256:digest,inputsSha256:document.artifact.sha256,
      input:{name:"spec.json",sha256:specSha256,bytes:specBytes.length}};
    return document;
  },async effect(target:string,verb:string,ref:ReturnType<typeof put>){
    expect([target,verb]).toEqual([machine,"catalog:retire"]);expect(ref).toEqual(document);
    const claim=await provider.act(site,q!);return {artifact:claim,from:{run,action,slot:"act"}};
  }} as unknown as Driver;
  const result=await retireStep(machine,driver,{expect:expectRef,protect:protectRef});
  expect(result.artifact.name).toBe("claim.json");
  expect(verifyRetirementInputs(spec,machine,document!,auth)).toMatchObject({mode:"retire",approved:{counts:selected.counts,
    expectSha256:sha(expected),protectSha256:sha(protection)}});
  const observation=await provider.observe(site,{...q!,role:"observe",nonce:"33333333-3333-4333-8333-333333333333"},"33333333-3333-4333-8333-333333333333");
  expect(observation.action).toBe(action);
  const audit=JSON.parse(readFileSync(artifactPath(site,run,action,"act","retire-audit.json"),"utf8"));
  if(disposable) expect(audit.plan.removed.session_bindings[0].row.session_id).toBe("session");
  else expect(audit.plan.observations)
    .toContainEqual(expect.objectContaining({entry:expect.objectContaining({sessionId:"session"}),liveness:expect.objectContaining({transcript:"transcript-unlocated"})}));
});

test.each(["session", "cwd", "protected"] as const)("reports a %s hold without selecting its project",async reason=>{
  const f=fixture();await setAdmission(f.root,run,"closed");
  if(reason==="protected") writeFileSync(f.protectFile,`${f.project}\n`);
  const holders={inspect:async()=>({sessions:reason==="session"?["session"]:[],cwds:reason==="cwd"?[f.project]:[]})};
  const result=await selectRetirement({...f,holders});
  const expected=reason==="session"?"binding-live":reason==="cwd"?"live-cwd-protected":"protected-path";
  expect(result.expectSha256).toBeNull();
  expect(result.held[expected]).toBe(2);
  const report=JSON.parse(readFileSync(join(f.outDir,"held.json"),"utf8"));
  expect(report.held.filter((row:{reason:string})=>row.reason===expected).map((row:{entry:{kind:string}})=>row.entry.kind).sort())
    .toEqual(["absent-registration","stale-binding"]);
});

test("holds when a selected binding becomes live after approval",async()=>{
  const f=fixture();await setAdmission(f.root,run,"closed");
  const result=await selectRetirement(f), expectFile=join(f.root,"roam/deploy/cut-inputs",`${result.expectSha256}.json`),
    protectFile=join(f.root,"roam/deploy/cut-inputs",`${result.protectSha256}.txt`);
  const machines=[machine,...Array.from({length:7},(_,i)=>`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`)], digest="a".repeat(64),
    window={start:1,end:Number.MAX_SAFE_INTEGER};
  const scope:Scope={machines:machines.map((id,i)=>({id,core:`core-${i}`,build:digest})),controller:piSessionId(1),router:piSessionId(2),command:digest,successor:null,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,digest),policy:digest,release:digest,environment:"isolated",limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1234,planBytes:5678}])),
    retire:{[machine]:{expectSha256:result.expectSha256!,protectSha256:result.protectSha256,counts:result.counts}}};
  const described=describeCutScope(scope,window),file=join(f.root,"scope.json");writeFileSync(file,canonicalJson(scope),{mode:0o600});
  saveCutInput(f.root,file,{scopeSha256:described.scopeSha256,contextSha256:described.contextSha256,environment:"isolated",window,mode:"trial"});
  const preview=await retireStores({root:f.root,expectFile,protectFile,holders:noHolders}),before=readFileSync(join(f.root,"spider.db"));
  const live={inspect:async()=>({sessions:["session"],cwds:[] as string[]})};
  await expect(retireStores({root:f.root,expectFile,protectFile,holders:live,confirm:preview.digest})).rejects.toThrow("binding-live");
  expect(readFileSync(join(f.root,"spider.db"))).toEqual(before);
});

test("prints a bounded path-free command summary",async()=>{
  const f=fixture();await setAdmission(f.root,run,"closed");let out="",err="";
  expect(await runSelectRetire({root:f.root,protectFile:f.protectFile,outDir:f.outDir,holders:f.holders},
    {out:text=>{out+=text;},err:text=>{err+=text;}})).toBe(0);
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(4096);
  expect(out).not.toContain(f.root);expect(out).not.toContain(f.project);expect(err).toBe("");
  expect(JSON.parse(out)).toMatchObject({counts:{absent:1,staleBinding:1},held:{"orphan-binding-review":1}});
});

test("refuses selection when admission is not closed",async()=>{
  const f=fixture();
  await expect(selectRetirement(f)).rejects.toThrow("admission-not-closed");
  expect(existsSync(join(f.outDir,"held.json"))).toBe(false);
  expect(existsSync(join(f.root,"roam/deploy/cut-inputs"))).toBe(false);
  let out="",err="";
  expect(await runSelectRetire({root:f.root,protectFile:f.protectFile,outDir:f.outDir,holders:f.holders},
    {out:text=>{out+=text;},err:text=>{err+=text;}})).toBe(1);
  expect(out).toBe("");expect(err).toBe("admission-not-closed\n");
});

test("selection publishes normalized disposable prefixes and per-store counts only in private evidence",async()=>{
  const f=fixture(),prefix=join(f.root,"anchor"),other=join(f.root,"other");await setAdmission(f.root,run,"closed");
  mkdirSync(join(f.project,".spider"),{recursive:true});
  const image=createReplica("worktree",machine);image.db.close();
  renameSync(join(image.root,"store.db"),join(f.project,".spider","project.db"));
  let text="";
  expect(await runSelectRetire({...f,disposablePrefixes:[other,prefix,`${prefix}/./`]},
    {out:s=>{text+=s;},err:s=>{text+=s;}})).toBe(0);
  expect(text).not.toContain(prefix);
  expect(JSON.parse(text).counts).toMatchObject({disposable:3,content:{stores:1}});
  const report=JSON.parse(readFileSync(join(f.outDir,"held.json"),"utf8"));
  expect(report.disposablePrefixes).toEqual([prefix,other]);
  expect(report.stores).toMatchObject([{path:join(f.project,".spider","project.db"),counts:{todos:0,openTodos:0,decisions:0,runs:0,sessions:0}}]);
});
